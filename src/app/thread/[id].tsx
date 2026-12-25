import { useForegroundState } from '../../lib/foregroundState';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, AppState, BackHandler, Easing, FlatList, Keyboard, Platform, Pressable, StyleSheet, View } from 'react-native';
// Frame-by-frame keyboard tracking: the composer follows the keyboard down when it hides, instead of
// staying mid-screen over a blank area until the window finishes resizing.
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import Ionicons from '@expo/vector-icons/Ionicons';
import { Glass, GlassTarget, GlassTargetProvider } from '../../components/Glass';
import { Dots, SkeletonChat } from '../../components/Loader';
import { useActionMenu } from '../../components/ActionMenu';
import { ComposerContext, runQueuedNow, toQueueItem } from '../../components/ComposerContext';
import { useDialog } from '../../components/Dialog';
import { useShortcuts } from '../../lib/keyboard';
import { getZone, setZone, useZone } from '../../lib/listNav';
import { forkErrorMessage, forkSession, turnEndFor } from '../../lib/fork';
import { rewindTo, setPendingDraft, takePendingDraft } from '../../lib/rewind';
import { clearDraft, flushDraft, peekDraft, readDraft, saveDraft } from '../../lib/draftStore';
import * as Clipboard from 'expo-clipboard';
import { useLocalSearchParams, router, useFocusEffect, useIsFocused } from 'expo-router';
import { cacheEpoch, readHistory, writeHistory, type CachedHistory } from '../../lib/cache';
import { useSessionGeneration } from '../../lib/sessionReset';
import { randomUUID } from 'expo-crypto';
import { useApp, useCatalog } from '../../state/app';
import { getSessions, useSession } from '../../state/sessions';
import { createStore, useStore, type Store } from '../../lib/store';
import { createTranscript, splitMarkdown } from '../../lib/transcript';
import { Empty, ErrorNotice, Header, IconButton, ScrollEdge, Screen, T } from '../../components/ui';
import { ChatRow } from '../../components/ChatRows';
import { ChatComposer } from '../../components/ChatComposer';
import { MessageDirContext, MessageLinkContext, MessageMarkdown } from '../../components/MessageMarkdown';
import { PendingRequest } from '../../components/PendingRequest';
import { PlanReview, planReviewOf } from '../../components/PlanReview';
import { PromptIndex } from '../../components/PromptIndex';
import { outlineOf, seedTimes, type OutlineEntry } from '../../lib/promptIndex';
import { usePinch } from '../../lib/usePinch';
import { historyAddress, stableAddress, subagentLabel } from '../../lib/subagents';
import { useNotifications } from '../../state/notifications';
import { useUnseen } from '../../state/unseen';
import { ChatScrollContext } from '../../components/chatScroll';
import { SwipeBack } from '../../components/SwipeBack';
import { DETAILS_SIDE_MIN, DETAILS_WIDTH, readable, toolPanelWidth, setSplitSelection, useLayout, useSplitPane } from '../../lib/layout';
import { DetailsPane } from './details';
import { FilesPane } from '../files';
import { FilePane } from '../file';
import { TerminalPane } from '../terminal';
import { GestureDetector } from 'react-native-gesture-handler';
import { errorMessage, isTransportError } from '../../lib/harness';
import { Frame, buildTranscript, foldTurns, sessionTitle, WireEvent, type TranscriptRow } from '../../lib/protocol';
import { replyText, turnText } from '../../lib/copyText';
import { enqueue, listOutbox, onOutboxChange, removeOutbox, updateOutbox, type OutboxItem } from '../../lib/outbox';
import { SelectTextSheet } from '../../components/SelectTextSheet';
import { parentOf, resolveFileLink } from '../../lib/fileLinks';
import { listDirectory } from '../../lib/workspaceFiles';
import { expandStream, streamText } from '../../lib/stream';
import { liteEvent, sameRecords } from '../../lib/lite';
import { coverage, eventsBetween, putEvents } from '../../lib/eventStore';
import { backfill, fillGap, markInteraction, recentPage, turnEvents } from '../../lib/historySync';
import { StepDetailContext } from '../../components/stepDetail';
import { rememberSession } from '../../lib/recentSession';
import { useImports } from '../../lib/useImports';
import { JobsChip } from '../../components/JobsPanel';
import { promptWithImports, type ImportItem, type PromptPart } from '../../lib/imports';
import { SendingBubble } from '../../components/SendingBubble';
import { sendStatus } from '../../lib/sendStatus';
import { diagnostic } from '../../lib/diagnostics';

/** List anchoring (keeps your place as new messages arrive); paused while a row expands. */
const MVCP = { minIndexForVisible: 0, autoscrollToTopThreshold: 80 } as const;
/** Messages in the live stream's first frame (kept small for slow tunnels; see follow). */
const LIVE_SNAPSHOT_MESSAGES = 4;

export default function Thread() {
  const { id, harness } = useLocalSearchParams<{ id: string; harness?: string }>();
  // Tablet split view: the chat lives in the right pane of the home screen instead of its own route.
  // Coming here (deep link, notification, phone-style push) on a wide window hands the session to it.
  const { split } = useLayout();
  useEffect(() => { if (split && id) { setSplitSelection(id); router.dismissTo('/'); } }, [split, id]);
  if (split) return <Screen edges={['top']}><View /></Screen>;
  return <ChatPane id={id} harness={harness} />;
}

type SidePanel = { kind: 'details' } | { kind: 'terminal' } | { kind: 'files'; key: number; dir?: string; focus?: string; file?: { path: string; size?: string } };
/** The reply as it's being written. Finished paragraphs are memoised; only the last one is parsed again. */
function LiveReply({ text }: { text: Store<string> }) {
  const parts = splitMarkdown(useStore(text));
  return <View style={{ marginTop: 12 }}><View style={{ marginBottom: 4 }}><T style="caption2" color="secondary">Assistant · working</T></View>{parts.map((p, i) => <MessageMarkdown key={i} text={p} />)}</View>;
}

