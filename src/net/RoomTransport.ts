import type { DataConnection, Peer } from 'peerjs';
import { RelayClient } from './RelayClient';
import { TransportError, type Frame, type Msg } from './protocol';

type Handlers = {
  message: (msg: Msg, from: string) => void;
  /** A guest went quiet (true) or came back (false). They keep their place. */
  'peer-away': (id: string, away: boolean) => void;
  'peer-left': (id: string) => void;
  /** Guest only: our own connection dropped (true) or recovered (false). */
  reconnecting: (on: boolean) => void;
  closed: (reason: string) => void;
};

type Kind = 'direct' | 'relay';
interface Link { kind: Kind; send(f: Frame, key?: string): void; close(): void }

// "2": this protocol can't talk to older copies of the game.
const PREFIX = 'bakeitup2-';
const PEER_TIMEOUT = 12_000;
/** Give up on a direct connection quickly; the relay is waiting. */
const DIRECT_TIMEOUT = 7000;
const RELAY_TIMEOUT = 25_000;
/** A guest keeps trying to get back in for this long. */
const REJOIN_MS = 120_000;
const TICK = 1000;

/** Per-link timings (ms). The relay is slower, and every message costs a command. */
const PACE: Record<Kind, { ping: number; ack: number; resend: number; away: number; stale: number }> = {
  direct: { ping: 3000, ack: 1000, resend: 5000, away: 10_000, stale: 12_000 },
  relay: { ping: 10_000, ack: 8000, resend: 20_000, away: 35_000, stale: 75_000 },
};

/** Random id. (crypto.randomUUID needs HTTPS, which local network testing lacks.) */
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const asError = (e: unknown) => e instanceof TransportError ? e : new TransportError('network', 'Couldn’t connect — check your internet.');

/**
 * One conversation between the host and a guest. It outlives any single link:
 * numbered messages are kept until acknowledged, so nothing is lost or repeated
 * when a player drops out or swaps between direct and relay.
 */
class Channel {
  link: Link | null = null;
  lastHeard = performance.now();
  away = false;
  /** Newest connection attempt accepted from this guest. */
  attempt = 0;
  recv = 0;
  private sent = 0;
  private pending: { n: number; m: Msg }[] = [];
  private lastSent = 0;
  private lastResend = 0;
  private ackDue = 0;

  constructor(readonly key: string, private deliver: (m: Msg) => void) {}

  private put(f: Frame, key?: string) {
    if (!this.link) return;
    this.lastSent = performance.now();
    if ('ack' in f) this.ackDue = 0;
    this.link.send(f, key);
  }

  send(m: Msg, from: string) {
    if (m.t === 'progress') { this.put({ k: 'v', ack: this.recv, m }, `v:${from}`); return; }
    const n = ++this.sent;
    if (!this.pending.length) this.lastResend = performance.now();
    this.pending.push({ n, m });
    this.put({ k: 'm', n, ack: this.recv, m });
  }

  attach(link: Link, ack: number) {
    const old = this.link;
    this.link = link;
    if (old && old !== link) old.close();
    this.lastHeard = performance.now();
    this.acked(ack);
    this.resend();
  }

  private acked(n: number) {
    const before = this.pending.length;
    this.pending = this.pending.filter((p) => p.n > n);
    if (this.pending.length !== before) this.lastResend = performance.now();
  }

  private resend() {
    this.lastResend = performance.now();
    for (const p of this.pending) this.put({ k: 'm', n: p.n, ack: this.recv, m: p.m });
  }

  receive(f: Frame) {
    this.lastHeard = performance.now();
    if (f.k !== 'm' && f.k !== 'v' && f.k !== 'p') return;
    this.acked(f.ack);
    if (f.k === 'v') this.deliver(f.m);
    if (f.k !== 'm') return;
    this.ackDue ||= performance.now();
    // Repeats are skipped; after a gap, the sender will resend in order.
    if (f.n === this.recv + 1) { this.recv = f.n; this.deliver(f.m); }
  }

  tick(now: number) {
    if (!this.link) return;
    const pace = PACE[this.link.kind];
    if (this.pending.length && now - this.lastResend > pace.resend) this.resend();
    else if ((this.ackDue && now - this.ackDue > pace.ack) || now - this.lastSent > pace.ping) this.put({ k: 'p', ack: this.recv }, 'p');
  }
}

