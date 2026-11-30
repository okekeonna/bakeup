import { TransportError, type Frame } from './protocol';

interface Session { rid: string; id: string; token: string; cursor: string }
interface Out { to: string; f: Frame; key?: string }

const REQUEST_TIMEOUT = 10_000;
/** How often the host renews the room so it doesn't expire mid-game. */
const KEEP_MS = 5 * 60_000;
/** Well under the server's limit; big photos get split across requests. */
const BATCH_CHARS = 150_000;

async function call(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch('/api/room', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
  } catch { throw new TransportError('network', 'Couldn’t reach BakeItUp — check your internet.'); }
  const json = await res.json().catch(() => null) as Record<string, unknown> | null;
  if (res.ok && json) return json;
  switch (json?.error) {
    case 'taken': throw new TransportError('taken', 'That room code is already in use.');
    case 'not-found': throw new TransportError('not-found', `No room called ${String(body.code)} — check the code.`);
    case 'gone': case 'forbidden': throw new TransportError('gone', 'That room has closed.');
    case 'limit': throw new TransportError('limit', 'The backup connection has reached its usage limit. Try another network, or play solo for now.');
    case 'unconfigured': throw new TransportError('unconfigured', 'Couldn’t connect directly, and the backup connection isn’t set up.');
    default: throw new TransportError('network', 'Couldn’t reach the backup connection — try again in a moment.');
  }
}

/**
 * Sends and receives frames through our own site over plain HTTPS. One request
 * both sends everything queued and collects anything new. It checks every
 * second during play and slows down when nothing happens, to save commands.
 */
export class RelayClient {
  onFrame: (from: string, f: Frame) => void = () => {};
  onGone: () => void = () => {};
  /** Host only: nobody is using the relay, so just listen for newcomers. */
  quiet = false;

  private out: Out[] = [];
  private timer = 0;
  private busy = false;
  private closed = false;
  private fails = 0;
  private lastActive = performance.now();
  private lastKeep = performance.now();
  private lastSync = 0;
  private wake = () => { if (!document.hidden) this.schedule(0); };

  private constructor(private code: string, private s: Session) {
    document.addEventListener('visibilitychange', this.wake);
    this.schedule(0);
  }

  static async create(code: string) { return new RelayClient(code, await call({ op: 'create', code }) as unknown as Session); }
  static async join(code: string) { return new RelayClient(code, await call({ op: 'join', code }) as unknown as Session); }

  /** A frame with a `key` is replaced by any newer one with the same key. */
  send(to: string, f: Frame, key?: string) {
    if (this.closed) return;
    if (key) this.out = this.out.filter((o) => o.key !== key || o.to !== to);
    this.out.push({ to, f, key });
    if (f.k === 'p') return; // keep-alives wait for the next check
    this.lastActive = performance.now();
    // Real messages go almost at once; live progress waits for the next check.
    if (!key && !this.busy && !this.fails) this.schedule(Math.max(60, 400 - (performance.now() - this.lastSync)));
  }

  private interval() {
    if (this.fails) return Math.min(8000, 500 * 2 ** this.fails);
    if (this.out.some((o) => !o.key && o.f.k !== 'p')) return 400;
    const idle = performance.now() - this.lastActive;
    const ms = idle < 20_000 ? 1000 : idle < 180_000 ? 2000 : idle < 900_000 ? 4000 : 8000;
    return this.quiet ? Math.max(3000, ms) : ms;
  }

  private schedule(ms: number) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.sync(), ms);
  }

  private takeBatch() {
    let size = 0, n = 0;
    while (n < this.out.length) {
      size += JSON.stringify(this.out[n]).length;
      if (n && size > BATCH_CHARS) break;
      n++;
    }
    return this.out.splice(0, n);
  }

  private async sync() {
    if (this.busy || this.closed) return;
    this.busy = true;
    const batch = this.takeBatch();
    const now = performance.now();
    const keep = this.s.id === 'host' && now - this.lastKeep > KEEP_MS;
    let more = false;
    try {
      const r = await call({ op: 'sync', code: this.code, ...this.s, keep, items: batch.map(({ to, f }) => ({ to, f })) });
      this.fails = 0;
      if (keep) this.lastKeep = now;
      this.s.cursor = String(r.cursor);
      more = !!r.more;
      for (const { from, f } of r.items as { from: string; f: Frame }[]) {
        if (this.closed) return;
        if (f.k !== 'p') this.lastActive = performance.now();
        this.onFrame(from, f);
      }
    } catch (e) {
      if (this.closed) return;
      if (e instanceof TransportError && e.code === 'gone') { this.stop(); this.onGone(); return; }
      // Sending again is safe: the receiver ignores anything it already has.
      this.fails++;
      const newer = (b: Out) => !!b.key && this.out.some((o) => o.key === b.key && o.to === b.to);
      this.out = [...batch.filter((b) => !newer(b)), ...this.out];
    } finally {
      this.busy = false;
      this.lastSync = performance.now();
      this.schedule(more ? 0 : this.interval());
    }
  }

  private stop() {
    this.closed = true;
    clearTimeout(this.timer);
    document.removeEventListener('visibilitychange', this.wake);
  }

  /** Sends what's left (usually a goodbye), even while the page is closing. */
  close() {
    if (this.closed) return;
    this.stop();
    let items = this.out.filter((o) => !o.key && o.f.k !== 'p').map(({ to, f }) => ({ to, f }));
    if (!items.length && this.s.id !== 'host') return;
    // Browsers cap keepalive requests at 64 KB, and only the goodbye matters.
    if (JSON.stringify(items).length > 50_000) items = items.filter((i) => JSON.stringify(i).length < 2000).slice(-12);
    void fetch('/api/room', {
      method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'close', code: this.code, ...this.s, items }),
    }).catch(() => {});
  }
}
