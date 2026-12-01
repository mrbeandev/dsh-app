import type { HarnessClient } from './harness';
import type { WireEvent } from './protocol';
import { coverage, eventsBetween, putEvents } from './eventStore';

type Address = Record<string, unknown>;
type Page = { records: { type: string; event?: WireEvent }[]; hasMore: boolean };
const eventsOf = (p: Page) => p.records.filter(r => r.type === 'event' && r.event).map(r => r.event!) as WireEvent[];

/**
 * Background backfill for one opened chat: page older history from the Harness and store it in
 * full on the phone, until the start of the session. Small pages, a pause between them, and it
 * stops when the chat closes (signal). Pages already stored are skipped via coverage.
 */
/** Set while the user is touching/scrolling a chat; backfill waits so parsing never competes with frames. */
let busyUntil = 0;
export function markInteraction(ms = 1200) { busyUntil = Math.max(busyUntil, Date.now() + ms); }
const idle = async (signal: AbortSignal) => { while (!signal.aborted && Date.now() < busyUntil) await new Promise(r => setTimeout(r, Math.max(50, busyUntil - Date.now()))); };

export async function backfill(client: HarnessClient, url: string, sessionId: string, address: Address, throughSeq: number, signal: AbortSignal) {
  // Let the chat finish opening (first layout, scroll-to-bottom) before downloading older pages.
  await new Promise(r => setTimeout(r, 1500));
  for (let guard = 0; guard < 500 && !signal.aborted; guard++) {
    await idle(signal); if (signal.aborted) return;
    const cov = await coverage(url, sessionId);
    if (!cov || cov.complete) return;
    const page = await client.request<Page>('session/page', { address, throughSeq, beforeSeq: cov.low, maxMessages: 80 });
    await idle(signal); if (signal.aborted) return;
    const events = eventsOf(page);
    await putEvents(url, sessionId, events, { reachedStart: !page.hasMore || !events.length });
    if (!page.hasMore || !events.length) return;
    await new Promise(r => setTimeout(r, 250)); // stay gentle on the Harness and the UI thread
  }
}

/**
 * Full events for a folded turn's range. From the phone first; if part of the range was never
 * downloaded, fetch exactly that window from the Harness once and store it.
 */
export async function turnEvents(client: HarnessClient | null, url: string, sessionId: string, address: Address, throughSeq: number, fromSeq: number, toSeq: number): Promise<WireEvent[]> {
  const local = await eventsBetween(url, sessionId, fromSeq, toSeq);
  const cov = await coverage(url, sessionId);
  // Coverage is only a low..high range and can have gaps (live events + later pages), so also require
  // the exact start and end events to be on the phone; otherwise a row in a gap showed "No details".
  const have = new Set(local.map(e => e.seq));
  const covered = !!cov && cov.low <= fromSeq && cov.high >= toSeq && have.has(fromSeq) && have.has(toSeq);
  if (covered || !client) return local;
  const page = await client.request<Page>('session/page', { address, throughSeq: Math.max(throughSeq, toSeq), beforeSeq: toSeq + 1, maxMessages: 400, turnWindow: undefined });
  const fetched = eventsOf(page).filter(e => e.seq >= fromSeq && e.seq <= toSeq);
  await putEvents(url, sessionId, eventsOf(page));
  const merged = new Map(local.map(e => [e.seq, e])); for (const e of fetched) merged.set(e.seq, e);
  return [...merged.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * One page of recent history before `beforeSeq`, over HTTPS. Used right after a deliberately small live
 * snapshot (slow tunnels drop the socket if its first frame is large), to fill the screen.
 */
export async function recentPage(client: HarnessClient, address: Address, throughSeq: number, beforeSeq: number | undefined, maxMessages: number): Promise<{ full: WireEvent[]; hasMore: boolean } | null> {
  if (beforeSeq === undefined) return null;
  const page = await client.request<Page>('session/page', { address, throughSeq, beforeSeq, maxMessages });
  return { full: eventsOf(page), hasMore: !!page.hasMore };
}

/**
 * Events missing between what the phone already had (newest seq `knownMax`) and a live snapshot that
 * starts at `beforeSeq` — e.g. messages sent from the web UI while this chat was closed. Pages backwards
 * from the snapshot until a page reaches `knownMax` (overlap) or history ends. `reached` is false when the
 * hole is larger than `maxPages` pages: the caller should then drop its stale copy instead of showing a gap.
 */
export async function fillGap(client: HarnessClient, address: Address, throughSeq: number, beforeSeq: number, knownMax: number, maxPages = 8, pageMessages = 40): Promise<{ events: WireEvent[]; reached: boolean; hasMore: boolean }> {
  const out: WireEvent[] = []; let before = beforeSeq; let hasMore = true;
  for (let i = 0; i < maxPages; i++) {
    const page = await recentPage(client, address, throughSeq, before, pageMessages);
    if (!page) break;
    hasMore = page.hasMore;
    out.push(...page.full.filter(e => e.seq > knownMax && e.seq < beforeSeq));
    const lowest = page.full.reduce((m, e) => Math.min(m, e.seq), Infinity);
    if (lowest <= knownMax + 1 || !page.hasMore || !page.full.length) return { events: dedupe(out), reached: true, hasMore };
    before = lowest;
  }
  return { events: dedupe(out), reached: false, hasMore };
}
const dedupe = (events: WireEvent[]) => [...new Map(events.map(e => [e.seq, e])).values()].sort((a, b) => a.seq - b.seq);

