import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

/**
 * State that stops re-rendering while the app is in the background.
 *
 * With "Stay connected in background" the JS keeps running and live frames keep arriving, but Android
 * pauses drawing: every re-render's UI changes queue up and are all applied on the main thread when the
 * app returns. Minutes of streaming meant a long freeze or an ANR on resume. Here, updates made in the
 * background only change a shadow value; on return the screen renders once with the latest value.
 */
let foreground = AppState.currentState === 'active' || AppState.currentState == null;
const listeners = new Set<(active: boolean) => void>();
AppState.addEventListener?.('change', (s: AppStateStatus) => {
  const next = s === 'active';
  if (next === foreground) return;
  foreground = next;
  for (const fn of listeners) { try { fn(next); } catch { /* a listener error must not break the others */ } }
});

export const isForeground = () => foreground;
export function onForegroundChange(fn: (active: boolean) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; }

/**
 * The gate behind useForegroundState, as plain logic: `set` applies now in the foreground and only records
 * the value in the background; `resume` returns the value to apply on return (once), or undefined.
 */
export function createForegroundGate<T>(initial: T, apply: (v: T) => void) {
  let shadow = initial; let dirty = false;
  return {
    set(next: SetStateAction<T>) {
      shadow = typeof next === 'function' ? (next as (p: T) => T)(shadow) : next;
      if (foreground) { dirty = false; apply(shadow); } else dirty = true;
    },
    resume() { if (dirty) { dirty = false; apply(shadow); } },
  };
}

export function useForegroundState<T>(initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState(initial);
  // One gate per component, created once (lazy state initialiser), so it's stable and safe to read in render.
  const [gate] = useState(() => createForegroundGate<T>(typeof initial === 'function' ? (initial as () => T)() : initial, setValue));
  useEffect(() => onForegroundChange(active => { if (active) gate.resume(); }), [gate]);
  return [value, gate.set];
}

/** Test hook: simulate the app moving to the background / foreground. */
export function _setForeground(active: boolean) {
  if (active === foreground) return;
  foreground = active;
  for (const fn of listeners) fn(active);
}
