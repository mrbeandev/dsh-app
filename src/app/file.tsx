import { useEffect, useMemo, useState } from 'react';
import { FlatList, Image, Platform, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import Ionicons from '@expo/vector-icons/Ionicons';
import { router, useLocalSearchParams } from 'expo-router';
import { useApp } from '../state/app';
import { useDialog } from '../components/Dialog';
import { Empty, PaneHeader, IconButton, Screen, T } from '../components/ui';
import { Loading } from '../components/Loader';
import { LiquidProgress } from '../components/LiquidProgress';
import { PdfViewer, SheetViewer, toBase64 } from '../components/WebViewers';
import { CopyButton } from '../components/CopyButton';
import { errorMessage } from '../lib/harness';
import { downloadBytes, formatSize, isAudio, isImage, isMedia, isTextLike, mimeOf, readText, statFile } from '../lib/workspaceFiles';
import { openFile, saveDownload, savedFromRecord, shareFile, streamDownload, type SavedFile } from '../lib/downloads';
import { findDownload, recordDownload } from '../lib/downloadRecord';
import { createTransferMeter, formatEta, type TransferStats } from '../lib/transferStats';
import { MediaPlayer } from '../components/MediaPlayer';

const MONO = Platform.OS === 'ios' ? 'Menlo' : 'monospace';
type Kind = 'image' | 'pdf' | 'sheet' | 'text' | 'media' | 'other';
const PREVIEW_LIMIT = { image: 20 * 1048576, pdf: 25 * 1048576, sheet: 15 * 1048576 };
const WRAP_KEY = 'dsh.viewer.wrap';

function kindOf(name: string): Kind {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  if (isImage(name)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (['xlsx', 'xls', 'xlsm', 'ods', 'csv', 'tsv'].includes(ext)) return 'sheet';
  if (isTextLike(name)) return 'text';
  if (isMedia(name)) return 'media';
  return 'other';
}

/**
 * Full-screen file viewer (read-only): images, PDF, spreadsheets/CSV, text, video/audio; download with Open/Share.
 * Downloads are remembered per Harness file (downloadRecord): reopening shows the saved copy (and plays
 * media from it) until the file changes on the Harness or the copy is deleted.
 */
export default function FileScreen() {
  const params = useLocalSearchParams<{ sessionId: string; path: string; size?: string }>();
  return <FilePane {...params} />;
}

export function FilePane({ sessionId, path, size, panel, onClose }: { sessionId: string; path: string; size?: string; panel?: boolean; onClose?: () => void }) {
  const { client, colors } = useApp(); const dialog = useDialog();
  const name = path.split('/').pop() ?? path;
  const kind = kindOf(name);
  const [bytes, setBytes] = useState<number | undefined>(size ? Number(size) || undefined : undefined);
  const [content, setContent] = useState<Uint8Array | null>(null);
  const [text, setText] = useState<{ lines: string[]; more: boolean } | null>(null);
  const [error, setError] = useState(''); const [loadPct, setLoadPct] = useState(0);
  const [download, setDownload] = useState<number | null>(null); const [dlStats, setDlStats] = useState<TransferStats | null>(null); const [dlError, setDlError] = useState(''); const [saved, setSaved] = useState<SavedFile | null>(null);
  const [absolute, setAbsolute] = useState(''); const [version, setVersion] = useState('');
  const [play, setPlay] = useState(false);
  const harness = client?.connection.url ?? '';
  // Line wrap preference for text files.
  // Default: no wrapping (code reads best unwrapped); the toggle is remembered once used.
  const [wrap, setWrap] = useState(false);
  useEffect(() => { void SecureStore.getItemAsync(WRAP_KEY).then(v => { if (v === '1') setWrap(true); }).catch(() => {}); }, []);
  const toggleWrap = () => setWrap(w => { void SecureStore.setItemAsync(WRAP_KEY, w ? '0' : '1').catch(() => {}); return !w; });

  useEffect(() => {
    if (!client) return; let active = true;
    void statFile(client, sessionId, path).then(async st => {
      if (!active) return; setBytes(st.bytes); setAbsolute(st.absolutePath); setVersion(st.version);
      const rec = await findDownload(client.connection.url, st.absolutePath, st.version);
      if (active && rec) setSaved(savedFromRecord(rec));
    }).catch(() => {});
    if (kind === 'text') {
      readText(client, sessionId, path, 1, 2000).then(p => { if (active) setText({ lines: p.text.split('\n'), more: !p.eof }); }).catch(e => { if (active) setError(errorMessage(e)); });
    } else if (kind !== 'other' && kind !== 'media') {
      const limit = PREVIEW_LIMIT[kind];
      statFile(client, sessionId, path).then(st => {
        if ((st.bytes ?? 0) > limit) throw new Error(`Too large to preview (${formatSize(st.bytes)}). Download it to open in another app.`);
        return downloadBytes(client, sessionId, path, (d, t) => { if (active) setLoadPct(t ? d / t : 0); });
      }).then(r => { if (active) setContent(r.bytes); }).catch(e => { if (active) setError(errorMessage(e)); });
    }
    return () => { active = false; };
  }, [client, sessionId, path, kind]);

  const remember = async (file: SavedFile, stat: { absolutePath: string; version: string; bytes?: number }) => {
    if (!harness) return;
    await recordDownload(harness, stat.absolutePath, { version: stat.version, bytes: stat.bytes, localUri: file.local.uri, publicUri: file.publicUri, name: file.name, folderName: file.folderName });
  };
  const doDownload = async (thenPlay = false) => {
    if (!client || download !== null) return; setDownload(0); setDlError(''); setDlStats(null); const meter = createTransferMeter(); const track = (d: number, t: number) => setDlStats(meter(d, t));
    try {
      let file: SavedFile; let stat: { absolutePath: string; version: string; bytes?: number };
      if (content) { file = await saveDownload(name, content); stat = { absolutePath: absolute, version, bytes }; }
      else if (kind === 'media' || kind === 'other') {
        // Large files: write each 2 MB window straight to disk instead of holding the file in memory.
        const r = await streamDownload(client, sessionId, path, name, (d, t) => { setDownload(t ? Math.min(0.99, d / t) : 0); track(d, t); }); file = r.saved; stat = r.stat;
      } else { const r = await downloadBytes(client, sessionId, path, (d, t) => { setDownload(t ? d / t : 0); track(d, t); }); setDownload(1); file = await saveDownload(name, r.bytes); stat = r.stat; }
      setSaved(file); await remember(file, stat);
      if (thenPlay) setPlay(true);
    } catch (e) { setDlError(errorMessage(e)); } finally { setDownload(null); setDlStats(null); }
  };

  const imageUri = useMemo(() => (kind === 'image' && content ? `data:${mimeOf(name)};base64,${toBase64(content)}` : ''), [kind, content, name]);

  return <Screen>
    <PaneHeader panel={panel} back onClose={onClose} onExpand={() => router.push({ pathname: '/file', params: { sessionId, path, size } })} title={name} subtitle={[formatSize(bytes), kind === 'other' ? '' : kind === 'sheet' ? 'Spreadsheet' : kind === 'pdf' ? 'PDF' : kind === 'image' ? 'Image' : kind === 'media' ? (isAudio(name) ? 'Audio' : 'Video') : 'Text'].filter(Boolean).join(' · ')}>
      {kind === 'text' ? <IconButton icon={wrap ? 'return-down-back' : 'reorder-four-outline'} size={18} label={wrap ? 'Turn off line wrap' : 'Wrap long lines'} onPress={toggleWrap} /> : null}
      {absolute ? <CopyButton value={absolute} label="Copy file path" /> : null}
    </PaneHeader>
    <View style={{ flex: 1 }}>
      {error ? <View style={{ flex: 1, justifyContent: 'center' }}><Empty icon="alert-circle-outline" title="Can’t Preview" detail={error} /></View>
        : kind === 'image' ? (imageUri ? <ScrollView maximumZoomScale={6} minimumZoomScale={1} centerContent contentContainerStyle={{ flexGrow: 1, alignItems: 'center', justifyContent: 'center' }} style={{ backgroundColor: colors.dark ? '#000' : colors.grouped }}>
            <Image source={{ uri: imageUri }} resizeMode="contain" style={{ width: '100%', height: '100%', minHeight: 300, aspectRatio: undefined }} accessibilityLabel={name} />
          </ScrollView> : <Loading label={`Loading image… ${Math.round(loadPct * 100)}%`} />)
        : kind === 'pdf' ? (content ? <PdfViewer bytes={content} /> : <Loading label={`Loading PDF… ${Math.round(loadPct * 100)}%`} />)
        : kind === 'sheet' ? (content ? <SheetViewer bytes={content} name={name} /> : <Loading label={`Loading spreadsheet… ${Math.round(loadPct * 100)}%`} />)
        : kind === 'text' ? (text ? <TextView lines={text.lines} more={text.more} wrap={wrap} /> : <Loading label="Loading…" />)
        : kind === 'media' ? (saved && play ? <MediaPlayer uri={saved.local.uri} name={name} audio={isAudio(name)} />
          : <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', gap: 14, padding: 24 }}>
              <Pressable accessibilityRole="button" accessibilityLabel={saved ? `Play ${name}` : `Download and play ${name}`} disabled={!client || download !== null} onPress={() => { if (saved) setPlay(true); else void doDownload(true); }}
                style={({ pressed }) => ({ width: 84, height: 84, borderRadius: 42, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.text, opacity: download !== null ? 0.4 : pressed ? 0.75 : 1 })}>
                <Ionicons name="play" size={38} color={colors.bg} style={{ marginLeft: 5 }} />
              </Pressable>
              <T style="footnote" color="secondary" align="center">{saved ? 'Downloaded — plays from this phone.' : download !== null ? `Downloading ${Math.round(download * 100)}% — it plays when done.` : `Tap to download${bytes ? ` (${formatSize(bytes)})` : ''} and play here.`}</T>
            </View>)
        : <View style={{ flex: 1, justifyContent: 'center' }}><Empty icon="document-outline" title="No Preview" detail={`${mimeOf(name)} files can’t be shown here. Download it to open in another app.`} /></View>}
    </View>
    <View style={{ padding: 12, gap: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.separator, backgroundColor: colors.bg }}>
      {dlError ? <T style="caption1" color="danger">{dlError}</T> : null}
      {saved ? <View style={{ gap: 8 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}><Ionicons name="checkmark-circle" size={18} color={colors.live} /><T style="caption1" color="secondary" numberOfLines={2} styleOverride={{ flex: 1 }}>{saved.publicUri ? `Downloaded to ${saved.folderName ?? 'your chosen folder'} as ${saved.name}` : `Downloaded in the app as ${saved.name}`}</T></View>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <Action icon="open-outline" label="Open" onPress={() => void openFile(saved).catch(e => dialog.alert('No App to Open This File', errorMessage(e), 'warning'))} />
          <Action icon="share-outline" label="Share" onPress={() => void shareFile(saved).catch(e => dialog.alert('Couldn’t Share', errorMessage(e), 'danger'))} />
        </View>
      </View>
        : download !== null ? <View style={{ gap: 6 }}>
          <LiquidProgress progress={download} label={download >= 0.99 && dlStats && dlStats.remaining === 0 ? 'Saving to Downloads…' : `Downloading ${Math.round(download * 100)}%`} />
          {dlStats && dlStats.total ? <T style="caption1" color="secondary" align="center" styleOverride={{ fontVariant: ['tabular-nums'] }}>
            {dlStats.remaining === 0 ? `${formatSize(dlStats.total)} downloaded · copying to your Downloads folder`
              : `${formatSize(dlStats.done)} of ${formatSize(dlStats.total)} · ${formatSize(dlStats.remaining)} left${dlStats.bytesPerSec ? ` · ${formatSize(Math.round(dlStats.bytesPerSec))}/s · about ${formatEta(dlStats.etaSec ?? 0)} left` : ' · measuring speed…'}`}
          </T> : null}
        </View>
        : <Pressable accessibilityRole="button" accessibilityLabel={`Download ${name} to this device`} disabled={!client} onPress={() => void doDownload(false)} style={({ pressed }) => ({ height: 46, borderRadius: 11, flexDirection: 'row', gap: 8, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.text, opacity: pressed ? 0.75 : 1 })}>
          <Ionicons name="download-outline" size={18} color={colors.bg} /><T style="footnote" weight="600" color={colors.bg} styleOverride={{ fontSize: 14 }}>{`Download${bytes ? ` · ${formatSize(bytes)}` : ''}`}</T>
        </Pressable>}
    </View>
  </Screen>;
}

/**
 * Read-only text with line numbers.
 * - Wrap on: a virtualised vertical list; long lines wrap and the gutter number aligns with the first row.
 * - Wrap off: ONE horizontal scroller wraps the whole file (not each line), so a sideways swipe moves
 *   every line together; inside it a vertical virtualised list. The gutter stays fixed on the left.
 */
function TextView({ lines, more, wrap }: { lines: string[]; more: boolean; wrap: boolean }) {
  const { colors } = useApp();
  const { width } = useWindowDimensions();
  const gutter = String(lines.length).length * 7 + 14;
  const bg = colors.bg;
  const LINE = 17;
  const footer = more ? <T style="caption1" color="secondary" align="center">Showing the first 2,000 lines. Download for the full file.</T> : null;
  const num = (i: number) => <Text style={{ width: gutter, textAlign: 'right', paddingRight: 8, color: colors.tertiary, fontFamily: MONO, fontSize: 11, lineHeight: LINE }}>{i + 1}</Text>;
  const code = { color: colors.text, fontFamily: MONO, fontSize: 11.5, lineHeight: LINE } as const;

  if (wrap) return <FlatList data={lines} keyExtractor={(_, i) => String(i)} initialNumToRender={60} windowSize={15} style={{ backgroundColor: bg }}
    contentContainerStyle={{ paddingVertical: 8 }} ListFooterComponent={footer}
    renderItem={({ item, index }) => <View style={{ flexDirection: 'row', alignItems: 'flex-start' }}>{num(index)}<Text selectable style={[code, { flex: 1, paddingRight: 10 }]}>{item || ' '}</Text></View>} />;

  // Unwrapped: measure the widest line once so the shared horizontal scroller is wide enough.
  const longest = lines.reduce((m, l) => Math.max(m, l.length), 0);
  const contentWidth = Math.max(width - gutter, Math.ceil(longest * 6.9) + 24);
  return <View style={{ flex: 1, flexDirection: 'row', backgroundColor: bg }}>
    <ScrollView horizontal bounces={false} showsHorizontalScrollIndicator style={{ flex: 1 }} contentContainerStyle={{ width: contentWidth + gutter }}>
      <FlatList data={lines} keyExtractor={(_, i) => String(i)} initialNumToRender={60} windowSize={15} style={{ width: contentWidth + gutter }}
        contentContainerStyle={{ paddingVertical: 8 }} ListFooterComponent={footer} nestedScrollEnabled
        getItemLayout={(_, i) => ({ length: LINE, offset: LINE * i + 8, index: i })}
        renderItem={({ item, index }) => <View style={{ flexDirection: 'row', height: LINE }}>{num(index)}<Text selectable numberOfLines={1} style={[code, { width: contentWidth }]}>{item || ' '}</Text></View>} />
    </ScrollView>
  </View>;
}

function Action({ icon, label, onPress }: { icon: React.ComponentProps<typeof Ionicons>['name']; label: string; onPress: () => void }) {
  const { colors } = useApp();
  return <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => ({ flex: 1, height: 42, borderRadius: 11, flexDirection: 'row', gap: 6, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.fill, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, opacity: pressed ? 0.6 : 1 })}><Ionicons name={icon} size={16} color={colors.text} /><T style="footnote" weight="600" styleOverride={{ fontSize: 14 }}>{label}</T></Pressable>;
}