/** The chat for one session. Rendered by the /thread/[id] route on phones and in the right pane of the split view on tablets. */
export function ChatPane({ id, harness }: { id: string; harness?: string }) {
  const pane = useSplitPane(); const embedded = !!pane?.embedded; const { wide, width: winW } = useLayout();
  // Wide windows: Session Details opens as a panel beside the chat instead of a new screen.
  // Files, files' contents and the terminal do the same.
  const detailsBeside = winW >= DETAILS_SIDE_MIN; const [side, setSide] = useState<SidePanel | null>(null); const detailsOpen = side?.kind === 'details';
  const { client, colors, savedUrl, refresh, status, deviceOffline } = useApp(); const { pending } = useCatalog();
  const harnessUrl = harness ?? client?.connection.url ?? savedUrl;
  useFocusEffect(useCallback(() => { if (id && harnessUrl) void rememberSession(harnessUrl, id); }, [id, harnessUrl]));
  // Unsent text survives leaving the chat or closing the app; it's cleared only once Send/Steer succeeds.
  // A rewind hands back its prompt first; otherwise the saved draft (already in memory after the first load).
  const [draft, setDraftState] = useState(() => takePendingDraft(id) ?? (harnessUrl && id ? peekDraft(harnessUrl, id) : ''));
  const setDraft = setDraftState;
  // Persist whatever the composer holds (debounced inside saveDraft). Skips the first render so an
  // untouched chat never writes, and an empty draft deletes the saved row.
  const draftTouched = useRef(false);
  useEffect(() => { if (!draftTouched.current) { draftTouched.current = true; return; } if (id && harnessUrl) saveDraft(harnessUrl, id, draft); }, [draft, id, harnessUrl]);
  // First open after a cold start: drafts load from disk asynchronously, so fill in if still empty.
  useEffect(() => { if (!id || !harnessUrl) return; let live = true; void readDraft(harnessUrl, id).then(saved => { if (live && saved) setDraftState(d => d || saved); }); return () => { live = false; }; }, [id, harnessUrl]);
  // Leaving the chat or backgrounding the app writes the latest text straight away.
  useEffect(() => {
    if (!id || !harnessUrl) return;
    const sub = AppState.addEventListener('change', st => { if (st !== 'active') void flushDraft(harnessUrl, id); });
    return () => { sub.remove(); void flushDraft(harnessUrl, id); };
  }, [id, harnessUrl]);
  // 'loading' until either the local cache or the live snapshot answers; the skeleton shows meanwhile.
  const [historyState, setHistoryState] = useState<'loading' | 'cached' | 'live'>('loading');
  // Offline warning only when the Harness is really unreachable; while Live but before the first
  // snapshot lands we're merely syncing, so cached rows get a sync indicator instead.
  const offlineCache = status === 'offline' || status === 'disconnected' || status === 'cached';
  // A failed follow request ends the sync wait so the composer is never stuck disabled.
  const [syncFailed, setSyncFailed] = useState(false);
  // Cached history renders in ~30 ms; the live snapshot follows ~0.5 s later over a tunnel. Only
  // surface "Syncing" if it's genuinely slow, so normal opens show nothing at all.
  const [syncSlow, setSyncSlow] = useState(false);
  const waitingLive = !offlineCache && historyState !== 'live' && !syncFailed;
  const syncingLive = waitingLive && syncSlow;
  const history = useRef<CachedHistory>({ records: [], cursor: -1, hasMore: false, savedAt: 0 });
  // Bumped when this session's cache is cleared (from the list); the load effect below then starts over.
  const generation = useSessionGeneration(id); const seenGeneration = useRef(generation);
  const scrollY = useRef(0);
  const [anchorHolds, setAnchorHolds] = useState(0);
  const chatScroll = useMemo(() => ({
    offset: () => scrollY.current,
    scrollTo: (y: number) => { scrollY.current = y; list.current?.scrollToOffset({ offset: y, animated: false }); },
    holdAnchor: (on: boolean) => setAnchorHolds(n => Math.max(0, n + (on ? 1 : -1))),
  }), []);
  const atBottom = useRef(true); const userScrolled = useRef(false); const [jumpVisible, setJumpVisible] = useState(false); const jumpShown = useRef(false);
  // Live frames keep arriving in the background; don't re-render then (see foregroundState).
  const [records, setRecords] = useForegroundState<WireEvent[]>([]);
  // The reply being written has its own store: only LiveReply re-renders as text arrives, not the whole chat.
  const [liveText] = useState(() => createStore('')); const hasLive = useStore(liveText, t => t !== '');
  const [sending, setSending] = useState<{ key: string; text: string; mode: 'queue' | 'steer'; progress?: number; bytes?: number }[]>([]);
  const [error, setError] = useState(''); const [running, setRunning] = useState(false); const [cursor, setCursor] = useState(-1); const [hasMore, setHasMore] = useState(false);
  const list = useRef<FlatList>(null); const target = useRef<View>(null); const liveChunks = useRef<Map<number, Frame>>(new Map());
  const attempt = useRef<{ id: string; next: number; valid: boolean }>({ id: '', next: 0, valid: false });
  const { applyProjections, flushOutbox } = useApp();
  const session = useSession(id);
  const notify = useNotifications();
  const { setViewing: setSeenViewing } = useUnseen();
  useEffect(() => { notify.setViewing(id); setSeenViewing(id); return () => { notify.setViewing(undefined); setSeenViewing(undefined); }; }, [notify, setSeenViewing, id]);
  // Subagent threads need the subagent address form; a plain session address is refused for them.
  const parentSession = useSession(session?.parentSessionId);
  // Derived subagent info, computed inside one memo so the compiler knows `session` isn't mutated.
  const sub = useMemo(() => ({
    address: stableAddress(historyAddress(session, id, parentSession)),
    label: session?.origin === 'subagent' ? subagentLabel(session, parentSession) : '',
  }), [session, id, parentSession]);
  const address = sub.address;
  const isSubagent = session?.origin === 'subagent';
  const readOnly = isSubagent && address.kind === 'subagent' && address.mode === 'one-shot';
  const [fade] = useState(() => new Animated.Value(0));
  const shown = useRef(false);
  useFocusEffect(useCallback(() => {
    let active = true; let receivedLive = false; let sync = new AbortController();
    const epoch = cacheEpoch(harnessUrl);
    const reset = seenGeneration.current !== generation;
    if (reset) {
      // Cache cleared while open: forget everything held in memory and reload live (not from the
      // cache, whose deletion may still be in progress).
      seenGeneration.current = generation;
      history.current = { records: [], cursor: -1, hasMore: false, savedAt: 0 };
      setRecords([]); setCursor(-1); setHasMore(false); setHistoryState('loading');
    }
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => { void writeHistory(harnessUrl, id, { ...history.current, savedAt: Date.now() }, epoch, generation).catch(() => {}); }, 2000); };
    // Live frames arrive many times a second: collect them and update the screen (and the phone's DB) in batches.
    // New rows and the end of the text they replace go in one update, so nothing flickers.
    let showTimer: ReturnType<typeof setTimeout> | undefined; let newRecords = false;
    const show = () => {
      clearTimeout(showTimer); showTimer = undefined;
      if (newRecords) { newRecords = false; setRecords(history.current.records); }
      liveText.set(streamText([...liveChunks.current.values()]));
    };
    const showSoon = () => { showTimer ??= setTimeout(show, 90); };
    let bodies: WireEvent[] = []; let storeTimer: ReturnType<typeof setTimeout> | undefined;
    const store = () => { clearTimeout(storeTimer); storeTimer = undefined; if (bodies.length) { void putEvents(harnessUrl, id, bodies, {}, epoch).catch(() => {}); bodies = []; } };
    const openedAt = Date.now(); diagnostic('chat.open', { phase: 'start', reset });
    if (!reset) void readHistory(harnessUrl, id).then(cached => { diagnostic('chat.open', { phase: 'cache', durationMs: Date.now() - openedAt, count: cached?.records.length ?? 0 }); if (active && !receivedLive && cached) { cached = { ...cached, records: cached.records.map(liteEvent) }; history.current = cached; setRecords(cached.records); setCursor(cached.cursor); setHasMore(cached.hasMore); setHistoryState('cached'); } else if (active && !receivedLive && (!client || client.connection.url !== harnessUrl)) setHistoryState('cached'); }).catch(() => { if (active && !receivedLive) setHistoryState('cached'); });
    liveChunks.current.clear();
    if (!client || client.connection.url !== harnessUrl) return () => { active = false; };
    // Keep the live stream's first frame small. A 24-message snapshot is ~80 KB: on a slow tunnel it takes
    // longer to arrive than the Harness's socket heartbeat allows (two missed 2 s pings), so the whole
    // socket was dropped every ~10 s in a chat — queue/steer updates then lagged or vanished. The rest of
    // the recent history comes over plain HTTPS right after (topUp below), which has no heartbeat.
    const stop = client.follow('session/follow', { request: { address, maxMessages: LIVE_SNAPSHOT_MESSAGES, assistantStream: true } }, frame => {
      if (frame.type === 'stream-error') { setError(frame.error.message); setSyncFailed(true); return; }
      if (frame.type === 'snapshot') {
        receivedLive = true; setHistoryState('live'); setSyncFailed(false); diagnostic('chat.open', { phase: 'snapshot', durationMs: Date.now() - openedAt, count: frame.records?.length ?? 0 });
        // The snapshot carries this thread's current projections (queue/inbox, todos, goal…): apply them
        // so the composer strip is right the moment the chat opens.
        if (frame.projections?.values) applyProjections(id, frame.projections.values);
        const full: WireEvent[] = (frame.records ?? []).filter((r: Frame) => r.type === 'event').map((r: Frame) => r.event);
        // Full bodies go to the phone's event DB; the screen and the quick-open cache keep lite copies.
        void putEvents(harnessUrl, id, full, { reachedStart: !frame.hasMore }, epoch).catch(() => {});
        // A snapshot only carries the newest messages. Keep older history already loaded on screen (a
        // reconnect used to drop it, leaving the top of the chat unreachable) and only extend backwards.
        const fresh = full.map(liteEvent);
        const oldestFresh = fresh[0]?.seq ?? Infinity;
        let kept = history.current.records.filter(e => e.seq < oldestFresh);
        // Kept history must join the snapshot with no hole. Events numbers are contiguous, so a hole means
        // messages arrived while this chat was closed (e.g. sent from the web UI): fetch them below, and until
        // then show only the snapshot rather than an old copy that silently skips them.
        const keptMax = kept.length ? kept[kept.length - 1].seq : -1;
        const hole = kept.length > 0 && oldestFresh !== Infinity && keptMax + 1 < oldestFresh;
        const heldBack = hole ? kept : []; const heldMore = history.current.hasMore;
        if (hole) kept = [];
        const lite = kept.length ? [...kept, ...fresh] : fresh;
        const more = kept.length ? history.current.hasMore : !!frame.hasMore || hole;
        history.current = { records: lite, cursor: frame.cursor, hasMore: more, savedAt: Date.now() }; save();
        // Usually identical to the cached copy already on screen: keep the same array so the list doesn't re-render.
        setRecords(prev => sameRecords(prev, lite) ? prev : lite); setCursor(frame.cursor); setHasMore(more);
        // Keep the phone's copy of this chat complete: page older history in quietly.
        sync.abort(); sync = new AbortController();
        if (hole) {
          const signal = sync.signal;
          diagnostic('chat.open', { phase: 'gap', count: oldestFresh - keptMax - 1 });
          void fillGap(client, address, frame.cursor, oldestFresh, keptMax).then(gap => {
            if (signal.aborted) return;
            void putEvents(harnessUrl, id, gap.events, {}, epoch).catch(() => {});
            const current = history.current.records;
            // Re-join the old copy only when the hole is fully filled; otherwise keep the fetched part and let
            // "load earlier" page the rest from the Harness.
            const base = gap.reached ? heldBack : [];
            const merged = [...new Map([...base, ...gap.events.map(liteEvent), ...current].map(e => [e.seq, e])).values()].sort((a, b) => a.seq - b.seq);
            const more = gap.reached ? (heldBack.length ? heldMore : gap.hasMore) : true;
            history.current = { ...history.current, records: merged, hasMore: more }; save();
            setRecords(merged); setHasMore(more);
          }).catch(() => {}).then(() => backfill(client, harnessUrl, id, address, frame.cursor, signal)).catch(() => {});
        } else if (frame.hasMore) {
          const signal = sync.signal;
          void recentPage(client, address, frame.cursor, lite[0]?.seq, 24 - LIVE_SNAPSHOT_MESSAGES).then(page => {
            if (signal.aborted || !page) return;
            void putEvents(harnessUrl, id, page.full, { reachedStart: !page.hasMore }, epoch).catch(() => {});
            const merged = [...page.full.map(liteEvent).filter(e => !history.current.records.some(x => x.seq === e.seq)), ...history.current.records].sort((a, b) => a.seq - b.seq);
            history.current = { ...history.current, records: merged, hasMore: page.hasMore }; save();
            setRecords(merged); setHasMore(page.hasMore);
          }).catch(() => {}).then(() => backfill(client, harnessUrl, id, address, frame.cursor, signal)).catch(() => {});
        }
        liveChunks.current.clear();
        const active = frame.assistantStream?.activeAttempt;
        const chunks = expandStream(active?.stream);
        attempt.current = { id: active?.attemptId ?? '', next: active?.nextIndex ?? 0, valid: !!active && chunks.length === active.nextIndex };
        for (let i = 0; i < chunks.length; i++) liveChunks.current.set(i, chunks[i]);
        show();
      }
      if (frame.type === 'event') {
        const full = frame.event as WireEvent;
        bodies.push(full); storeTimer ??= setTimeout(store, 400);
        const event = liteEvent(full);
        const known = history.current.records;
        if (!known.length || known[known.length - 1].seq < event.seq || !known.some(x => x.seq === event.seq)) { history.current.records = [...known, event]; newRecords = true; save(); showSoon(); }
        if (event.type === 'turn/start') setRunning(true);
        if (event.type === 'turn/end') { setRunning(false); void refresh().catch(() => {}); }
        if (['assistant/message', 'assistant/attempt'].includes(event.type)) { liveChunks.current.clear(); showSoon(); }
      }
      if (frame.type === 'assistant-stream') {
        const f = frame.frame;
        if (f.type === 'start') { attempt.current = { id: f.attemptId, next: 0, valid: true }; liveChunks.current.clear(); showSoon(); }
        if (f.type === 'chunk' && attempt.current.valid) {
          if (f.attemptId !== attempt.current.id || f.index !== attempt.current.next) { attempt.current.valid = false; liveChunks.current.clear(); showSoon(); return; }
          attempt.current.next++; liveChunks.current.set(f.index, f.chunk); showSoon();
        }
        if (f.type === 'end' && f.outcome?.kind === 'abandoned') { attempt.current.valid = false; liveChunks.current.clear(); showSoon(); }
      }
    });
    return () => { active = false; sync.abort(); stop(); if (showTimer) show(); store(); clearTimeout(saveTimer); if (receivedLive) void writeHistory(harnessUrl, id, { ...history.current, savedAt: Date.now() }, epoch, generation).catch(() => {}); };
  }, [client, id, harnessUrl, refresh, address, applyProjections, generation, liveText, setRecords]));
  const [transcript] = useState(createTranscript);
  const rows = useMemo(() => transcript(records), [records, transcript]);
  // Expanding a lite step loads its full events: phone DB first, the Harness once if never stored.
  const steps = useMemo(() => ({ sessionId: id, load: (from: number, to: number) => turnEvents(client, harnessUrl, id, address, cursor, from, to) }), [client, harnessUrl, id, address, cursor]);
  // Inverted list: index 0 renders at the bottom, so the chat opens on the latest message with no scroll jump.
  const data = useMemo(() => [...rows].reverse(), [rows]);
  // syncSlow only turns on from a timer; it's ignored (via waitingLive) once the snapshot lands, and reset on leave.
  // A chat already shown from the phone's cache needs no sync notice; the fresh copy swaps in quietly.
  // Only flag a sync that's genuinely stuck (slow tunnels routinely take 1–3 s).
  const hasCached = rows.length > 0;
  useEffect(() => { if (!waitingLive) return; const t = setTimeout(() => setSyncSlow(true), hasCached ? 6000 : 2000); return () => { clearTimeout(t); setSyncSlow(false); }; }, [waitingLive, hasCached]);
  // Scroll ownership (like the DSH web chat): follow the tail unless the reader has scrolled away.
  // Sending a message or any new agent activity re-pins to the very bottom.
  const scrollToBottom = useCallback((animated = true) => {
    atBottom.current = true; userScrolled.current = false; jumpShown.current = false; setJumpVisible(false);
    list.current?.scrollToOffset({ offset: 0, animated });
  }, []);
  const lastRow = rows[rows.length - 1];
  const activity = `${rows.length}:${lastRow?.id}:${lastRow?.kind === 'tool' ? (lastRow.pending ? 0 : 1) : ''}:${hasLive ? 1 : 0}:${pending.length}`;
  const lastActivity = useRef('');
  useEffect(() => {
    if (lastActivity.current === activity) return;
    const first = lastActivity.current === ''; lastActivity.current = activity;
    // An inverted list already sits at the bottom on first render; only follow later activity.
    if (!first && atBottom.current) scrollToBottom(true);
  }, [activity, scrollToBottom]);
  const menu = useActionMenu(); const dialog = useDialog();
  // App-native rewind (see lib/rewind.ts): fork before the chosen message, archive the old thread, refill the composer.
  const messageMenu = useCallback((row: { id: string; text: string }) => {
    const seq = Number(row.id);
    menu({ title: 'Your message', subtitle: row.text.length > 90 ? `${row.text.slice(0, 90)}…` : row.text, actions: [
      { label: 'Rewind to Here', icon: 'arrow-undo-outline', detail: 'Remove this message and everything after it, then edit and resend', onPress: () => { void (async () => {
        const ok = await dialog.confirm({ title: 'Rewind to this message?', message: 'This message and everything after it are removed from the conversation, and the message goes back into the composer to edit and resend.\n\nThe old session is archived on the Harness, not deleted. Files the agent changed are not restored.', confirm: 'Rewind', destructive: true, icon: 'arrow-undo-outline' });
        if (!ok || !client) return;
        try {
          const r = await rewindTo(client, { sessionId: id, targetSeq: seq, text: row.text, title: session ? sessionTitle(session) : undefined, running: running || !!session?.running, records });
          setPendingDraft(r.sessionId, r.draft); await refresh();
          if (pane) pane.select(r.sessionId); else router.replace({ pathname: '/thread/[id]', params: { id: r.sessionId, harness: harnessUrl } });
        } catch (e) { await dialog.alert('Couldn’t Rewind', errorMessage(e), 'danger'); }
      })(); } },
      { label: 'Copy Text', icon: 'copy-outline', onPress: () => { void Clipboard.setStringAsync(row.text); } },
    ] });
  }, [menu, dialog, client, id, session, running, refresh, harnessUrl, records, pane]);
  // Tapping a workspace file/folder link in a reply opens it in Files: folders open directly; files open
  // their folder with the file highlighted, then the file itself.
  const openFileLink = useCallback((href: string) => {
    const target = resolveFileLink(href, session?.cwd);
    if (!target) { void dialog.alert('Can’t Open Link', `“${href}” isn’t a web address or a file inside this session’s workspace.`); return true; }
    void (async () => {
      const { dir, name } = parentOf(target.path);
      let isDir = false;
      if (client && target.path) {
        try {
          const listing = await listDirectory(client, id, dir);
          const entry = listing.entries.find(e => e.name === name);
          if (!entry) { await dialog.alert('File Not Found', `${target.path} isn’t in this workspace any more.`); return; }
          isDir = entry.type === 'directory';
        } catch { /* offline or not listable: fall back to opening the folder */ }
      } else isDir = !target.path;
      if (detailsBeside) { setSide({ kind: 'files', key: Date.now(), dir: isDir ? target.path : dir, focus: isDir ? undefined : name, file: isDir || !client ? undefined : { path: target.path } }); return; }
      if (isDir) { router.push({ pathname: '/files', params: { sessionId: id, root: session?.cwd, dir: target.path } }); return; }
      router.push({ pathname: '/files', params: { sessionId: id, root: session?.cwd, dir, focus: name } });
      if (client) router.push({ pathname: '/file', params: { sessionId: id, path: target.path } });
    })();
    return true;
  }, [client, id, session?.cwd, dialog, detailsBeside]);
  // Long-press on an AI reply: copy just the answer, or the whole turn (thinking + every tool call with
  // input/output), or open the text in a selectable view to copy only part of it.
  const [selectText, setSelectText] = useState<string | null>(null);
  const replyMenu = useCallback((row: Extract<TranscriptRow, { kind: 'assistant' }>) => {
    const answer = replyText(row);
    // The folded "Completed in …" group sits directly before this reply in the transcript.
    const at = rows.findIndex(r => r.id === row.id);
    const prev = at > 0 ? rows[at - 1] : undefined;
    const turn = prev?.kind === 'turn' ? prev : undefined;
    const fromSeq = turn ? Math.min(...turn.rows.map(r => Number(String(r.id).split(':')[0])).filter(Number.isFinite)) : Number(row.id);
    const toSeq = Number(row.id);
    const copyAll = async () => {
      try {
        const events = Number.isFinite(fromSeq) ? await steps.load(fromSeq, toSeq) : [];
        const text = events.length ? turnText(events) : answer;
        await Clipboard.setStringAsync(text || answer);
      } catch (e) { await dialog.alert('Couldn’t Copy', errorMessage(e), 'danger'); }
    };
    // Like the web UI's fork button under a reply: copy the conversation up to the end of that turn.
    const forkSeq = isSubagent ? undefined : turnEndFor(records, toSeq);
    const fork = async () => {
      if (!client || forkSeq === undefined) return;
      try {
        const forked = await forkSession(client, { sessionId: id, atSeq: forkSeq, title: session ? sessionTitle(session) : undefined, taken: getSessions().map(sessionTitle) });
        if (pane) pane.select(forked); else router.replace({ pathname: '/thread/[id]', params: { id: forked, harness: harnessUrl } });
        void refresh().catch(() => {});
      } catch (e) { await dialog.alert('Couldn’t Fork', forkErrorMessage(e), 'danger'); }
    };
    menu({ title: 'Assistant reply', subtitle: answer.length > 90 ? `${answer.slice(0, 90)}…` : answer, actions: [
      { label: 'Copy Reply', icon: 'copy-outline', detail: 'The answer text (Markdown)', onPress: () => { void Clipboard.setStringAsync(answer); } },
      { label: 'Select Text', icon: 'text-outline', detail: 'Pick part of the reply to copy', onPress: () => setSelectText(answer) },
      ...(forkSeq !== undefined ? [{ label: 'Fork from Here', icon: 'git-branch-outline' as const, detail: 'New session with the conversation up to this reply', onPress: () => { void fork(); } }] : []),
      ...(turn ? [{ label: 'Copy with Tool Calls', icon: 'list-outline' as const, detail: `Thinking, ${turn.tools} tool call${turn.tools === 1 ? '' : 's'} with inputs and outputs, and the reply`, onPress: () => { void copyAll(); } }] : []),
    ] });
  }, [menu, dialog, rows, steps, records, client, id, isSubagent, session, refresh, pane, harnessUrl]);
  // Rows get handlers that never change, so a new event doesn't re-render every row on screen.
  const menus = useRef({ user: messageMenu, reply: replyMenu });
  useEffect(() => { menus.current = { user: messageMenu, reply: replyMenu }; });
  const onUserAction = useCallback((row: { id: string; text: string }) => menus.current.user(row), []);
  const onReplyAction = useCallback((row: Extract<TranscriptRow, { kind: 'assistant' }>) => menus.current.reply(row), []);
  // Optimistic send (Web UI parity): the draft clears and a "Sending…" bubble appears immediately; on
  // a slow tunnel the request can take seconds. A failure removes the bubble and restores the draft.
  const imports = useImports(client, id, setError, harnessUrl);
  // Offline outbox for this session: shown as "Waiting to send" bubbles until delivered.
  const [outbox, setOutbox] = useState<OutboxItem[]>([]);
  useEffect(() => {
    if (!harnessUrl || !id) return;
    let live = true;
    const load = () => { void listOutbox(harnessUrl, id).then(list => { if (live) setOutbox(list); }).catch(() => {}); };
    load(); const off = onOutboxChange(load);
    return () => { live = false; off(); };
  }, [harnessUrl, id]);
  // The live socket can blip on slow tunnels (the Harness drops a socket that misses two 2 s heartbeats)
  // while plain HTTPS requests keep working. Sending only needs HTTPS, so a reconnecting socket is not
  // "offline": only no network at all, or no client. (Before, every blip sent messages to the offline
  // outbox and disabled hold-to-steer, so steers queued after the turn.)
  const connected = !!client && !deviceOffline && status !== 'offline' && status !== 'disconnected';
  const queueOffline = async (content: string, parts: PromptPart[], mode: 'queue' | 'steer', key: string, selected: ImportItem[]) => {
    if (!harnessUrl) throw new Error('Not connected to a Harness.');
    await enqueue({ id: key, url: harnessUrl, sessionId: id, text: content || selected.map(i => `Attachment: ${i.name}`).join('\n'), parts, mode });
    void clearDraft(harnessUrl, id); imports.sent(selected); scrollToBottom();
  };
  const send = async (mode: 'queue' | 'steer' = 'queue') => {
    if (!draft.trim() && !imports.items.length) return;
    if (imports.items.some(i => i.state !== 'ready')) { setError(connected ? 'Wait for attachments to finish or remove failed imports.' : 'Attachments finish uploading once you’re back online. Send the text now or wait.'); return; }
    diagnostic('prompt.submit', { count: imports.items.length, phase: mode, pending: sending.length });
    const selected = imports.items; const content = draft.trim(); const parts = promptWithImports(content, selected); const key = randomUUID();
    setError(''); setDraft(''); imports.setItems([]);
    // Disconnected: keep it in the local outbox; it's delivered in order as soon as the Harness is reachable.
    // Slash commands need the Harness to resolve, so they're sent as plain prompts from the outbox.
    if (!connected) {
      try { await queueOffline(content, parts, mode, key, selected); }
      catch (e) { setDraft(d => d.trim() ? d : content); imports.setItems(current => [...selected, ...current]); setError(errorMessage(e)); }
      return;
    }
    setSending(s => [...s, { key, mode, text: [content, ...selected.map(i => `Attachment: ${i.name}`)].filter(Boolean).join('\n'), ...(selected.some(i => i.part?.type === 'image') ? { progress: 0 } : {}) }]); scrollToBottom();
    try {
      // Messages already waiting go first so the order you typed them in is kept.
      if (outbox.length) await flushOutbox({ wait: true });
      // Commands have a separate strict write path; unregistered slash names remain prompts (skills).
      const name = content.match(/^\/(\S+)/)?.[1];
      const commands = name ? await client!.call('commands/list', { agentId: id }) : null;
      const catalog = Array.isArray(commands) ? commands : commands?.commands ?? [];
      if (name && catalog.some((c: any) => c.name === name || c.id === name || c.name === `/${name}`)) await client!.call('commands/execute', { agentId: id, line: content, submittedAttachments: parts.filter(p => p.type !== 'text') });
      else {
        // Images make a large request: report upload progress on the bubble (fetch can't; XHR can).
        const big = parts.some(p => p.type === 'image');
        await client!.request('session/prompt', { requestId: key, sessionId: id, mode, content: parts, clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone },
          big ? { onUploadProgress: f => setSending(s => s.map(x => x.key === key ? { ...x, progress: f } : x)) } : {});
      }
      // Accepted: only now is the saved draft discarded (a failure below restores it instead).
      if (harnessUrl) void clearDraft(harnessUrl, id);
      imports.sent(selected);
      setRunning(true); scrollToBottom();
      // The bubble now stays (showing Steering/Queued) until the message is written into the chat.
      // Safety net only: drop it after 10 min if the chat never shows it (e.g. the session was reset).
      setTimeout(() => setSending(s => s.filter(x => x.key !== key)), 600_000);
    } catch (e) {
      setSending(s => s.filter(x => x.key !== key));
      // The connection dropped mid-send: don't lose it — move it to the outbox (same request id, so no duplicate).
      if (isTransportError(e) && harnessUrl) {
        try { await queueOffline(content, parts, mode, key, selected); return; } catch { /* fall through to restore */ }
      }
      setDraft(d => d.trim() ? d : content);
      imports.setItems(current => [...selected, ...current]);
      setError(errorMessage(e));
    }
  };
  const outboxMenu = useCallback((item: OutboxItem) => {
    menu({ title: item.error ? 'Couldn’t send' : 'Waiting to send', subtitle: item.error ?? (item.text.length > 90 ? `${item.text.slice(0, 90)}…` : item.text), actions: [
      ...(item.error ? [{ label: 'Try Again', icon: 'refresh-outline' as const, onPress: () => { void updateOutbox({ ...item, error: undefined }).then(() => flushOutbox()); } }] : []),
      { label: 'Edit', icon: 'create-outline', detail: 'Move it back into the message box', onPress: () => { void removeOutbox(item.id).then(() => setDraft(d => d.trim() ? `${d}\n${item.text}` : item.text)); } },
      { label: 'Delete', icon: 'trash-outline', destructive: true, onPress: () => { void removeOutbox(item.id); } },
    ] });
  }, [menu, flushOutbox, setDraft]);
  // Drop a Sending… bubble as soon as the Harness has it: the durable user message (or queue row)
  // carries source.rpcId = our request id.
  const projectionValues = session?.projections?.values;
  const echoed = useMemo(() => {
    const ids = new Set<string>();
    for (const e of records) { const src: any = (e.data as any)?.source ?? (e.data as any)?.message?.source; if (src?.rpcId) ids.add(String(src.rpcId)); }
    return ids; // messages already written into the chat
  }, [records]);
  const inboxState = useMemo(() => {
    const inbox = (projectionValues as any)?.inbox; const m = new Map<string, 'steering' | 'queued'>();
    for (const x of inbox?.['next-step'] ?? []) if (x?.source?.rpcId) m.set(String(x.source.rpcId), 'steering');
    for (const x of inbox?.['next-turn'] ?? []) if (x?.source?.rpcId) m.set(String(x.source.rpcId), 'queued');
    return m;
  }, [projectionValues]);
  // A bubble stays while the message is only on this phone (uploading/delivering). Once the Harness
  // has it, the queue panel (steering/queued) or the chat itself shows it.
  const pendingSends = sending.filter(s => !echoed.has(s.key) && !outbox.some(o => o.id === s.key));
  // An outbox message the Harness already accepted (its request id is echoed) is just waiting for the
  // outbox to notice; don't show it twice.
  const visibleOutbox = outbox.filter(o => !echoed.has(o.id) && !inboxState.has(o.id));
  // Stop = cancel the running turn. The Harness keeps queued messages (session/cancel keeps the inbox)
  // but does not start a turn for them, so they'd sit in the queue. Expected behaviour (user): the
  // next queued message goes in as the next prompt. So after the cancel lands and the agent is idle,
  // send the head of the queue; the Harness runs the rest of the queue after it.
  const resumeQueue = useRef(0); // deadline (ms) while waiting to send the next queued message
  const stopTurn = async () => {
    if (!client) return;
    notify.markStoppedByMe(id);
    try { await client.request('session/cancel', { sessionId: id }); } catch (e) { setError(errorMessage(e)); return; }
    resumeQueue.current = Date.now() + 15000;
  };
  // Once the Harness reports the agent idle (live status), send the head of the queue.
  const liveRunning = !!session?.running;
  const queueHead = (((session?.projections?.values as any)?.inbox?.['next-turn'] ?? []) as any[]).map(toQueueItem).find(Boolean) ?? null;
  useEffect(() => {
    if (!resumeQueue.current || liveRunning || !client) return;
    const live = Date.now() < resumeQueue.current; resumeQueue.current = 0;
    if (!live || !queueHead) return;
    runQueuedNow(client, id, queueHead).then(() => setRunning(true), e => setError(errorMessage(e)));
  }, [liveRunning, client, id, queueHead]);
  const loadingOlder = useRef(false); const [olderBusy, setOlderBusy] = useState(false);
  // Load older messages: from the phone's event DB when it already has them (background backfill),
  // otherwise one page from the Harness (stored in full). The screen only keeps lite copies.
  // Load the next older page. Prefer the phone's own event store; if it doesn't reach further back,
  // ask the Harness. A page that only adds hidden events (tool steps fold into a group, system rows)
  // used to look like "nothing loaded" and onEndReached never fired again, so keep paging until at
  // least one new visible row appears or the start of the session is reached.
  const older = async () => {
    if (!client || !records.length || loadingOlder.current) return; loadingOlder.current = true; setOlderBusy(true);
    try {
      const visibleBefore = rows.length;
      let more = hasMore;
      for (let round = 0; round < 6; round++) {
        const before = history.current.records[0]?.seq ?? records[0].seq;
        const cov = await coverage(harnessUrl, id);
        let full: WireEvent[] = [];
        if (cov && cov.low < before) {
          full = await eventsBetween(harnessUrl, id, Math.max(cov.low, before - 400), before - 1);
          more = full.length > 0 ? (!cov.complete || full[0].seq > cov.low) : !cov.complete;
        }
        if (!full.length) {
          const page = await client.request('session/page', { address, throughSeq: cursor, beforeSeq: before, maxMessages: 30 });
          full = page.records.filter((r: Frame) => r.type === 'event').map((r: Frame) => r.event);
          more = !!page.hasMore && full.length > 0; void putEvents(harnessUrl, id, full, { reachedStart: !page.hasMore }).catch(() => {});
        }
        const merged = new Map(history.current.records.map(e => [e.seq, e])); for (const e of full) merged.set(e.seq, liteEvent(e));
        history.current = { ...history.current, records: [...merged.values()].sort((x, y) => x.seq - y.seq), hasMore: more, savedAt: Date.now() };
        const visibleNow = foldTurns(history.current.records, buildTranscript(history.current.records)).length;
        if (!more || visibleNow > visibleBefore) break;
      }
      setRecords(history.current.records); setHasMore(more); await writeHistory(harnessUrl, id, history.current);
    } catch (e) { setError(errorMessage(e)); } finally { loadingOlder.current = false; setOlderBusy(false); }
  };
  // Pinch-to-browse prompts (turnOutline) and jump-to-turn.
  const [promptsOpen, setPromptsOpen] = useState(false); const [pendingJump, setPendingJump] = useState<number | null>(null);
  const [highlight, setHighlight] = useState('');
  const outline = useMemo(() => outlineOf(session?.projections?.values as Record<string, any> | undefined), [session?.projections?.values]);
  useEffect(() => { seedTimes(id, records); }, [id, records]);
  const hasOutline = outline.length > 0;
  const openPrompts = useCallback(() => { if (hasOutline) setPromptsOpen(true); }, [hasOutline, setPromptsOpen]);
  const closePrompts = useCallback(() => setPromptsOpen(false), [setPromptsOpen]);
  const pinch = usePinch({ onPinchIn: openPrompts, onPinchOut: closePrompts });
  const jumpTo = useCallback(async (entry: OutlineEntry) => {
    // Load history back through the turn's turn/start seq if it is not in memory yet.
    if (client && records.length && records[0].seq > entry.seq) {
      try {
        const page = await client.request('session/page', { address, throughSeq: cursor, beforeSeq: records[0].seq, maxMessages: 200, turnWindow: undefined });
        const merged = new Map(history.current.records.map(e => [e.seq, e]));
        for (const r of page.records) if (r.type === 'event') merged.set(r.event.seq, liteEvent(r.event));
        void putEvents(harnessUrl, id, page.records.filter((r: Frame) => r.type === 'event').map((r: Frame) => r.event)).catch(() => {});
        // Page further back until the turn is covered (bounded).
        let hasOlder = page.hasMore; let guard = 0;
        while (hasOlder && Math.min(...merged.keys()) > entry.seq && guard++ < 20) {
          const next = await client.request('session/page', { address, throughSeq: cursor, beforeSeq: Math.min(...merged.keys()), maxMessages: 200 });
          for (const r of next.records) if (r.type === 'event') merged.set(r.event.seq, liteEvent(r.event));
          void putEvents(harnessUrl, id, next.records.filter((r: Frame) => r.type === 'event').map((r: Frame) => r.event), { reachedStart: !next.hasMore }).catch(() => {});
          hasOlder = next.hasMore;
        }
        history.current = { ...history.current, records: [...merged.values()].sort((a, b) => a.seq - b.seq), hasMore: hasOlder, savedAt: Date.now() };
        setRecords(history.current.records); setHasMore(hasOlder);
        void writeHistory(harnessUrl, id, history.current).catch(() => {});
      } catch (e) { setError(errorMessage(e)); return; }
    }
    setPendingJump(entry.seq);
  }, [client, records, id, cursor, harnessUrl, address, setRecords]);
  useEffect(() => {
    if (pendingJump === null) return;
    // The turn's prompt row: the oldest user row at/after the turn/start seq (data is newest-first).
    let index = -1;
    for (let i = data.length - 1; i >= 0; i--) if (data[i].kind === 'user' && Number(data[i].id) >= pendingJump) { index = i; break; }
    if (index < 0) return;
    const rowId = data[index].id;
    const t1 = setTimeout(() => {
      setPendingJump(null); atBottom.current = false; userScrolled.current = true; jumpShown.current = true; setJumpVisible(true); setHighlight(rowId);
      list.current?.scrollToIndex({ index, viewPosition: 0.35, animated: true });
    }, 0);
    const t2 = setTimeout(() => setHighlight(''), 1900);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [pendingJump, data]);
  const working = running || !!session?.running;
  useEffect(() => {
    if (shown.current || !rows.length) return;
    shown.current = true;
    Animated.timing(fade, { toValue: 1, duration: 160, easing: Easing.out(Easing.quad), useNativeDriver: true }).start();
  }, [rows.length, fade]);
  const workspace = session?.cwd ? session.cwd.split('/').filter(Boolean).pop() : undefined;
  const subtitle = [workspace, status === 'connected' ? (working ? 'Working…' : undefined) : 'Offline'].filter(Boolean).join(' · ');
  const toLatest = () => scrollToBottom();
  const goBack = useCallback(() => { if (embedded) return; if (router.canGoBack()) router.back(); else router.replace('/'); }, [embedded]);
  // Back (or Esc) with a panel open beside the chat: close the file, then go up a folder, then close the panel.
  const filesBack = useRef<() => boolean>(null); const panelBack = useRef<() => boolean>(() => false);
  useEffect(() => { panelBack.current = () => {
    if (!side || !detailsBeside) return false;
    if (side.kind === 'files' && side.file) setSide({ ...side, file: undefined });
    else if (!(side.kind === 'files' && filesBack.current?.())) setSide(null);
    return true;
  }; });
  const paneFocused = useIsFocused();
  useEffect(() => {
    if (!paneFocused) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => panelBack.current());
    return () => sub.remove();
  }, [paneFocused]);
  // Physical keyboard: arrows and paging scroll the chat (the list is inverted: a larger offset is older).
  const screenFocused = useIsFocused(); const zone = useZone();
  const keyScroll = useRef({ at: 0, to: 0, max: Infinity, page: 500 });
  const scrollKey = (step: (page: number) => number, { state, repeat }: { state: string; repeat: boolean }) => {
    if (state !== 'idle') Keyboard.dismiss();
    const k = keyScroll.current; const now = Date.now();
    // While an animated scroll is still running, continue from its target.
    const to = Math.min(k.max, Math.max(0, (now - k.at < 300 ? k.to : scrollY.current) + step(k.page)));
    k.at = now; k.to = to; userScrolled.current = true; markInteraction(600);
    list.current?.scrollToOffset({ offset: to, animated: !repeat });
  };
  useShortcuts({
    up: { when: 'empty', run: e => scrollKey(() => 110, e) }, down: { when: 'empty', run: e => scrollKey(() => -110, e) },
    pageup: { when: 'empty', run: e => scrollKey(p => p * 0.85, e) }, pagedown: { when: 'empty', run: e => scrollKey(p => -p * 0.85, e) },
    home: { when: 'empty', run: e => scrollKey(() => Infinity, e) }, end: { when: 'empty', run: () => scrollToBottom() },
  }, screenFocused && (!embedded || zone === 'chat'));
  useShortcuts({ escape: { when: 'always', run: ({ state }) => {
    if (embedded && getZone() === 'list') return false;
    if (state !== 'idle') { Keyboard.dismiss(); setZone('chat'); } else if (!panelBack.current()) goBack();
  } } }, screenFocused);
  useShortcuts({ left: { when: 'empty', run: () => { Keyboard.dismiss(); goBack(); } } }, screenFocused && !embedded);
  const chat = <SwipeBack onBack={goBack} enabled={!promptsOpen && !embedded}><Screen edges={['top', 'bottom']}>
    <KeyboardAvoidingView onLayout={e => diagnostic('chat.layout', { ...e.nativeEvent.layout })} style={{ flex: 1 }} behavior="padding">
      <GlassTarget target={target}>
        <GestureDetector gesture={pinch.pinch}><View style={{ flex: 1 }} collapsable={false}>
        {historyState === 'loading' && !rows.length ? <View style={{ flex: 1, paddingHorizontal: 14, paddingTop: 62 }}><SkeletonChat /></View>
        : !rows.length && !working && !outbox.length ? <View style={{ flex: 1, justifyContent: 'center', paddingTop: 62 }}><Empty icon="sparkles-outline" title="New Session" detail="Describe a task or ask a question. Your Harness does the rest." /></View>
        : <Animated.View style={{ flex: 1, opacity: fade }}><ChatScrollContext.Provider value={chatScroll}><StepDetailContext.Provider value={steps}><MessageDirContext.Provider value={session?.cwd ?? null}><MessageLinkContext.Provider value={openFileLink}><GestureDetector gesture={pinch.list}><FlatList ref={list} inverted data={data} keyExtractor={x => x.id}
          // Inverted: the footer renders at the visual bottom (live text, pending requests), the header at the top.
          maintainVisibleContentPosition={anchorHolds ? undefined : MVCP}
          initialNumToRender={14} maxToRenderPerBatch={12} windowSize={11} removeClippedSubviews={Platform.OS === 'android'}
          onScrollBeginDrag={() => { userScrolled.current = true; markInteraction(); }} onMomentumScrollEnd={() => markInteraction(400)}
          onScroll={e => { const y = e.nativeEvent.contentOffset.y; scrollY.current = y; keyScroll.current.max = Math.max(0, e.nativeEvent.contentSize.height - e.nativeEvent.layoutMeasurement.height); keyScroll.current.page = e.nativeEvent.layoutMeasurement.height; markInteraction(600); if (!userScrolled.current) return; atBottom.current = y < 100; const show = y > 300; if (show !== jumpShown.current) { jumpShown.current = show; setJumpVisible(show); } }} scrollEventThrottle={16}
          onEndReached={() => { if (hasMore) void older(); }} onEndReachedThreshold={1.2}
          onScrollToIndexFailed={info => { list.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false }); setTimeout(() => list.current?.scrollToIndex({ index: info.index, viewPosition: 0.35, animated: true }), 120); }}
          keyboardDismissMode="interactive" keyboardShouldPersistTaps="handled"
          contentContainerStyle={[{ paddingHorizontal: 14, paddingTop: 10, paddingBottom: hasMore ? 0 : 62 }, readable(wide)]}
          ListHeaderComponent={<View style={{ gap: 12, marginBottom: 2 }}>{[...visibleOutbox].reverse().map(o => <Pressable key={o.id} accessibilityRole="button" accessibilityLabel={o.error ? `Couldn’t send: ${o.text}` : `Waiting to send: ${o.text}`} accessibilityHint="Tap for options" onPress={() => outboxMenu(o)} style={({ pressed }) => ({ marginTop: 12, marginLeft: 40, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 17, backgroundColor: colors.bubble, borderWidth: 1, borderStyle: 'dashed', borderColor: o.error ? colors.danger : colors.border, opacity: pressed ? 0.6 : 0.85 })}><View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginBottom: 2 }}><Ionicons name={o.error ? 'alert-circle-outline' : connected ? 'arrow-up-circle-outline' : 'time-outline'} size={12} color={o.error ? colors.danger : colors.muted} /><T style="caption2" color={o.error ? 'danger' : 'secondary'}>{o.error ? 'Couldn’t send · tap for options' : connected ? 'Sending…' : 'Waiting for connection'}</T></View><T style="footnote" numberOfLines={6}>{o.text}</T></Pressable>)}{pendingSends.map(s => <SendingBubble key={s.key} text={s.text} status={sendStatus(s, inboxState.get(s.key))} progress={s.progress} />)}{pending.filter(p => p.agentId === id).map(p => (planReviewOf(p) ? <PlanReview key={p.eventId} frame={p} /> : <PendingRequest key={p.eventId} frame={p} />))}{hasLive ? <LiveReply text={liveText} /> : working && status === 'connected' ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4, marginTop: 12 }}><Dots size="sm" /><T style="footnote" color="secondary">Working…</T></View> : null}</View>}
          ListFooterComponent={hasMore ? <View style={{ alignItems: 'center', paddingTop: 66, paddingBottom: 8 }}>{olderBusy ? <View accessibilityLabel="Loading earlier messages" style={{ height: 34, justifyContent: 'center' }}><Dots size="sm" /></View> : <Pressable accessibilityRole="button" accessibilityLabel="Load earlier messages" onPress={() => void older()} hitSlop={8} style={({ pressed }) => ({ height: 34, paddingHorizontal: 14, borderRadius: 17, flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: pressed ? colors.state : colors.panel, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border })}><Ionicons name="arrow-up" size={13} color={colors.muted} /><T style="caption1" color="secondary">Load earlier messages</T></Pressable>}</View> : null}
          renderItem={({ item, index }) => { const above = data[index + 1]; const quiet = (k?: string) => k === 'tool' || k === 'context' || k === 'system'; const gap = !above ? 0 : quiet(item.kind) && quiet(above.kind) ? 2 : 12; return <View style={{ marginTop: gap }}><ChatRow row={item} highlighted={highlight === item.id} onUserAction={client && status === 'connected' ? onUserAction : undefined} onReplyAction={onReplyAction} /></View>; }} /></GestureDetector></MessageLinkContext.Provider></MessageDirContext.Provider></StepDetailContext.Provider></ChatScrollContext.Provider></Animated.View>}
        </View></GestureDetector>
        <ScrollEdge height={56} />
        {jumpVisible ? <View pointerEvents="box-none" style={{ position: 'absolute', bottom: 10, left: 0, right: 0, alignItems: 'center' }}><Pressable accessibilityRole="button" accessibilityLabel="Scroll to latest message" onPress={toLatest} hitSlop={4}><Glass radius={18} interactive style={{ width: 36, height: 36, alignItems: 'center', justifyContent: 'center' }}><Ionicons name="arrow-down" size={18} color={colors.text} /></Glass></Pressable></View> : null}
      </GlassTarget>
      <ErrorNotice message={deviceOffline && /network|offline|connect/i.test(error) ? '' : error} />
      <View style={readable(wide)}><GlassTargetProvider value={target}>
        {/* Only when actually disconnected: while Live, cached rows are just the brief warm-up before the fresh history arrives. */}
        {/* Live but the latest history is still in flight: show a sync state, not the offline warning. */}
        {syncingLive ? <View accessibilityRole="progressbar" accessibilityLabel="Syncing latest messages" accessibilityLiveRegion="polite" style={{ marginHorizontal: 12, marginBottom: 6, paddingVertical: 8, paddingHorizontal: 10, borderRadius: 10, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.panel, borderWidth: 0.5, borderColor: colors.glassEdge }}><Dots size="sm" /><T style="caption1" color="secondary">Syncing latest messages…</T></View> : null}
        {offlineCache ? <View accessibilityRole="alert" style={{ marginHorizontal: 12, marginBottom: 6, padding: 10, borderRadius: 10, flexDirection: 'row', gap: 8, backgroundColor: colors.panel, borderWidth: 0.5, borderColor: colors.warning }}><Ionicons name="warning-outline" size={18} color={colors.warning} /><View style={{ flex: 1 }}><T style="caption1" weight="600" color={colors.warning}>{deviceOffline ? 'Device offline · Local cache' : 'Showing local cache'}</T><T style="caption1" color="secondary">Connect to your Harness to get the latest chat data.</T></View></View> : null}
        {!isSubagent ? <JobsChip sessionId={id} /> : null}
        <ComposerContext sessionId={id} running={running} values={(session?.projections?.values as Record<string, any>) ?? {}} onRestore={text => setDraft(d => d.trim() ? `${d}\n${text}` : text)} />
        {readOnly ? <View style={{ marginHorizontal: 12, marginBottom: 10, padding: 12, borderRadius: 16, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.fill }}><Ionicons name="git-branch-outline" size={16} color={colors.muted} /><View style={{ flex: 1 }}><T style="caption1" color="secondary">One-shot subagent — it ran once for its parent and can’t take new messages.</T></View></View> : <ChatComposer sessionId={id} imports={imports.items} onImport={c => void imports.pick(c)} onAttachMedia={a => void imports.addAssets(a)} onRemoveImport={imports.remove} onRetryImport={imports.retry} draft={draft} onChange={setDraft} onSend={mode => void send(mode)} running={working} busy={false} disabled={false} offline={!connected} onStop={stopTurn}  />}
      </GlassTargetProvider></View>
      <View pointerEvents="box-none" style={{ position: 'absolute', top: 0, left: 0, right: 0 }}>
        <GlassTargetProvider value={target}>
          <Header title={session ? (isSubagent ? sub.label : sessionTitle(session)) : 'Session'} subtitle={isSubagent ? `Subagent${readOnly ? ' · one-shot' : ''}${subtitle ? ` · ${subtitle}` : ''}` : subtitle || undefined} back={!embedded}>
            {isSubagent && session?.parentSessionId ? <IconButton icon="git-branch-outline" size={18} label="Open parent session" onPress={() => pane ? pane.select(session.parentSessionId!) : router.push({ pathname: '/thread/[id]', params: { id: session.parentSessionId!, harness: harnessUrl } })} /> : null}
            {outline.length ? <IconButton icon="list-outline" size={18} label="Prompts" onPress={() => setPromptsOpen(true)} /> : null}
            <IconButton icon="folder-open-outline" size={18} label="Files" onPress={() => detailsBeside ? setSide(p => p?.kind === 'files' ? null : { kind: 'files', key: Date.now() }) : router.push({ pathname: '/files', params: { sessionId: id, root: session?.cwd } })} />
            <IconButton icon="terminal-outline" size={18} label="Terminal" onPress={() => detailsBeside ? setSide(p => p?.kind === 'terminal' ? null : { kind: 'terminal' }) : router.push({ pathname: '/terminal', params: { sessionId: id } })} />
            <IconButton icon={detailsBeside && detailsOpen ? 'close' : 'ellipsis-horizontal'} size={18} label={detailsBeside && detailsOpen ? 'Hide session details' : 'Session details'} onPress={() => detailsBeside ? setSide(p => p?.kind === 'details' ? null : { kind: 'details' }) : router.push({ pathname: '/thread/details', params: { id } })} />
          </Header>
        </GlassTargetProvider>
      </View>
    </KeyboardAvoidingView>
    <SelectTextSheet text={selectText} onClose={() => setSelectText(null)} />
    <PromptIndex sessionId={id} outline={outline} visible={promptsOpen} onClose={() => setPromptsOpen(false)} onJump={e => void jumpTo(e)} />
  </Screen></SwipeBack>;
  // One tree with or without a panel, so opening one doesn't remount the chat.
  if (!detailsBeside) return chat;
  const close = () => setSide(null);
  return <View style={{ flex: 1, flexDirection: 'row', backgroundColor: colors.bg }}>
    <View style={{ flex: 1 }}>{chat}</View>
    {side ? <View style={{ width: side.kind === 'details' ? DETAILS_WIDTH : toolPanelWidth(winW), borderLeftWidth: StyleSheet.hairlineWidth, borderLeftColor: colors.border }}>
      {side.kind === 'details' ? <DetailsPane id={id} panel onClose={close} />
        : side.kind === 'terminal' ? <TerminalPane sessionId={id} panel onClose={close} />
        : <>
          {/* The folder stays loaded behind an open file, so Back returns to the same place. */}
          <View style={{ flex: 1, display: side.file ? 'none' : 'flex' }}><FilesPane key={side.key} sessionId={id} root={session?.cwd} dir={side.dir} focus={side.focus} backRef={filesBack} panel onClose={close} onOpenFile={(path, size) => setSide({ ...side, file: { path, size: size === undefined ? undefined : String(size) } })} /></View>
          {side.file ? <FilePane key={side.file.path} sessionId={id} path={side.file.path} size={side.file.size} panel onClose={() => setSide({ ...side, file: undefined })} /> : null}
        </>}
    </View> : null}
  </View>;
}
