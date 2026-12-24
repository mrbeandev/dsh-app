import type { HarnessClient } from './harness';
import { DEFAULT_MODEL_NS, LLM_NS, ROUTE_PATTERN, keyRefFor } from './providers';

/**
 * Reading and editing the Harness's AI providers, following the web UI's Settings › Models rules (Harness 0.2.2):
 * - a provider's profile lives in a settings namespace at `settingsPath` (llm-pi-ai → providers.<id>; DeepSeek → the root);
 * - saves send only the changed fields (`settings/mutate`) with the revision that was read, so a change made
 *   elsewhere meanwhile is reported instead of overwritten;
 * - API keys live in the credential store under a reference name and are never read back, only a masked hint.
 */
export type Obj = Record<string, unknown>;
export type Credential = { configured: boolean; source?: string; writable?: boolean; masked?: string };
export type Namespace = { ns: string; value: Obj; base?: Obj; user?: Obj; revision: number };
type Entry = { provider: string; displayName: string; settingsNs: string; settingsPath: string[]; declared?: boolean; defaultBaseURL?: string; baseURLEnv?: string[]; nativeAuth?: { env?: string[]; oauth?: boolean }; error?: string };
export type ProviderRow = Entry & {
  active: boolean; configured: boolean; removable: boolean;
  /** Credential reference the profile names (undefined: the provider authenticates its own way). */
  apiKeyEnv?: string;
  credential?: Credential;
};
export type DefaultModel = { provider?: string; model?: string; reasoningEffort?: string };
export type ProviderState = { writable: boolean; rows: ProviderRow[]; namespaces: Record<string, Namespace>; defaultModel: DefaultModel };

export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
export const getPath = (v: unknown, path: readonly string[]): unknown => path.reduce<unknown>((n, k) => (isObj(n) ? n[k] : undefined), v);
const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);

export const ACCOUNT = 'deepseek-account';
const rank = (p: string) => (p === ACCOUNT ? 0 : p === 'deepseek-official' ? 1 : 2);

export async function loadProviders(client: HarnessClient): Promise<ProviderState> {
  const [registered, directory, described] = await Promise.all([
    client.call<{ id: string }[]>('llm/listProviders', {}),
    client.call<Entry[]>('llm/listConfigurableProviders', {}),
    client.call<{ writable: boolean; namespaces: Namespace[] }>('settings/describe', {}),
  ]);
  const namespaces = Object.fromEntries((described.namespaces ?? []).map(n => [n.ns, n]));
  const active = new Set((registered ?? []).map(p => p.id));
  const rows: ProviderRow[] = (directory ?? []).map(e => {
    const ns = namespaces[e.settingsNs]; const path = [...e.settingsPath];
    return {
      ...e, settingsPath: path, active: active.has(e.provider),
      configured: !!ns && (!path.length || getPath(ns.value, path) !== undefined),
      removable: !!ns && path.length > 0 && getPath(ns.user, path) !== undefined && getPath(ns.base, path) === undefined,
      apiKeyEnv: e.provider === ACCOUNT ? undefined : text(getPath(ns?.value, [...path, 'apiKeyEnv'])),
    };
  });
  const refs = [...new Set(rows.filter(r => r.provider !== ACCOUNT).flatMap(r => (r.apiKeyEnv ? [r.apiKeyEnv] : [keyRefFor(r.provider), ...(r.nativeAuth?.env ?? [])])))];
  const credentials: Record<string, Credential> = {};
  // At most 64 references per request. Key status only decorates the list, so a failure here doesn't fail the page.
  try { for (let i = 0; i < refs.length; i += 64) Object.assign(credentials, await client.call('credentials/describe', { refs: refs.slice(i, i + 64) })); } catch { /* shown without key status */ }
  for (const r of rows) r.credential = r.apiKeyEnv ? credentials[r.apiKeyEnv] : (r.nativeAuth?.env ?? []).map(x => credentials[x]).find(c => c?.configured);
  let shown = rows;
  if (rows.some(r => r.provider === ACCOUNT)) {
    // The DeepSeek account is listed only while signed in, i.e. while it offers models.
    const cat = await client.call<{ groups?: { id: string; models: unknown[] }[] }>('session/modelCatalog', {}).catch(() => null);
    if (!cat?.groups?.some(g => g.id === ACCOUNT && g.models.length)) shown = rows.filter(r => r.provider !== ACCOUNT);
  }
  shown = [...shown].sort((a, b) => rank(a.provider) - rank(b.provider));
  return { writable: !!described.writable, rows: shown, namespaces, defaultModel: (namespaces[DEFAULT_MODEL_NS]?.value ?? {}) as DefaultModel };
}

