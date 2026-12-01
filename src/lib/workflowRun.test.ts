import { describe, expect, it } from 'vitest';
import { buildTranscript, type WireEvent } from './protocol';

// The event sequence from a real Harness session (seq 68–80), plus an end.
const ev = (seq: number, type: string, data: Record<string, unknown>): WireEvent => ({ seq, type, time: 0, data });
const R = 'run-1';
const events: WireEvent[] = [
  ev(68, 'tool/call', { callId: 'c1', name: 'workflow', arguments: JSON.stringify({ meta: { name: 'saidit-bug-audit', description: 'Parallel bug audit' }, args: {}, script: 'x' }) }),
  ev(69, 'tool-workflow/run-start', { runId: R, name: 'saidit-bug-audit' }),
  ev(74, 'tool-workflow/agent-start', { runId: R, seq: 1, label: 'backend', phase: 'Audit', childId: 'k1' }),
  ev(75, 'tool-workflow/agent-start', { runId: R, seq: 3, label: 'android-core', phase: 'Audit', childId: 'k3' }),
  ev(76, 'tool-workflow/agent-start', { runId: R, seq: 2, label: 'frontend', phase: 'Audit', childId: 'k2' }),
  ev(77, 'tool-workflow/agent-start', { runId: R, seq: 4, label: 'android-ui', phase: 'Audit', childId: 'k4' }),
  ev(78, 'tool-workflow/agent-end', { runId: R, seq: 2, outcome: 'failed' }),
  ev(79, 'tool-workflow/agent-end', { runId: R, seq: 1, outcome: 'completed' }),
  ev(80, 'tool-workflow/agent-end', { runId: R, seq: 3, outcome: 'completed' }),
];
const toolRow = (rows: ReturnType<typeof buildTranscript>) => rows.find(r => r.kind === 'tool') as Extract<ReturnType<typeof buildTranscript>[number], { kind: 'tool' }>;

describe('workflow runs in the transcript', () => {
  it('attaches agents and their states to the workflow tool row, with no stray rows', () => {
    const rows = buildTranscript(events);
    expect(rows).toHaveLength(1);
    const run = toolRow(rows).workflow!;
    expect(run.name).toBe('saidit-bug-audit');
    expect(run.members.map(m => `${m.label}:${m.state}`)).toEqual(['backend:completed', 'android-core:completed', 'frontend:failed', 'android-ui:running']);
    expect(run.stop).toBeUndefined();
  });
  it('run-end closes the run and settles agents still marked running', () => {
    const run = toolRow(buildTranscript([...events, ev(90, 'tool-workflow/run-end', { runId: R, stopReason: 'cancelled' })])).workflow!;
    expect(run.stop).toBe('cancelled');
    expect(run.members.find(m => m.label === 'android-ui')!.state).toBe('cancelled');
  });
  it('ignores lifecycle events without a matching run', () => {
    const rows = buildTranscript([ev(5, 'tool-workflow/agent-end', { runId: 'nope', seq: 1, outcome: 'completed' })]);
    expect(rows).toHaveLength(0);
  });
});
