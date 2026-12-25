import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../lib/protocol';
import { mergeRefreshed, withValues } from '../lib/projections';
import { stableList } from './sessions';
import { createStore } from '../lib/store';
vi.mock('react-native', () => ({ AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } }));

const s = (id: string, values: Record<string, unknown> = {}, over: Partial<Session> = {}): Session => ({ sessionId: id, updatedAt: 1, running: false, blank: false, projections: { values: { title: id, ...values } }, ...over });
describe('session list', () => {
  it('stays the same object while only chat details change, and updates for what a list shows', () => {
    const a = [s('1'), s('2')]; const usage = [withValues(a[0], { tokenUsage: { n: 5 } }), a[1]];
    expect(stableList(a, usage)).toBe(a);
    const run = stableList(a, [a[0], { ...a[1], running: true }]); expect(run).not.toBe(a); expect(run[0]).toBe(a[0]);
    expect(stableList(a, [withValues(a[0], { title: 'new' }), a[1]])).not.toBe(a); expect(stableList(a, [a[1], a[0]])).not.toBe(a); expect(stableList(a, [a[0]])).toHaveLength(1);
  });
  it('a refresh with nothing new keeps the held sessions', () => {
    const held = [withValues(s('1'), { inbox: { a: 1 } })];
    expect(mergeRefreshed(held, [s('1')])[0]).toBe(held[0]); expect(mergeRefreshed(held, [s('1', {}, { updatedAt: 2 })])[0].updatedAt).toBe(2);
  });
});
describe('store', () => {
  it('shows bursts at most once per interval, ending on the latest value', () => {
    vi.useFakeTimers(); const st = createStore(0, 100); const seen: number[] = []; st.subscribe(() => seen.push(st.get()));
    for (let i = 1; i <= 50; i++) { st.set(i, true); vi.advanceTimersByTime(10); }
    vi.advanceTimersByTime(200); expect(seen.length).toBeLessThan(8); expect(seen.at(-1)).toBe(50); st.set(99); expect(seen.at(-1)).toBe(99); vi.useRealTimers();
  });
});
