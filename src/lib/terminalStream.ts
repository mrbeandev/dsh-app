import { randomUUID } from 'expo-crypto';
import type { Frame } from './protocol';

/**
 * One interactive terminal connection, independent of Harness version.
 *
 * - Harness 0.2.1+: `terminal/attach` is one two-way stream. Output arrives as snapshot/output/state/ack
 *   frames; keystrokes and resizes are sent back on the same stream as numbered `write`/`resize` items.
 * - Harness 0.2.0: `terminal/follow` stream + separate `terminal/write` / `terminal/resize` calls.
 *
 * The attach endpoint is tried first; if the Harness says it doesn't exist ("no active Remote method
 * exports this endpoint"), it switches to the 0.2.0 calls for this and later terminals.
 */
type Client = {
  duplex: (endpoint: string, args: Record<string, unknown>, receive: (f: Frame) => void) => { send: (v: unknown) => boolean; close: () => void };
  follow: (endpoint: string, args: Record<string, unknown>, receive: (f: Frame) => void) => () => void;
  call: (method: string, args: Record<string, unknown>) => Promise<unknown>;
};
export type TerminalConnection = { write: (data: string) => Promise<void>; resize: (cols: number, rows: number) => void; close: () => void };

let legacy = false; // remembered per app run once the Harness turns out to be 0.2.0

export const isMissingEndpoint = (f: Frame) => f.type === 'stream-error' && /no active Remote method|not exported|unknown endpoint|method-not-found/i.test(`${f.error?.code ?? ''} ${f.error?.message ?? ''}`);

export function openTerminal(client: Client, agentId: string, id: string, receive: (f: Frame) => void): TerminalConnection {
  let current: TerminalConnection | null = null;
  const start = () => { current = legacy ? openLegacy(client, agentId, id, receive) : openAttach(client, agentId, id, f => {
    if (isMissingEndpoint(f)) { legacy = true; current?.close(); start(); return; }
    if (f.type === 'stream-error' && /sequence has a gap/i.test(String(f.error?.message ?? ''))) { current?.close(); start(); return; }
    receive(f);
  }); };
  start();
  return { write: d => current!.write(d), resize: (c, r) => current!.resize(c, r), close: () => current?.close() };
}

function openAttach(client: Client, agentId: string, id: string, receive: (f: Frame) => void): TerminalConnection {
  // The Host numbers this stream's input 1, 2, 3… and drops the stream on any skipped number
  // ("Terminal input sequence has a gap"). So: a number is only used once an item is actually sent,
  // and nothing is sent between a (re)open and its fresh snapshot, when numbering restarts.
  let sequence = 0; let ready = false;
  const stream = client.duplex('terminal/attach', { agentId, id }, f => {
    if (f.type === 'stream-reopened') { ready = false; return; }
    if (f.type === 'snapshot') { sequence = 0; ready = true; }
    if (f.type === 'ack' && f.refusal) receive({ type: 'stream-error', error: { code: 'terminal/control-unavailable', message: f.refusal === 'read-only' ? 'This terminal is being typed into from another device. Input is read-only here.' : 'The terminal is not running.' } } as Frame);
    else receive(f);
  });
  const send = (item: Record<string, unknown>) => {
    if (!ready) return false;
    if (!stream.send({ ...item, sequence: sequence + 1 })) { ready = false; return false; }
    sequence++; return true;
  };
  return {
    write: async data => { if (!send({ type: 'write', data })) throw new Error('Not connected — reconnecting to the terminal.'); },
    resize: (cols, rows) => { send({ type: 'resize', cols, rows }); },
    close: () => stream.close(),
  };
}

function openLegacy(client: Client, agentId: string, id: string, receive: (f: Frame) => void): TerminalConnection {
  const attachmentId = `att-${randomUUID().slice(0, 12)}`;
  const stop = client.follow('terminal/follow', { agentId, id, attachmentId }, receive);
  return {
    write: async data => { await client.call('terminal/write', { agentId, id, attachmentId, data }); },
    resize: (cols, rows) => { void client.call('terminal/resize', { agentId, id, attachmentId, cols, rows }).catch(() => {}); },
    close: stop,
  };
}

/** Test hook. */
export function _resetTerminalMode() { legacy = false; }
