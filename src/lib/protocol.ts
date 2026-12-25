export type Connection = { url: string; token: string };
export type Session = { sessionId: string; updatedAt: number; running: boolean; blank: boolean; cwd?: string; projections?: { values: Record<string, unknown> }; agentAvailable?: boolean; parentSessionId?: string; origin?: 'subagent' };
/**
 * Same rule as the DSH Web UI sidebar (`sessionVisible` in dsh-client-ui-workspace): subagent child
 * sessions are never listed on their own (they belong to their parent thread), and blank sessions are
 * hidden unless one is the thread you're currently in.
 */
export function isListedSession(s: Session, currentId?: string) {
  if (s.origin === 'subagent') return false;
  if (s.blank && s.sessionId !== currentId) return false;
  return true;
}
export type WireEvent = { type: string; seq: number; time: number; data: Record<string, unknown> };
export type Frame = Record<string, any>;

export function normalizeConnection(input: Connection): Connection {
  let url: URL;
  try { url = new URL(input.url.trim()); } catch { throw new Error('Enter a complete Harness URL, including http:// or https://.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an HTTP or HTTPS URL without embedded credentials.');
  const token = input.token.trim() || url.searchParams.get('token') || '';
  if (!token) throw new Error('Enter the auth token printed by your Harness.');
  url.search = ''; url.hash = '';
  return { url: url.toString().replace(/\/$/, ''), token };
}
export function endpoint(base: string, path: string) { return `${base.replace(/\/$/, '')}/${path.replace(/^\//, '')}`; }
export function rpcEnvelope(method: string, args: Record<string, unknown>, rpcId: string) {
  return { type: 'client-request', rpcId, method, payload: { args } };
}
export function sessionTitle(session: Session) {
  const title = cleanTitle(session.projections?.values.title);
  return title || 'Untitled session';
}
/**
 * Some title models reply with JSON (`{"title": "…"}`) or wrap the title in quotes/code fences, and the
 * Harness stores that reply verbatim. Show just the title text.
 */
export function cleanTitle(value: unknown): string {
  if (typeof value !== 'string') return '';
  let t = value.trim().replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  if (t.startsWith('{')) {
    try { const o = JSON.parse(t); const v = o?.title ?? o?.name ?? o?.session_title; if (typeof v === 'string') t = v.trim(); } catch {
      const m = /"(?:title|name)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(t); if (m) t = m[1].replace(/\\"/g, '"').trim(); // cut-off JSON
    }
  }
  return t.replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').replace(/^title:\s*/i, '').trim();
}
export function textContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textContent).filter(Boolean).join('\n');
  if (value && typeof value === 'object') {
    const item = value as Record<string, unknown>;
    if (item.type === 'text') return String(item.text ?? '');
    if (item.type === 'file') return `Attachment: ${(item.attachment as any)?.name ?? 'file'}`;
    if (item.type === 'image') return '[Image]';
  }
  return '';
}
function reasoningText(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value.filter((b: any) => b?.type === 'reasoning' || b?.type === 'thinking').map((b: any) => String(b.text ?? b.thinking ?? '')).filter(Boolean).join('\n');
}

/**
 * One row in the mobile chat. Mirrors the DSH web chat's node kinds
 * (dsh-client-ui-chat): user prompts, assistant replies with reasoning,
 * tool calls paired with their results, context injections, compaction,
 * system prompt, turn failures, and command rows.
 */
/** An image attachment returned by a tool (e.g. Read image); bytes come from session/attachment. */
export type ImageRef = { attachmentId: string; mediaType: string; width: number; height: number; name?: string;
  /** The Harness's own reference, sent back as-is to fetch the bytes (0.2.2+ `session/attachment` wants the whole ref). */
  ref?: Record<string, unknown> };

/** Image blocks inside a message's content. */
export function imagesOf(content: unknown): ImageRef[] {
  if (!Array.isArray(content)) return [];
  return content.filter((b: any) => b?.type === 'image' && b.attachment?.attachmentId).map((b: any) => ({ attachmentId: String(b.attachment.attachmentId), mediaType: String(b.attachment.mediaType ?? 'image/png'), width: Number(b.attachment.width) || 0, height: Number(b.attachment.height) || 0, name: b.attachment.name, ref: b.attachment }));
}

