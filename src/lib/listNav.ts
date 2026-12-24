import { useSyncExternalStore } from 'react';
import type { SubagentNode } from './subagents';

/** One stop of the keyboard selector in the sessions list, in screen order. */
export type NavRow = { key: string; kind: 'workspace' | 'session' | 'subagent' | 'more'; id: string; parent?: string; expandable?: boolean; open?: boolean };

export function navRows(sections: readonly { id: string; data: readonly { sessionId: string }[]; more: number }[], isOpen: (ws: string) => boolean, tree: (sessionId: string) => SubagentNode[], subOpen: Record<string, boolean>): NavRow[] {
  const out: NavRow[] = [];
  const branch = (nodes: SubagentNode[], parent: string) => { for (const n of nodes) {
    const id = n.session.sessionId; const open = !!subOpen[id] && n.children.length > 0;
    out.push({ key: `s:${id}`, kind: 'subagent', id, parent, expandable: n.children.length > 0, open });
    if (open) branch(n.children, `s:${id}`);
  } };
  for (const s of sections) {
    const key = `w:${s.id}`; out.push({ key, kind: 'workspace', id: s.id, expandable: true, open: isOpen(s.id) });
    for (const { sessionId: id } of s.data) {
      const nodes = tree(id); const open = !!subOpen[id] && nodes.length > 0;
      out.push({ key: `s:${id}`, kind: 'session', id, parent: key, expandable: nodes.length > 0, open });
      if (open) branch(nodes, `s:${id}`);
    }
    if (s.more) out.push({ key: `m:${s.id}`, kind: 'more', id: s.id, parent: key });
  }
  return out;
}
/** Next stop. With no selector yet, starts on `start` (the open session), else on the first row. */
export function moveCursor(rows: readonly NavRow[], cursor: string | null, by: 1 | -1, start?: string): string | null {
  if (!rows.length) return null;
  const at = rows.findIndex(r => r.key === cursor);
  if (at < 0) return rows.find(r => r.key === start)?.key ?? rows[0].key;
  return rows[Math.min(rows.length - 1, Math.max(0, at + by))].key;
}

/** Tablet split view: which side the arrow keys control. */
export type Zone = 'chat' | 'list';
let zone: Zone = 'chat'; const listeners = new Set<() => void>();
export const getZone = () => zone;
export function setZone(z: Zone) { if (z !== zone) { zone = z; listeners.forEach(l => l()); } }
export const useZone = () => useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l); }; }, getZone, getZone);
