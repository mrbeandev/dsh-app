import { useForegroundState } from '../lib/foregroundState';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { sessionStore } from './sessions';
import { AppState as RNAppState, Platform, useColorScheme } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import * as Network from 'expo-network';
import { deviceIsOffline } from '../lib/connectivity';
import { enforceCacheLimit } from '../lib/cacheLimit';
import { errorMessage, HarnessClient, isTransportError } from '../lib/harness';
import { drainOutbox, singleFlight, type OutboxItem } from '../lib/outbox';


import { Connection, Frame, Session } from '../lib/protocol';
import { applyBaseline, mergeRefreshed, projectionChanges, withValues } from '../lib/projections';
import { cacheEpoch, readCatalog, writeCatalog, clearWorkspaceHistory } from '../lib/cache';
import { light, dark, type SolidGlassColors } from '../lib/solidGlass';

/** Per-client single-flight outbox drains, outside React state. */
type Drain = { run: () => Promise<void>; flush: (o?: { wait?: boolean }) => Promise<void> };
const outboxDrains = new WeakMap<HarnessClient, Drain>();
function outboxDrain(c: HarnessClient, run: () => Promise<void>, opts: { wait?: boolean }): Promise<void> {
  let d = outboxDrains.get(c);
  if (!d) {
    const entry: Drain = { run, flush: async () => {} };
    entry.flush = singleFlight(() => entry.run());
    outboxDrains.set(c, entry); d = entry;
  }
  d.run = run;
  return d.flush(opts);
}
type ThemeMode = 'system' | 'light' | 'dark';
export type Colors = SolidGlassColors;
const noWorkspaceList = new Set<string>();
type AppState = { flushOutbox: (opts?: { wait?: boolean }) => Promise<void>; client: HarnessClient | null; status: string; deviceOffline: boolean; savedUrl: string; loading: boolean; onSessionStatus: (fn: (id: string, running: boolean) => void) => () => void; lastSync: () => number; resync: () => Promise<void>; applyProjections: (sessionId: string, values: Record<string, unknown>) => void; theme: ThemeMode; colors: Colors; connect: (c: Connection) => Promise<void>; disconnect: () => Promise<void>; refresh: () => Promise<void>; refreshWorkspace: (ids: string[]) => Promise<void>; setTheme: (t: ThemeMode) => void; dismiss: (id: string) => void };
const Context = createContext<AppState | null>(null);
/** Kept apart from AppState: these change while agents work, and nearly every component reads AppState for its colours. */
type Catalog = { workspaces: Frame[]; archived: string[]; pinned: string[]; pending: Frame[] };
const CatalogContext = createContext<Catalog>({ workspaces: [], archived: [], pinned: [], pending: [] });
const credentials = { read: async () => Platform.OS === 'web' ? null : SecureStore.getItemAsync('dsh.connection'), save: async (c: Connection) => { if (Platform.OS !== 'web') await SecureStore.setItemAsync('dsh.connection', JSON.stringify(c)); }, clear: async () => { if (Platform.OS !== 'web') await SecureStore.deleteItemAsync('dsh.connection'); } };
export function AppProvider({ children }: { children: React.ReactNode }) {
  const [deviceOffline, setDeviceOffline] = useState(false);
  const offlineRef = useRef(false);
  const [client, setClient] = useState<HarnessClient | null>(null); const current = useRef<HarnessClient | null>(null);
  // Live running/idle transitions straight from the Harness event, before any list refresh can hide them.
  const statusListeners = useRef(new Set<(id: string, running: boolean) => void>());
  const onSessionStatus = useCallback((fn: (id: string, running: boolean) => void) => { statusListeners.current.add(fn); return () => { statusListeners.current.delete(fn); }; }, []);
  // Last time anything arrived from the Harness (live frame or RPC). A ref, read by the header's ticker,
  // so busy streams don't re-render the whole app.
  const lastSyncAt = useRef(0);
  const lastSync = useCallback(() => lastSyncAt.current, []);
  const setSessions = sessionStore.set; const [workspaces, setWorkspaces] = useForegroundState<Frame[]>([]);
  const [archived, setArchived] = useState<string[]>([]); const [pinned, setPinned] = useState<string[]>([]);
  const [status, setStatus] = useState('disconnected'); const [savedUrl, setSavedUrl] = useState(''); const [loading, setLoading] = useState(true);
  const [pending, setPending] = useForegroundState<Frame[]>([]); const [theme, setTheme] = useState<ThemeMode>('system'); const system = useColorScheme();
  const catalog = useRef<{ sessions: Session[]; workspaces: Frame[] }>({ sessions: [], workspaces: [] });
  const refreshFlight = useRef<Promise<void> | null>(null);
  // Live projection frames arrive many times a second while an agent works; serialising the whole
  // catalog to SQLite on each one blocked the JS thread. Write at most every 10 s, and on leaving the app.
  const persistTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const persistNow = useCallback(() => {
    if (!persistTimer.current) return;
    clearTimeout(persistTimer.current); persistTimer.current = undefined;
    const c = current.current; if (c) void writeCatalog({ url: c.connection.url, ...catalog.current, savedAt: Date.now() }).catch(() => {});
  }, []);
  // A crash loses at most ten seconds of cached list details, which the next connection reloads anyway.
  useEffect(() => { const sub = RNAppState.addEventListener('change', st => { if (st !== 'active') persistNow(); }); return () => sub.remove(); }, [persistNow]);
  const persist = useCallback(() => {
    if (persistTimer.current) return;
    persistTimer.current = setTimeout(persistNow, 10_000);
  }, [persistNow]);
  const refresh = useCallback(async () => {
    const c = current.current; if (!c || offlineRef.current) return;
    if (refreshFlight.current) return refreshFlight.current;
    const epoch = cacheEpoch(c.connection.url);
    const task = (async () => {
      const first = c.initialList; c.initialList = null;
      // workspace/list was removed in Harness 0.2.1 (workspaces arrive on the workspace/follow stream);
      // stop asking once it reports missing, so every refresh doesn't waste a round trip.
      const listWorkspaces = noWorkspaceList.has(c.connection.url) ? Promise.resolve(null)
        : c.call('workspace/list', {}).catch(e => { if (/no active Remote method|not found|unknown/i.test(String((e as Error)?.message ?? e))) noWorkspaceList.add(c.connection.url); return null; });
      const [result, workspace] = await Promise.all([first ?? c.call('session/list', { _request: {} }), listWorkspaces]);
      if (current.current !== c) return;
      // Keep live projection values (inbox, todos, goal, …) that arrived over session/control: list
      // items only carry partial hints, so a plain replace would drop the queue and other live state.
      const items = mergeRefreshed(catalog.current.sessions, result.items ?? []);
      catalog.current = { sessions: items, workspaces: workspace?.items ?? catalog.current.workspaces };
      setSessions(catalog.current.sessions); setWorkspaces(catalog.current.workspaces);
      await writeCatalog({ url: c.connection.url, ...catalog.current, savedAt: Date.now() }, epoch);
    })();
    refreshFlight.current = task; try { await task; } finally { if (refreshFlight.current === task) refreshFlight.current = null; }
  }, [setSessions, setWorkspaces]);
  // Offline outbox: messages typed while disconnected are delivered here, in order, once connected.
  // One drain at a time per Harness connection (see outboxDrains): a live send that must follow waiting
  // messages waits for the running drain instead of starting a second one.
  const flushOutbox = useCallback(async (opts: { wait?: boolean } = {}) => {
    const c = current.current; if (!c || offlineRef.current) return;
    await outboxDrain(c, async () => {
      const deliver = (item: OutboxItem) => c.request('session/prompt', { requestId: item.id, sessionId: item.sessionId, mode: item.mode, content: item.parts, clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }).then(() => {});
      const { sent } = await drainOutbox(c.connection.url, deliver, isTransportError, errorMessage);
      if (sent) void refresh().catch(() => {});
    }, opts);
  }, [refresh]);
  const connect = useCallback(async (connection: Connection) => {
    const next = new HarnessClient(connection); await next.authenticate(); await credentials.save(next.connection);
    current.current?.disconnect(); current.current = next; refreshFlight.current = null;
    setPending([]); setClient(next); setSavedUrl(next.connection.url); setStatus('connecting');
    const cached = await readCatalog(next.connection.url).catch(() => null);
    if (cached) { catalog.current = { sessions: cached.sessions.map(s => ({ ...s, running: false })), workspaces: cached.workspaces }; setSessions(catalog.current.sessions); setWorkspaces(cached.workspaces); }
    next.onActivity = () => { if (current.current === next) lastSyncAt.current = Date.now(); };
    next.onStatus = value => { if (current.current !== next) return; setStatus(value); if (value !== 'connected') { catalog.current.sessions = catalog.current.sessions.map(s => ({ ...s, running: false })); setSessions(catalog.current.sessions); } };
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRefresh = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => { if (current.current === next) void refresh().catch(() => {}); }, 250); };
    next.follow('$events', {}, frame => {
      if (frame.type === 'ready') {
        next.clientId = frame.clientId; setStatus('connected'); scheduleRefresh(); void flushOutbox();
        // Open requests are replayed on the new connection with the same eventId and a new clientId.
        // Keep their cards (and the user's choices) meanwhile; prune only those not replayed within 5 s.
        const readyAt = Date.now(); setTimeout(() => { if (current.current === next) setPending(p => p.filter(x => x.clientId === next.clientId || (x as any).seenAt >= readyAt)); }, 5000);
      }
      if (frame.type === 'waterfall') setPending(p => { const i = p.findIndex(x => x.eventId === frame.eventId); const fresh = { ...frame, clientId: next.clientId, seenAt: Date.now() }; if (i < 0) return [...p, fresh]; const copy = [...p]; copy[i] = fresh; return copy; });
      if (frame.type === 'cancel') setPending(p => p.filter(x => x.eventId !== frame.eventId));
      if (frame.type === 'emit' && frame.event === 'api-session/status') {
        const [id, running] = frame.args; for (const fn of statusListeners.current) { try { fn(String(id), !!running); } catch { /* listener errors never break the stream */ } }
        catalog.current.sessions = catalog.current.sessions.map(s => s.sessionId === id ? { ...s, running: !!running } : s); setSessions(catalog.current.sessions); scheduleRefresh();
      } else if (frame.type === 'emit' && /session|workspace/.test(frame.event)) scheduleRefresh();
    });
    next.follow('session/control', {}, frame => {
      // Baseline: { projections: { [sessionId]: { asOfSeq, values } } } — merge the inner `values`.
      // (Spreading the whole entry put every key under values.values, so the queue never showed.)
      if (frame.type === 'baseline') { catalog.current.sessions = applyBaseline(catalog.current.sessions, frame.value); setSessions(catalog.current.sessions); persist(); }
      if (frame.type === 'projection') { const changed = projectionChanges(frame as never); catalog.current.sessions = catalog.current.sessions.map(s => s.sessionId === frame.sessionId ? withValues(s, changed) : s); setSessions(catalog.current.sessions, true); persist(); }
    });
    next.follow('workspace/follow', {}, frame => {
      // Official workspace/follow frames: baseline { items, archivedSessionIds, pinnedSessionIds } then increments.
      if (frame.type === 'baseline') { catalog.current.workspaces = frame.value?.items ?? frame.workspaces ?? []; setArchived(frame.value?.archivedSessionIds ?? []); setPinned(frame.value?.pinnedSessionIds ?? []); }
      else if (frame.type === 'archived') { setArchived(frame.archivedSessionIds ?? []); return; }
      else if (frame.type === 'pinned') { setPinned(frame.pinnedSessionIds ?? []); return; }
      else if (frame.type === 'order') { const order: string[] = frame.workspaceIds ?? []; catalog.current.workspaces = [...catalog.current.workspaces].sort((a, b) => order.indexOf(a.workspaceId) - order.indexOf(b.workspaceId)); }
      else if (frame.type === 'upsert') catalog.current.workspaces = [...catalog.current.workspaces.filter(w => w.workspaceId !== frame.workspace.workspaceId), frame.workspace];
      else if (frame.type === 'remove') catalog.current.workspaces = catalog.current.workspaces.filter(w => w.workspaceId !== frame.workspaceId);
      else return;
      setWorkspaces(catalog.current.workspaces); persist(); scheduleRefresh();
    });
    next.connectStreams(); await refresh();
  }, [refresh, persist, flushOutbox, setPending, setSessions, setWorkspaces]);
  const disconnect = useCallback(async () => { current.current?.disconnect(); current.current = null; setClient(null); setSessions([]); setWorkspaces([]); setArchived([]); setPinned([]); setPending([]); setStatus('disconnected'); await credentials.clear(); }, [setPending, setSessions, setWorkspaces]);
  /** Merge authoritative projection values for one session (e.g. from its follow snapshot). */
  const applyProjections = useCallback((sessionId: string, values: Record<string, unknown>) => {
    if (!values || !Object.keys(values).length) return;
    catalog.current.sessions = catalog.current.sessions.map(s => s.sessionId === sessionId ? withValues(s, values) : s);
    setSessions(catalog.current.sessions);
  }, [setSessions]);
  /** Sync now: reconnect the live socket if it dropped, then reload threads and workspaces. */
  const resync = useCallback(async () => {
    const c = current.current; if (!c || offlineRef.current) return;
    c.reconnectNow();
    await refresh();
  }, [refresh]);
  useEffect(() => {
    let active = true;
    const update = (state: Network.NetworkState) => {
      if (!active) return;
      const offline = deviceIsOffline(state), wasOffline = offlineRef.current;
      offlineRef.current = offline; setDeviceOffline(offline);
      current.current?.setNetworkOffline(offline);
      if (offline) setStatus('offline');
      else if (wasOffline) {
        const c = current.current;
        if (c) { setStatus('reconnecting'); void resync().catch(() => setStatus('offline')); }
        else void credentials.read().then(value => { if (active && value) return connect(JSON.parse(value)); }).catch(() => { if (active) setStatus('offline'); });
      }
    };
    void Network.getNetworkStateAsync().then(update).catch(() => {});
    const subscription = Network.addNetworkStateListener(update);
    return () => { active = false; subscription.remove(); };
  }, [connect, resync]);
  // Light heartbeat while the app is open: re-check every 30 s if nothing arrived meanwhile, so the
  // "synced … ago" time stays honest and a silently dropped connection is noticed.
  useEffect(() => {
    const tick = () => {
      if (RNAppState.currentState !== 'active' || !current.current) return;
      if (Date.now() - lastSyncAt.current >= 30_000) void resync().catch(() => {});
      void flushOutbox();
      // Cache size limit (Settings › Storage): checked at most once a minute. After a purge the current
      // session list is written straight back so the workspace screen keeps working offline.
      void enforceCacheLimit({ onPurged: () => { const c = current.current; if (c) void writeCatalog({ url: c.connection.url, ...catalog.current, savedAt: Date.now() }).catch(() => {}); } }).catch(() => {});
    };
    const t = setInterval(tick, 10_000);
    const sub = RNAppState.addEventListener('change', s => { if (s === 'active') tick(); });
    return () => { clearInterval(t); sub.remove(); };
  }, [resync, flushOutbox]);
  const refreshWorkspace = useCallback(async (ids: string[]) => { if (!current.current) throw new Error('Connect Harness to refresh this workspace.'); await clearWorkspaceHistory(current.current.connection.url, ids); await refresh(); }, [refresh]);
  useEffect(() => { let active = true; void credentials.read().then(async value => {
    if (!active || !value) return; const c = JSON.parse(value); setSavedUrl(c.url);
    const cached = await readCatalog(c.url).catch(() => null);
    if (active && cached) { catalog.current = { sessions: cached.sessions.map(s => ({ ...s, running: false })), workspaces: cached.workspaces }; setSessions(catalog.current.sessions); setWorkspaces(cached.workspaces); setLoading(false); setStatus('cached'); }
    const network = await Network.getNetworkStateAsync().catch(() => null);
    if (network && deviceIsOffline(network)) { offlineRef.current = true; setDeviceOffline(true); setStatus('offline'); }
    else if (active) await connect(c);
  }).catch(() => setStatus('offline')).finally(() => { if (active) setLoading(false); }); return () => { active = false; current.current?.disconnect(); }; }, [connect, setSessions, setWorkspaces]);
  const dismiss = useCallback((id: string) => setPending(p => p.filter(x => x.eventId !== id)), [setPending]);
  const colors = (theme === 'system' ? system === 'dark' : theme === 'dark') ? dark : light; const shownStatus = deviceOffline ? 'offline' : status;
  const value = useMemo<AppState>(() => ({ onSessionStatus, lastSync, resync, flushOutbox, applyProjections, client, status: shownStatus, deviceOffline, savedUrl, loading, theme, colors, connect, disconnect, refresh, refreshWorkspace, setTheme, dismiss }),
    [onSessionStatus, lastSync, resync, flushOutbox, applyProjections, client, shownStatus, deviceOffline, savedUrl, loading, theme, colors, connect, disconnect, refresh, refreshWorkspace, dismiss]);
  const live = useMemo(() => ({ workspaces, archived, pinned, pending }), [workspaces, archived, pinned, pending]);
  return <Context.Provider value={value}><CatalogContext.Provider value={live}>{children}</CatalogContext.Provider></Context.Provider>;
}
export function useApp() { const value = useContext(Context); if (!value) throw new Error('AppProvider missing'); return value; }
/** Workspaces, archived and pinned ids, and open agent requests. Sessions: see ./sessions. */
export const useCatalog = () => useContext(CatalogContext);
