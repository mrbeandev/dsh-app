import { Platform } from 'react-native';
import { fetch as expoFetch } from 'expo/fetch';
import { randomUUID } from 'expo-crypto';
import { cookieFor } from '../../modules/dsh-installer';
import { Connection, endpoint, Frame, normalizeConnection, rpcEnvelope } from './protocol';
import { attachBinary, parseMultipart } from './multipart';
import { uploadTimeoutMs } from './requestTimeout';
import { diagnostic } from './diagnostics';
import { friendlyNetworkError } from './connectivity';

export class HarnessError extends Error {
  constructor(public code: string, message: string) { super(message); }
}
/** True when a request never reached the Harness (offline, timeout, tunnel down, 5xx, expired login): safe to retry later. */
/** An upload that sends no bytes for this long is treated as a dropped connection. */
const STALL_MS = 30_000;
export type CallOptions = { timeoutMs?: number; onUploadProgress?: (fraction: number) => void };
export function isTransportError(e: unknown) {
  if (e instanceof HarnessError) return e.code === 'transport' || e.code === 'unauthenticated';
  return true; // fetch rejections (network/DNS/timeout/abort) carry no Harness error code
}
export class HarnessClient {
  connection: Connection;
  private socket: WebSocket | null = null;
  private streams = new Map<string, { endpoint: string; args: Record<string, unknown>; receive: (frame: Frame) => void; duplex?: boolean }>();
  private cookie = '';
  private nextStream = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private networkPaused = false;
  setNetworkOffline(offline: boolean) {
    this.networkPaused = offline;
    if (offline) { clearTimeout(this.retry); this.socket?.close(); }
    else if (!this.closed && !this.socketOpen) this.connectStreams();
  }
  private attempts = 0;
  private openedAt = 0;
  clientId = '';
  onStatus: (status: 'connected' | 'reconnecting' | 'disconnected') => void = () => {};
  /** Called whenever anything arrives from the Harness (stream frame or successful RPC). */
  onActivity: () => void = () => {};
  get socketOpen() { return this.socket?.readyState === WebSocket.OPEN; }
  /** Native binary transfers use the same authenticated session as Remote calls. */
  get transferHeaders(): Record<string, string> { return Platform.OS !== 'web' && this.cookie ? { Cookie: this.cookie } : {}; }
  /** Skip the back-off and reconnect the live socket now (no-op while it is open). */
  reconnectNow() { if (this.closed || this.socketOpen) return; clearTimeout(this.retry); this.attempts = 0; try { this.socket?.close(); } catch { /* already closed */ } this.connectStreams(); }
  constructor(connection: Connection) { this.connection = normalizeConnection(connection); }
  async authenticate() {
    const url = new URL(endpoint(this.connection.url, '/'));
    url.searchParams.set('token', this.connection.token);
    // Capture the token exchange's redirect cookie before native fetch follows it and hides Set-Cookie.
    // React Native's fetch ignores redirect:'manual' on Android and silently downloads the whole Web UI
    // page; expo/fetch honours it, so the 303's Set-Cookie is readable and nothing else is fetched.
    const exchange = Platform.OS === 'web' ? null : await this.exchangeToken(12000);
    // The Harness answers a valid token with 303 + Set-Cookie. That already authenticates us, so skip
    // following the redirect (it downloads the whole Web UI page: ~1 s extra on a mobile tunnel).
    // Fall back to the follow request only if the exchange itself failed (older Harness / network error).
    // A 303 is only sent for a valid token (a bad one gets 401). Android's shared cookie jar stores the
    // session cookie even when it hides Set-Cookie from JS, so the redirect needn't be followed.
    const exchanged = !!exchange && (exchange.ok || exchange.status === 303);
    const response = exchanged ? exchange! : await fetch(url.toString(), { credentials: 'include', redirect: 'follow', signal: AbortSignal.timeout(12000) });
    // Native fetch maintains the cookie jar; explicitly retain a cookie when exposed by the platform.
    const cookie = response.headers.get('set-cookie');
    if (cookie) this.cookie = cookie.split(';')[0];
    if (!response.ok && !exchanged) throw new HarnessError('authentication', 'Harness refused the connection. Check the URL and current auth token.');
    // This list call proves the session works; keep its result so the first refresh can reuse it
    // instead of paying for an identical round trip over a slow tunnel.
    // A bad token already fails at the exchange above, so don't make the user wait for the session list
    // (~3 s over a mobile tunnel) before the live socket opens: fetch it in parallel and let the first
    // refresh await it. An auth failure here still surfaces through that refresh.
    const list = this.call('session/list', { _request: {} });
    list.catch(() => {}); // observed by the first refresh; avoid an unhandled-rejection warning meanwhile
    this.initialList = list;
  }
  /** Token → login cookie exchange without following the redirect; keeps the cookie when the Harness sends one. */
  private async exchangeToken(timeoutMs: number) {
    const url = new URL(endpoint(this.connection.url, '/'));
    url.searchParams.set('token', this.connection.token);
    const exchange = await expoFetch(url.toString(), { credentials: 'include', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
    const minted = exchange?.headers.get('set-cookie');
    if (minted) this.cookie = minted.split(';')[0];
    return exchange;
  }
  /**
   * Native uploads don't use Android's shared cookie store like fetch does, so they need the login cookie
   * itself. Read it from that store first: the Harness only sends a cookie when it logs someone in, and once
   * it restarts (new token) our saved token can't log in again, while the stored cookie keeps working. Only
   * without one, or after a refused transfer (`force`), exchange the saved token.
   */
  async ensureTransferAuth(force = false) {
    if (Platform.OS === 'web' || (this.cookie && !force)) return;
    const url = endpoint(this.connection.url, '/');
    const refused = force ? this.cookie : '';
    let stored = await cookieFor(url);
    if (!stored || stored === refused) { await this.exchangeToken(20000); stored = await cookieFor(url); }
    if (stored) this.cookie = stored;
    diagnostic('auth.transfer-cookie', { status: this.cookie ? 'ok' : 'missing' });
  }
  /** session/list request started by authenticate(); consumed once by the first refresh. */
  initialList: Promise<any> | null = null;
  async call<T = any>(method: string, args: Record<string, unknown>, opts: CallOptions = {}): Promise<T> {
    const start = Date.now(); diagnostic('rpc.start', { method });
    try { return opts.onUploadProgress && Platform.OS !== 'web' ? await this.performCallWithProgress<T>(method, args, opts) : await this.performCall<T>(method, args, opts.timeoutMs); }
    catch (e) { diagnostic('rpc.error', { method, durationMs: Date.now() - start, code: e instanceof HarnessError ? e.code : 'transport' }); throw e; }
    finally { diagnostic('rpc.end', { method, durationMs: Date.now() - start }); }
  }
  /**
   * Same RPC over XMLHttpRequest, which (unlike fetch) reports upload progress — used for messages with
   * images so the bubble can show how much has gone up. Same cookie, envelope, timeout and errors.
   */
  private performCallWithProgress<T = any>(method: string, args: Record<string, unknown>, opts: CallOptions): Promise<T> {
    const rpcId = randomUUID();
    const body = JSON.stringify(rpcEnvelope(method, args, rpcId));
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', endpoint(this.connection.url, `/api/${method}`));
      // No total time limit while bytes are still going up (slow links can need minutes for photos): give
      // up only when the upload stalls, or the reply doesn't come within the normal limit after it.
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      const arm = (ms: number, why: string) => { clearTimeout(watchdog); watchdog = setTimeout(() => { xhr.abort(); reject(new HarnessError('transport', why)); }, ms); };
      arm(STALL_MS, 'The upload stalled. Check your connection.');
      xhr.setRequestHeader('Content-Type', 'application/json');
      if (this.cookie) xhr.setRequestHeader('Cookie', this.cookie);
      xhr.withCredentials = true;
      xhr.upload.onprogress = e => { arm(STALL_MS, 'The upload stalled. Check your connection.'); if (e.lengthComputable && e.total > 0) opts.onUploadProgress?.(e.loaded / e.total); };
      xhr.upload.onload = () => { arm(opts.timeoutMs ?? 60_000, 'The Harness did not answer. Check your connection.'); opts.onUploadProgress?.(1); };
      xhr.onerror = () => { clearTimeout(watchdog); reject(new Error(friendlyNetworkError('Network request failed'))); };
      xhr.onabort = () => clearTimeout(watchdog);
      xhr.onload = () => {
        clearTimeout(watchdog);
        try {
          if (xhr.status === 401) throw new HarnessError('unauthenticated', 'Auth token expired. Reconnect with the current Harness token.');
          if (xhr.status === 403) throw new HarnessError('forbidden', `Harness rejected this host (${hostOf(this.connection.url)}).`);
          if (xhr.status === 404) throw new HarnessError('unavailable', 'This Harness does not support this feature.');
          if (xhr.status < 200 || xhr.status >= 300) throw new HarnessError('transport', `Harness request failed (${xhr.status}).`);
          const data = JSON.parse(xhr.responseText);
          if (data.type !== 'server-response' || data.rpcId !== rpcId) throw new HarnessError('protocol', 'Unexpected Harness response.');
          if (!data.result?.ok) throw new HarnessError(data.result?.error?.code ?? 'unknown', data.result?.error?.message ?? 'Harness request failed.');
          this.onActivity(); resolve(data.result.value);
        } catch (e) { reject(e); }
      };
      xhr.send(body);
    });
  }
  private async performCall<T = any>(method: string, args: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const rpcId = randomUUID();
    const body = JSON.stringify(rpcEnvelope(method, args, rpcId));
    const response = await fetch(endpoint(this.connection.url, `/api/${method}`), {
      method: 'POST', credentials: 'include', signal: AbortSignal.timeout(timeoutMs ?? uploadTimeoutMs(body.length)),
      headers: { 'Content-Type': 'application/json', ...(Platform.OS !== 'web' && this.cookie ? { Cookie: this.cookie } : {}) },
      body,
    });
    if (response.status === 401) throw new HarnessError('unauthenticated', 'Auth token expired. Reconnect with the current Harness token.');
    if (response.status === 403) throw new HarnessError('forbidden', `Harness rejected this host (${hostOf(this.connection.url)}). On the Harness, add it as a trusted host: start with "dsh web --trusted-host ${hostOf(this.connection.url)}" or add it to trustedHosts in ~/.dsh/profiles/web/cordis.patch.yml (see the app’s README).`);
    if (response.status === 404) throw new HarnessError('unavailable', 'This Harness does not support this feature.');
    if (!response.ok) throw new HarnessError('transport', `Harness request failed (${response.status}).`);
    const data = await response.json();
    if (data.type !== 'server-response' || data.rpcId !== rpcId) throw new HarnessError('protocol', 'Unexpected Harness response.');
    if (!data.result?.ok) throw new HarnessError(data.result?.error?.code ?? 'unknown', data.result?.error?.message ?? 'Harness request failed.');
    this.onActivity();
    return data.result.value;
  }
  request<T = any>(method: string, request: Record<string, unknown>, opts: CallOptions = {}) { return this.call<T>(method, { request }, opts); }
  /** Binary Remote (e.g. workspaceFiles/readBytes): multipart response with JSON metadata + raw byte parts. */
  async callBinary<T = any>(method: string, args: Record<string, unknown>): Promise<T> {
    const rpcId = randomUUID();
    const response = await fetch(endpoint(this.connection.url, `/api/${method}`), {
      method: 'POST', credentials: 'include', signal: AbortSignal.timeout(120000),
      headers: { 'Content-Type': 'application/json', ...(Platform.OS !== 'web' && this.cookie ? { Cookie: this.cookie } : {}) },
      body: JSON.stringify(rpcEnvelope(method, args, rpcId)),
    });
    if (response.status === 401) throw new HarnessError('unauthenticated', 'Auth token expired. Reconnect with the current Harness token.');
    if (!response.ok) throw new HarnessError('transport', `Harness request failed (${response.status}).`);
    const type = response.headers.get('content-type') ?? '';
    const body = new Uint8Array(await response.arrayBuffer());
    if (!type.startsWith('multipart/')) {
      const data = JSON.parse(new TextDecoder().decode(body));
      if (!data.result?.ok) throw new HarnessError(data.result?.error?.code ?? 'unknown', data.result?.error?.message ?? 'Harness request failed.');
      this.onActivity(); return data.result.value;
    }
    const { metadata, parts } = parseMultipart(body, type);
    if (metadata?.rpcId !== rpcId) throw new HarnessError('protocol', 'Unexpected Harness response.');
    if (!metadata.result?.ok) throw new HarnessError(metadata.result?.error?.code ?? 'unknown', metadata.result?.error?.message ?? 'Harness request failed.');
    return attachBinary(metadata, parts);
  }
  connectStreams() {
    if (this.networkPaused) return;
    this.closed = false;
    const url = endpoint(this.connection.url, '/api/remote.mux').replace(/^http/, 'ws');
    const Socket = WebSocket as any;
    this.socket = Platform.OS === 'web' ? new WebSocket(url) : new Socket(url, undefined, this.cookie ? { headers: { Cookie: this.cookie } } : undefined);
    this.socket!.onopen = () => {
      this.attempts = 0; this.openedAt = Date.now();
      diagnostic('socket.state', { status: 'open', count: this.streams.size });
      for (const [streamId, stream] of this.streams) {
        // Two-way streams restart on the Host when re-opened (e.g. terminal input numbering starts over at 1);
        // tell the owner first so nothing is sent with the old numbering before the new snapshot.
        if (stream.duplex) stream.receive({ type: 'stream-reopened' });
        this.open(streamId, stream.endpoint, stream.args);
      }
    };
    this.socket!.onmessage = (message) => {
      try {
        const frame = JSON.parse(String(message.data)); this.onActivity();
        if (frame.type === 'item') this.streams.get(frame.streamId)?.receive(frame.value);
        if (frame.type === 'error') { diagnostic('stream.error', { code: frame.error?.code ?? 'unknown' }); this.streams.get(frame.streamId)?.receive({ type: 'stream-error', error: frame.error }); }
      } catch { /* Ignore malformed frames, never execute server content. */ }
    };
    this.socket!.onclose = (ev: { code?: number; reason?: string }) => {
      diagnostic('socket.closed', { code: ev?.code ?? 0, status: String(ev?.reason ?? '').slice(0, 60).replace(/[^a-zA-Z0-9_.:/ -]/g, ''), durationMs: Date.now() - this.openedAt });
      this.clientId = '';
      if (!this.closed && !this.networkPaused) {
        diagnostic('socket.state', { status: 'reconnecting' }); this.onStatus('reconnecting');
        this.retry = setTimeout(() => this.connectStreams(), Math.min(1000 * 2 ** this.attempts++, 15000));
      }
    };
    this.socket!.onerror = (ev: Event) => { diagnostic('socket.error', { status: String((ev as unknown as { message?: string })?.message ?? '').slice(0, 80).replace(/[^a-zA-Z0-9_.:/ -]/g, '') }); this.socket?.close(); };
  }
  private open(streamId: string, endpoint: string, args: Record<string, unknown>) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'open', streamId, endpoint, payload: { args } }));
  }
  follow(endpoint: string, args: Record<string, unknown>, receive: (frame: Frame) => void) {
    const streamId = String(++this.nextStream);
    this.streams.set(streamId, { endpoint, args, receive });
    this.open(streamId, endpoint, args);
    return () => {
      this.streams.delete(streamId);
      if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'cancel', streamId }));
    };
  }
  /**
   * Two-way stream (Harness "uplink" endpoints such as terminal/attach): like follow(), plus `send(item)`
   * which delivers one uplink item on the same stream, matching the web client's `{type:'item'}` frames.
   * Items sent while the socket is down are dropped; on reconnect the stream is re-opened (the Host
   * then starts it again, e.g. a terminal re-sends a full screen snapshot).
   */
  duplex(endpoint: string, args: Record<string, unknown>, receive: (frame: Frame) => void) {
    const streamId = String(++this.nextStream);
    this.streams.set(streamId, { endpoint, args, receive, duplex: true });
    this.open(streamId, endpoint, args);
    return {
      send: (value: unknown) => {
        if (!this.streams.has(streamId) || this.socket?.readyState !== WebSocket.OPEN) return false;
        this.socket.send(JSON.stringify({ type: 'item', streamId, value }));
        return true;
      },
      close: () => {
        if (!this.streams.delete(streamId)) return;
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'cancel', streamId }));
      },
    };
  }
  /**
   * Answer a question/approval. Bounded: on a flaky tunnel the reply can be lost when the connection
   * flips mid-request, so give up after 15 s instead of leaving the card spinning; the card re-sends
   * once the Harness replays the request on the new connection.
   */
  async answer(eventId: string, value: unknown, clientId: string) {
    if (!clientId || clientId !== this.clientId) throw new HarnessError('stale', 'Reconnecting — your answer will be sent as soon as the connection is back.');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.call('$events/result', { clientId, eventId, outcome: { kind: 'result', value } }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HarnessError('transport', 'The Harness didn’t confirm your answer. It will be sent again when the connection recovers.')), 15_000); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  disconnect() {
    this.closed = true; clearTimeout(this.retry); this.streams.clear(); this.socket?.close(); this.socket = null; this.clientId = ''; this.onStatus('disconnected');
  }
}
/** Bare host[:port] of a Harness URL, as `--trusted-host` expects it. */
export function hostOf(url: string) { try { return new URL(url).host; } catch { return url; } }
export function errorMessage(error: unknown) { return error instanceof Error ? friendlyNetworkError(error.message) : 'Something went wrong. Please try again.'; }