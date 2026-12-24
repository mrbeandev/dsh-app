import { describe, expect, it, vi } from 'vitest';
import type { HarnessClient } from './harness';
import { ProviderConflict, apiKeyProblem, deleteProvider, formatCapacity, loadProviders, mergeModels, modelsProblem, parseCapacity, pathOps, retryProblem, routeProblem, saveProvider, type Namespace, type ProviderRow } from './providerSettings';

const user = { providers: { mine: { apiKeyEnv: 'MINE_API_KEY', api: 'openai-completions', baseURL: 'https://a/v1', headers: { 'X-A': '1' }, models: [{ id: 'm1' }] } } };
const ns = (over: Partial<Namespace> = {}): Namespace => ({ ns: 'llm-pi-ai', value: user, user, base: {}, revision: 7, ...over });
const row = (over: Partial<ProviderRow> = {}): ProviderRow => ({ provider: 'mine', displayName: 'Mine', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'mine'], declared: true, active: true, configured: true, removable: true, apiKeyEnv: 'MINE_API_KEY', credential: { configured: true, writable: true, source: 'file' }, ...over });
const fake = (answers: Record<string, unknown> = {}) => {
  const calls: [string, any][] = [];
  const call = vi.fn(async (m: string, a: unknown) => { calls.push([m, a]); const v = answers[m]; if (v instanceof Error) throw v; return v; });
  return { calls, client: { call } as unknown as HarnessClient };
};

describe('AI providers', () => {
  it('lists configured providers with key status; built-ins without a profile are only addable', async () => {
    const { client } = fake({
      'llm/listProviders': [{ id: 'mine' }],
      'llm/listConfigurableProviders': [{ provider: 'mine', displayName: 'Mine', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'mine'], declared: true }, { provider: 'openai', displayName: 'OpenAI', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'openai'] }, { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: 'llm-deepseek', settingsPath: [] }],
      'settings/describe': { writable: true, namespaces: [ns(), { ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_API_KEY' }, revision: 0 }, { ns: 'agent-default-model', value: { provider: 'mine', model: 'm1' }, revision: 1 }] },
      'credentials/describe': { MINE_API_KEY: { configured: true, masked: 'sk-…1' }, DEEPSEEK_API_KEY: { configured: false } },
    });
    const s = await loadProviders(client);
    expect(s.rows.map(r => [r.provider, r.configured, r.removable, r.credential?.configured])).toEqual([['deepseek-official', true, false, false], ['mine', true, true, true], ['openai', false, false, undefined]]);
    expect(s.defaultModel).toEqual({ provider: 'mine', model: 'm1' });
  });
  it('sends only what changed, keeping settings the app doesn’t show', async () => {
    const { calls, client } = fake();
    await saveProvider(client, { row: row(), ns: ns(), draft: { ...user.providers.mine, baseURL: 'https://b/v1' }, key: '' });
    expect(calls).toEqual([['settings/mutate', { ns: 'llm-pi-ai', ops: [{ op: 'set', path: ['providers', 'mine', 'baseURL'], value: 'https://b/v1' }], expectedRevision: 7 }]]);
    expect(pathOps(['p'], { a: 1, b: { c: 1, d: 2 } }, { b: { c: 1 } })).toEqual([{ op: 'unset', path: ['p', 'b', 'd'] }, { op: 'unset', path: ['p', 'a'] }]);
  });
  it('a new key never goes into the settings, and its reference is named', async () => {
    const { calls, client } = fake();
    await saveProvider(client, { row: row({ provider: 'openai', settingsPath: ['providers', 'openai'], declared: undefined, apiKeyEnv: undefined }), ns: ns(), draft: {}, key: ' sk-new ' });
    expect(calls).toEqual([
      ['settings/mutate', { ns: 'llm-pi-ai', ops: [{ op: 'set', path: ['providers', 'openai', 'apiKeyEnv'], value: 'OPENAI_API_KEY' }], expectedRevision: 7 }],
      ['credentials/set', { ref: 'OPENAI_API_KEY', value: 'sk-new' }]]);
  });
  it('reports a change made elsewhere instead of overwriting it, and stores no key', async () => {
    const { calls, client } = fake({ 'settings/mutate': Object.assign(new Error('stale'), { code: 'settings/conflict' }) });
    await expect(saveProvider(client, { row: row(), ns: ns(), draft: { api: 'x' }, key: 'k' })).rejects.toBeInstanceOf(ProviderConflict);
    expect(calls.map(c => c[0])).toEqual(['settings/mutate']);
  });
  it('deletes the key only when it belongs to that provider', async () => {
    const own = fake(); await deleteProvider(own.client, row());
    expect(own.calls.map(c => c[0])).toEqual(['credentials/unset', 'settings/mutate']);
    const shared = fake(); await deleteProvider(shared.client, row({ apiKeyEnv: 'SHARED_KEY' }));
    expect(shared.calls.map(c => c[0])).toEqual(['settings/mutate']);
  });
  it('checks keys, ids, limits, models and retries like the web UI', () => {
    expect(apiKeyProblem('sk-abc')).toBeUndefined(); expect(apiKeyProblem('OPENAI_API_KEY=sk')).toBeTruthy(); expect(apiKeyProblem('"sk"')).toBeTruthy(); expect(apiKeyProblem('a b')).toBeTruthy();
    expect(routeProblem('my-router', ['x'])).toBeUndefined(); expect(routeProblem('x', ['x'])).toMatch(/already/); expect(routeProblem('My', [])).toBeTruthy();
    expect([parseCapacity('256K'), parseCapacity('2.3M'), parseCapacity(''), parseCapacity('abc')]).toEqual([256000, 2300000, undefined, NaN]);
    expect([formatCapacity(1000000), formatCapacity(131072), formatCapacity(undefined)]).toEqual(['1M', '131072', '']);
    expect(modelsProblem([{ id: 'a' }, { id: 'a ' }], '', true)).toMatch(/Model 2/);
    expect(modelsProblem([{ id: 'a', reasoningEfforts: { off: null } }], '', true)).toMatch(/besides Off/);
    expect(modelsProblem([{ id: 'a', reasoningEfforts: { off: null, low: 'low' } }], 'google-generative-ai', true)).toMatch(/Gemini/);
    expect(retryProblem({ mode: 'normal', backoff: { initialDelayMs: 20000 } })).toMatch(/longer/); expect(retryProblem({ mode: 'always' })).toBeUndefined();
  });
  it('choosing models keeps tuned and hand-added ones', () => {
    const tuned = { id: 'a', name: 'My A' }, hand = { id: 'z' };
    expect(mergeModels([tuned, { id: 'b' }, hand], [{ id: 'a', name: 'A' }, { id: 'b' }, { id: 'c' }], new Set(['a', 'c']))).toEqual([tuned, hand, { id: 'c' }]);
  });
});
