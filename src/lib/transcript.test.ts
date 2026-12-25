import { describe, expect, it } from 'vitest';
import { buildTranscript, foldTurns, type WireEvent } from './protocol';
import { createTranscript, splitMarkdown } from './transcript';

const ev = (seq: number, type: string, data: Record<string, unknown> = {}): WireEvent => ({ seq, type, time: seq * 1000, data });
const full = (e: WireEvent[]) => foldTurns(e, buildTranscript(e));
const say = (seq: number, text: string) => ev(seq, 'assistant/message', { message: { content: [{ type: 'text', text }] } });
const log = [
  ev(1, 'turn/start'), ev(2, 'user/message', { content: [{ type: 'text', text: 'hi' }] }), say(3, 'working'),
  ev(4, 'tool/call', { callId: 'a', name: 'bash', arguments: '{}' }), ev(5, 'approval/asked', { id: 'p', callId: 'a' }), ev(6, 'approval/decided', { id: 'p', outcome: 'allow' }),
  ev(7, 'tool/result', { message: { toolCallId: 'a', content: [{ type: 'text', text: 'ok' }] } }), say(8, 'done'), ev(9, 'turn/end', { reason: { kind: 'completed' } }),
  ev(10, 'turn/start'), ev(11, 'user/message', { content: [{ type: 'text', text: 'again' }] }), ev(12, 'tool/call', { callId: 'w', name: 'workflow', arguments: '{}' }),
  ev(13, 'tool-workflow/run-start', { runId: 'r', name: 'n' }), ev(14, 'tool-workflow/agent-start', { runId: 'r', seq: 1, childId: 'c' }), ev(15, 'tool-workflow/agent-end', { runId: 'r', seq: 1, outcome: 'completed' }),
  ev(16, 'compaction/start', { compactionId: 'k' }), ev(17, 'compaction/end', { compactionId: 'k' }), say(18, 'bye'), ev(19, 'turn/end', { reason: { kind: 'completed' } }),
];
describe('incremental transcript', () => {
  it('matches a full rebuild after every single event, and never edits rows already shown', () => {
    const t = createTranscript(); const shown: [unknown, string][] = [];
    for (let i = 1; i <= log.length; i++) { const rows = t(log.slice(0, i)); expect(rows).toEqual(full(log.slice(0, i))); shown.push([rows, JSON.stringify(rows)]); }
    for (const [rows, was] of shown) expect(JSON.stringify(rows)).toBe(was);
  });
  it('matches when older history is loaded in front, or the chat is reset', () => {
    const t = createTranscript(); t(log.slice(9));
    expect(t(log)).toEqual(full(log)); expect(t([])).toEqual([]); expect(t(log.slice(0, 4))).toEqual(full(log.slice(0, 4)));
  });
  it('keeps the same row objects for turns that did not change', () => {
    const t = createTranscript(); const a = t(log.slice(0, 11)); const b = t(log.slice(0, 15));
    expect(a.slice(0, 4).every((r, i) => r === b[i])).toBe(true); expect(t(log.slice(0, 15))).toBe(b);
  });
});
describe('streaming Markdown pieces', () => {
  const pieces = (s: string) => { const p = splitMarkdown(s); expect(p.join('')).toBe(s); return p.length; };
  it('splits finished paragraphs but not fences, lists, quotes or indented text', () => {
    expect(pieces('one\n\ntwo\n\nthree')).toBe(3); expect(pieces('one\ntwo')).toBe(1); expect(pieces('')).toBe(0);
    expect(pieces('a\n\n```js\nx\n\ny\n```\n\nb')).toBe(3); expect(pieces('a\n\n```\nopen\n\nstill open')).toBe(2);
    expect(pieces('1. a\n\n2. b\n\n   ```\n   x\n   ```\n\n   more')).toBe(1); expect(pieces('- a\n\n- b\n\ntext')).toBe(2);
  });
});