async function makePeer(id: string | undefined, ms: number): Promise<Peer> {
  const { Peer } = await import('peerjs');
  return new Promise((resolve, reject) => {
    const peer = id ? new Peer(id, { debug: 0 }) : new Peer({ debug: 0 });
    const fail = (e: TransportError) => { clearTimeout(timer); peer.destroy(); reject(e); };
    const timer = setTimeout(() => fail(new TransportError('timeout', 'The matchmaking service took too long to answer.')), ms);
    peer.once('open', () => { clearTimeout(timer); resolve(peer); });
    peer.once('error', (e: { type?: string }) => fail(e.type === 'unavailable-id'
      ? new TransportError('taken', 'That room code is already in use.')
      : new TransportError('network', 'Couldn’t reach the matchmaking service — check your internet.')));
  });
}

/** A guest's own link also owns its Peer, so closing it cleans up everything. */
function directLink(conn: DataConnection, peer?: Peer): Link {
  let open = true;
  return {
    kind: 'direct',
    send: (f) => { if (open && conn.open) void conn.send(f); },
    // Wait a moment so a goodbye can still go out.
    close: () => { if (open) { open = false; setTimeout(() => { conn.close(); peer?.destroy(); }, 300); } },
  };
}

/**
 * Host-centred multiplayer connection. Guests connect straight to the host over
 * WebRTC when the network allows it, and go through our own HTTPS relay when it
 * doesn't. The rest of the game can't tell which one is in use.
 */
export class RoomTransport {
  readonly myId = `p${randomId()}`;
  /** Host only: how long a silent guest keeps their place. */
  graceMs: () => number = () => REJOIN_MS;

  private role: 'host' | 'guest' = 'host';
  private code = '';
  private destroyed = false;
  private timer = 0;
  private lastTick = performance.now();
  private handlers: { [K in keyof Handlers]: Set<Handlers[K]> } = {
    message: new Set(), 'peer-away': new Set(), 'peer-left': new Set(), reconnecting: new Set(), closed: new Set(),
  };

  // Host
  private peer: Peer | null = null;
  private relay: RelayClient | null = null;
  private channels = new Map<string, Channel>();
  private relayLinks = new Map<string, { link: Link; owner: string }>();

  // Guest
  private up: Channel | null = null;
  private attempts = 0;
  private rejoining = false;

  on<K extends keyof Handlers>(ev: K, fn: Handlers[K]) { this.handlers[ev].add(fn); }
  private emit<K extends keyof Handlers>(ev: K, ...args: Parameters<Handlers[K]>) {
    if (this.destroyed) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.handlers[ev].forEach((fn) => (fn as any)(...args));
  }

  private start() {
    this.lastTick = performance.now();
    this.timer = window.setInterval(() => this.tick(), TICK);
  }

  // ================================================================= host
  async host(code: string) {
    this.role = 'host'; this.code = code;
    const direct = makePeer(PREFIX + code, PEER_TIMEOUT).then((peer) => this.usePeer(peer));
    // If the relay is up we don't wait for this, so failing later is fine.
    direct.catch(() => {});
    try {
      const relay = await RelayClient.create(code);
      if (this.destroyed) { relay.close(); throw new TransportError('gone', 'That room has closed.'); }
      this.useRelay(relay);
    } catch (e) {
      const err = asError(e);
      if (err.code === 'taken' || err.code === 'gone') throw err;
      // No relay: direct connections only. If both fail, the relay's reason is the useful one.
      try { await direct; } catch (d) { throw asError(d).code === 'taken' ? d : err; }
    }
    this.start();
  }

