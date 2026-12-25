import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import * as DocumentPicker from 'expo-document-picker';
import { FlatList, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SkeletonRows } from '../components/Loader';
import Ionicons from '@expo/vector-icons/Ionicons';
import { router, useLocalSearchParams } from 'expo-router';
import { useApp } from '../state/app';
import { useSession } from '../state/sessions';
import { Empty, ErrorNotice, PaneHeader, IconButton, Screen, SearchField, T } from '../components/ui';
import { errorMessage } from '../lib/harness';
import { storedFilePath, uploadRaw } from '../lib/upload';
import { ShellBrowser, entryNameProblem } from '../lib/shellBrowse';
import { createTransferMeter, formatEta } from '../lib/transferStats';
import { formatSize, listDirectory, sortEntries, statFile, type FileEntry, type SortDir, type SortKey } from '../lib/workspaceFiles';
import { useDialog } from '../components/Dialog';
import { useActionMenu } from '../components/ActionMenu';
import { relativeTime } from '../lib/time';
import { cacheEpoch, readDirectoryCache, writeDirectoryCache } from '../lib/cache';
import { mergeDirectory, refreshFileMetadata, type CachedDirectory, type CachedFileEntry } from '../lib/directoryCache';

type IconName = React.ComponentProps<typeof Ionicons>['name'];
function iconFor(e: FileEntry): IconName {
  if (e.type === 'directory') return 'folder';
  const ext = e.name.split('.').pop()?.toLowerCase() ?? '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return 'image-outline';
  if (['md', 'txt', 'log'].includes(ext)) return 'document-text-outline';
  if (['pdf'].includes(ext)) return 'document-outline';
  if (['zip', 'tgz', 'gz', 'apk'].includes(ext)) return 'archive-outline';
  if (['mp4', 'mov', 'mp3', 'wav'].includes(ext)) return 'film-outline';
  return 'code-slash-outline';
}

const newEntry = (name: string, type: 'file' | 'directory'): CachedFileEntry => ({ name, type, ...(type === 'file' ? { size: 0, mtime: Date.now() } : {}) });

/** Workspace file browser over the official read-only workspaceFiles API, with download to device. */
export default function Files() {
  const params = useLocalSearchParams<{ sessionId: string; root?: string; dir?: string; focus?: string }>();
  return <FilesPane {...params} />;
}

