import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Loading } from '../components/Loader';
import Ionicons from '@expo/vector-icons/Ionicons';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { router, useLocalSearchParams } from 'expo-router';
import { randomUUID } from 'expo-crypto';
import { useApp } from '../state/app';
import { useDialog } from '../components/Dialog';
import { Empty, ErrorNotice, PaneHeader, IconButton, Screen, T } from '../components/ui';
import { errorMessage } from '../lib/harness';
import { openTerminal, type TerminalConnection } from '../lib/terminalStream';
import * as SecureStore from 'expo-secure-store';
import { anyMod, applyMods, keyBytes, NO_MODS, type Mods } from '../lib/termKeys';
import { EXPANDED_KEY, TerminalKeys, type TermKey } from '../components/TerminalKeys';
import { XTerm, type XTermHandle } from '../components/XTerm';

type TermInfo = { id: string; title: string; cwd: string; state: 'running' | 'exited' | 'failed'; exitCode: number | null; shell?: { name: string } };
const COLS = 80, ROWS = 24;
type KeyIcon = React.ComponentProps<typeof MaterialCommunityIcons>['name'];
/**
 * Extra keys above the keyboard. `icon` keys show a keyboard icon (their `label` is the spoken name);
 * symbol keys (| ~ / -) show the character itself, since that's what gets typed.
 */

const FONT_KEY = 'dsh.terminal.fontSize';

/** Workspace terminal over the official terminal API (create / follow / write / resize / close). */
export default function Terminal() {
  const { sessionId } = useLocalSearchParams<{ sessionId: string }>();
  return <TerminalPane sessionId={sessionId} />;
}

export function TerminalPane({ sessionId, panel, onClose }: { sessionId: string; panel?: boolean; onClose?: () => void }) {
  const { client, colors, status } = useApp();
  const dialog = useDialog();
  const [terms, setTerms] = useState<TermInfo[] | null>(null); const [active, setActive] = useState<string>(''); const [error, setError] = useState('');

  useEffect(() => {
    if (!client) return; let active = true;
    client.call<TermInfo[]>('terminal/list', { sessionId }).then(list => { if (!active) return; setTerms(list); setActive(a => (a && list.some(t => t.id === a) ? a : list[0]?.id ?? '')); })
      .catch(e => { if (active) { setError(errorMessage(e)); setTerms([]); } });
    return () => { active = false; };
  }, [client, sessionId]);

  const create = async () => {
    if (!client) return; setError('');
    try { const info = await client.call<TermInfo>('terminal/create', { agentId: sessionId, request: { id: `term-${randomUUID().slice(0, 8)}`, cols: COLS, rows: ROWS } }); setTerms(t => [...(t ?? []), info]); setActive(info.id); }
    catch (e) { setError(errorMessage(e)); }
  };
  const close = async (t: TermInfo) => {
    if (!await dialog.confirm({ title: `Close ${t.title}?`, message: 'This ends the shell process on the Harness. Anything still running in it stops.', confirm: 'Close Terminal', destructive: true, icon: 'terminal-outline' })) return;
    // Optimistic: the Harness takes ~1 s to reap the shell, so drop the tab now and restore it only if the close fails.
    const before = terms;
    setTerms(ts => ts?.filter(x => x.id !== t.id) ?? ts);
    setActive(a => (a === t.id ? before?.find(x => x.id !== t.id)?.id ?? '' : a));
    client?.call('terminal/close', { agentId: sessionId, id: t.id }).catch(e => { setTerms(before); setActive(t.id); setError(`Couldn’t close ${t.title}: ${errorMessage(e)}`); });
  };

  return <Screen edges={panel ? ['top', 'bottom'] : undefined}>
    <PaneHeader title="Terminal" panel={panel} onClose={onClose} onExpand={() => { onClose?.(); router.push({ pathname: '/terminal', params: { sessionId } }); }}><IconButton icon="add" size={20} label="New terminal" onPress={() => void create()} disabled={!client || status !== 'connected'} /></PaneHeader>
    {terms && terms.length ? <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ paddingHorizontal: 12, gap: 6, paddingBottom: 8 }}>
      {terms.map(t => { const on = t.id === active; return <Pressable key={t.id} accessibilityRole="tab" accessibilityState={{ selected: on }} onPress={() => setActive(t.id)} onLongPress={() => close(t)} style={{ height: 30, flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 10, paddingRight: 4, borderRadius: 8, boxShadow: on ? `inset 0 1px 0 ${colors.rim}` : undefined, backgroundColor: on ? colors.state : 'transparent', borderWidth: StyleSheet.hairlineWidth, borderColor: on ? colors.glassEdge : colors.border }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: t.state === 'running' ? colors.live : colors.tertiary }} />
        <T style="caption1" weight={on ? '600' : '400'}>{t.title}</T>
        <Pressable accessibilityRole="button" accessibilityLabel={`Close ${t.title}`} hitSlop={8} onPress={() => close(t)} style={{ padding: 4 }}><Ionicons name="close" size={12} color={colors.muted} /></Pressable>
      </Pressable>; })}
    </ScrollView> : null}
    <ErrorNotice message={error} />
    {terms === null ? <Loading label="Connecting to terminals…" /> : !terms.length ? <View style={{ flex: 1, justifyContent: 'center', gap: 16 }}>
      <Empty icon="terminal-outline" title="No Terminals" detail="Open a shell in this session’s workspace. It keeps running on the Harness until you close it." />
      <Pressable accessibilityRole="button" onPress={() => void create()} style={({ pressed }) => ({ alignSelf: 'center', height: 44, paddingHorizontal: 20, borderRadius: 11, flexDirection: 'row', gap: 8, alignItems: 'center', backgroundColor: colors.text, opacity: pressed ? 0.7 : 1 })}><Ionicons name="add" size={18} color={colors.bg} /><T style="footnote" weight="600" color={colors.bg}>New Terminal</T></Pressable>
    </View> : active ? <TerminalView key={active} sessionId={sessionId} id={active} onState={info => setTerms(ts => ts?.map(t => t.id === info.id ? { ...t, ...info } : t) ?? ts)} /> : null}
  </Screen>;
}