export type TranscriptRow =
  | { id: string; kind: 'user'; text: string; source?: string; images?: ImageRef[] }
  | { id: string; kind: 'assistant'; text: string; reasoning?: string; interrupted?: boolean; lite?: boolean }
  | { id: string; kind: 'tool'; callId: string; name: string; args: string; workflow?: WorkflowRun; result?: string; isError?: boolean; errorReason?: string; pending: boolean; approval?: 'asked' | 'allowed' | 'denied' | 'cancelled'; lite?: boolean; resultSeq?: number; images?: ImageRef[] }
  | { id: string; kind: 'context'; label: string; summary?: string; text: string; icon: ContextIcon; lite?: boolean }
  | { id: string; kind: 'compaction'; state: 'running' | 'done' | 'failed'; summary?: string; tokens?: number; error?: string }
  | { id: string; kind: 'system'; text: string; lite?: boolean; bytes?: number }
  | { id: string; kind: 'failure'; text: string; warning?: boolean }
  | { id: string; kind: 'notice'; label: string; text?: string }
  | { id: string; kind: 'event'; label: string; text: string }
  /** A finished turn's process (tools, reasoning, interim replies) folded into one 'Completed in …' marker. */
  | { id: string; kind: 'turn'; durationMs: number; steps: number; tools: number; rows: TranscriptRow[]; outcome: 'completed' | 'interrupted' | 'failed' };
/** A `workflow` tool run, built from its tool-workflow/* lifecycle events. */
export type WorkflowMember = { seq: number; label: string; phase?: string; childId: string; state: 'running' | 'completed' | 'failed' | 'cancelled' };
export type WorkflowRun = { runId: string; name: string; members: WorkflowMember[]; stop?: 'completed' | 'cancelled' | 'error' };
export type ContextIcon = 'time' | 'goal' | 'skill' | 'plan' | 'schedule' | 'hook' | 'tools' | 'answer' | 'subagent' | 'webhook' | 'info';

/** Event types that carry no user-visible content (the web chat hides them too). */
const HIDDEN = new Set(['turn/start', 'step/start', 'step/end', 'request/header', 'request/context', 'session/end-seed', 'attempt/start', 'attempt/started', 'permission/preset', 'sandbox/mode', 'approval/policy', 'model/selection', 'session/title', 'agent/inbox/spliced', 'compaction/prune', 'goal/change', 'todo/write', 'tool/ptc-dispatch', 'tool/ptc-dispatch-start',
  // Harness 0.2.1 bookkeeping: background-job registry, title/feedback/hook/delivery logs, subagent and
  // team metadata, workflow lifecycle, image offload. None carry chat content.
  'job/registered', 'job/settled', 'llm/retry-started', 'session/title-llm-request', 'web/deepseek-search-llm-request',
  'session-log-deepseek/delivery-accepted', 'feedback/message-delete', 'feedback/message-put', 'feedback/record',
  'hook/invoked', 'hook/result', 'image/offload', 'agent-preset/selected', 'subagent/catalog', 'subagent/descriptor',
  'subagent/model-selection-policy', 'team/member', 'team/mode', 'team/message/queued', 'team/message/delivered', 'team/task',
  'workspace/changes']);

