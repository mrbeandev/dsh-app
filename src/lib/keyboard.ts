import { useEffect, useRef, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import { DshKeys, type KeyPress, type KeyState, type When } from '../../modules/dsh-keys';

/**
 * Physical-keyboard shortcuts. Screens register combinations with `useShortcuts`; only those are taken from
 * the text field or system, and only in the stated situation (see modules/dsh-keys). When several handlers
 * want a key, the newest is asked first; returning false passes it on.
 */
export type Shortcut = { when: When; run: (e: { state: KeyState; repeat: boolean }) => void | false };
export type ShortcutMap = Record<string, Shortcut>;
type Entry = { keys: Record<string, When>; get: () => ShortcutMap };

const entries: Entry[] = [];
const ORDER: When[] = ['idle', 'empty', 'always'];
/** Held-down keys repeat only where that helps. */
const REPEATS = new Set(['up', 'down', 'pageup', 'pagedown', 'alt+up', 'alt+down']);

export function applies(when: When | undefined, state: KeyState) {
  return when === 'always' || (when === 'empty' && state !== 'typing') || (when === 'idle' && state === 'idle');
}
/** Per combination, the widest situation any handler asked for. */
export function mergeClaims(list: readonly Record<string, When>[]) {
  const out: Record<string, When> = {};
  for (const keys of list) for (const [k, w] of Object.entries(keys)) if (!out[k] || ORDER.indexOf(w) > ORDER.indexOf(out[k])) out[k] = w;
  return out;
}
export function dispatchKey({ combo, state, repeat }: KeyPress) {
  if (repeat && !REPEATS.has(combo)) return;
  for (const e of [...entries].reverse()) {
    const s = e.get()[combo];
    if (s && applies(s.when, state) && s.run({ state, repeat }) !== false) return;
  }
}
export function registerShortcuts(keys: Record<string, When>, get: () => ShortcutMap) {
  const entry = { keys, get }; entries.push(entry); push();
  return () => { entries.splice(entries.indexOf(entry), 1); push(); };
}
let claims: Record<string, When> = {};
function push() { claims = mergeClaims(entries.map(e => e.keys)); DshKeys?.setKeys(claims); }

let connected = false;
const listeners = new Set<() => void>();
const setConnected = (v: boolean) => { if (v !== connected) { connected = v; listeners.forEach(l => l()); } };
if (DshKeys) {
  try { connected = DshKeys.isConnected(); } catch { /* reported by the event instead */ }
  DshKeys.addListener('key', dispatchKey);
  DshKeys.addListener('keyboard', e => setConnected(e.connected));
} else if (Platform.OS === 'web' && typeof document !== 'undefined') {
  connected = true;
  document.addEventListener('keydown', e => {
    if (e.metaKey || document.querySelector('[aria-modal="true"]')) return;
    const el = document.activeElement as HTMLInputElement | null; const field = el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA';
    const key = e.key.replace(/^Arrow/, '').toLowerCase();
    const combo = key === '?' ? '?' : `${e.ctrlKey ? 'ctrl+' : ''}${e.altKey ? 'alt+' : ''}${e.shiftKey ? 'shift+' : ''}${key}`;
    const state = !field ? 'idle' : el!.value ? 'typing' : 'empty';
    if (!applies(claims[combo], state)) return;
    e.preventDefault(); e.stopPropagation(); dispatchKey({ combo, state, repeat: e.repeat });
  }, true);
}
/** Whether a physical keyboard is connected. */
export function useKeyboardConnected() {
  return useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l); }; }, () => connected, () => false);
}
/** Active while mounted and `active`. Handlers always see the latest render. */
export function useShortcuts(map: ShortcutMap, active = true) {
  const latest = useRef(map);
  useEffect(() => { latest.current = map; });
  const signature = active ? Object.entries(map).map(([k, v]) => `${k} ${v.when}`).join('\n') : '';
  useEffect(() => {
    if (!signature) return;
    return registerShortcuts(Object.fromEntries(signature.split('\n').map(l => l.split(' '))) as Record<string, When>, () => latest.current);
  }, [signature]);
}

/** Everything the app offers, for the Shift+? sheet. */
export const SHORTCUT_HELP: { title: string; items: [string[], string][] }[] = [
  { title: 'Prompt', items: [
    [['Ctrl', 'Enter'], 'Send'], [['Ctrl', 'Shift', 'Enter'], 'While the agent works: steer instead of queue, or the reverse'],
    [['Enter'], 'New line. From the chat: start typing'], [['Esc'], 'Leave the prompt'] ] },
  { title: 'Chat', items: [
    [['↑', '↓'], 'Scroll'], [['PgUp', 'PgDn'], 'Scroll a page'], [['Home', 'End'], 'Oldest loaded / latest message'], [['←'], 'Go to the sessions list'] ] },
  { title: 'Sessions list', items: [
    [['↑', '↓'], 'Move the selector'], [['Enter'], 'Open the session, or expand / collapse'], [['→'], 'Expand or collapse; on a session, back to the chat'],
    [['←'], 'Collapse, or jump to the workspace'], [['Esc'], 'Back to the chat'] ] },
  { title: 'Anywhere in sessions and chat', items: [
    [['Alt', '↑ ↓'], 'Previous / next session (tablet view)'], [['Ctrl', 'K'], 'Search sessions'], [['Ctrl', 'N'], 'New session'] ] },
  { title: 'Help', items: [[['Shift', '?'], 'This list (when not typing)'], [['Ctrl', '/'], 'This list, also while typing']] },
];