export type FilesPaneProps = { sessionId: string; root?: string; dir?: string; focus?: string; panel?: boolean; onClose?: () => void; /** Panel: goes up one folder; false when already at the top. */ backRef?: React.Ref<() => boolean>; /** Panel: show a file in the same place. */ onOpenFile?: (path: string, size?: number) => void };
export function FilesPane({ sessionId, root, dir, focus, panel, onClose, onOpenFile, backRef }: FilesPaneProps) {
  // `dir` opens a sub-folder (relative to the workspace) and `focus` highlights an entry in it — used when
  // a file/folder link in an agent reply is tapped.
  const { client, colors } = useApp(); const session = useSession(sessionId);
  const workspaceRoot = root || session?.cwd;
  const [path, setPath] = useState(dir ?? ''); const [entries, setEntries] = useState<CachedFileEntry[] | null>(null); const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState(''); const [query, setQuery] = useState(''); const [showHidden, setShowHidden] = useState(false);
  const menu = useActionMenu();
  const [sortKey, setSortKey] = useState<SortKey>('updated'); const [sortDir, setSortDir] = useState<SortDir>('desc');
  // Row order comes from this snapshot, so rows don't jump around while fresh dates and sizes arrive.
  const [basis, setBasis] = useState<CachedFileEntry[] | null>(null);
  /** Files whose size and date are still being checked: shown on their own row. */
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());
  const dialog = useDialog(); const [creating, setCreating] = useState<{ name: string; type: 'file' | 'directory' } | null>(null);
  const join = (name: string) => (path ? `${path}/${name}` : name);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!client) return;
    let active = true; let writeTimer: ReturnType<typeof setTimeout> | undefined; let paint: ReturnType<typeof setTimeout> | undefined;
    const url = client.connection.url, scope = sessionId, epoch = cacheEpoch(url);
    let current: CachedDirectory | null = null;
    const valid = () => active && epoch === cacheEpoch(url);
    const show = (value: CachedDirectory) => { if (valid()) { setEntries(value.entries); setTruncated(value.truncated); } };
    const persist = () => {
      if (writeTimer) clearTimeout(writeTimer);
      writeTimer = setTimeout(() => { if (valid() && current) void writeDirectoryCache(url, scope, path, current, epoch).catch(() => {}); }, 200);
    };
    void (async () => {
      // Cache first: no network/stat calls block showing the previous sizes and timestamps.
      current = await readDirectoryCache(url, scope, path).catch(() => null);
      if (!valid()) return;
      // A refresh keeps what is on screen; the cache only fills a folder just opened.
      if (current) { const c = current; setEntries(e => e ?? c.entries); setBasis(b => b ?? c.entries); setTruncated(c.truncated); }
      try {
        current = mergeDirectory(await listDirectory(client, sessionId, path), current);
        if (!valid()) return;
        const left = new Set(current.entries.filter(e => e.type === 'file').map(e => e.name)); const fresh = current.entries;
        show(current); setBasis(b => b ?? fresh); setChecking(new Set(left)); setError(''); persist();
        // Results arrive one by one; repaint at most every 120 ms.
        const repaint = () => { paint ??= setTimeout(() => { paint = undefined; if (!valid() || !current) return; show(current); setChecking(new Set(left)); }, 120); };
        await refreshFileMetadata(current.entries,
          entry => statFile(client, sessionId, path ? `${path}/${entry.name}` : entry.name),
          entry => {
            if (!current || !valid()) return;
            current = { ...current, savedAt: Date.now(), entries: current.entries.map(e => e.name === entry.name ? entry : e) };
            repaint(); persist();
          }, valid, name => { left.delete(name); repaint(); });
      } catch (e) { if (valid()) { setError(errorMessage(e)); if (!current) setEntries([]); } }
      finally { clearTimeout(paint); if (valid()) { setChecking(new Set()); if (current) { show(current); setBasis(current.entries); } if (writeTimer) clearTimeout(writeTimer); if (current) void writeDirectoryCache(url, scope, path, current, epoch).catch(() => {}); } }
    })();
    return () => {
      active = false; clearTimeout(paint); if (writeTimer) clearTimeout(writeTimer);
      // Persist results already obtained even if the user leaves before the debounce fires.
      if (current && epoch === cacheEpoch(url)) void writeDirectoryCache(url, scope, path, current, epoch).catch(() => {});
    };
  }, [client, sessionId, path, reload]);
  const go = (p: string) => { setEntries(null); setBasis(null); setChecking(new Set()); setError(''); setPath(p); };
  useImperativeHandle(backRef, () => () => { if (!path) return false; go(path.split('/').filter(Boolean).slice(0, -1).join('/')); return true; }, [path]);
  // Upload: the Harness stores the bytes through its own upload endpoint, then one fenced shell command copies
  // that stored file into this folder (no overwrite: "name (1).ext"), byte-for-byte verified.
  const [upload, setUpload] = useState<{ name: string; index: number; count: number; sent: number; total: number; detail: string; phase: 'upload' | 'copy' } | null>(null);
  const uploadAbort = useRef<AbortController | null>(null);
  const uploadFiles = async () => {
    if (!client || upload) return;
    if (!workspaceRoot) { setError('This workspace’s folder isn’t known yet. Open it from a session and try again.'); return; }
    const picked = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true }).catch(() => null);
    if (!picked || picked.canceled || !picked.assets?.length) return;
    const folder = path ? `${workspaceRoot.replace(/\/$/, '')}/${path}` : workspaceRoot;
    const abort = new AbortController(); uploadAbort.current = abort;
    const shell = new ShellBrowser(client, sessionId); const saved: string[] = [];
    setError('');
    try {
      for (let i = 0; i < picked.assets.length; i++) {
        const a = picked.assets[i]; const meter = createTransferMeter();
        setUpload({ name: a.name, index: i, count: picked.assets.length, sent: 0, total: a.size ?? 0, detail: '', phase: 'upload' });
        const file = await uploadRaw(client, sessionId, a.uri, a.name, abort.signal, (sent, total) => {
          const m = meter(sent, total);
          setUpload(u => u && { ...u, sent, total, detail: m.bytesPerSec ? `${formatSize(Math.round(m.bytesPerSec))}/s · about ${formatEta(m.etaSec ?? 0)} left` : '' });
        });
        if (abort.signal.aborted) break;
        setUpload(u => u && { ...u, phase: 'copy', sent: u.total });
        if (!saved.length) await shell.open();
        saved.push(await shell.copyIn(storedFilePath(file), folder, file.name));
      }
      if (saved.length) { setHighlight(join(saved[saved.length - 1])); setReload(r => r + 1); }
    } catch (e) {
      if (!abort.signal.aborted) setError(`${saved.length ? `Uploaded ${saved.length}, then: ` : ''}${errorMessage(e)}`);
    } finally {
      await shell.close().catch(() => {});
      setUpload(null); uploadAbort.current = null;
    }
  };

  const createEntry = async (type: 'file' | 'directory') => {
    if (!client || creating) return;
    if (!workspaceRoot) { setError('This workspace’s folder isn’t known yet. Open it from a session and try again.'); return; }
    const kind = type === 'directory' ? 'Folder' : 'File';
    const name = await dialog.prompt({ title: `New ${kind}`, message: `In ${crumbs.length ? crumbs[crumbs.length - 1] : 'Workspace'}`, placeholder: type === 'directory' ? 'Folder name' : 'notes.md', confirm: 'Create' });
    if (!name) return;
    const problem = entryNameProblem(name) ?? (entries?.some(e => e.name === name) ? `“${name}” already exists in this folder.` : undefined);
    if (problem) { await dialog.alert(`Couldn’t Create ${kind}`, problem, 'danger'); return; }
    const shell = new ShellBrowser(client, sessionId); const at = path;
    setQuery(''); setError(''); setCreating({ name, type }); if (name.startsWith('.')) setShowHidden(true);
    list.current?.scrollToOffset({ offset: 0, animated: false });
    try {
      await shell.open(); await shell.create(at ? `${workspaceRoot.replace(/\/$/, '')}/${at}` : workspaceRoot, name, type);
      if (pathRef.current === at) {
        const entry = newEntry(name, type);
        setEntries(e => [...(e ?? []).filter(x => x.name !== name), entry]); setBasis(b => [...(b ?? []).filter(x => x.name !== name), entry]);
        setHighlight(at ? `${at}/${name}` : name); setReload(r => r + 1);
      }
    } catch (e) { await dialog.alert(`Couldn’t Create ${kind}`, errorMessage(e), 'danger'); }
    finally { setCreating(null); void shell.close().catch(() => {}); }
  };
  const pathRef = useRef(path); useEffect(() => { pathRef.current = path; });
  const addMenu = () => menu({ title: 'Add to This Folder', actions: [
    { label: 'New Folder', icon: 'folder-outline', onPress: () => void createEntry('directory') },
    { label: 'New File', icon: 'document-outline', detail: 'Creates an empty file', onPress: () => void createEntry('file') },
    { label: 'Upload Files', icon: 'cloud-upload-outline', detail: 'From this device', onPress: () => void uploadFiles() },
  ] });

  const crumbs = path ? path.split('/').filter(Boolean) : [];
  const list = useRef<FlatList>(null);
  const [highlight, setHighlight] = useState(focus ? (dir ? `${dir}/${focus}` : focus) : '');
  useEffect(() => { if (!highlight) return; const t = setTimeout(() => setHighlight(''), 2500); return () => clearTimeout(t); }, [highlight]);
  const live = new Map((entries ?? []).map(e => [e.name, e])); const order = new Map((basis ?? []).map(e => [e.name, e]));
  const shown = sortEntries((entries ?? []).map(e => order.get(e.name) ?? e).filter(e => (showHidden || !e.name.startsWith('.')) && e.name.toLowerCase().includes(query.toLowerCase())), sortKey, sortDir).map(e => live.get(e.name)!);
  // Folders stay on top in name order: the Harness can stat files only, so folders have no time or size.
  const sortLabel = `${sortKey === 'updated' ? 'Last updated' : sortKey === 'name' ? 'Name' : 'Size'} · ${sortKey === 'name' ? (sortDir === 'asc' ? 'A–Z' : 'Z–A') : sortKey === 'updated' ? (sortDir === 'desc' ? 'newest first' : 'oldest first') : (sortDir === 'desc' ? 'largest first' : 'smallest first')}`;
  const openSort = () => menu({ title: 'Sort', subtitle: `${sortLabel}${sortKey === 'name' ? '' : ' · folders stay on top'}`, actions: [
    ...(['updated', 'name', 'size'] as SortKey[]).map(k => ({ label: k === 'updated' ? 'Last Updated' : k === 'name' ? 'Name' : 'Size', icon: (sortKey === k ? 'radio-button-on' : 'radio-button-off') as IconName, onPress: () => { setSortKey(k); setSortDir(k === 'name' ? 'asc' : 'desc'); } })),
    { label: sortDir === 'asc' ? 'Switch to Descending' : 'Switch to Ascending', icon: (sortDir === 'asc' ? 'arrow-down' : 'arrow-up') as IconName, onPress: () => setSortDir(d => (d === 'asc' ? 'desc' : 'asc')) },
  ] });

  return <Screen readable={!panel} edges={panel ? ['top'] : undefined}>
    <PaneHeader title="Files" subtitle={panel ? undefined : root ? root.split('/').filter(Boolean).pop() : undefined} panel={panel} onClose={onClose} onExpand={() => router.push({ pathname: '/files', params: { sessionId, root, dir: path } })}>
      <IconButton icon="swap-vertical" size={18} label={`Sort: ${sortLabel}`} onPress={openSort} />
      <IconButton icon={showHidden ? 'eye-outline' : 'eye-off-outline'} size={18} label={showHidden ? 'Hide hidden files' : 'Show hidden files'} onPress={() => setShowHidden(v => !v)} />
      <IconButton icon="add" size={22} label="Add a folder or file, or upload" onPress={addMenu} />
      <IconButton icon="refresh" size={18} label="Refresh" onPress={() => { setReload(r => r + 1); }} />
    </PaneHeader>
    <View style={{ paddingHorizontal: 12, gap: 8, paddingBottom: 6 }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ alignItems: 'center', gap: 2 }}>
        <Pressable accessibilityRole="button" onPress={() => go('')} style={{ paddingVertical: 6, paddingHorizontal: 4 }}><T style="footnote" weight="600" color={crumbs.length ? 'secondary' : 'primary'}>Workspace</T></Pressable>
        {crumbs.map((c, i) => <View key={i} style={{ flexDirection: 'row', alignItems: 'center' }}><Ionicons name="chevron-forward" size={11} color={colors.tertiary} /><Pressable accessibilityRole="button" onPress={() => go(crumbs.slice(0, i + 1).join('/'))} style={{ paddingVertical: 6, paddingHorizontal: 4 }}><T style="footnote" weight={i === crumbs.length - 1 ? '600' : '400'} color={i === crumbs.length - 1 ? 'primary' : 'secondary'}>{c}</T></Pressable></View>)}
      </ScrollView>
      <SearchField value={query} onChangeText={setQuery} placeholder="Filter this folder" />
      <Pressable accessibilityRole="button" onPress={openSort} style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 2 }}><Ionicons name="swap-vertical" size={12} color={colors.muted} /><T style="caption1" color="secondary">{sortLabel}</T></Pressable>
    </View>
    <ErrorNotice message={error} />
    {upload ? <View style={{ marginHorizontal: 12, marginBottom: 6, padding: 10, gap: 6, borderRadius: 12, backgroundColor: colors.fill, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Ionicons name="cloud-upload-outline" size={15} color={colors.muted} />
        <T style="footnote" weight="600" numberOfLines={1} styleOverride={{ flex: 1 }}>{upload.count > 1 ? `${upload.index + 1} of ${upload.count} · ` : ''}{upload.name}</T>
        <Pressable accessibilityRole="button" accessibilityLabel="Cancel upload" hitSlop={8} onPress={() => uploadAbort.current?.abort()}><T style="caption1" color="secondary">Cancel</T></Pressable>
      </View>
      <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.border, overflow: 'hidden' }}><View style={{ width: `${upload.total ? Math.min(100, Math.round(upload.sent / upload.total * 100)) : 0}%`, height: 4, backgroundColor: colors.primary }} /></View>
      <T style="caption2" color="secondary">{upload.phase === 'copy' ? 'Saving into this folder…' : `${formatSize(upload.sent)}${upload.total ? ` of ${formatSize(upload.total)}` : ''}${upload.detail ? ` · ${upload.detail}` : ''}`}</T>
    </View> : null}
    {entries === null ? <SkeletonRows rows={9} indent={false} /> : <FlatList
      ref={list} data={shown} keyExtractor={e => e.name}
      onContentSizeChange={() => { if (!highlight) return; const i = shown.findIndex(e => join(e.name) === highlight); if (i > 2) list.current?.scrollToIndex({ index: i, viewPosition: 0.3, animated: true }); }}
      onScrollToIndexFailed={() => {}}
      contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 32 }}
      ListHeaderComponent={<>{path ? <Pressable accessibilityRole="button" accessibilityLabel="Up one folder" onPress={() => go(crumbs.slice(0, -1).join('/'))} style={({ pressed }) => [s.row, { opacity: pressed ? 0.5 : 1 }]}><Ionicons name="arrow-up" size={17} color={colors.muted} /><T style="footnote" color="secondary">..</T></Pressable> : null}
        {creating ? <View accessibilityLiveRegion="polite" style={[s.row, { opacity: 0.6 }]}><Ionicons name={iconFor(creating)} size={18} color={creating.type === 'directory' ? colors.primary : colors.muted} /><T style="footnote" numberOfLines={1} styleOverride={{ flex: 1, fontSize: 14 }}>{creating.name}</T><T style="caption2" color="tertiary">creating…</T></View> : null}</>}
      ListEmptyComponent={!error && !creating ? <Empty icon="folder-open-outline" title={query ? 'No Matches' : 'Empty Folder'} detail={query ? 'Nothing here matches your filter.' : showHidden ? 'This folder has no files.' : 'No visible files. Tap the eye to show hidden files.'} /> : null}
      ListFooterComponent={truncated ? <T style="caption1" color="secondary" align="center">Folder has more entries than the Harness lists at once.</T> : null}
      renderItem={({ item }) => <Pressable accessibilityRole="button" accessibilityLabel={`${item.type === 'directory' ? 'Folder' : 'File'} ${item.name}`} onPress={() => item.type === 'directory' ? go(join(item.name)) : onOpenFile ? onOpenFile(join(item.name), item.size) : router.push({ pathname: '/file', params: { sessionId, path: join(item.name), size: String(item.size ?? '') } })} style={({ pressed }) => [s.row, { backgroundColor: pressed || highlight === join(item.name) ? colors.fill : 'transparent' }]}>
        <Ionicons name={iconFor(item)} size={18} color={item.type === 'directory' ? colors.primary : colors.muted} />
        <T style="footnote" numberOfLines={1} styleOverride={{ flex: 1, fontSize: 14 }}>{item.name}</T>
        <View style={{ alignItems: 'flex-end' }}>{item.type === 'file' ? <T style="caption2" color="secondary">{formatSize(item.size)}</T> : null}{checking.has(item.name) ? <T style="caption2" color="tertiary">checking…</T> : item.mtime ? <T style="caption2" color="tertiary">{relativeTime(item.mtime)}</T> : null}</View>
        {item.type === 'directory' ? <Ionicons name="chevron-forward" size={13} color={colors.tertiary} /> : null}
      </Pressable>}
    />}
  </Screen>;
}

const s = StyleSheet.create({ row: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 8, borderRadius: 10 } });