/** How each user/message `source.kind` is presented. Unknown non-user kinds fall back to a generic context row. */
const CONTEXT_SOURCES: Record<string, { label: string; icon: ContextIcon; hidden?: boolean }> = {
  'runtime-context': { label: 'Runtime context', icon: 'info', hidden: true },
  'time-context': { label: 'Time context', icon: 'time', hidden: true },
  'tmux-context': { label: 'Terminal context', icon: 'info', hidden: true },
  'model-selection': { label: 'Model changed', icon: 'info' },
  goal: { label: 'Goal round', icon: 'goal' },
  'tool-goal': { label: 'Goal update', icon: 'goal' },
  'skill-invocation': { label: 'Skill loaded', icon: 'skill' },
  'plan-mode': { label: 'Plan mode', icon: 'plan' },
  schedule: { label: 'Scheduled reminder', icon: 'schedule' },
  'hooks-claude-code': { label: 'Hook output', icon: 'hook' },
  'hooks-codex': { label: 'Hook output', icon: 'hook' },
  'tool-registry': { label: 'Tools changed', icon: 'tools' },
  'ptc-mode': { label: 'Tool mode', icon: 'tools' },
  'tool-jobs': { label: 'Background job update', icon: 'tools' },
  'user-question-reply': { label: 'Your answer', icon: 'answer' },
  'user-approval': { label: 'Approval', icon: 'answer' },
  'repeat-tool-reminder': { label: 'Repeat-tool reminder', icon: 'info', hidden: true },
  'subagent-settled': { label: 'Subagent finished', icon: 'subagent' },
  webhook: { label: 'Webhook', icon: 'webhook' },
};

function contextRow(seq: number, source: Record<string, any>, text: string): TranscriptRow | null {
  const kind = String(source.kind ?? 'context');
  const known = CONTEXT_SOURCES[kind];
  // Ordinary context injections are omitted, as in the web chat; notices with a one-line summary stay visible.
  const summary = source.form === 'notice' && typeof source.summary === 'string' ? source.summary : undefined;
  if (known?.hidden && !summary) return null;
  if (!known && (source.form === 'instructions' || source.form === 'snapshot' || source.form === 'catalog') && !summary) return null;
  const label = kind === 'goal' && source.round ? `Goal round ${source.round}` : known?.label ?? kind.replace(/[-_]/g, ' ').replace(/^\w/, c => c.toUpperCase());
  return { id: String(seq), kind: 'context', label, summary, text, icon: known?.icon ?? 'info' };
}

function failureText(reason: any): string | null {
  if (!reason || reason.kind === 'completed') return null;
  if (reason.kind === 'error') { const e = reason.error ?? {}; return e.code === 'QUOTA' || e.code === 'ACCOUNT_QUOTA' ? 'Usage quota reached. Try again later.' : String(e.message ?? e.code ?? 'The turn failed.'); }
  if (reason.kind === 'aborted') return reason.reason?.kind === 'user' ? 'Stopped' : 'Turn cancelled';
  if (reason.kind === 'max-tokens') return 'Reached the output-token limit';
  if (reason.kind === 'blocked') return 'Turn blocked';
  if (reason.kind === 'interrupted') return 'Turn interrupted';
  return null;
}

/**
 * Fold the event log into chat rows. Tool calls are paired with their results by callId,
 * compaction start/summary/end collapse into one row, and bookkeeping events disappear.
 */
/**
 * tool-workflow/* events carry no callId; a run belongs to the workflow tool call that is still
 * pending when its run-start arrives (the Harness runs one workflow per call, inside that call).
 */
function applyWorkflowEvent(runs: Map<string, WorkflowRun>, tools: Map<string, Extract<TranscriptRow, { kind: 'tool' }>>, event: WireEvent) {
  const d = (event.data ?? {}) as Record<string, any>;
  const runId = String(d.runId ?? '');
  if (event.type === 'tool-workflow/run-start') {
    const run: WorkflowRun = { runId, name: String(d.name ?? 'workflow'), members: [] };
    runs.set(runId, run);
    const row = [...tools.values()].reverse().find(r => r.pending && r.name.replace(/^.*__/, '') === 'workflow' && !r.workflow);
    if (row) row.workflow = run;
    return;
  }
  const run = runs.get(runId); if (!run) return;
  if (event.type === 'tool-workflow/agent-start') {
    if (!run.members.some(m => m.seq === d.seq)) run.members.push({ seq: Number(d.seq), label: String(d.label ?? `agent ${d.seq}`), phase: d.phase ? String(d.phase) : undefined, childId: String(d.childId ?? ''), state: 'running' });
  } else if (event.type === 'tool-workflow/agent-end') {
    const m = run.members.find(x => x.seq === d.seq);
    if (m) m.state = d.outcome === 'failed' ? 'failed' : d.outcome === 'cancelled' ? 'cancelled' : 'completed';
  } else if (event.type === 'tool-workflow/run-end') {
    run.stop = d.stopReason === 'cancelled' ? 'cancelled' : d.stopReason === 'error' ? 'error' : 'completed';
    for (const m of run.members) if (m.state === 'running') m.state = run.stop === 'completed' ? 'completed' : 'cancelled';
  }
}

