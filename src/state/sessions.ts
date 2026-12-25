import type { Session } from '../lib/protocol';
import { createStore, useStore } from '../lib/store';

/**
 * Every session of the connected Harness. Written only by AppProvider.
 * - useSession(id): one session with all its live values (the open chat);
 * - useSessionList(): all sessions, for lists. Changes only when something a list shows changes, so an
 *   agent's token counts, outline or todos don't re-render it.
 */
export const sessionStore = createStore<Session[]>([]);
export const getSessions = sessionStore.get;
export const useSession = (id: string | undefined) => useStore(sessionStore, all => (id ? all.find(s => s.sessionId === id) : undefined));

const LIST_FIELDS = ['sessionId', 'updatedAt', 'running', 'blank', 'cwd', 'parentSessionId', 'origin', 'agentAvailable'] as const;
const LIST_VALUES = ['title', 'subagent', 'subagentCatalog'];
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
export function sameInList(a: Session, b: Session) {
  return a === b || (LIST_FIELDS.every(k => a[k] === b[k]) && LIST_VALUES.every(k => same(a.projections?.values[k], b.projections?.values[k])));
}
/** `next`, keeping previous objects (and the previous array) wherever a list would look the same. */
export function stableList(prev: Session[], next: Session[]): Session[] {
  const old = new Map(prev.map(s => [s.sessionId, s] as const));
  const out = next.map(s => { const o = old.get(s.sessionId); return o && sameInList(o, s) ? o : s; });
  return out.length === prev.length && out.every((s, i) => s === prev[i]) ? prev : out;
}
let source: Session[] | null = null; let list: Session[] = [];
const current = (all: Session[]) => { if (all !== source) { list = stableList(list, all); source = all; } return list; };
export const useSessionList = () => useStore(sessionStore, current);
