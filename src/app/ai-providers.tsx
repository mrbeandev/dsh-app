import { useCallback, useEffect, useRef, useState } from 'react';
import { BackHandler, FlatList, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useApp } from '../state/app';
import { Empty, ErrorNotice, Header, IconButton, Row, Screen, SearchField, Section, T } from '../components/ui';
import { Loading } from '../components/Loader';
import { Sheet } from '../components/Sheet';
import { Chip } from '../components/ProviderModels';
import { ProviderEditor } from '../components/ProviderEditor';
import { useActionMenu } from '../components/ActionMenu';
import { useDialog } from '../components/Dialog';
import { errorMessage } from '../lib/harness';
import { useLayout } from '../lib/layout';
import { loadCatalog, modelEntry, modelName } from '../lib/modelNames';
import { LLM_NS, setDefaultModel } from '../lib/providers';
import { ACCOUNT, deleteProvider, ownedKeyRef, loadProviders, type ProviderRow, type ProviderState } from '../lib/providerSettings';
import { effortChoices, effortLabel } from '../lib/reasoning';

/** `edit` value for a new custom endpoint. */
const CUSTOM = '@custom';
type Catalog = Awaited<ReturnType<typeof loadCatalog>>;

/**
 * AI Providers (web UI: Settings › Models). Phones: the list, then the editor on its own page (`?edit=<id>`).
 * Wide tablets: list and editor side by side.
 */
