import { useSyncExternalStore } from 'react';
import { isForeground, onForegroundChange } from './foregroundState';

/**
 * A value outside React that components subscribe to piecemeal, so a change re-renders only the parts that
 * show it. `soon` updates (live frames, many a second) are shown at most every `every` ms. Nothing is
 * announced in the background (see foregroundState); subscribers get the latest value once on return.
 */
export function createStore<T>(initial: T, every = 120) {
  let latest = initial, shown = initial; let last = 0; let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const show = () => {
    clearTimeout(timer); timer = undefined;
    if (shown === latest || !isForeground()) return;
    shown = latest; last = Date.now(); listeners.forEach(l => l());
  };
  onForegroundChange(active => { if (active) show(); });
  return {
    get: () => shown,
    set: (value: T, soon = false) => {
      latest = value;
      if (!soon) show(); else if (!timer) { const wait = every - (Date.now() - last); if (wait <= 0) show(); else timer = setTimeout(show, wait); }
    },
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
  };
}
export type Store<T> = ReturnType<typeof createStore<T>>;
export function useStore<T, R = T>(store: Store<T>, select?: (v: T) => R): R {
  const get = () => (select ? select(store.get()) : store.get() as unknown as R);
  return useSyncExternalStore(store.subscribe, get, get);
}