function TerminalView({ sessionId, id, onState }: { sessionId: string; id: string; onState: (info: TermInfo) => void }) {
  const { client, colors } = useApp();
  const term = useRef<XTermHandle>(null);
  const conn = useRef<TerminalConnection | null>(null);
  const [state, setState] = useState<TermInfo['state']>('running'); const [error, setError] = useState('');
  const [fontSize, setFontSize] = useState(12); const [mods, setMods] = useState<Mods>(NO_MODS);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => { void SecureStore.getItemAsync(EXPANDED_KEY).then(v => { if (v === '1') setExpanded(true); }).catch(() => {}); }, []);
  const toggleExpanded = () => setExpanded(e => { void SecureStore.setItemAsync(EXPANDED_KEY, e ? '0' : '1').catch(() => {}); return !e; });

  const [ready, setReady] = useState(false);
  const pending = useRef<string[]>([]); const snapshot = useRef<string | null>(null); const readyRef = useRef(false); const lastSize = useRef<[number, number] | null>(null);
  const onStateRef = useRef(onState);
  useEffect(() => { onStateRef.current = onState; }, [onState]);
  useEffect(() => { void SecureStore.getItemAsync(FONT_KEY).then(v => { const n = Number(v); if (n >= 8 && n <= 24) { setFontSize(n); term.current?.setFontSize(n); } }).catch(() => {}); }, []);

  useEffect(() => {
    if (!client) return;
    // Output is buffered until xterm reports ready, then flushed in order.
    const out = (fn: (t: XTermHandle) => void, raw: () => void) => { if (term.current && readyRef.current) fn(term.current); else raw(); };
    const c = openTerminal(client, sessionId, id, f => {
      // A (re)attach starts input numbering over; send the current size again on the fresh stream.
      if (f.type === 'snapshot') { const size = lastSize.current; if (size) setTimeout(() => conn.current?.resize(size[0], size[1]), 0); setState(f.info?.state ?? 'running'); out(t => t.reset(f.screen ?? ''), () => { snapshot.current = f.screen ?? ''; pending.current = []; }); }
      else if (f.type === 'output') out(t => t.write(f.data ?? ''), () => pending.current.push(f.data ?? ''));
      else if (f.type === 'state') { setState(f.info?.state); onStateRef.current(f.info); }
      else if (f.type === 'stream-error') setError(f.error?.message ?? 'Terminal stream ended.');
      if (f.type === 'snapshot' || f.type === 'output') setError('');
    });
    conn.current = c;
    return () => { c.close(); if (conn.current === c) conn.current = null; };
  }, [client, sessionId, id]);
  const onReady = () => {
    readyRef.current = true; setReady(true);
    if (snapshot.current !== null) term.current?.reset(snapshot.current);
    for (const d of pending.current) term.current?.write(d);
    snapshot.current = null; pending.current = [];
  };

  // Writes must reach the PTY in order. Each keystroke used to be its own request, and parallel
  // requests can land out of order ("clear" -> "celar"), so queue them: one request in flight,
  // and anything typed meanwhile is batched into the next request.
  const outbox = useRef({ buf: '', busy: false });
  const flush = useCallback(async () => {
    const o = outbox.current; if (o.busy || !o.buf || !client) return;
    o.busy = true;
    try {
      while (o.buf) { const data = o.buf; o.buf = ''; if (!conn.current) throw new Error('Terminal not connected.'); await conn.current.write(data); }
    } catch (e) { setError(errorMessage(e)); o.buf = ''; } finally { o.busy = false; }
  }, [client]);
  const send = (data: string) => { if (!client || state !== 'running') return; outbox.current.buf += data; void flush(); };
  // Sticky modifiers apply to the next typed character or tapped key, then release.
  const onInput = (data: string) => {
    if (anyMod(mods) && data.length === 1) { send(applyMods(data, mods)); setMods(NO_MODS); return; }
    send(data);
  };
  const pressKey = (k: TermKey) => {
    send(k.text ? applyMods(k.text, mods) : keyBytes(k.id, mods));
    if (anyMod(mods)) setMods(NO_MODS);
  };
  const resizeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onResize = (cols: number, rows: number) => { clearTimeout(resizeTimer.current); resizeTimer.current = setTimeout(() => { lastSize.current = [cols, rows]; conn.current?.resize(cols, rows); }, 120); };
  const zoom = (d: number) => setFontSize(f => { const n = Math.max(8, Math.min(24, f + d)); term.current?.setFontSize(n); void SecureStore.setItemAsync(FONT_KEY, String(n)).catch(() => {}); return n; });

  return <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 4, paddingHorizontal: 10, paddingBottom: 6 }}>
      <T style="caption2" color="tertiary">{`${fontSize}px`}</T>
      <Mini icon="format-font-size-decrease" a11y="Smaller text" onPress={() => zoom(-1)} />
      <Mini icon="format-font-size-increase" a11y="Larger text" onPress={() => zoom(1)} />
      <Mini icon="keyboard-outline" a11y="Show keyboard" onPress={() => term.current?.focus()} />
    </View>
    <View style={{ flex: 1, marginHorizontal: 10, borderRadius: 14, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
      <XTerm ref={term} fontSize={fontSize} dark={colors.dark} onInput={onInput} onResize={onResize} onReady={onReady} />
      {!ready ? <View style={{ position: 'absolute', inset: 0, backgroundColor: colors.bg }}><Loading label="Starting terminal…" /></View> : null}
      {state !== 'running' ? <View style={{ padding: 8, backgroundColor: colors.panel }}><T style="caption1" color={colors.warning} align="center">Shell {state}. Open a new terminal to continue.</T></View> : null}
    </View>
    <ErrorNotice message={error} />
    <TerminalKeys mods={mods} setMods={setMods} onKey={pressKey} expanded={expanded} onToggleExpanded={toggleExpanded} />
  </KeyboardAvoidingView>;
}

function Mini({ icon, a11y, onPress }: { icon: KeyIcon; a11y: string; onPress: () => void }) {
  const { colors } = useApp();
  return <Pressable accessibilityRole="button" accessibilityLabel={a11y} hitSlop={6} onPress={onPress} style={({ pressed }) => ({ height: 28, minWidth: 34, paddingHorizontal: 8, borderRadius: 8, boxShadow: `inset 0 1px 0 ${colors.rim}`, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.fill, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, opacity: pressed ? 0.5 : 1 })}><MaterialCommunityIcons name={icon} size={18} color={colors.text} /></Pressable>;
}