export default function AiProviders() {
  const { edit } = useLocalSearchParams<{ edit?: string }>();
  const { client, colors } = useApp(); const { split } = useLayout(); const menu = useActionMenu(); const dialog = useDialog();
  const [state, setState] = useState<ProviderState | null>(null); const [catalog, setCatalog] = useState<Catalog>(null);
  const [error, setError] = useState(''); const [notice, setNotice] = useState('');
  const [picked, setPicked] = useState<string | null>(edit ?? null); const [version, setVersion] = useState(0);
  const [sheet, setSheet] = useState<'' | 'builtin' | 'default'>('');
  const dirty = useRef(false); const setDirty = useCallback((d: boolean) => { dirty.current = d; }, []);
  // On a phone the page shows one thing; rotating or resizing a tablet keeps whatever is open.
  const editing = split ? picked : edit ?? null;

  const load = useCallback(async () => {
    if (!client) return;
    try { const [s, c] = await Promise.all([loadProviders(client), loadCatalog(client, true)]); setState(s); setCatalog(c); setError(''); }
    catch (e) { setError(errorMessage(e)); }
  }, [client]);
  // Reload on return, but never underneath an edit in progress.
  useFocusEffect(useCallback(() => { if (!dirty.current) void load(); }, [load]));

  const discardOk = useCallback(async () => !dirty.current || dialog.confirm({ title: 'Discard Changes?', message: 'Your changes to this provider haven’t been saved.', confirm: 'Discard', destructive: true }), [dialog]);
  const leave = useCallback(async () => { if (await discardOk()) { dirty.current = false; if (router.canGoBack()) router.back(); else router.replace('/'); } }, [discardOk]);
  useEffect(() => { const sub = BackHandler.addEventListener('hardwareBackPress', () => { if (!dirty.current || !router.canGoBack()) return false; void leave(); return true; }); return () => sub.remove(); }, [leave]);

  const open = async (id: string) => {
    if (!split) { router.push({ pathname: '/ai-providers', params: { edit: id } }); return; }
    if (id === picked || !(await discardOk())) return;
    dirty.current = false; setNotice(''); setPicked(id); setVersion(v => v + 1);
  };
  const add = () => menu({ title: 'Add AI Provider', actions: [
    { label: 'Built-in provider', icon: 'cube-outline', detail: 'OpenAI, Anthropic, Kimi and others: just add your API key', onPress: () => setSheet('builtin') },
    { label: 'Custom endpoint', icon: 'code-slash-outline', detail: 'A router, a self-hosted server or any compatible API', onPress: () => void open(CUSTOM) },
  ] });
  const saved = async (provider: string) => {
    if (!split) { router.back(); return; }
    await load(); setPicked(provider); setVersion(v => v + 1); setNotice('Saved.');
  };
  const remove = async (row: ProviderRow) => {
    if (!client) return;
    const isDefault = state?.defaultModel.provider === row.provider;
    const ok = await dialog.confirm({ title: `Delete ${row.displayName}?`, confirm: 'Delete', destructive: true, message: `${ownedKeyRef(row) ? 'Its settings and saved API key are removed from the Harness.' : 'Its settings are removed from the Harness. Its API key is managed elsewhere and is kept.'}${isDefault ? '\n\nThis is your default provider: choose another default model afterwards.' : ''}` });
    if (!ok) return;
    try { await deleteProvider(client, row); dirty.current = false; if (picked === row.provider) setPicked(null); await load(); } catch (e) { setError(errorMessage(e)); }
  };

  const rows = state?.rows.filter(r => r.configured) ?? [];
  const def = state?.defaultModel; const defLevel = effortLabel(modelEntry(catalog, def?.model, def?.provider)?.reasoning, def?.reasoningEffort);
  const list = <ScrollView contentContainerStyle={{ padding: 14, gap: 18 }}>
    {!state ? (error ? null : <Loading fill={false} size="md" />) : <>
      {!state.writable ? <T style="caption1" color="secondary">This Harness’s settings are read-only, so providers can’t be changed here.</T> : null}
      <Section header="New Sessions" footer="Used when a new session starts. Each chat can still switch model.">
        <Row icon="sparkles-outline" title="Default Model" subtitle={[def?.model ? modelName(catalog, def.model, def.provider) : 'Not set', state.rows.find(r => r.provider === def?.provider)?.displayName, defLevel].filter(Boolean).join(' · ')} onPress={state.writable ? () => setSheet('default') : undefined} />
      </Section>
      <Section header="Providers">
        {rows.length ? rows.map(r => { const account = r.provider === ACCOUNT; const missing = !!r.apiKeyEnv && r.credential?.configured === false; const count = catalog?.groups?.find(g => g.id === r.provider)?.models?.length ?? 0;
          return <Row key={r.provider} title={account ? 'DeepSeek Account' : r.displayName} selected={split && editing === r.provider ? true : undefined}
            icon={r.error || missing ? 'alert-circle-outline' : 'checkmark-circle-outline'} iconTint={r.error ? colors.danger : missing ? colors.warning : colors.live}
            subtitle={r.error ?? [account ? 'Signed in' : missing ? 'API key missing' : '', count ? `${count} model${count === 1 ? '' : 's'}` : '', r.declared ? 'Custom' : ''].filter(Boolean).join(' · ')}
            onPress={account ? undefined : () => void open(r.provider)} chevron={!account && !split}
            accessory={r.removable && state.writable ? <IconButton icon="trash-outline" size={17} tint={colors.danger} label={`Delete ${r.displayName}`} onPress={() => void remove(r)} /> : undefined} />; })
          : [<Row key="none" title="No providers yet" subtitle="Add one so agents have a model to use." />]}
      </Section>
    </>}
    <ErrorNotice message={error} />
    {error && !state ? <Row icon="refresh" title="Try Again" onPress={() => void load()} /> : null}
  </ScrollView>;

  const row = editing && editing !== CUSTOM ? state?.rows.find(r => r.provider === editing) ?? null : null;
  const ns = state?.namespaces[row ? row.settingsNs : LLM_NS];
  const known = editing === CUSTOM || !!row; const editable = !row || row.settingsNs === LLM_NS || row.settingsNs === 'llm-deepseek';
  const editor = !editing ? null : !state ? (error ? <ErrorNotice message={error} /> : <Loading size="md" />)
    : !known || !ns || !editable ? <Empty icon="construct-outline" title="Can’t Edit Here" detail="This provider’s settings can only be changed in the Harness’s settings file." />
    : <ProviderEditor key={`${editing}:${version}`} row={row} ns={ns} taken={state.rows.map(r => r.provider)} writable={state.writable} onDirty={setDirty} onSaved={p => void saved(p)} />;
  const editorTitle = editing === CUSTOM ? 'Custom Endpoint' : row?.displayName ?? 'Provider';

  const sheets = <>
    {sheet === 'builtin' && state ? <BuiltInSheet rows={state.rows.filter(r => !r.configured && state.namespaces[r.settingsNs])} onClose={() => setSheet('')} onPick={id => { setSheet(''); void open(id); }} /> : null}
    {sheet === 'default' && state ? <DefaultModelSheet catalog={catalog} state={state} onClose={() => setSheet('')} onChanged={() => void load()} /> : null}
  </>;
  if (!client) return <Screen readable><Header title="AI Providers" back /><Empty icon="server-outline" title="Connect a Harness" detail="Providers are set up on the Harness you’re connected to." /></Screen>;
  if (split) return <Screen>
    <Header title="AI Providers" leading={<IconButton icon="chevron-back" size={20} label="Back" onPress={() => void leave()} />}>{state?.writable ? <IconButton icon="add" size={22} label="Add AI provider" onPress={add} /> : null}</Header>
    <View style={{ flex: 1, flexDirection: 'row' }}>
      <View style={{ width: 360, borderRightWidth: StyleSheet.hairlineWidth, borderRightColor: colors.separator }}>{list}</View>
      <View style={{ flex: 1 }}>{editing ? <><View style={{ width: '100%', maxWidth: 760, alignSelf: 'center', paddingHorizontal: 28, paddingTop: 14, paddingBottom: 6, flexDirection: 'row', alignItems: 'baseline', gap: 8 }}><T style="title3" weight="600">{editorTitle}</T>{row && row.provider !== row.displayName ? <T style="caption1" color="tertiary">{row.provider}</T> : null}{notice ? <T style="caption1" color={colors.live}>{notice}</T> : null}</View>{editor}</>
        : <Empty icon="sparkles-outline" title="Select a Provider" detail="Pick one to edit its key, models and limits, or add a new one with +." />}</View>
    </View>{sheets}
  </Screen>;
  return <Screen readable>
    {editing ? <Header title={editorTitle} subtitle={row && row.provider !== row.displayName ? row.provider : undefined} leading={<IconButton icon="chevron-back" size={20} label="Back" onPress={() => void leave()} />} />
      : <Header title="AI Providers" back>{state?.writable ? <IconButton icon="add" size={22} label="Add AI provider" onPress={add} /> : null}</Header>}
    <View style={{ flex: 1 }}>{editing ? editor : list}</View>{sheets}
  </Screen>;
}

