import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { router } from 'expo-router';
import { useApp } from '../state/app';
import { useSplitPane } from '../lib/layout';
import { T } from './ui';
import { StatusBadge } from './StatusBadge';
import type { WorkflowMember, WorkflowRun } from '../lib/protocol';

/**
 * A workflow run as the web UI shows it: the run's name and progress, its agents grouped by phase,
 * each with a live status; tap an agent to open its session. The raw script stays behind "Details".
 */
export function WorkflowCard({ run, pending, children }: { run: WorkflowRun; pending: boolean; children?: React.ReactNode }) {
  const { colors, client } = useApp(); const pane = useSplitPane();
  const [details, setDetails] = useState(false);
  const counts = { running: 0, completed: 0, failed: 0, cancelled: 0 };
  for (const m of run.members) counts[m.state]++;
  const done = run.members.length - counts.running;
  const phases = groupByPhase(run.members);
  const state = run.stop === 'error' ? 'Failed' : run.stop === 'cancelled' ? 'Cancelled' : run.stop || !pending ? 'Finished' : 'Running';
  const open = (id: string) => { if (pane) pane.select(id); else router.push({ pathname: '/thread/[id]', params: { id, harness: client?.connection.url } }); };
  const summary = [counts.running && `${counts.running} running`, counts.completed && `${counts.completed} done`, counts.failed && `${counts.failed} failed`, counts.cancelled && `${counts.cancelled} cancelled`].filter(Boolean).join(' · ');

  return <View style={{ borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.fill, overflow: 'hidden' }}>
    <View style={{ padding: 10, gap: 6 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Ionicons name="git-network-outline" size={15} color={colors.muted} />
        <T style="footnote" weight="600" numberOfLines={1} styleOverride={{ flex: 1 }}>{run.name}</T>
        <T style="caption2" color={state === 'Failed' ? colors.danger : state === 'Running' ? colors.live : 'secondary'}>{state}</T>
      </View>
      {run.members.length ? <>
        <View style={{ height: 4, borderRadius: 2, backgroundColor: colors.border, overflow: 'hidden', flexDirection: 'row' }}>
          <View style={{ flex: counts.completed, backgroundColor: colors.live }} />
          <View style={{ flex: counts.failed, backgroundColor: colors.danger }} />
          <View style={{ flex: counts.cancelled, backgroundColor: colors.muted }} />
          <View style={{ flex: counts.running }} />
        </View>
        <T style="caption2" color="secondary">{`${done} of ${run.members.length} agents finished${summary ? ` · ${summary}` : ''}`}</T>
      </> : <T style="caption2" color="secondary">{pending ? 'Starting agents…' : 'No agents ran'}</T>}
    </View>
    {phases.map(([phase, members]) => <View key={phase || '-'} style={{ borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }}>
      {phase ? <T style="caption2" color="tertiary" weight="600" styleOverride={{ paddingHorizontal: 10, paddingTop: 6, letterSpacing: 0.5 }}>{phase.toUpperCase()}</T> : null}
      {members.map(m => <Pressable key={m.seq} accessibilityRole="button" accessibilityLabel={`${m.label}, ${m.state}. Open its session`} disabled={!m.childId} onPress={() => open(m.childId)}
        style={({ pressed }) => ({ minHeight: 38, paddingHorizontal: 10, flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: pressed ? colors.state : 'transparent' })}>
        <MemberMark state={m.state} />
        <T style="footnote" numberOfLines={1} styleOverride={{ flex: 1 }}>{m.label}</T>
        <T style="caption2" color={m.state === 'failed' ? colors.danger : 'tertiary'}>{m.state === 'running' ? 'Running' : m.state === 'completed' ? 'Done' : m.state === 'failed' ? 'Failed' : 'Cancelled'}</T>
        <Ionicons name="chevron-forward" size={13} color={colors.tertiary} />
      </Pressable>)}
    </View>)}
    {children ? <>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: details }} onPress={() => setDetails(v => !v)}
        style={({ pressed }) => ({ borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, minHeight: 36, paddingHorizontal: 10, flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: pressed ? colors.state : 'transparent' })}>
        <Ionicons name="code-slash-outline" size={13} color={colors.tertiary} />
        <T style="caption1" color="tertiary" styleOverride={{ flex: 1 }}>{details ? 'Hide script and result' : 'Script and result'}</T>
        <Ionicons name={details ? 'chevron-up' : 'chevron-down'} size={13} color={colors.tertiary} />
      </Pressable>
      {details ? <View style={{ borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }}>{children}</View> : null}
    </> : null}
  </View>;
}

function MemberMark({ state }: { state: WorkflowMember['state'] }) {
  const { colors } = useApp();
  if (state === 'running') return <View style={{ width: 14, alignItems: 'center' }}><StatusBadge kind="working" size={12} /></View>;
  const icon = state === 'completed' ? 'checkmark-circle' : state === 'failed' ? 'close-circle' : 'remove-circle-outline';
  return <Ionicons name={icon} size={14} color={state === 'completed' ? colors.live : state === 'failed' ? colors.danger : colors.muted} />;
}

/** Members grouped by phase, in first-seen order; members without a phase form one unnamed group. */
export function groupByPhase(members: WorkflowMember[]): [string, WorkflowMember[]][] {
  const groups = new Map<string, WorkflowMember[]>();
  for (const m of [...members].sort((a, b) => a.seq - b.seq)) { const k = m.phase ?? ''; if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(m); }
  return [...groups.entries()];
}
