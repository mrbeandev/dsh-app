import { TranscriptBuilder, foldTurns, type TranscriptRow, type WireEvent } from './protocol';

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  return Object.keys({ ...x, ...y }).every(k => sameValue(x[k], y[k]));
};
/** `next`, with every row that looks the same replaced by the previous object, so memoised rows skip re-rendering. */
export function reuseRows(prev: TranscriptRow[], next: TranscriptRow[]): TranscriptRow[] {
  const old = new Map(prev.map(r => [r.id, r] as const));
  const out = next.map(r => { const o = old.get(r.id); return o && sameValue(o, r) ? o : r; });
  return out.length === prev.length && out.every((r, i) => r === prev[i]) ? prev : out;
}
/** Records → chat rows for one open chat. New events at the end are added to the previous result instead of rebuilding it. */
export function createTranscript() {
  let builder = new TranscriptBuilder(); let seen: readonly WireEvent[] = []; let rows: TranscriptRow[] = [];
  return (records: readonly WireEvent[]): TranscriptRow[] => {
    if (records === seen) return rows;
    let from = seen.length;
    if (records.length < from) from = -1; else for (let i = 0; i < seen.length; i++) if (records[i] !== seen[i]) { from = -1; break; }
    if (from < 0) { builder = new TranscriptBuilder(); from = 0; }
    builder.add(from ? records.slice(from) : records);
    rows = reuseRows(rows, foldTurns(records, builder.snapshot())); seen = records;
    return rows;
  };
}
/**
 * Streaming Markdown in pieces, so each update re-parses only the last one. Splits at blank lines outside
 * code fences, and only before plain text: lists, quotes and indented text can continue across a blank line.
 */
export function splitMarkdown(text: string): string[] {
  const out: string[] = []; let start = 0; let fence = ''; let pos = 0; let blank = false;
  for (const line of text.split('\n')) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && !fence) { if (blank && pos > start && line[0] === mark[0]) { out.push(text.slice(start, pos)); start = pos; } fence = mark; }
    else if (mark && fence && mark[0] === fence[0] && mark.length >= fence.length && !line.trim().replace(/[`~]+/, '')) fence = '';
    else if (!fence && blank && pos > start && /^[^\s>|*+\-\d]/.test(line)) { out.push(text.slice(start, pos)); start = pos; }
    blank = !fence && !line.trim(); pos += line.length + 1;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}
