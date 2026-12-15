/**
 * Outbound-only WebSocket to the control plane (Cloudflare Durable Object).
 * The agent server opens no inbound port: this link carries chat runs, work
 * RPCs and status. Reconnects with jittered exponential backoff.
 */
export class LinkClient {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private closed = false;
  private timer: NodeJS.Timeout | null = null;
  private liveness: NodeJS.Timeout | null = null;
  private lastInbound = 0;
  static readonly PING = '{"type":"link.ping"}';
  static readonly PONG = '{"type":"link.pong"}';

  constructor(private options: {
    url: string;
    token: string;
    onOpen: () => void;
    onMessage: (data: unknown) => void;
    onClose?: (reason: string) => void;
    log: (message: string) => void;
  }) {}

  get isOpen(): boolean { return this.ws?.readyState === WebSocket.OPEN; }

  start(): void { this.connect(); }

  send(message: Record<string, unknown>): boolean {
    if (!this.isOpen || !this.ws) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  stop(): void {
    this.closed = true;
    this.stopLiveness();
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close(1000, 'shutdown');
  }

  private connect(): void {
    if (this.closed) return;
    let ws: WebSocket;
    try {
      // undici (Node's global WebSocket) accepts a headers init; the token never goes in the URL.
      ws = new (WebSocket as any)(this.options.url, { headers: { Authorization: `Bearer ${this.options.token}` } });
    } catch (error) {
      this.options.log(`link: connect failed: ${error instanceof Error ? error.message : error}`);
      this.schedule();
      return;
    }
    this.ws = ws;
    // A handshake that never completes (e.g. the edge restarting) must not stall reconnects.
    const handshake = setTimeout(() => {
      this.options.log('link: handshake timed out');
      this.drop(ws);
    }, 20_000);
    ws.addEventListener('open', () => {
      clearTimeout(handshake);
      this.attempt = 0;
      this.lastInbound = Date.now();
      this.options.log('link: connected');
      this.startLiveness(ws);
      this.options.onOpen();
    });
    ws.addEventListener('message', (event: MessageEvent) => {
      this.lastInbound = Date.now();
      if (typeof event.data !== 'string' || event.data === LinkClient.PONG) return;
      let parsed: unknown;
      try { parsed = JSON.parse(event.data); } catch { return; }
      this.options.onMessage(parsed);
    });
    ws.addEventListener('close', (event: CloseEvent) => {
      clearTimeout(handshake);
      if (this.ws !== ws) return; // already dropped and replaced
      this.ws = null;
      this.stopLiveness();
      const reason = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ''}`;
      this.options.log(`link: closed ${reason}`);
      this.options.onClose?.(reason);
      this.schedule();
    });
    ws.addEventListener('error', () => { /* close follows */ });
  }

  /** Pings every 30 s (answered by the Durable Object runtime); 90 s of silence means a dead link. */
  private startLiveness(ws: WebSocket): void {
    this.stopLiveness();
    this.liveness = setInterval(() => {
      if (this.ws !== ws) return;
      if (Date.now() - this.lastInbound > 90_000) { this.options.log('link: no response for 90s, reconnecting'); this.drop(ws); return; }
      try { ws.send(LinkClient.PING); } catch { /* close follows */ }
    }, 30_000);
  }

  private stopLiveness(): void {
    if (this.liveness) clearInterval(this.liveness);
    this.liveness = null;
  }

  /** Abandons a socket that is stuck, then reconnects. */
  private drop(ws: WebSocket): void {
    if (this.ws === ws) this.ws = null;
    this.stopLiveness();
    try { ws.close(4001, 'unresponsive'); } catch { /* ignore */ }
    this.options.onClose?.('unresponsive');
    this.schedule();
  }

  private schedule(): void {
    if (this.closed || this.timer) return;
    const base = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt, 5));
    const delay = Math.round(base / 2 + Math.random() * base / 2);
    this.attempt++;
    this.timer = setTimeout(() => { this.timer = null; this.connect(); }, delay);
  }
}
