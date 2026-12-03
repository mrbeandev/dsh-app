import { describe, expect, it, vi } from 'vitest';
vi.mock('react-native', () => ({ AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } }));
const { createForegroundGate, _setForeground } = await import('./foregroundState');

describe('state updates while the app is in the background', () => {
  it('applies immediately in the foreground', () => {
    _setForeground(true); const applied: number[] = [];
    const g = createForegroundGate(0, v => applied.push(v));
    g.set(1); g.set(p => p + 1);
    expect(applied).toEqual([1, 2]);
  });
  it('holds every update in the background and applies only the latest, once, on return', () => {
    _setForeground(true); const applied: string[][] = [];
    const g = createForegroundGate<string[]>([], v => applied.push(v));
    _setForeground(false);
    for (let i = 0; i < 500; i++) g.set(p => [...p, `msg${i}`]); // e.g. a long stream of live frames
    expect(applied).toEqual([]);
    _setForeground(true); g.resume(); g.resume();
    expect(applied).toHaveLength(1);
    expect(applied[0]).toHaveLength(500);
    expect(applied[0][499]).toBe('msg499');
  });
});
