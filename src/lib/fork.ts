import type { HarnessClient } from './harness';

/**
 * Fork a session like the web UI: `session/fork` copies the conversation up to a finished turn into a new
 * session in the same workspace; the original is untouched. Without `atSeq` the Harness takes everything up
 * to the latest finished turn; with it, everything up to and including that event (a turn's `turn/end`).
 */
export async function forkSession(client: HarnessClient, opts: { sessionId: string; atSeq?: number; title?: string; taken?: readonly string[] }): Promise<string> {
  const fork = await client.request<{ sessionId: string }>('session/fork', { sessionId: opts.sessionId, ...(opts.atSeq === undefined ? {} : { atSeq: opts.atSeq }) });
  // The fork exists now: open it without waiting for the rename, whose failure must not look like a failed fork.
  if (opts.title) void client.request('session/rename', { sessionId: fork.sessionId, title: forkTitle(opts.title, opts.taken ?? []) }).catch(() => {});
  return fork.sessionId;
}

/** "Fix login" → "Fix login (1)" → "Fix login (2)", skipping titles already in use. */
export function forkTitle(title: string, taken: readonly string[]) {
  const used = new Set(taken);
  const next = (t: string) => { const m = /^(.*?)\((\d+)\)$/u.exec(t); return m ? `${m[1]}(${Number(m[2]) + 1})` : `${t} (1)`; };
  let candidate = next(title);
  while (used.has(candidate)) candidate = next(candidate);
  return candidate;
}

/** The `turn/end` that closes the turn containing `seq`; undefined while that turn is still running. */
export function turnEndFor(records: readonly { seq: number; type: string }[], seq: number): number | undefined {
  let found: number | undefined;
  for (const r of records) if (r.type === 'turn/end' && r.seq >= seq && (found === undefined || r.seq < found)) found = r.seq;
  return found;
}

export function forkErrorMessage(e: unknown) {
  if ((e as { code?: string })?.code === 'session/fork-unavailable') return 'There’s no finished reply to fork from yet. Wait for the agent to finish, then try again.';
  return e instanceof Error ? e.message : 'Couldn’t fork the session. Try again.';
}