export function buildTranscript(events: readonly WireEvent[]): TranscriptRow[] {
  return new TranscriptBuilder().add(events).snapshot();
}

/** Turns events into rows, one batch after another. Later events update earlier rows (a tool's result, a compaction's end). */
export class TranscriptBuilder {
  private rows: TranscriptRow[] = [];
  private tools = new Map<string, Extract<TranscriptRow, { kind: 'tool' }>>();
  private compactions = new Map<string, Extract<TranscriptRow, { kind: 'compaction' }>>();
  private approvals = new Map<string, Extract<TranscriptRow, { kind: 'tool' }>>();
  private workflows = new Map<string, WorkflowRun>();
  private lastSystem = '';
  /** Copies already handed out. A row that changes afterwards gets a new copy, never an edit of the old one. */
  private copies = new Map<TranscriptRow, TranscriptRow>();
  private changed(row: TranscriptRow | undefined) { if (row) this.copies.delete(row); }
  snapshot(): TranscriptRow[] {
    return this.rows.map(row => {
      let copy = this.copies.get(row);
      if (!copy) { copy = row.kind === 'tool' && row.workflow ? { ...row, workflow: { ...row.workflow, members: row.workflow.members.map(m => ({ ...m })) } } : { ...row }; this.copies.set(row, copy); }
      return copy;
    });
  }
  add(events: readonly WireEvent[]): this {
  const { rows, tools, compactions, approvals, workflows } = this;
  for (const event of events) {
    const d = event.data ?? {};
    const id = String(event.seq);
    if (HIDDEN.has(event.type)) continue;
    if (event.type.startsWith('tool-workflow/')) { applyWorkflowEvent(workflows, tools, event); for (const row of tools.values()) if (row.workflow) this.changed(row); continue; }
    switch (event.type) {
      case 'user/message':
      case 'message/user': {
        const source = (d.source ?? (d.message as any)?.source ?? {}) as Record<string, any>;
        const text = textContent(d.content ?? (d.message as any)?.content);
        if (!source.kind || source.kind === 'user') {
          const images = imagesOf(d.content ?? (d.message as any)?.content);
          if (text || images.length) rows.push({ id, kind: 'user', text, ...(images.length ? { images } : {}) });
          break;
        }
        if (source.kind === 'compact-checkpoint') {
          // The replacement message carries the summary; show it on the compaction row instead of a duplicate.
          const latest = [...compactions.values()].pop();
          if (latest) { latest.summary ||= text; this.changed(latest); } else rows.push({ id, kind: 'compaction', state: 'done', summary: text });
          break;
        }
        const row = contextRow(event.seq, source, text); if (row) rows.push((d as any).__lite && row.kind === 'context' ? { ...row, lite: true } : row);
        break;
      }
      case 'system/message': {
        const text = textContent((d.message as any)?.content);
        // The web chat omits the system prompt; we keep one quiet collapsible row when it changes.
        if ((d as any).__lite) { rows.push({ id, kind: 'system', text: '', lite: true, bytes: Number((d as any).__lite.bytes) || 0 }); break; }
        if (text && text !== this.lastSystem) { this.lastSystem = text; rows.push({ id, kind: 'system', text }); }
        break;
      }
      case 'developer/message': {
        const text = textContent((d.message as any)?.content);
        if ((d as any).__lite) rows.push({ id, kind: 'context', label: 'Session update', text: '', icon: 'tools', lite: true });
        else if (text) rows.push({ id, kind: 'context', label: 'Session update', text, icon: 'tools' });
        break;
      }
      case 'assistant/message':
      case 'attempt/settled': {
        const message = (d.message ?? d.assistantMessage) as any;
        const text = textContent(message?.content ?? d.content);
        const reasoning = reasoningText(message?.content);
        if (text || reasoning) rows.push({ id, kind: 'assistant', text, reasoning: reasoning || undefined, interrupted: d.interrupted === true, lite: !!(d as any).__lite });
        break;
      }
      case 'assistant/attempt': {
        const failure = (d.stream as any[] | undefined)?.map(r => r?.chunk?.reason?.failure).find(Boolean);
        if (failure) rows.push({ id, kind: 'failure', text: `Generation failed: ${failure.message ?? failure.code ?? 'Unknown model error'}` });
        break;
      }
      case 'tool/call': {
        const row: Extract<TranscriptRow, { kind: 'tool' }> = { id, kind: 'tool' as const, callId: String(d.callId ?? id), name: String(d.name ?? 'tool'), args: String(d.arguments ?? ''), pending: true, lite: !!(d as any).__lite };
        tools.set(row.callId, row); rows.push(row);
        break;
      }
      case 'tool/result': {
        const message = d.message as any;
        const callId = String(message?.toolCallId ?? message?.source?.callId ?? '');
        const result = textContent(message?.content);
        const err = d.error as any;
        const row = tools.get(callId);
        const images = imagesOf(message?.content);
        if (row) { this.changed(row); row.result = result; row.isError = !!message?.isError; row.errorReason = err?.reason; row.pending = false; row.resultSeq = event.seq; if (images.length) row.images = images; if ((d as any).__lite) row.lite = true; }
        else rows.push({ id, kind: 'tool', callId: callId || id, name: 'Tool result', args: '', result, isError: !!message?.isError, errorReason: err?.reason, pending: false });
        break;
      }
      case 'approval/asked': {
        // Approval state is shown on the tool row it guards (like the Web chat), not as its own row.
        const row = tools.get(String(d.callId ?? '')) ?? [...tools.values()].reverse().find(r => r.name === d.toolName && r.pending);
        if (row) { this.changed(row); row.approval = 'asked'; approvals.set(String(d.id), row); }
        break;
      }
      case 'approval/decided': {
        const row = approvals.get(String(d.id));
        const o = typeof d.outcome === 'string' ? d.outcome : String((d.outcome as any)?.kind ?? '');
        if (row) { this.changed(row); row.approval = /allow|approve|accept/i.test(o) ? 'allowed' : /reject|deny/i.test(o) ? 'denied' : 'cancelled'; }
        break;
      }
      case 'compaction/start': {
        const row = { id, kind: 'compaction' as const, state: 'running' as const };
        compactions.set(String(d.compactionId ?? id), row); rows.push(row);
        break;
      }
      case 'compaction/summary': {
        const row = compactions.get(String(d.compactionId ?? ''));
        const summary = textContent(d.summary);
        if (row) { this.changed(row); row.summary = summary; row.tokens = Number(d.shadowedTokenCount) || undefined; }
        else rows.push({ id, kind: 'compaction', state: 'done', summary, tokens: Number(d.shadowedTokenCount) || undefined });
        break;
      }
      case 'compaction/end': {
        const row = compactions.get(String(d.compactionId ?? ''));
        if (row) { this.changed(row); (row as any).state = d.error ? 'failed' : 'done'; if (d.error) row.error = String(d.error); }
        break;
      }
      case 'turn/end': {
        const text = failureText(d.reason);
        if (text) rows.push({ id, kind: 'failure', text, warning: (d.reason as any)?.kind !== 'error' });
        break;
      }
      case 'command/run':
      case 'command/done': {
        if (event.type === 'command/run') rows.push({ id, kind: 'notice', label: `/${String(d.name ?? d.command ?? 'command').replace(/^\//, '')}`, text: typeof d.line === 'string' ? d.line : undefined });
        break;
      }
      case 'llm/retry': {
        // The provider failed a request and the Harness is retrying it.
        const f = (d.failure ?? {}) as { message?: string; status?: number };
        const of = typeof d.maxRetries === 'number' ? ` of ${d.maxRetries}` : '';
        const wait = typeof d.delayMs === 'number' && d.delayMs >= 1000 ? ` in ${Math.round(d.delayMs / 1000)}s` : '';
        rows.push({ id, kind: 'failure', warning: true, text: `Model request failed${f.status ? ` (${f.status})` : ''} — retrying${wait} (attempt ${Number(d.retry ?? 0) + 1}${of}).${f.message ? ` ${String(f.message).slice(0, 200)}` : ''}` });
        break;
      }
      case 'plan/mode': rows.push({ id, kind: 'notice', label: d.active ? 'Plan mode on' : 'Plan mode off' }); break;
      case 'working-directory/change': if (typeof d.cwd === 'string') rows.push({ id, kind: 'notice', label: 'Working directory', text: d.cwd }); break;
      case 'deliverables/presented': {
        const files = Array.isArray(d.files) ? (d.files as { path?: string }[]).map(x => String(x.path ?? '')).filter(Boolean) : [];
        if (files.length) rows.push({ id, kind: 'notice', label: files.length === 1 ? 'Presented a file' : `Presented ${files.length} files`, text: files.join('\n') });
        break;
      }
      case 'schedule/change': {
        const op = String(d.operation ?? '');
        const sch = (d.schedule ?? {}) as { title?: string; prompt?: string };
        const what = sch.title ?? (typeof sch.prompt === 'string' ? sch.prompt.slice(0, 80) : '');
        if (op === 'create') rows.push({ id, kind: 'notice', label: 'Reminder scheduled', text: what || undefined });
        else if (op === 'delete') rows.push({ id, kind: 'notice', label: 'Reminder removed' });
        break;
      }
      default:
        // Unknown event types (newer Harness, plugins) are internal unless proven otherwise: the web chat
        // doesn't show them, and a raw JSON row is noise. They stay in the log and the diagnostics.
        break;
    }
  }
  return this;
  }
}

