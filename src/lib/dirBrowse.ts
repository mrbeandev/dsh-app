import type { HarnessClient } from './harness';
import { HarnessError, isTransportError } from './harness';
import { FolderUnavailable, type ShellBrowser } from './shellBrowse';

/**
 * Folder browsing that works on every Harness.
 *
 * The Harness exposes one of two directory-picker capabilities (dsh-host-directory-picker-auto):
 *   - `browse` — `directoryPicker/list` + `createDirectory` (remote/headless hosts, e.g. Termux);
 *   - `native` — an OS chooser on the host's own display (local desktop hosts). Remote clients
 *     can't use it, and `directoryPicker/list` is refused ("needs the browse capability").
 * On a `native` host we browse the whole file system from `/` through a short-lived Harness shell
 * (lib/shellBrowse.ts, official terminal API). Only if no session exists to host that shell do we
 * fall back to `workspaceFiles/list` inside existing workspaces.
 */
export type DirEntry = { name: string; path: string; hidden: boolean };
export type DirListing = { path: string; home: string; crumbs: { name: string; path: string }[]; entries: DirEntry[]; truncated?: boolean };
export type DirMode = { kind: 'browse' } | { kind: 'shell'; browser: ShellBrowser } | { kind: 'scoped'; sessionId: string; root: string };

const join = (base: string, name: string) => `${base.replace(/\/+$/, '')}/${name}`;
const crumbsOf = (path: string, root = '/') => {
  const out: { name: string; path: string }[] = [];
  const rootTrim = root.replace(/\/+$/, '') || '/';
  const rel = path.startsWith(rootTrim) ? path.slice(rootTrim.length) : path;
  out.push({ name: rootTrim === '/' ? '/' : rootTrim.split('/').filter(Boolean).pop() ?? rootTrim, path: rootTrim });
  let acc = rootTrim === '/' ? '' : rootTrim;
  for (const seg of rel.split('/').filter(Boolean)) { acc = `${acc}/${seg}`; out.push({ name: seg, path: acc }); }
  return out;
};

export function isNativeOnly(e: unknown) {
  return /browse capability|serves "native"/i.test(e instanceof Error ? e.message : String(e)) || (e instanceof HarnessError && /capability/i.test(e.code));
}

export async function listDir(client: HarnessClient, mode: DirMode, path?: string): Promise<DirListing> {
  if (mode.kind === 'browse') return client.call<DirListing>('directoryPicker/list', path ? { path } : {});
  if (mode.kind === 'shell') { const l = await mode.browser.list(path); return { ...l, crumbs: crumbsOf(l.path, '/') }; }
  const target = path ?? mode.root;
  const rel = target === mode.root ? '.' : target.startsWith(`${mode.root}/`) ? target.slice(mode.root.length + 1) : target;
  const l = await client.call<{ path: string; entries: { name: string; type: string }[]; truncated: boolean }>('workspaceFiles/list', { workspaceFileScopeId: mode.sessionId, path: rel });
  const entries = l.entries.filter(e => e.type === 'directory').map(e => ({ name: e.name, path: join(target, e.name), hidden: e.name.startsWith('.') })).sort((a, b) => a.name.localeCompare(b.name));
  return { path: target, home: mode.root, crumbs: crumbsOf(target, mode.root), entries, truncated: l.truncated };
}

// ---- typed paths ----------------------------------------------------------------------------------------

/** What is typed in the path field: list `dir`, filtered by `name` (empty after a trailing slash). */
export type TypedPath = { dir: string; name: string; target: string };
const ROOT = /^([a-z]:[\\/]|\/)/i;

/** Last part and parent of an absolute path; null at the root. */
export function splitPath(path: string): { dir: string; name: string } | null {
  const root = ROOT.exec(path)?.[0] ?? '/'; const win = root.length > 1; const sep = win ? '\\' : '/';
  const parts = path.slice(root.length).split(win ? /[\\/]+/ : /\/+/).filter(Boolean);
  const name = parts.pop(); return name === undefined ? null : { dir: root + parts.join(sep), name };
}
/** `~` is the home folder; text that isn't a full path searches inside `cwd`. */
export function parsePath(text: string, cwd: string, home: string): TypedPath {
  const t = text.trim();
  const full = ROOT.test(t) ? t : /^~(?=$|[\\/])/.test(t) ? home + t.slice(1) : `${cwd}/${t}`;
  const root = ROOT.exec(full)?.[0] ?? '/'; const win = root.length > 1;
  const target = root + full.slice(root.length).split(win ? /[\\/]+/ : /\/+/).filter(Boolean).join(win ? '\\' : '/');
  const at = splitPath(target);
  if (!at || !t || t === '~' || (win ? /[\\/]$/ : /\/$/).test(t)) return { dir: target, name: '', target };
  return { ...at, target };
}
/** Path text for a folder that was opened: the trailing slash makes further typing search inside it. */
export const asFolder = (path: string) => (/[\\/]$/.test(path) ? path : `${path}${/^[a-z]:/i.test(path) ? '\\' : '/'}`);

export type Located =
  | { kind: 'here'; listing: DirListing }
  /** `missing` folders would have to be created, in order, inside `base`. */
  | { kind: 'missing'; base: string; missing: string[] }
  | { kind: 'blocked'; path: string };
/** `load` gives null for a folder that can't be opened. Missing and forbidden look alike there; the nearest folder that opens tells them apart. */
export async function locate(load: (path: string) => Promise<DirListing | null>, target: string): Promise<Located> {
  const listing = await load(target); if (listing) return { kind: 'here', listing };
  const missing: string[] = [];
  for (let at = splitPath(target); at; at = splitPath(at.dir)) {
    missing.unshift(at.name);
    const up = await load(at.dir);
    if (up) return up.entries.some(e => e.name === at!.name) ? { kind: 'blocked', path: at.dir === '/' ? `/${at.name}` : asFolder(at.dir) + at.name } : { kind: 'missing', base: up.path, missing };
  }
  return { kind: 'blocked', path: target };
}
/** Folders matching what is typed: names starting with it first, then names containing it. */
export function matchEntries(entries: readonly DirEntry[], name: string, showHidden: boolean): DirEntry[] {
  const q = name.toLowerCase();
  const seen = entries.filter(e => showHidden || name.startsWith('.') || !e.hidden);
  if (!q) return seen;
  const starts = seen.filter(e => e.name.toLowerCase().startsWith(q));
  return [...starts, ...seen.filter(e => !starts.includes(e) && e.name.toLowerCase().includes(q))];
}
/** True when the Harness answered that the folder can't be opened, rather than not answering. */
export const isFolderError = (e: unknown) => e instanceof FolderUnavailable || (e instanceof HarnessError && !isTransportError(e) && !isNativeOnly(e));