function BuiltInSheet({ rows, onClose, onPick }: { rows: ProviderRow[]; onClose: () => void; onPick: (id: string) => void }) {
  const { colors } = useApp(); const [query, setQuery] = useState('');
  const shown = rows.filter(r => `${r.displayName} ${r.provider}`.toLowerCase().includes(query.trim().toLowerCase())).sort((a, b) => a.displayName.localeCompare(b.displayName));
  return <Sheet visible onClose={onClose} title="Built-in Providers" height={0.85}>
    <View style={{ paddingHorizontal: 14, paddingBottom: 8 }}><SearchField value={query} onChangeText={setQuery} placeholder={`Search ${rows.length} providers`} /></View>
    <FlatList style={{ flex: 1 }} data={shown} keyExtractor={r => r.provider} keyboardShouldPersistTaps="handled" initialNumToRender={20}
      ListEmptyComponent={<View style={{ padding: 24, alignItems: 'center' }}><T style="footnote" color="secondary">No matching provider. Use Custom endpoint instead.</T></View>}
      renderItem={({ item: r }) => <Pressable accessibilityRole="button" onPress={() => onPick(r.provider)} style={({ pressed }) => ({ minHeight: 46, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center', backgroundColor: pressed ? colors.state : 'transparent' })}>
        <View style={{ flex: 1 }}><T style="footnote" weight="600">{r.displayName}</T></View><Ionicons name="chevron-forward" size={14} color={colors.tertiary} />
      </Pressable>} />
  </Sheet>;
}

function DefaultModelSheet({ catalog, state, onClose, onChanged }: { catalog: Catalog; state: ProviderState; onClose: () => void; onChanged: () => void }) {
  const { client, colors } = useApp(); const [query, setQuery] = useState(''); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const def = state.defaultModel; const reasoning = modelEntry(catalog, def.model, def.provider)?.reasoning;
  const q = query.trim().toLowerCase();
  const items = (catalog?.groups ?? []).flatMap(g => (g.models ?? []).map(m => ({ key: `${g.id}\u0000${m.id}`, provider: g.id, group: state.rows.find(r => r.provider === g.id)?.displayName ?? g.name ?? g.id, ...m }))).filter(m => `${m.name ?? ''} ${m.id} ${m.group}`.toLowerCase().includes(q));
  const choose = async (provider: string, model: string, effort?: string, close = true) => {
    if (!client || busy) return;
    setBusy(true); setError('');
    try { await setDefaultModel(client, provider, model, effort); onChanged(); if (close) onClose(); } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  };
  return <Sheet visible onClose={onClose} title="Default Model" height={0.88}>
    <View style={{ paddingHorizontal: 14, paddingBottom: 8, gap: 10 }}>
      {reasoning?.efforts?.length ? <View style={{ gap: 6 }}><T style="caption1" color="secondary">{`Reasoning for ${modelName(catalog, def.model, def.provider)}`}</T>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>{effortChoices(reasoning).map(c => <Chip key={c.key} label={c.label} on={(def.reasoningEffort ?? reasoning.defaultEffort) === c.effort} disabled={busy} onPress={() => void choose(def.provider!, def.model!, c.effort, false)} />)}</View></View> : null}
      <SearchField value={query} onChangeText={setQuery} placeholder="Search models" />
      <ErrorNotice message={error} />
    </View>
    <FlatList style={{ flex: 1 }} data={items} keyExtractor={m => m.key} keyboardShouldPersistTaps="handled" initialNumToRender={20}
      ListEmptyComponent={<View style={{ padding: 24, alignItems: 'center' }}><T style="footnote" color="secondary">No models. Add a provider with a working key first.</T></View>}
      renderItem={({ item: m }) => { const on = m.provider === def.provider && m.id === def.model;
        return <Pressable accessibilityRole="button" accessibilityState={{ selected: on }} disabled={busy} onPress={() => void choose(m.provider, m.id, m.reasoning?.efforts.some(e => e.id === def.reasoningEffort) ? def.reasoningEffort : undefined)} style={({ pressed }) => ({ minHeight: 48, paddingHorizontal: 16, paddingVertical: 6, flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: pressed || on ? colors.state : 'transparent' })}>
          <View style={{ flex: 1 }}><T style="footnote" weight="600" numberOfLines={1}>{m.name || m.id}</T><T style="caption2" color="tertiary" numberOfLines={1}>{m.group}</T></View>
          {on ? <Ionicons name="checkmark" size={17} color={colors.text} /> : null}
        </Pressable>; }} />
  </Sheet>;
}