/** @deprecated kept for tests; prefer buildTranscript. */
export function projectEvent(event: WireEvent): TranscriptRow | null {
  return buildTranscript([event])[0] ?? null;
}

/** Short human title for a tool call, like the web chat's tool rows ("Ran npm test", "Read app.tsx"). */
export function toolTitle(name: string, args: string): { verb: string; target: string } {
  let a: Record<string, any> = {};
  try { a = JSON.parse(args || '{}'); } catch { /* raw args */ }
  const base = (p: unknown) => typeof p === 'string' ? p.split('/').filter(Boolean).pop() ?? p : '';
  const n = name.toLowerCase();
  if (/bash|shell|pwsh|exec|command|run_code/.test(n)) return { verb: n.includes('run_code') ? 'Ran code' : 'Ran', target: String(a.command ?? a.cmd ?? a.description ?? '').split('\n')[0] };
  if (/^read|read_file|view/.test(n)) return { verb: 'Read', target: base(a.file_path ?? a.path) };
  if (/write|create_file/.test(n)) return { verb: 'Wrote', target: base(a.file_path ?? a.path) };
  if (/edit|str_replace|patch/.test(n)) return { verb: 'Edited', target: base(a.file_path ?? a.path) };
  if (/grep|search_files|find/.test(n)) return { verb: 'Searched', target: String(a.pattern ?? a.query ?? '') };
  if (/glob|list|ls/.test(n)) return { verb: 'Listed', target: String(a.pattern ?? a.path ?? '') };
  if (/web_search|search/.test(n)) return { verb: 'Searched the web', target: Array.isArray(a.queries) ? a.queries.join(', ') : String(a.query ?? '') };
  if (/fetch/.test(n)) return { verb: 'Fetched', target: String(a.url ?? '') };
  if (/todo/.test(n)) return { verb: 'Updated todos', target: '' };
  if (/subagent|agent/.test(n)) return { verb: 'Delegated', target: String(a.description ?? '') };
  if (/ask_user|question/.test(n)) return { verb: 'Asked you', target: '' };
  if (/skill/.test(n)) return { verb: 'Used skill', target: String(a.name ?? '') };
  if (/goal/.test(n)) return { verb: 'Updated goal', target: '' };
  return { verb: name.replace(/^mcp__\w+__/, '').replace(/[_-]/g, ' '), target: '' };
}