  private usePeer(peer: Peer) {
    if (this.destroyed) { peer.destroy(); return; }
    this.peer = peer;
    peer.on('connection', (c) => {
      const link = directLink(c);
      let owner = '';
      c.on('data', (d) => { owner = this.fromGuest(d as Frame, link, owner); });
      const gone = () => { const ch = this.channels.get(owner); if (ch?.link === link) ch.link = null; };
      c.on('close', gone);
      c.on('error', gone);
    });
    // Losing matchmaking doesn't affect connected guests, but new ones need it.
    peer.on('disconnected', () => {
      setTimeout(() => { if (!this.destroyed && !peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000);
    });
    peer.on('error', () => { /* 'disconnected' handles retries */ });
  }

  private useRelay(relay: RelayClient) {
    this.relay = relay;
    relay.quiet = true;
    relay.onFrame = (from, f) => {
      let r = this.relayLinks.get(from);
      if (!r) {
        r = { owner: '', link: { kind: 'relay', send: (x, key) => relay.send(from, x, key), close: () => { /* shared connection */ } } };
        this.relayLinks.set(from, r);
      }
      r.owner = this.fromGuest(f, r.link, r.owner);
    };
    relay.onGone = () => {
      this.relay = null;
      this.relayLinks.clear();
      for (const ch of this.channels.values()) if (ch.link?.kind === 'relay') ch.link = null;
    };
  }

  /** Handles one frame from a guest and returns who that link belongs to. */
  private fromGuest(f: Frame, link: Link, owner: string): string {
    if (this.destroyed || !f || typeof f !== 'object') return owner;
    if (f.k !== 'hi') {
      const ch = this.channels.get(owner);
      if (!ch) { if (owner) link.send({ k: 'gone', why: 'You were disconnected for too long.' }); } else if (ch.link === link) ch.receive(f);
      return owner;
    }
    const id = String(f.id);
    let ch = this.channels.get(id);
    if (ch ? ch.key !== f.key : !f.fresh || id === this.myId) {
      link.send({ k: 'gone', why: 'You were disconnected for too long.' });
      return owner;
    }
    if (!ch) {
      ch = new Channel(String(f.key), (m) => this.emit('message', m, id));
      this.channels.set(id, ch);
    }
    if (f.a < ch.attempt) return owner; // an old attempt that arrived late
    ch.attempt = f.a;
    link.send({ k: 'ok', a: f.a, ack: ch.recv });
    ch.attach(link, f.ack);
    return id;
  }

  // ================================================================= guest
  async join(code: string) {
    this.role = 'guest'; this.code = code;
    this.up = new Channel(randomId(), (m) => this.emit('message', m, 'host'));
    await this.connect(['direct', 'relay'], true);
    this.start();
  }

  private async connect(order: Kind[], fresh: boolean) {
    const errors: Partial<Record<Kind, TransportError>> = {};
    for (const kind of order) {
      try {
        await (kind === 'direct' ? this.openDirect(fresh) : this.openRelay(fresh));
        return;
      } catch (e) {
        errors[kind] = asError(e);
        if (errors[kind]!.code === 'gone' || this.destroyed) throw errors[kind];
      }
    }
    // The relay knows every room, so trust its answer unless it wasn't available.
    const { direct, relay } = errors;
    const noRelay = relay?.code === 'network' || relay?.code === 'unconfigured';
    throw direct?.code === 'not-found' && noRelay ? direct : relay ?? direct;
  }

  /** Says hello on a new link, and returns how to handle the frames it gets. */
  private handshake(link: Link, fresh: boolean, ms: number) {
    const up = this.up!;
    const a = ++this.attempts;
    let failed = false; // a reply after this must not revive the closed link
    let settle: (e?: TransportError) => void = () => {};
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => settle(new TransportError('timeout', 'The host isn’t answering — ask them to keep BakeItUp open on their screen.')), ms);
      settle = (e) => { clearTimeout(timer); settle = () => {}; if (e) { failed = true; reject(e); } else resolve(); };
    });
    return {
      done,
      hello: () => link.send({ k: 'hi', id: this.myId, key: up.key, a, ack: up.recv, fresh }),
      fail: (e: TransportError) => settle(e),
      receive: (f: Frame) => {
        if (this.destroyed || failed || a !== this.attempts) return;
        if (f.k === 'gone') {
          settle(new TransportError('gone', f.why));
          if (up.link === link) this.emit('closed', f.why);
        } else if (f.k === 'ok') {
          if (f.a === a && up.link !== link) { up.attach(link, f.ack); settle(); }
        } else if (up.link === link) up.receive(f);
      },
    };
  }

  private async openDirect(fresh: boolean) {
    const t0 = performance.now();
    const peer = await makePeer(undefined, DIRECT_TIMEOUT - 2000);
    if (this.destroyed) { peer.destroy(); throw new TransportError('gone', 'That room has closed.'); }
    const conn = peer.connect(PREFIX + this.code, { reliable: true });
    const link = directLink(conn, peer);
    const hs = this.handshake(link, fresh, Math.max(2000, DIRECT_TIMEOUT - (performance.now() - t0)));
    peer.on('error', (e: { type?: string }) => hs.fail(e.type === 'peer-unavailable'
      ? new TransportError('not-found', `No room called ${this.code} — check the code.`)
      : new TransportError('network', 'Couldn’t connect directly to the host.')));
    const lost = () => {
      hs.fail(new TransportError('network', 'Couldn’t connect directly to the host.'));
      if (this.up?.link === link) { this.up.link = null; void this.rejoin(); }
    };
    conn.on('open', hs.hello);
    conn.on('data', (d) => hs.receive(d as Frame));
    conn.on('close', lost);
    conn.on('error', lost);
    try { await hs.done; } catch (e) { link.close(); throw e; }
  }

  private async openRelay(fresh: boolean) {
    const relay = await RelayClient.join(this.code);
    if (this.destroyed) { relay.close(); throw new TransportError('gone', 'That room has closed.'); }
    const link: Link = { kind: 'relay', send: (f, key) => relay.send('host', f, key), close: () => relay.close() };
    const hs = this.handshake(link, fresh, RELAY_TIMEOUT);
    relay.onFrame = (_from, f) => hs.receive(f);
    relay.onGone = () => {
      hs.fail(new TransportError('not-found', 'That room has closed.'));
      if (this.up?.link === link) { this.up.link = null; void this.rejoin(); }
    };
    hs.hello();
    try { await hs.done; } catch (e) { link.close(); throw e; }
  }

  /** Our link died: quietly get back in, starting with the more dependable relay. */
  private async rejoin() {
    if (this.rejoining || this.destroyed) return;
    this.rejoining = true;
    this.emit('reconnecting', true);
    const t0 = performance.now();
    let reason = 'Lost connection to the host — the room is closed.';
    while (!this.destroyed) {
      try {
        await this.connect(['relay', 'direct'], false);
        this.rejoining = false;
        this.emit('reconnecting', false);
        // The new link may have dropped again before we got here.
        if (!this.up!.link) void this.rejoin();
        return;
      } catch (e) {
        const err = asError(e);
        if (err.code === 'limit' || err.code === 'gone') reason = err.message;
        if (err.code === 'gone' || performance.now() - t0 > REJOIN_MS) break;
      }
      await wait(2000);
    }
    this.rejoining = false;
    this.emit('closed', reason);
  }

  // ================================================================= shared
  private tick() {
    const now = performance.now();
    const gap = now - this.lastTick;
    this.lastTick = now;
    const all = this.role === 'host' ? [...this.channels.values()] : this.up ? [this.up] : [];
    // If this device slept or its tab was in the background, we weren't
    // listening, so don't hold that time against anyone.
    if (gap > TICK * 3) for (const ch of all) ch.lastHeard = Math.min(now, ch.lastHeard + gap);
    for (const ch of all) ch.tick(now);

    if (this.role === 'guest') {
      const { up } = this;
      if (up && (!up.link || now - up.lastHeard > PACE[up.link.kind].stale)) void this.rejoin();
      return;
    }
    if (this.relay) this.relay.quiet = ![...this.channels.values()].some((ch) => ch.link?.kind === 'relay');
    for (const [id, ch] of this.channels) {
      const silent = now - ch.lastHeard;
      if (silent > this.graceMs()) { this.drop(id); this.emit('peer-left', id); continue; }
      const away = !ch.link || silent > PACE[ch.link.kind].away;
      if (away !== ch.away) { ch.away = away; this.emit('peer-away', id, away); }
    }
  }

  /** Guest → host. */
  send(msg: Msg) { this.up?.send(msg, this.myId); }
  /** Host → one guest. */
  sendTo(id: string, msg: Msg) { this.channels.get(id)?.send(msg, String(msg.from ?? '')); }
  /** Host → every guest (optionally skipping the original sender). */
  broadcast(msg: Msg, except?: string) { for (const id of this.channels.keys()) if (id !== except) this.sendTo(id, msg); }
  /** Host: forget a guest. */
  drop(id: string) {
    const ch = this.channels.get(id);
    this.channels.delete(id);
    ch?.link?.close();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    clearInterval(this.timer);
    if (this.role === 'host') for (const ch of this.channels.values()) ch.link?.send({ k: 'gone', why: 'The host left — the room is closed.' });
    for (const ch of this.channels.values()) ch.link?.close();
    this.channels.clear();
    this.up?.link?.close();
    this.relay?.close();
    const { peer } = this;
    if (peer) setTimeout(() => peer.destroy(), 400);
    this.peer = null;
  }
}
