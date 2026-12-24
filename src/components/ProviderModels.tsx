import { useMemo, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Switch, TextInput, View } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useApp } from '../state/app';
import { useActionMenu } from './ActionMenu';
import { Sheet } from './Sheet';
import { Button, SearchField, T } from './ui';
import { formatCapacity, initialEfforts, isGemini, isObj, levelsFor, mergeModels, moveItem, parseCapacity, withField, type Obj } from '../lib/providerSettings';

const LEVEL_NAMES: Record<string, string> = { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

export function Input({ label, value, onChange, placeholder, numeric, disabled, mono, secure }: { label: string; value: string; onChange: (v: string) => void; placeholder?: string; numeric?: boolean; disabled?: boolean; mono?: boolean; secure?: boolean }) {
  const { colors } = useApp();
  return <View style={{ flexGrow: 1, flexBasis: 200, gap: 4 }}>
    <T style="caption1" color="secondary">{label}</T>
    <TextInput accessibilityLabel={label} value={value} onChangeText={onChange} placeholder={placeholder} placeholderTextColor={colors.tertiary} editable={!disabled} secureTextEntry={secure}
      autoCapitalize="none" autoCorrect={false} keyboardType={numeric ? 'decimal-pad' : 'default'}
      style={{ height: 42, borderRadius: 10, paddingHorizontal: 12, fontSize: 14, color: colors.text, fontFamily: mono ? 'monospace' : undefined, backgroundColor: colors.field, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.fieldEdge }} />
  </View>;
}

/** Keeps what you typed ("1.5", "12x") while editing; stores the parsed number. */
export function ParsedInput({ value, parse, format, onChange, ...rest }: { label: string; value: unknown; placeholder?: string; numeric?: boolean; disabled?: boolean; parse: (s: string) => number | undefined; format: (v: unknown) => string; onChange: (v: number | undefined) => void }) {
  const [typed, setTyped] = useState<{ text: string; value: unknown } | null>(null);
  // The typed text applies only to the value it produced: a reset or a reorder shows the stored value again.
  const shown = typed && Object.is(typed.value, value) ? typed.text : format(value);
  return <Input {...rest} value={shown} onChange={t => { const v = parse(t); setTyped({ text: t, value: v }); onChange(v); }} />;
}

export function Chip({ label, on, onPress, disabled }: { label: string; on: boolean; onPress: () => void; disabled?: boolean }) {
  const { colors } = useApp();
  return <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: on, disabled: !!disabled }} disabled={disabled} onPress={onPress} hitSlop={4}
    style={({ pressed }) => ({ minHeight: 36, paddingHorizontal: 12, borderRadius: 10, flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderColor: on ? colors.text : colors.border, backgroundColor: pressed ? colors.state : on ? colors.fill : 'transparent', opacity: disabled && !on ? 0.4 : 1 })}>
    <Ionicons name={on ? 'checkmark-circle' : 'ellipse-outline'} size={15} color={on ? colors.text : colors.tertiary} />
    <T style="caption1" weight={on ? '600' : undefined}>{label}</T>
  </Pressable>;
}

function IconAction({ icon, label, onPress, disabled, danger }: { icon: React.ComponentProps<typeof Ionicons>['name']; label: string; onPress: () => void; disabled?: boolean; danger?: boolean }) {
  const { colors } = useApp();
  return <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress} hitSlop={4} style={({ pressed }) => ({ width: 38, height: 38, borderRadius: 9, alignItems: 'center', justifyContent: 'center', opacity: disabled ? 0.25 : pressed ? 0.5 : 1 })}>
    <Ionicons name={icon} size={18} color={danger ? colors.danger : colors.muted} />
  </Pressable>;
}