/** Row kinds that are "process" — hidden behind the marker once a turn has finished. */
const PROCESS = new Set<TranscriptRow['kind']>(['tool', 'context', 'compaction', 'event', 'notice']);

/**
 * Web-UI style turn folding: once a turn ends, everything between your prompt and the agent's final
 * reply (tool calls, reasoning, interim assistant text, context rows) collapses into one
 * "Completed in 4m 5s" marker that expands on tap. The running turn and failures stay visible.
 */
export function foldTurns(events: readonly WireEvent[], rows: TranscriptRow[]): TranscriptRow[] {
  const turns: { start: number; end?: number; startTime: number; endTime?: number; outcome: 'completed' | 'interrupted' | 'failed'; steps: number }[] = [];
  // A history page usually begins at a user message, after that turn's turn/start. If the first turn/end
  // comes before any turn/start, the page opened mid-turn: treat the page start as that turn's start so it
  // folds immediately (otherwise it renders expanded, then collapses once older history arrives).
  const firstStart = events.findIndex(e => e.type === 'turn/start');
  const firstEnd = events.findIndex(e => e.type === 'turn/end');
  if (events.length && firstEnd >= 0 && (firstStart < 0 || firstEnd < firstStart)) turns.push({ start: events[0].seq, startTime: events[0].time, outcome: 'completed', steps: 0 });
  for (const e of events) {
    if (e.type === 'turn/start') turns.push({ start: e.seq, startTime: e.time, outcome: 'completed', steps: 0 });
    const t = turns[turns.length - 1];
    if (!t || t.end !== undefined) continue;
    if (e.type === 'step/start') t.steps++;
    if (e.type === 'turn/end') {
      const kind = String((e.data as any)?.reason?.kind ?? 'completed');
      t.end = e.seq; t.endTime = e.time; t.outcome = kind === 'completed' ? 'completed' : kind === 'error' ? 'failed' : 'interrupted';
    }
  }
  if (!turns.length) return rows;
  // Turns are in order, so the last one starting at or before `seq` is found by halving.
  const turnOf = (seq: number) => {
    let lo = 0, hi = turns.length - 1, at = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (turns[mid].start <= seq) { at = mid; lo = mid + 1; } else hi = mid - 1; }
    return at >= 0 && (turns[at].end === undefined || seq <= turns[at].end!) ? at : -1;
  };
  const out: TranscriptRow[] = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i]; const ti = turnOf(Number(row.id));
    const t = ti >= 0 ? turns[ti] : undefined;
    if (!t || t.end === undefined || row.kind === 'user') { out.push(row); i++; continue; }
    // Gather this finished turn's rows (stop at the next user message or another turn).
    const group: TranscriptRow[] = [];
    while (i < rows.length && rows[i].kind !== 'user' && turnOf(Number(rows[i].id)) === ti) group.push(rows[i++]);
    // Keep the final assistant reply (and anything after it, e.g. a failure) visible; fold the rest.
    let last = -1; for (let k = group.length - 1; k >= 0; k--) if (group[k].kind === 'assistant' && (group[k] as any).text) { last = k; break; }
    const hidden = group.slice(0, last >= 0 ? last : group.length).filter(r => PROCESS.has(r.kind) || r.kind === 'assistant');
    const shown = last >= 0 ? group.slice(last) : group.filter(r => !PROCESS.has(r.kind) && r.kind !== 'assistant');
    const finalRow = last >= 0 ? group[last] as Extract<TranscriptRow, { kind: 'assistant' }> : undefined;
    // The final reply's own reasoning belongs to the process too.
    if (finalRow?.reasoning) { hidden.push({ id: `${finalRow.id}:r`, kind: 'assistant', text: '', reasoning: finalRow.reasoning }); shown[0] = { ...finalRow, reasoning: undefined }; }
    const tools = hidden.filter(r => r.kind === 'tool').length;
    if (hidden.length) out.push({ id: `turn:${t.start}`, kind: 'turn', durationMs: Math.max(0, (t.endTime ?? t.startTime) - t.startTime), steps: t.steps, tools, rows: hidden, outcome: t.outcome });
    out.push(...shown);
  }
  return out;
}