// ---- editing -------------------------------------------------------------------------------------------

export type PathOp = { op: 'set'; path: string[]; value: unknown } | { op: 'unset'; path: string[] };
/** The smallest set of edits turning `before` into `after`; fields the app doesn't show are left alone. */
export function pathOps(base: readonly string[], before: unknown, after: Obj): PathOp[] {
  const prev = isObj(before) ? before : {}; const ops: PathOp[] = [];
  for (const [k, v] of Object.entries(after)) {
    if (JSON.stringify(prev[k]) === JSON.stringify(v)) continue;
    if (isObj(v) && (prev[k] === undefined || isObj(prev[k]))) ops.push(...pathOps([...base, k], prev[k], v));
    else ops.push({ op: 'set', path: [...base, k], value: v });
  }
  for (const k of Object.keys(prev)) if (!(k in after)) ops.push({ op: 'unset', path: [...base, k] });
  return ops;
}
/** Copy with a field set, or removed when the value is empty. */
export function withField(o: Obj, key: string, value: unknown): Obj {
  const next = { ...o };
  if (value === undefined || (typeof value === 'string' && !value.trim())) delete next[key]; else next[key] = value;
  return next;
}
/** The stored profile as an editable draft. A stored retry policy without a mode is edited under the default one. */
export function draftOf(ns: Namespace | undefined, path: readonly string[]): Obj {
  const stored = getPath(ns?.user, path);
  const draft = isObj(stored) ? JSON.parse(JSON.stringify(stored)) as Obj : {};
  if (isObj(draft.retryPolicy) && draft.retryPolicy.mode === undefined) draft.retryPolicy = { mode: 'normal', ...draft.retryPolicy };
  return draft;
}

export type SaveInput = { row: Pick<ProviderRow, 'provider' | 'settingsNs' | 'settingsPath' | 'nativeAuth'>; ns: Namespace; draft: Obj; key: string; removeKeyRef?: string };
export class ProviderConflict extends Error {}
/**
 * Save an edited or newly added provider. Same order as the web UI: delete a removed key, write the settings,
 * then store a new key. On failure after the settings were written, `written` holds the new state for a retry.
 */
export async function saveProvider(client: HarnessClient, { row, ns, draft, key, removeKeyRef }: SaveInput, onWritten?: (ns: Namespace) => void) {
  const value = key.trim(); const path = row.settingsPath; const piAi = row.settingsNs === LLM_NS;
  const derived = keyRefFor(row.provider);
  let next = draft;
  // Removing a built-in provider's own key hands authentication back to the provider's native method.
  if (removeKeyRef && !value && piAi && row.nativeAuth && draft.apiKeyEnv === derived) next = withField(next, 'apiKeyEnv', undefined);
  const inherited = text(getPath(ns.base, [...path, 'apiKeyEnv']));
  const keyRef = text(next.apiKeyEnv) ?? text(getPath(ns.value, [...path, 'apiKeyEnv'])) ?? derived;
  if (piAi && value && !text(next.apiKeyEnv) && !inherited) next = { ...next, apiKeyEnv: keyRef };
  const stored = getPath(ns.user, path);
  // A built-in provider saved with no changes is still enabled, by writing an empty profile.
  const enables = piAi && stored === undefined && getPath(ns.value, path) === undefined && !Object.keys(next).length;
  const ops: PathOp[] = enables ? [{ op: 'set', path: [...path], value: {} }] : pathOps(path, stored, next);
  if (removeKeyRef && !value) await client.call('credentials/unset', { ref: removeKeyRef });
  if (ops.length) {
    try { const written = await client.call<Namespace>('settings/mutate', { ns: ns.ns, ops, expectedRevision: ns.revision }); onWritten?.(written); }
    catch (e) { if ((e as { code?: string })?.code === 'settings/conflict') throw new ProviderConflict('These settings were changed somewhere else while you were editing. Go back and open the provider again to edit the current values.'); throw e; }
  }
  if (value) await client.call('credentials/set', { ref: keyRef, value });
}

