import { describe, expect, it, vi } from 'vitest';
import { applies, dispatchKey, mergeClaims, registerShortcuts } from './keyboard';
import { moveCursor, navRows } from './listNav';

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));

describe('keyboard shortcuts', () => {
  it('takes a key only in the situation it was registered for', () => {
    expect(['typing', 'empty', 'idle'].map(s => applies('always', s as never))).toEqual([true, true, true]);
    expect(['typing', 'empty', 'idle'].map(s => applies('empty', s as never))).toEqual([false, true, true]);
    expect(['typing', 'empty', 'idle'].map(s => applies('idle', s as never))).toEqual([false, false, true]);
    expect(mergeClaims([{ up: 'empty' }, { up: 'idle', escape: 'always' }])).toEqual({ up: 'empty', escape: 'always' });
  });
  it('asks the newest handler first, passes on false, and ignores repeats of one-shot keys', () => {
    const a = vi.fn(), b = vi.fn(() => false as const);
    const offA = registerShortcuts({ enter: 'always' }, () => ({ enter: { when: 'always', run: a } }));
    const offB = registerShortcuts({ enter: 'always' }, () => ({ enter: { when: 'always', run: b } }));
    dispatchKey({ combo: 'enter', state: 'idle', repeat: false }); expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 1]);
    dispatchKey({ combo: 'enter', state: 'idle', repeat: true }); expect(a).toHaveBeenCalledTimes(1);
    offA(); offB(); dispatchKey({ combo: 'enter', state: 'idle', repeat: false }); expect(a).toHaveBeenCalledTimes(1);
  });
});
describe('sessions list selector', () => {
  const node = (id: string, children: any[] = []) => ({ session: { sessionId: id }, children }) as any;
  const sections = [{ id: 'A', data: [{ sessionId: '1' }, { sessionId: '2' }], more: 3 }, { id: 'B', data: [], more: 0 }];
  const tree = (id: string) => (id === '1' ? [node('1a', [node('1b')])] : []);
  it('lists rows in screen order, with subagents only when expanded', () => {
    expect(navRows(sections, id => id === 'A', tree, {}).map(r => r.key)).toEqual(['w:A', 's:1', 's:2', 'm:A', 'w:B']);
    expect(navRows(sections, id => id === 'A', tree, { 1: true, '1a': true }).map(r => [r.key, r.parent])).toEqual([['w:A', undefined], ['s:1', 'w:A'], ['s:1a', 's:1'], ['s:1b', 's:1a'], ['s:2', 'w:A'], ['m:A', 'w:A'], ['w:B', undefined]]);
  });
  it('starts on the open session, stops at the ends, and recovers when its row is gone', () => {
    const rows = navRows(sections, () => true, tree, {});
    expect(moveCursor(rows, null, 1, 's:2')).toBe('s:2'); expect(moveCursor(rows, 's:2', 1)).toBe('m:A');
    expect(moveCursor(rows, 'w:A', -1)).toBe('w:A'); expect(moveCursor(rows, 'w:B', 1)).toBe('w:B'); expect(moveCursor(rows, 's:gone', 1)).toBe('w:A');
  });
});
