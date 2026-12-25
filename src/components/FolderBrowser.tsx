import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Pressable, StyleSheet, TextInput, View } from 'react-native';
import { AboveKeyboard } from './AboveKeyboard';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useApp, useCatalog } from '../state/app';
import { useSessionList } from '../state/sessions';
import { useDialog } from './Dialog';
import { Button, ErrorNotice, IconButton, T } from './ui';
import { Loading, SkeletonRows } from './Loader';
import { ShellBrowser } from '../lib/shellBrowse';
import { errorMessage } from '../lib/harness';
import { asFolder, isFolderError, isNativeOnly, listDir, locate, matchEntries, parsePath, splitPath, type DirEntry, type DirListing, type DirMode, type Located } from '../lib/dirBrowse';

type Root = { sessionId: string; path: string; title: string };

/** Wait for a pause in typing before asking the Harness about a path. */
const TYPING_MS = 250;
type Item = { key: string; label: string } | { key: string; entry: DirEntry };

/**
 * Pick a folder on the Harness by typing its path, by tapping through folders, or both: the list follows the
 * path field, and tapping a folder adds it to the path. Uses the browse picker when the Harness offers it; otherwise browses
 * inside existing workspaces through the file API (see lib/dirBrowse.ts).
 */
export function FolderBrowser({ initial, confirmLabel, onPick, busy }: { initial?: string; confirmLabel: string; onPick: (path: string) => void; busy?: boolean }) {
  const { client, colors } = useApp(); const { workspaces } = useCatalog(); const sessions = useSessionList(); const dialog = useDialog();
  const [mode, setMode] = useState<DirMode | null>({ kind: 'browse' });
  const [text, setText] = useState(''); const [ready, setReady] = useState(false);
  /** Last folder reached with a full path; text without a leading slash searches inside it. */
  const [cwd, setCwd] = useState('/'); const [home, setHome] = useState('/');
  const [known, setKnown] = useState<Record<string, DirListing>>({});
  const [found, setFound] = useState<{ target: string; at: Located } | null>(null);
  const [error, setError] = useState(''); const [showHidden, setShowHidden] = useState(false); const [creating, setCreating] = useState(false);
  const [start, setStart] = useState<string | undefined>(initial || undefined); const [round, setRound] = useState(0);
  const cache = useRef(new Map<string, Promise<DirListing | null>>());

  // Roots for scoped mode: each workspace (or session cwd) with a session that can authorise reads.
  const roots = useMemo<Root[]>(() => {
    const seen = new Map<string, Root>();
    for (const w of workspaces as any[]) { const sid = (w.sessionIds ?? []).find((id: string) => sessions.some(s => s.sessionId === id)); if (w.path && sid && !seen.has(w.path)) seen.set(w.path, { sessionId: sid, path: w.path, title: w.title || w.path.split('/').pop() }); }
    for (const s of sessions) if (s.cwd && !seen.has(s.cwd)) seen.set(s.cwd, { sessionId: s.sessionId, path: s.cwd, title: s.cwd.split('/').filter(Boolean).pop() ?? s.cwd });
    return [...seen.values()].sort((a, b) => a.title.localeCompare(b.title));
  }, [workspaces, sessions]);

  // When the Harness only offers its desktop chooser, browse through a short-lived Harness shell
  // (whole file system, from /). It needs any existing thread to host the shell.
  const shellHost = useMemo(() => [...sessions].filter(x => x.origin !== 'subagent').sort((a, b) => b.updatedAt - a.updatedAt)[0]?.sessionId, [sessions]);
  const [shell, setShell] = useState<ShellBrowser | null>(null);
  const [shellState, setShellState] = useState<'idle' | 'starting' | 'failed'>('idle');
  useEffect(() => () => { void shell?.close(); }, [shell]);
  const startShell = useCallback(async () => {
    if (!client || !shellHost) { setMode(null); return; }
    setShellState('starting');
    const b = new ShellBrowser(client, shellHost);
    try { await b.open(); setShell(b); setShellState('idle'); setMode({ kind: 'shell', browser: b }); }
    catch (e) { void b.close(); setShellState('failed'); setError(errorMessage(e)); setMode(null); }
  }, [client, shellHost]);

  const load = useCallback((path: string): Promise<DirListing | null> => {
    if (!client || !mode) return Promise.resolve(null);
    if (mode.kind === 'scoped' && path !== mode.root && !path.startsWith(`${mode.root}/`)) return Promise.resolve(null);
    const hit = cache.current.get(path); if (hit) return hit;
    const task = listDir(client, mode, path).then(l => { setKnown(k => ({ ...k, [path]: l })); return l; }, e => { if (isFolderError(e)) return null; cache.current.delete(path); throw e; });
    cache.current.set(path, task); return task;
  }, [client, mode]);

  // First folder: the given one, else the Harness home.
  useEffect(() => {
    if (!client || !mode) return; let active = true;
    cache.current.clear();
    void (async () => {
      try {
        const l = await listDir(client, mode, start).catch(e => { if (start && isFolderError(e)) return listDir(client, mode); throw e; });
        if (!active) return;
        setKnown({ [l.path]: l }); setHome(l.home); setCwd(l.path); setFound(null); setError(''); setText(start && l.path !== start && l.path === l.home ? start : asFolder(l.path)); setReady(true);
      } catch (e) {
        if (!active) return;
        if (mode.kind === 'browse' && isNativeOnly(e)) void startShell(); else setError(errorMessage(e));
      }
    })();
    return () => { active = false; };
  }, [client, mode, start, startShell]);

  const typed = useMemo(() => parsePath(text, cwd, home), [text, cwd, home]);
  const full = /^([a-z]:|[/~])/i.test(text.trim());
  useEffect(() => {
    if (!ready) return; let active = true;
    const timer = setTimeout(() => void (async () => {
      try {
        await load(typed.dir); const at = await locate(load, typed.target);
        if (!active) return;
        setFound({ target: typed.target, at }); setError('');
        if (full && at.kind === 'here') setCwd(typed.target);
      } catch (e) { if (active) setError(errorMessage(e)); }
    })(), typed.name ? TYPING_MS : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [ready, load, typed, full, round]);

  const input = useRef<TextInput>(null); const list = useRef<FlatList<Item>>(null);
  const go = (p: string) => { setText(asFolder(p)); list.current?.scrollToOffset({ offset: 0, animated: false }); };
  const enterRoot = (r: Root) => { setReady(false); setStart(r.path); setMode({ kind: 'scoped', sessionId: r.sessionId, root: r.path }); };
  const canCreate = mode?.kind === 'browse' || mode?.kind === 'shell';
  const at = found?.target === typed.target ? found.at : null; const here = at?.kind === 'here' ? at.listing : null;
  const makeFolders = async (base: string, names: string[]) => {
    if (!client || !canCreate || creating) return;
    setCreating(true); setError('');
    try {
      let path = base;
      for (const name of names) path = mode?.kind === 'shell' ? await mode.browser.mkdir(path, name) : await client.call<string>('directoryPicker/createDirectory', { path, name });
      go(path);
    } catch (e) { setError(errorMessage(e)); }
    finally { cache.current.clear(); setCreating(false); setRound(r => r + 1); }
  };
  const newFolder = async () => {
    if (!here) return;
    const name = await dialog.prompt({ title: 'New Folder', message: `Create inside ${here.path}`, placeholder: 'Folder name', confirm: 'Create' });
    if (name) await makeFolders(here.path, [name]);
  };
  const matches = typed.name ? matchEntries(known[typed.dir]?.entries ?? [], typed.name, showHidden) : [];
  const inside = here ? matchEntries(here.entries, '', showHidden) : [];
  const others = here ? matches.filter(e => e.name !== typed.name) : matches;
  const items: Item[] = [
    ...(here && others.length ? [{ key: 'l:more', label: 'Also matching' }] : []), ...others.map(e => ({ key: `m:${e.path}`, entry: e })),
    ...(here && others.length ? [{ key: 'l:in', label: `Inside ${typed.name}` }] : []), ...inside.map(e => ({ key: `i:${e.path}`, entry: e })),
  ];
  const parent = typed.name ? null : splitPath(typed.target);
  const canGoUp = !!parent && !(mode?.kind === 'scoped' && typed.target === mode.root);
  const waiting = !error && !at && !items.length;
  // Enter opens the folder that is typed, or completes the best match.
  const submit = () => { if (here) { if (typed.name) go(typed.target); } else if (matches[0]) go(matches[0].path); };
  const status = error ? '' : here ? `${inside.length} folder${inside.length === 1 ? '' : 's'}${here.truncated ? ' (list cut short)' : ''}` : matches.length ? `${matches.length} match${matches.length === 1 ? '' : 'es'}` : at ? 'Not found' : 'Looking…';

  if (!mode && shellState === 'starting') return <View style={{ flex: 1 }}><Loading label="Opening the Harness file system…" /></View>;
  // Last resort (no thread to host a shell, or the shell failed): browse inside existing workspaces.
  if (!mode) return <View style={{ flex: 1 }}>
    <View style={{ paddingHorizontal: 14, paddingBottom: 8, gap: 4 }}>
      <T style="caption1" color="secondary">{shellHost ? 'Couldn’t open a shell on the Harness to browse its file system, so here are your workspaces instead.' : 'Start any session first so the app can browse the Harness file system. Meanwhile you can browse inside your workspaces.'}</T>
      {error ? <T style="caption1" color="danger">{error}</T> : null}
      {shellHost ? <Button title="Try Again" secondary onPress={() => void startShell()} /> : null}
    </View>
    <FlatList data={roots} keyExtractor={r => r.path} contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 12 }}
      ListEmptyComponent={<T style="footnote" color="secondary" align="center">No workspaces yet.</T>}
      renderItem={({ item }) => <Pressable accessibilityRole="button" onPress={() => enterRoot(item)} style={({ pressed }) => [s.row, { backgroundColor: pressed ? colors.fill : 'transparent' }]}>
        <Ionicons name="folder" size={18} color={colors.primary} />
        <View style={{ flex: 1 }}><T style="footnote" numberOfLines={1} styleOverride={{ fontSize: 14 }}>{item.title}</T><T style="caption2" color="tertiary" numberOfLines={1}>{item.path}</T></View>
        <Ionicons name="chevron-forward" size={13} color={colors.tertiary} />
      </Pressable>} />
  </View>;

  // Below the matches while there are any: you are probably still typing one of those names.
  const createCard = at?.kind === 'missing' ? <View accessibilityLiveRegion="polite" style={{ marginVertical: 6, padding: 12, gap: 10, borderRadius: 12, backgroundColor: colors.fill }}>
          <View style={{ gap: 2 }}><T style="footnote" weight="600">{`“${at.missing.join('/')}” doesn’t exist`}</T><T style="caption1" color="secondary">{canCreate ? `Create it inside ${at.base}?` : `There’s no such folder inside ${at.base}.`}</T></View>
          {canCreate ? <Button title={at.missing.length > 1 ? `Create ${at.missing.length} Folders` : 'Create Folder'} icon="add" secondary loading={creating} onPress={() => void makeFolders(at.base, at.missing)} /> : null}
        </View> : null;
  return <AboveKeyboard>
    <View style={{ paddingHorizontal: 12, gap: 2 }}>
      <View style={{ height: 42, borderRadius: 11, paddingLeft: 12, paddingRight: 2, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: colors.field, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.fieldEdge }}>
        <Ionicons name="folder-open-outline" size={16} color={colors.muted} />
        <TextInput ref={input} accessibilityLabel="Folder path" value={text} onChangeText={setText} editable={ready} placeholder={ready ? `Search in ${cwd}` : 'Folder path'} placeholderTextColor={colors.tertiary}
          autoCapitalize="none" autoCorrect={false} spellCheck={false} returnKeyType="go" submitBehavior="submit" onSubmitEditing={submit} style={{ flex: 1, height: 40, paddingVertical: 0, fontSize: 14, color: colors.text }} />
        {text ? <IconButton icon="close-circle" size={17} tint={colors.tertiary} label="Clear path" onPress={() => { setText(''); input.current?.focus(); }} /> : null}
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        {mode.kind === 'scoped' ? <Pressable accessibilityRole="button" onPress={() => { setMode(null); setReady(false); }} style={{ paddingVertical: 6, paddingRight: 10, flexDirection: 'row', alignItems: 'center', gap: 4 }}><Ionicons name="albums-outline" size={14} color={colors.primary} /><T style="footnote" color="secondary">Workspaces</T></Pressable> : null}
        <View style={{ flex: 1, paddingLeft: 4 }}><T style="caption1" color="secondary" numberOfLines={1}>{status}</T></View>
        {mode.kind !== 'scoped' ? <IconButton icon="home-outline" size={17} label="Go to home folder" onPress={() => go(home)} /> : null}
        <IconButton icon={showHidden ? 'eye-outline' : 'eye-off-outline'} size={17} label={showHidden ? 'Hide hidden folders' : 'Show hidden folders'} onPress={() => setShowHidden(v => !v)} />
        {canCreate ? <IconButton icon="add" size={19} label="New folder" onPress={() => void newFolder()} /> : null}
      </View>
    </View>
    <ErrorNotice message={error} />
    {waiting ? <View style={{ flex: 1, overflow: 'hidden' }}><SkeletonRows rows={8} indent={false} /></View> : <FlatList ref={list} style={{ flex: 1 }} data={items} keyExtractor={e => e.key} keyboardShouldPersistTaps="handled" initialNumToRender={20} contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 12 }}
      ListHeaderComponent={<>
        {canGoUp ? <Pressable accessibilityRole="button" accessibilityLabel="Up one folder" onPress={() => go(parent.dir)} style={({ pressed }) => [s.row, { opacity: pressed ? 0.5 : 1 }]}><Ionicons name="arrow-up" size={17} color={colors.muted} /><T style="footnote" color="secondary">Up</T></Pressable> : null}
        {matches.length ? null : createCard}
        {at?.kind === 'blocked' ? <View style={{ padding: 10 }}><T style="footnote" color="secondary">{mode.kind === 'scoped' ? `Only folders inside ${mode.root} can be opened here.` : `The Harness can’t open ${at.path}. It may not have permission.`}</T></View> : null}
      </>}
      ListFooterComponent={matches.length ? createCard : null}
      ListEmptyComponent={here ? <View style={{ padding: 14 }}><T style="footnote" color="secondary" align="center">{here.entries.length ? 'Only hidden folders in here.' : 'No folders in here.'}</T></View> : null}
      renderItem={({ item }) => 'label' in item ? <View style={{ paddingHorizontal: 8, paddingTop: 10, paddingBottom: 4 }}><T style="caption1" color="tertiary">{item.label}</T></View>
        : <Pressable accessibilityRole="button" accessibilityLabel={`Folder ${item.entry.name}`} onPress={() => go(item.entry.path)} style={({ pressed }) => [s.row, { backgroundColor: pressed ? colors.fill : 'transparent' }]}><Ionicons name="folder" size={18} color={colors.primary} /><T style="footnote" numberOfLines={1} styleOverride={{ flex: 1, fontSize: 14 }}>{item.entry.name}</T><Ionicons name="chevron-forward" size={13} color={colors.tertiary} /></Pressable>} />}
    <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 6, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.separator }}>
      <T style="caption1" color="secondary" numberOfLines={1}>{here?.path ?? typed.target}</T>
      <Button title={confirmLabel} onPress={() => here && onPick(here.path)} loading={busy} disabled={!here} />
    </View>
  </AboveKeyboard>;
}
const s = StyleSheet.create({ row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 8, borderRadius: 10 } });