/** The provider's model list: add, remove, reorder, and per-model name, limits, input types and reasoning levels. */
export function ModelRows({ models, onChange, api, declared, inputField, disabled }: { models: Obj[]; onChange: (m: Obj[]) => void; api: unknown; declared: boolean; inputField: 'input' | 'inputModalities'; disabled: boolean }) {
  const { colors } = useApp(); const [open, setOpen] = useState<number | null>(null);
  const patch = (i: number, next: Obj) => onChange(models.map((m, at) => (at === i ? next : m)));
  const move = (i: number, to: number) => { onChange(moveItem(models, i, to)); if (open === i) setOpen(to); else if (open === to) setOpen(i); };
  return <View style={{ gap: 8 }}>
    {models.map((m, i) => { const expanded = open === i; const id = String(m.id ?? ''); const name = String(m.name ?? '');
      return <View key={i} style={{ borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.panel }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingRight: 4 }}>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded }} accessibilityLabel={`${name || id || 'New model'}, ${expanded ? 'collapse' : 'edit'}`} onPress={() => setOpen(expanded ? null : i)} style={{ flex: 1, minHeight: 50, paddingLeft: 12, flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Ionicons name={expanded ? 'chevron-down' : 'chevron-forward'} size={14} color={colors.tertiary} />
            <View style={{ flex: 1 }}>
              <T style="footnote" weight="600" numberOfLines={1}>{name || id || 'New model'}</T>
              <T style="caption2" color="tertiary" numberOfLines={1}>{[name && name !== id ? id : '', m.contextWindow ? `${formatCapacity(m.contextWindow)} context` : '', isObj(m.reasoningEfforts) ? 'reasoning' : ''].filter(Boolean).join(' · ') || 'Tap to edit'}</T>
            </View>
          </Pressable>
          <IconAction icon="arrow-up" label={`Move ${name || id} up`} disabled={disabled || i === 0} onPress={() => move(i, i - 1)} />
          <IconAction icon="arrow-down" label={`Move ${name || id} down`} disabled={disabled || i === models.length - 1} onPress={() => move(i, i + 1)} />
          <IconAction icon="trash-outline" label={`Remove ${name || id}`} danger disabled={disabled} onPress={() => { onChange(models.filter((_, at) => at !== i)); setOpen(null); }} />
        </View>
        {expanded ? <View style={{ padding: 12, paddingTop: 4, gap: 12 }}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
            <Input label="Model ID" value={id} disabled={disabled} onChange={v => patch(i, { ...m, id: v })} placeholder="vendor/model-name" />
            <Input label="Display name" value={name} disabled={disabled} onChange={v => patch(i, withField(m, 'name', v))} placeholder="Uses the model ID when empty" />
            <ParsedInput label="Context window" value={m.contextWindow} disabled={disabled} parse={parseCapacity} format={formatCapacity} placeholder="e.g. 256K or 1M" onChange={v => patch(i, withField(m, 'contextWindow', v))} />
            <ParsedInput label="Max output tokens" value={m.maxTokens} disabled={disabled} parse={parseCapacity} format={formatCapacity} placeholder="e.g. 64K" onChange={v => patch(i, withField(m, 'maxTokens', v))} />
          </View>
          <InputTypes model={m} field={inputField} disabled={disabled} onChange={n => patch(i, n)} />
          {declared ? <Reasoning model={m} api={api} disabled={disabled} onChange={n => patch(i, n)} /> : null}
        </View> : null}
      </View>; })}
    <Button title="Add Model by Hand" icon="add" secondary disabled={disabled} onPress={() => { onChange([...models, { id: '' }]); setOpen(models.length); }} />
  </View>;
}

function InputTypes({ model, field, disabled, onChange }: { model: Obj; field: 'input' | 'inputModalities'; disabled: boolean; onChange: (m: Obj) => void }) {
  const stored = model[field]; const set = Array.isArray(stored) && stored.length ? stored as string[] : undefined;
  const sel = set ?? ['text'];
  const flip = (t: string) => {
    const next = ['text', 'image'].filter(x => (x === t ? !sel.includes(x) : sel.includes(x))); if (!next.length) return;
    const m: Obj = { ...model, [field]: next };
    // DeepSeek refuses image limits on a text-only model.
    if (field === 'inputModalities' && !next.includes('image')) { delete m.imagePixelBudget; delete m.imageMaxBytes; }
    onChange(m);
  };
  return <View style={{ gap: 6 }}><T style="caption1" color="secondary">{`Input types${set ? '' : ' (provider default until you change it)'}`}</T>
    <View style={{ flexDirection: 'row', gap: 8 }}><Chip label="Text" on={sel.includes('text')} disabled={disabled} onPress={() => flip('text')} /><Chip label="Images" on={sel.includes('image')} disabled={disabled} onPress={() => flip('image')} /></View>
  </View>;
}

