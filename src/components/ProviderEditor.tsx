import { useEffect, useRef, useState } from 'react';
import { ScrollView, View } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useApp } from '../state/app';
import { useActionMenu } from './ActionMenu';
import { Chip, Input, ModelChooser, ModelRows, ParsedInput } from './ProviderModels';
import { Button, ErrorNotice, Row, Section, T } from './ui';
import { errorMessage } from '../lib/harness';
import { loadCatalog } from '../lib/modelNames';
import { LLM_NS, PROTOCOLS, adoptModel, discoverModels, normalizeBaseURL, routeFromName } from '../lib/providers';
import { RETRY_CODES, RETRY_DEFAULTS, apiKeyProblem, draftOf, getPath, isGemini, isHttpUrl, isObj, modelsProblem, retryProblem, routeProblem, saveProvider, withField, type Namespace, type Obj, type ProviderRow } from '../lib/providerSettings';

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const number = (s: string) => { const t = s.trim(); return t ? Number(t) : undefined; };
const plain = (v: unknown) => (typeof v === 'number' && !Number.isNaN(v) ? String(v) : '');

/**
 * Edit one provider, or add one (`row` null: a custom endpoint). Same fields and rules as the web UI's
 * Settings › Models. Nothing is written until Save.
 */
export function ProviderEditor({ row, ns, taken, writable, onSaved, onDirty }: { row: ProviderRow | null; ns: Namespace; taken: string[]; writable: boolean; onSaved: (provider: string) => void; onDirty: (dirty: boolean) => void }) {
  const { client } = useApp(); const menu = useActionMenu();
  const [route, setRoute] = useState(''); const [routeTouched, setRouteTouched] = useState(false);
  const target: Pick<ProviderRow, 'provider' | 'settingsNs' | 'settingsPath' | 'nativeAuth'> = row ?? { provider: route, settingsNs: LLM_NS, settingsPath: ['providers', route] };
  const [current, setCurrent] = useState(ns);
  const [initial] = useState<Obj>(() => (row ? draftOf(ns, row.settingsPath) : { api: PROTOCOLS[0].id }));
  const [draft, setDraft] = useState<Obj>(initial);
  const [key, setKey] = useState(''); const [removeKey, setRemoveKey] = useState(false);
  const [busy, setBusy] = useState(''); const [error, setError] = useState(''); const [listed, setListed] = useState<Obj[] | null>(null);

  const deepseek = target.settingsNs === 'llm-deepseek'; const declared = !row || row.declared === true;
  const effective = row ? getPath(current.value, row.settingsPath) : undefined; const inherited = row ? getPath(current.base, row.settingsPath) : undefined;
  const effectiveOf = (k: string) => draft[k] ?? (isObj(effective) ? effective[k] : undefined);
  const api = effectiveOf('api'); const baseURL = str(effectiveOf('baseURL'));
  const field = (k: string, v: unknown) => { setDraft(d => withField(d, k, v)); setError(''); };
  const cred = row?.credential; const ownKey = !!cred?.configured && cred.source === 'file' && !!cred.writable; const keyRef = row?.apiKeyEnv;
  const custom = Array.isArray(draft.models); const base = isObj(inherited) ? inherited.models : undefined;
  // Without a list of its own, a provider shows what it inherits (built-in catalogs are fetched on demand).
  const models = (custom ? draft.models : base ?? (isObj(effective) && !isObj(getPath(current.user, target.settingsPath)) ? effective.models : undefined) ?? []) as Obj[];

  const dirty = JSON.stringify(draft) !== JSON.stringify(initial) || !!key || removeKey || !!route;
  const dirtyRef = useRef(onDirty); useEffect(() => { dirtyRef.current = onDirty; });
  useEffect(() => { dirtyRef.current(dirty); }, [dirty]);

  const keyNeeded = isGemini(api) && !key.trim() && (!effectiveOf('apiKeyEnv') || removeKey);
  const problem = !writable ? 'This Harness’s settings are read-only.'
    : (!row && routeProblem(route, taken)) || apiKeyProblem(key)
    || (keyNeeded ? 'Gemini needs an API key.' : undefined)
    || (str(draft.baseURL) && !isHttpUrl(str(draft.baseURL)) ? 'Enter a valid http or https URL.' : undefined)
    || (custom ? modelsProblem(models, api, declared) : undefined)
    || (declared && custom && !models.length ? 'Keep at least one model.' : undefined)
    || retryProblem(draft.retryPolicy);
  const incomplete = !row && (!route ? 'Enter a name or ID for the provider.' : !baseURL ? 'Enter the base URL.' : !models.length ? 'Fetch the models, or add one by hand.' : undefined);

  const fetchModels = async () => {
    if (!client) return;
    setBusy('fetch'); setError('');
    try {
      const found = await discoverModels(client, { api: str(api), baseURL: baseURL || undefined, apiKey: key.trim(), provider: row?.provider });
      if (!found?.length) { setError('The provider listed no models. You can add them by hand.'); return; }
      setListed([...new Map(found.map(m => [m.id, adoptModel(m) as Obj])).values()]);
    } catch (e) { setError(`Couldn’t fetch models: ${errorMessage(e)}`); } finally { setBusy(''); }
  };
  const save = async () => {
    if (!client) return;
    setBusy('save'); setError('');
    try {
      const clean: Obj = { ...draft, ...(str(draft.baseURL) ? { baseURL: normalizeBaseURL(str(draft.baseURL)) } : {}), ...(custom ? { models: models.map(m => ({ ...m, id: str(m.id).trim() })) } : {}) };
      await saveProvider(client, { row: target, ns: current, draft: clean, key, removeKeyRef: removeKey ? keyRef : undefined }, setCurrent);
      await loadCatalog(client, true).catch(() => null);
      dirtyRef.current(false); onSaved(target.provider);
    } catch (e) { setError(errorMessage(e)); setBusy(''); }
  };

  const retry = isObj(draft.retryPolicy) ? draft.retryPolicy : null; const backoff = isObj(retry?.backoff) ? retry.backoff : {};
  const setRetry = (k: string, v: unknown) => field('retryPolicy', withField(retry ?? { mode: 'normal' }, k, v));
  const setBackoff = (k: string, v: unknown) => { const b = withField(backoff, k, v); setRetry('backoff', Object.keys(b).length ? b : undefined); };
  const codes = Array.isArray(retry?.retryableCodes) ? retry.retryableCodes as string[] : RETRY_DEFAULTS.retryableCodes;
  const pick = (on: boolean) => (on ? 'checkmark-circle' : 'ellipse-outline') as 'checkmark-circle';
  const chooseRetry = () => menu({ title: 'Retry Failed Requests', actions: [
    { label: 'Default', icon: pick(!retry), detail: 'Up to 5 retries on temporary errors', onPress: () => field('retryPolicy', undefined) },
    { label: 'Temporary errors', icon: pick(!!retry && retry.mode !== 'always'), detail: 'Choose which errors, how often and how long to wait', onPress: () => field('retryPolicy', { ...(retry ?? {}), mode: 'normal' }) },
    { label: 'All errors', icon: pick(retry?.mode === 'always'), detail: 'Keeps retrying until it succeeds or you stop the turn', onPress: () => field('retryPolicy', { mode: 'always', ...(isObj(retry?.backoff) ? { backoff: retry.backoff } : {}) }) },
  ] });
  const chooseApi = () => menu({ title: 'API Protocol', actions: PROTOCOLS.map(p => ({ label: p.label, icon: pick(p.id === api), onPress: () => field('api', p.id) })) });
  const off = !writable || !!busy; const pad = { padding: 14, gap: 12 } as const;

  return <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
    <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ width: '100%', maxWidth: 760, alignSelf: 'center', padding: 14, paddingBottom: 28, gap: 18 }}>
      {row?.error ? <ErrorNotice message={row.error} /> : null}
      {!row ? <Section header="Provider" footer="The ID names this provider in requests and can’t be changed later."><View style={[pad, { flexDirection: 'row', flexWrap: 'wrap' }]}>
        <Input label="Display name" value={str(draft.displayName)} disabled={off} placeholder="e.g. My Router" onChange={v => { field('displayName', v); if (!routeTouched) setRoute(v.trim() ? routeFromName(v) : ''); }} />
        <Input label="Provider ID" value={route} disabled={off} placeholder="my-router" onChange={v => { setRoute(v); setRouteTouched(true); }} />
      </View></Section> : null}

      <Section header="API Key" footer={row?.nativeAuth && !row.nativeAuth.env?.length && row.nativeAuth.oauth ? 'This provider signs in on the Harness and doesn’t use an API key.' : 'Stored in the Harness’s credential store. It’s never shown again or saved on this device.'}>
        <View style={pad}>
          <View style={{ flexDirection: 'row' }}><Input label={cred?.configured && !removeKey ? `New key (saved: ${cred.masked ?? 'yes'})` : 'Key'} value={key} secure disabled={off} onChange={v => { setKey(v); setError(''); }} placeholder={cred?.configured && !removeKey ? 'Leave empty to keep the saved key' : 'Paste your key'} /></View>
          {removeKey ? <T style="caption1" color="danger">The saved key is deleted when you save. This can’t be undone.</T> : cred?.configured && !ownKey ? <T style="caption1" color="secondary">{`Set outside the app${cred.source ? ` (${cred.source})` : ''}. A key saved here is used first.`}</T> : null}
          {ownKey && keyRef && !key ? <Button title={removeKey ? 'Keep Saved Key' : 'Remove Saved Key'} secondary destructive={!removeKey} disabled={off} onPress={() => setRemoveKey(v => !v)} /> : null}
        </View>
      </Section>

      <Section header="Connection" footer={deepseek ? 'Use an API endpoint compatible with Anthropic Messages.' : undefined}>
        <View style={[pad, { flexDirection: 'row', flexWrap: 'wrap' }]}>
          {row && declared ? <Input label="Display name" value={str(draft.displayName)} disabled={off} placeholder={row.provider} onChange={v => field('displayName', v)} /> : null}
          <Input label="Base URL" value={str(draft.baseURL)} disabled={off} placeholder={str(isObj(inherited) ? inherited.baseURL : '') || row?.defaultBaseURL || (row ? 'Provider default' : 'https://api.example.com/v1')} onChange={v => field('baseURL', v)} />
        </View>
        {declared ? <Row title="API protocol" value={PROTOCOLS.find(p => p.id === api)?.label ?? (str(api) || 'Not selected')} onPress={off ? undefined : chooseApi} /> : null}
      </Section>

      <View style={{ gap: 10 }}>
        <View style={{ paddingHorizontal: 14, gap: 2 }}><T style="caption1" color="secondary">{`MODELS${models.length ? ` (${models.length})` : ''}`}</T>
          <T style="caption1" color="secondary">{custom ? (models.length ? 'Shown in the model picker in this order.' : declared ? 'Add at least one model.' : deepseek ? 'No models are shown in the picker.' : 'All of this provider’s models are shown.') : row && !declared ? 'Using the provider’s own list. Choose models to show only some of them.' : 'Fetch the provider’s models, or add them by hand.'}</T></View>
        {!deepseek ? <Button title={busy === 'fetch' ? 'Asking the Provider…' : models.length ? 'Choose Models from Provider' : 'Fetch Models'} icon="cloud-download-outline" secondary loading={busy === 'fetch'} disabled={off || !!apiKeyProblem(key) || removeKey || (!row && !isHttpUrl(baseURL))} onPress={() => void fetchModels()} /> : null}
        <ModelRows models={models} onChange={m => field('models', m)} api={api} declared={declared} inputField={deepseek ? 'inputModalities' : 'input'} disabled={off} />
        {custom && row && !declared ? <Button title="Restore Default Models" secondary disabled={off} onPress={() => field('models', undefined)} /> : null}
      </View>

      <Section header="Retries">
        <Row title="Retry failed requests" value={!retry ? 'Default' : retry.mode === 'always' ? 'All errors' : 'Temporary errors'} onPress={off ? undefined : chooseRetry} />
        {retry ? <View style={pad}>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12 }}>
            {retry.mode !== 'always' ? <ParsedInput label="Max retries" numeric value={retry.maxRetries} disabled={off} parse={number} format={plain} placeholder={String(RETRY_DEFAULTS.maxRetries)} onChange={v => setRetry('maxRetries', v)} /> : null}
            <ParsedInput label="Initial delay (ms)" numeric value={backoff.initialDelayMs} disabled={off} parse={number} format={plain} placeholder={String(RETRY_DEFAULTS.initialDelayMs)} onChange={v => setBackoff('initialDelayMs', v)} />
            <ParsedInput label="Max delay (ms)" numeric value={backoff.maxDelayMs} disabled={off} parse={number} format={plain} placeholder={String(RETRY_DEFAULTS.maxDelayMs)} onChange={v => setBackoff('maxDelayMs', v)} />
            <ParsedInput label="Jitter (0–1)" numeric value={backoff.jitterRatio} disabled={off} parse={number} format={plain} placeholder={String(RETRY_DEFAULTS.jitterRatio)} onChange={v => setBackoff('jitterRatio', v)} />
          </View>
          {retry.mode !== 'always' ? <><T style="caption1" color="secondary">Retry on</T><View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {[...RETRY_CODES.map(c => [c[0], c[1]] as [string, string]), ...codes.filter(c => !RETRY_CODES.some(r => r[0] === c)).map(c => [c, c] as [string, string])].map(([c, label]) => <Chip key={c} label={label} on={codes.includes(c)} disabled={off} onPress={() => setRetry('retryableCodes', codes.includes(c) ? codes.filter(x => x !== c) : [...codes, c])} />)}
          </View></> : null}
        </View> : null}
      </Section>
    </ScrollView>
    <View style={{ width: '100%', maxWidth: 760, alignSelf: 'center', paddingHorizontal: 14, paddingTop: 6, paddingBottom: 10, gap: 6 }}>
      {error || problem || (incomplete && dirty) ? <T style="caption1" color={error || problem ? 'danger' : 'secondary'}>{error || problem || incomplete || ''}</T> : null}
      <Button title={!row ? 'Add Provider' : row.configured ? 'Save Changes' : `Add ${row.displayName}`} loading={busy === 'save'} disabled={off || !!problem || !!incomplete || (!!row?.configured && !dirty)} onPress={() => void save()} />
    </View>
    {listed ? <ModelChooser listed={listed} current={models} onClose={() => setListed(null)} onApply={m => field('models', m)} /> : null}
  </KeyboardAvoidingView>;
}