/** The key reference that belongs to this provider alone, so deleting the provider may delete the key too. */
export function ownedKeyRef(row: ProviderRow) {
  return row.apiKeyEnv === keyRefFor(row.provider) && row.credential?.configured && row.credential.writable ? row.apiKeyEnv : undefined;
}
export async function deleteProvider(client: HarnessClient, row: ProviderRow) {
  const ref = ownedKeyRef(row);
  if (ref) await client.call('credentials/unset', { ref });
  await client.call('settings/mutate', { ns: row.settingsNs, ops: [{ op: 'unset', path: row.settingsPath }] });
}

// ---- validation ----------------------------------------------------------------------------------------

export function apiKeyProblem(key: string): string | undefined {
  if (!key) return undefined;
  const v = key.trim();
  const quoted = v.length > 1 && /^["'`]/.test(v) && v.endsWith(v[0]);
  if (!v || quoted || /^[A-Z][A-Z0-9_]*=[^=]/.test(v) || !/^[\x21-\x7E]+$/.test(v)) return 'This doesn’t look like an API key. Paste only the key itself.';
  return undefined;
}
export function isHttpUrl(v: string) { try { return /^https?:$/.test(new URL(v.trim()).protocol); } catch { return false; } }
export function routeProblem(route: string, taken: readonly string[]) {
  if (!route) return undefined;
  if (!ROUTE_PATTERN.test(route)) return 'Start with a lowercase letter; then lowercase letters, digits and dashes.';
  return taken.includes(route) ? 'A provider already uses this ID.' : undefined;
}

/** "128K" / "1M" / "131072" → tokens. undefined when empty, NaN when unreadable. */
export function parseCapacity(s: string): number | undefined {
  const t = s.trim(); if (!t) return undefined;
  const m = /^(\d+(?:\.\d+)?)([km])?$/i.exec(t); if (!m) return NaN;
  const n = Number(m[1]) * (m[2] ? (m[2].toLowerCase() === 'k' ? 1_000 : 1_000_000) : 1);
  return Math.abs(n - Math.round(n)) < 1e-6 ? Math.round(n) : n;
}
export function formatCapacity(n: unknown): string {
  if (typeof n !== 'number' || Number.isNaN(n)) return '';
  if (!Number.isInteger(n) || n <= 0) return String(n);
  return n % 1_000_000 === 0 ? `${n / 1_000_000}M` : n % 1_000 === 0 ? `${n / 1_000}K` : String(n);
}

export const REASONING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
/** Gemini takes only these levels, each sent under its own name; other protocols take any level with any value. */
const GEMINI_LEVELS = ['minimal', 'low', 'medium', 'high'];
export const isGemini = (api: unknown) => api === 'google-generative-ai';
export const levelsFor = (api: unknown): readonly string[] => (isGemini(api) ? GEMINI_LEVELS : REASONING_LEVELS);
/** What turning "Reasoning levels" on starts with. */
export const initialEfforts = (api: unknown) => Object.fromEntries(['off', 'low', 'medium', 'high'].filter(l => levelsFor(api).includes(l)).map(l => [l, l === 'off' ? null : l]));

export function modelsProblem(models: readonly Obj[], api: unknown, declared: boolean): string | undefined {
  const seen = new Set<string>();
  for (const [i, m] of models.entries()) {
    const at = (msg: string) => `Model ${i + 1}: ${msg}`;
    const id = typeof m.id === 'string' ? m.id.trim() : '';
    if (!id) return at('enter a model ID.');
    if (seen.has(id)) return at('this model ID is already in the list.');
    seen.add(id);
    const bad = (v: unknown) => v !== undefined && (typeof v !== 'number' || !Number.isInteger(v) || v <= 0);
    if (bad(m.contextWindow)) return at('context window must be a number like 131072, 256K or 1M.');
    if (bad(m.maxTokens)) return at('max output must be a number like 8192, 64K or 1M.');
    if (declared && isObj(m.reasoningEfforts)) {
      const e = Object.entries(m.reasoningEfforts);
      if (isGemini(api) && e.some(([l, w]) => !GEMINI_LEVELS.includes(l) || w !== l)) return at('Gemini accepts only the minimal, low, medium and high levels, under their own names.');
      if (e.some(([l, w]) => !(typeof w === 'string' ? w.length > 0 : w === null && l === 'off'))) return at('every reasoning level except Off needs an API value.');
      if (!e.some(([l]) => l !== 'off')) return at('add a reasoning level besides Off, or turn reasoning levels off.');
    }
  }
  return undefined;
}

export const RETRY_CODES = [
  ['EMPTY_RESPONSE', 'Empty response'], ['RATE_LIMIT', 'Rate limited'], ['SERVER', 'Server error'], ['TIMEOUT', 'Timeout'],
  ['TRANSPORT', 'Network error'], ['STREAM_CLOSED', 'Stream closed early'], ['MALFORMED_RESPONSE', 'Malformed response'], ['QUOTA', 'Quota exceeded'],
] as const;
/** What the Harness uses for anything left empty. */
export const RETRY_DEFAULTS = { maxRetries: 5, initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1, retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'] };
export function retryProblem(policy: unknown): string | undefined {
  if (!isObj(policy)) return undefined;
  const b = isObj(policy.backoff) ? policy.backoff : {};
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  if (policy.mode !== 'always') {
    if (policy.maxRetries !== undefined && !(num(policy.maxRetries) && Number.isInteger(policy.maxRetries) && (policy.maxRetries as number) >= 0)) return 'Max retries must be a whole number, 0 or more.';
    if (Array.isArray(policy.retryableCodes) && !policy.retryableCodes.length) return 'Pick at least one error to retry on.';
  }
  const initial = b.initialDelayMs ?? RETRY_DEFAULTS.initialDelayMs, max = b.maxDelayMs ?? RETRY_DEFAULTS.maxDelayMs, jitter = b.jitterRatio ?? RETRY_DEFAULTS.jitterRatio;
  if (!num(initial) || (initial as number) <= 0) return 'Initial delay must be greater than 0.';
  if (!num(max) || (max as number) <= 0) return 'Max delay must be greater than 0.';
  if ((initial as number) > (max as number)) return 'Initial delay can’t be longer than max delay.';
  if (!num(jitter) || (jitter as number) < 0 || (jitter as number) > 1) return 'Jitter must be between 0 and 1.';
  return undefined;
}

/** Apply a "choose models" selection: unchecked listed models leave, new ones join, tuned or hand-added rows stay as they are. */
export function mergeModels(current: readonly Obj[], listed: readonly Obj[], picked: ReadonlySet<string>): Obj[] {
  const known = new Set(listed.map(m => m.id as string));
  const kept = current.filter(m => !known.has(m.id as string) || picked.has(m.id as string));
  const have = new Set(kept.map(m => m.id as string));
  return [...kept, ...listed.filter(m => picked.has(m.id as string) && !have.has(m.id as string))];
}
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  if (to < 0 || to >= list.length) return [...list];
  const next = [...list]; const [x] = next.splice(from, 1); next.splice(to, 0, x); return next;
}