function Reasoning({ model, api, disabled, onChange }: { model: Obj; api: unknown; disabled: boolean; onChange: (m: Obj) => void }) {
  const { colors } = useApp(); const menu = useActionMenu();
  const efforts = isObj(model.reasoningEfforts) ? Object.entries(model.reasoningEfforts) : null;
  const write = (e: [string, unknown][] | null) => { const n = { ...model }; if (e) n.reasoningEfforts = Object.fromEntries(e); else delete n.reasoningEfforts; onChange(n); };
  const free = levelsFor(api).filter(l => !efforts?.some(([x]) => x === l));
  return <View style={{ gap: 8 }}>
    <View style={{ flexDirection: 'row', alignItems: 'center' }}>
      <View style={{ flex: 1 }}><T style="caption1" color="secondary">Reasoning levels</T></View>
      <Switch accessibilityLabel="Reasoning levels" value={!!efforts} disabled={disabled} onValueChange={on => write(on ? Object.entries(initialEfforts(api)) : null)} trackColor={{ true: colors.primary, false: colors.fill }} thumbColor="#ffffff" />
    </View>
    {efforts?.map(([level, wire], i) => <View key={level} style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
      <View style={{ width: 84 }}><T style="caption1" weight="600">{LEVEL_NAMES[level] ?? level}</T></View>
      {level === 'off' ? <View style={{ flex: 1 }}><T style="caption1" color="tertiary">Turns reasoning off</T></View>
        : isGemini(api) ? <View style={{ flex: 1 }}><T style="caption1" color="tertiary">{`Sent as “${level}”`}</T></View>
        : <TextInput accessibilityLabel={`API value for ${LEVEL_NAMES[level] ?? level}`} value={typeof wire === 'string' ? wire : ''} editable={!disabled} placeholder="API value" placeholderTextColor={colors.tertiary} autoCapitalize="none" autoCorrect={false}
            onChangeText={v => write(efforts.map((e, at) => (at === i ? [level, v.trim()] : e)))}
            style={{ flex: 1, height: 38, borderRadius: 9, paddingHorizontal: 10, fontSize: 13, color: colors.text, backgroundColor: colors.field, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.fieldEdge }} />}
      <IconAction icon="close" label={`Remove ${LEVEL_NAMES[level] ?? level}`} disabled={disabled} onPress={() => write(efforts.filter((_, at) => at !== i))} />
    </View>)}
    {efforts && free.length ? <Button title="Add Level" icon="add" secondary disabled={disabled} onPress={() => menu({ title: 'Add Reasoning Level', actions: free.map(l => ({ label: LEVEL_NAMES[l] ?? l, icon: 'add-circle-outline' as const, onPress: () => write([...efforts, [l, l === 'off' ? null : l]]) })) })} /> : null}
  </View>;
}

/** "Fetch models" result: choose which of the provider's models make up the list. */
export function ModelChooser({ listed, current, onClose, onApply }: { listed: Obj[]; current: Obj[]; onClose: () => void; onApply: (m: Obj[]) => void }) {
  const { colors } = useApp(); const [query, setQuery] = useState('');
  // Opens on the current list; with no list yet, everything starts checked (as in the web UI).
  const [picked, setPicked] = useState(() => { const have = new Set(current.map(m => m.id as string).filter(Boolean)); return new Set(listed.map(m => m.id as string).filter(id => !have.size || have.has(id))); });
  const shown = useMemo(() => listed.filter(m => `${m.id} ${m.name ?? ''}`.toLowerCase().includes(query.trim().toLowerCase())), [listed, query]);
  const all = shown.length > 0 && shown.every(m => picked.has(m.id as string));
  const toggleAll = () => setPicked(p => { const n = new Set(p); for (const m of shown) if (all) n.delete(m.id as string); else n.add(m.id as string); return n; });
  const next = mergeModels(current, listed, picked);
  return <Sheet visible onClose={onClose} title="Choose Models" height={0.88}>
    <View style={{ paddingHorizontal: 14, gap: 8, paddingBottom: 8 }}>
      <SearchField value={query} onChangeText={setQuery} placeholder={`Search ${listed.length} models`} />
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <View style={{ flex: 1 }}><T style="caption1" color="secondary">{`${picked.size} of ${listed.length} selected`}</T></View>
        <Pressable accessibilityRole="button" onPress={toggleAll} hitSlop={10}><T style="footnote" weight="600">{all ? 'Deselect all' : 'Select all'}</T></Pressable>
      </View>
    </View>
    <FlatList style={{ flex: 1 }} data={shown} keyExtractor={m => m.id as string} keyboardShouldPersistTaps="handled" initialNumToRender={20}
      ListEmptyComponent={<View style={{ padding: 24, alignItems: 'center' }}><T style="footnote" color="secondary">No matching models.</T></View>}
      renderItem={({ item: m }) => { const id = m.id as string; const on = picked.has(id);
        return <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: on }} onPress={() => setPicked(p => { const n = new Set(p); if (!n.delete(id)) n.add(id); return n; })}
          style={({ pressed }) => ({ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 6, backgroundColor: pressed ? colors.state : 'transparent' })}>
          <Ionicons name={on ? 'checkmark-circle' : 'ellipse-outline'} size={20} color={on ? colors.text : colors.tertiary} />
          <View style={{ flex: 1 }}><T style="footnote" weight="600" numberOfLines={1}>{String(m.name ?? id)}</T>{m.name && m.name !== id ? <T style="caption2" color="tertiary" numberOfLines={1}>{id}</T> : null}</View>
          {m.contextWindow ? <T style="caption2" color="tertiary">{formatCapacity(m.contextWindow)}</T> : null}
        </Pressable>; }} />
    <View style={{ padding: 14 }}><Button title={next.length ? 'Update List' : 'Keep at least one model'} disabled={!next.length} onPress={() => { onApply(next); onClose(); }} /></View>
  </Sheet>;
}
