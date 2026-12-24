import { describe, expect, it, vi } from 'vitest';
import { forkErrorMessage, forkSession, forkTitle, turnEndFor } from './fork';
import type { HarnessClient } from './harness';

describe('forking a session', () => {
  it('numbers titles like the web UI and skips ones in use', () => {
    expect(forkTitle('Fix login', [])).toBe('Fix login (1)');
    expect(forkTitle('Fix login (1)', [])).toBe('Fix login (2)');
    expect(forkTitle('Fix login', ['Fix login (1)', 'Fix login (2)'])).toBe('Fix login (3)');
  });
  it('forks a reply at the end of its own turn, and not while that turn runs', () => {
    const records = [{ seq: 5, type: 'assistant/message' }, { seq: 8, type: 'turn/end' }, { seq: 12, type: 'assistant/message' }, { seq: 15, type: 'turn/end' }, { seq: 20, type: 'assistant/message' }];
    expect(turnEndFor(records, 5)).toBe(8);
    expect(turnEndFor(records, 12)).toBe(15);
    expect(turnEndFor(records, 20)).toBeUndefined();
  });
  it('returns the new session even when renaming it fails', async () => {
    const request = vi.fn(async (m: string) => { if (m === 'session/rename') throw new Error('nope'); return { sessionId: 'new' }; });
    expect(await forkSession({ request } as unknown as HarnessClient, { sessionId: 's', atSeq: 8, title: 'T' })).toBe('new');
    expect(request.mock.calls).toEqual([['session/fork', { sessionId: 's', atSeq: 8 }], ['session/rename', { sessionId: 'new', title: 'T (1)' }]]);
  });
  it('explains a session with no finished turn', () => {
    expect(forkErrorMessage(Object.assign(new Error('x'), { code: 'session/fork-unavailable' }))).toMatch(/no finished reply/);
  });
});
