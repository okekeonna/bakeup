import { RoomTransport } from './RoomTransport';
import { TransportError, type Msg } from './protocol';
import { palette } from '../core/palette';
import type { StageId, StageResult } from '../core/GameState';
import { RECIPES, registerRecipeIngredients, type Recipe } from '../data/recipes';

/** Light sanity check on a recipe received over the network. */
function validRecipe(r: unknown): r is Recipe {
  const x = r as Recipe;
  return !!x && typeof x.name === 'string' && Array.isArray(x.prepSteps) && x.prepSteps.length > 0 && x.prepSteps.length <= 8
    && Array.isArray(x.shoppingList) && Array.isArray(x.distractors) && !!x.bake && Array.isArray(x.bake.done)
    && x.prepSteps.every((s) => typeof s.id === 'string' && typeof s.amount === 'number' && ['place', 'pour', 'crack'].includes(s.action));
}

/** The four racing stages, in order. Decorate is an optional show-off afterwards. */
export const RACE_STAGES = ['grocery', 'prep', 'mixing', 'oven'] as const;
export type RaceStage = (typeof RACE_STAGES)[number];
export const STAGE_LABEL: Record<RaceStage, string> = { grocery: 'Shop', prep: 'Prep', mixing: 'Mix', oven: 'Bake' };
export const PLAYER_COLORS = [palette.pinkDeep, palette.mintDeep, palette.yellowDeep, palette.purpleDeep];
export const MAX_PLAYERS = 4;

const ADJ = ['Sprinkle', 'Fluffy', 'Captain', 'Sugar', 'Buttery', 'Cocoa', 'Honey', 'Velvet', 'Cinnamon', 'Lemon', 'Toasty', 'Maple'];
const NOUN = ['Panda', 'Crumb', 'Muffin', 'Bunny', 'Biscuit', 'Pudding', 'Waffle', 'Macaron', 'Cupcake', 'Dumpling', 'Pretzel', 'Scone'];
export const randomName = () => `${ADJ[(Math.random() * ADJ.length) | 0]} ${NOUN[(Math.random() * NOUN.length) | 0]}`;

/** Unambiguous letters only (no I / O). */
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const makeCode = () => Array.from({ length: 4 }, () => CODE_ALPHABET[(Math.random() * CODE_ALPHABET.length) | 0]).join('');

export interface RacePlayer {
  id: string;
  name: string;
  color: string;
  ready: boolean;
  connected: boolean;
  /** Dropped out for a moment; their place is kept while they reconnect. */
  away?: boolean;
  /** Index into RACE_STAGES the player is currently on. */
  stage: number;
  /** 0..1 progress within the current stage. */
  frac: number;
  status: string;
  stagesDone: number;
  stars: number;
  mistakes: number;
  /** Race time in seconds when they finished the oven stage. */
  finishedAt?: number;
  place?: number;
  photo?: string;
}

export type RacePhase = 'idle' | 'lobby' | 'countdown' | 'racing';
type Listener = () => void;
type EventName = 'start' | 'rematch' | 'closed' | 'stage-done' | 'photo' | 'reconnecting';

/** How long a player who drops out keeps their place. */
const LOBBY_GRACE_MS = 90_000;
const RACE_GRACE_MS = 120_000;

/**
 * Multiplayer "Bake-Off" session. The host is authoritative for the lobby and
 * finish order and relays everyone's progress; guests mirror it.
 */
class RaceSession {
  phase: RacePhase = 'idle';
  role: 'host' | 'guest' | null = null;
  code = '';
  meId = '';
  players = new Map<string, RacePlayer>();
  raceStart = 0;
  /** Scene the local player is on (set by SceneManager). */
  scene = '';
  /** Set by `?room=CODE` deep links; the lobby consumes it. */
  pendingJoin = '';
  name = randomName();
  color: string = PLAYER_COLORS[0];
  /** What everyone in the room bakes — chosen by the host. */
  recipe: Recipe = RECIPES.classicSponge;

  private t: RoomTransport | null = null;
  private listeners = new Set<Listener>();
  private events = new Map<EventName, Set<(arg?: unknown) => void>>();
  private lastSent = 0;
  private sendTimer = 0;
  private statusLabel = '';
  private stageName = '';

  get active() { return this.phase !== 'idle'; }
  get racing() { return this.phase === 'racing'; }
  get me(): RacePlayer | undefined { return this.players.get(this.meId); }
  get isHost() { return this.role === 'host'; }
  rivals() { return [...this.players.values()].filter((p) => p.id !== this.meId); }

  subscribe(fn: Listener) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private changed() { this.listeners.forEach((l) => l()); }
  on(ev: EventName, fn: (arg?: unknown) => void) {
    if (!this.events.has(ev)) this.events.set(ev, new Set());
    this.events.get(ev)!.add(fn);
    return () => this.events.get(ev)!.delete(fn);
  }
  private fire(ev: EventName, arg?: unknown) { this.events.get(ev)?.forEach((f) => f(arg)); }

  private blankPlayer(id: string, name: string, color: string): RacePlayer {
    return { id, name, color, ready: false, connected: true, stage: 0, frac: 0, status: 'In the lobby', stagesDone: 0, stars: 0, mistakes: 0 };
  }

  // ================================================================= lobby
  async create(): Promise<void> {
    let lastErr: unknown;
    for (let i = 0; i < 4; i++) {
      const code = makeCode();
      const t = new RoomTransport();
      try {
        await t.host(code);
        this.attach(t, 'host', code);
        const me = this.blankPlayer(t.myId, this.name, this.color);
        me.ready = true;
        this.players.set(me.id, me);
        this.changed();
        return;
      } catch (e) {
        t.destroy();
        lastErr = e;
        if (!(e instanceof TransportError && e.code === 'taken')) break;
      }
    }
    throw lastErr;
  }

  async join(code: string): Promise<void> {
    const t = new RoomTransport();
    try {
      await t.join(code.toUpperCase());
    } catch (e) { t.destroy(); throw e; }
    this.attach(t, 'guest', code.toUpperCase());
    this.players.set(t.myId, this.blankPlayer(t.myId, this.name, this.color));
    t.send({ t: 'hello', name: this.name, color: this.color });
    this.changed();
  }

  private attach(t: RoomTransport, role: 'host' | 'guest', code: string) {
    this.t = t; this.role = role; this.code = code; this.meId = t.myId; this.phase = 'lobby';
    t.on('message', (m, from) => this.onMessage(m, from));
    t.on('peer-left', (id) => this.dropPeer(id));
    t.on('peer-away', (id, away) => {
      const p = this.players.get(id);
      if (p) { p.away = away; this.broadcastRoom(); }
    });
    t.on('reconnecting', (on) => this.fire('reconnecting', on));
    t.on('closed', (reason) => this.closeWith(reason));
    t.graceMs = () => (this.phase === 'lobby' ? LOBBY_GRACE_MS : RACE_GRACE_MS);
  }

  setIdentity(name: string, color: string) {
    this.name = name; this.color = color;
    const me = this.me;
    if (!me) return;
    me.name = name; me.color = color;
    this.sendUp({ t: 'identity', name, color });
    this.changed();
  }

  setReady(ready: boolean) {
    const me = this.me;
    if (!me) return;
    me.ready = ready;
    this.sendUp({ t: 'ready', ready });
    this.changed();
  }

  canStart() {
    const ps = [...this.players.values()].filter((p) => p.connected);
    return this.isHost && this.phase === 'lobby' && ps.length >= 2 && ps.every((p) => p.ready);
  }

  /** Host only: choose the recipe for the whole room. Guests must ready up again. */
  setRecipe(r: Recipe) {
    if (!this.isHost || this.phase !== 'lobby') return;
    this.recipe = r;
    for (const p of this.players.values()) if (p.id !== this.meId) p.ready = false;
    this.broadcastRoom();
  }

  private takeRecipe(r: unknown) {
    if (!validRecipe(r)) return;
    try { registerRecipeIngredients(r); this.recipe = r; } catch { /* keep the previous recipe */ }
  }

  startRace() {
    if (!this.canStart()) return;
    this.t!.broadcast({ t: 'start', recipe: this.recipe });
    this.beginCountdown();
  }

  private beginCountdown() {
    this.phase = 'countdown';
    for (const p of this.players.values()) Object.assign(p, { stage: 0, frac: 0, stagesDone: 0, stars: 0, mistakes: 0, status: 'Ready…', finishedAt: undefined, place: undefined, photo: undefined });
    this.changed();
    this.fire('start');
  }

  /** Called when the local countdown hits "Bake!". */
  beginRacing() {
    this.phase = 'racing';
    this.raceStart = performance.now();
    this.changed();
  }

  get raceTime() { return this.raceStart ? (performance.now() - this.raceStart) / 1000 : 0; }

  rematch() {
    if (!this.isHost) return;
    this.t!.broadcast({ t: 'rematch' });
    this.toLobby();
  }

  private toLobby() {
    this.phase = 'lobby';
    for (const p of this.players.values()) Object.assign(p, { ready: p.id === this.meId && this.isHost, status: 'In the lobby', finishedAt: undefined, place: undefined, photo: undefined, stage: 0, frac: 0, stagesDone: 0 });
    for (const [id, p] of this.players) if (!p.connected) this.players.delete(id);
    this.changed();
    this.fire('rematch');
  }

  leave() {
    if (!this.t) return;
    this.sendUp({ t: 'leave' });
    this.teardown(); // the transport still delivers the goodbye
  }

  private teardown() {
    clearTimeout(this.sendTimer);
    this.t?.destroy();
    this.t = null;
    this.phase = 'idle'; this.role = null; this.code = ''; this.players.clear(); this.raceStart = 0;
    this.recipe = RECIPES.classicSponge;
    this.changed();
  }

  private closeWith(reason: string) {
    if (this.phase === 'idle') return;
    this.teardown();
    this.fire('closed', reason);
  }

  // ================================================================= progress (called by game code)
  onScene(key: string) {
    // Pastries are laminated instead of mixed — same race slot, different name.
    this.stageName = key === 'laminate' ? 'Laminate' : STAGE_LABEL[key as RaceStage] ?? '';
    this.scene = key === 'laminate' ? 'mixing' : key;
    this.statusLabel = '';
    const idx = RACE_STAGES.indexOf(this.scene as RaceStage);
    if (!this.racing || idx < 0) return;
    this.report({ stage: idx, frac: 0, status: `${this.stageName} · starting` }, true);
  }

  /** Checklist label of the step the player is working on. */
  setStatusLabel(label: string) {
    this.statusLabel = label;
    this.reportFrac(this.me?.frac ?? 0);
  }

  /** 0..1 progress within the current stage (from checklists or finer per-stage hooks). */
  reportFrac(frac: number, fallback = '') {
    const idx = RACE_STAGES.indexOf(this.scene as RaceStage);
    if (!this.racing || idx < 0 || !this.me) return;
    const label = this.stageName || STAGE_LABEL[this.scene as RaceStage];
    const detail = this.statusLabel || fallback;
    this.report({ stage: idx, frac: Math.max(0, Math.min(1, frac)), status: detail ? `${label} · ${detail}` : label });
  }

  stageDone(id: StageId, r: StageResult) {
    const idx = RACE_STAGES.indexOf(id as RaceStage);
    const me = this.me;
    if (!this.racing || idx < 0 || !me) return;
    me.stagesDone = Math.max(me.stagesDone, idx + 1);
    me.stars += r.stars;
    me.mistakes += r.mistakes;
    me.frac = 1;
    me.status = `${STAGE_LABEL[id as RaceStage]} done!`;
    this.sendUp({ t: 'stageDone', stage: idx, stars: r.stars, mistakes: r.mistakes });
    if (idx === RACE_STAGES.length - 1) this.finish();
    this.changed();
  }

  private finish() {
    const me = this.me!;
    me.finishedAt = this.raceTime;
    me.status = 'Finished!';
    if (this.isHost) this.assignPlace(me);
    this.sendUp({ t: 'finished', time: me.finishedAt });
  }

  sendPhoto(dataURL: string) {
    const me = this.me;
    if (!me || !this.active) return;
    me.photo = dataURL;
    this.sendUp({ t: 'photo', url: dataURL });
    this.changed();
  }

  private report(p: { stage: number; frac: number; status: string }, force = false) {
    const me = this.me!;
    if (me.finishedAt !== undefined) return;
    me.stage = p.stage; me.frac = p.frac; me.status = p.status;
    this.changed();
    const now = performance.now();
    const send = () => { this.lastSent = performance.now(); this.sendUp({ t: 'progress', stage: me.stage, frac: me.frac, status: me.status }); };
    clearTimeout(this.sendTimer);
    if (force || now - this.lastSent > 200) send();
    else this.sendTimer = window.setTimeout(send, 200);
  }

  // ================================================================= standings
  /** Finished players by place, then everyone else by how far along they are. */
  standings(): RacePlayer[] {
    return [...this.players.values()].sort((a, b) => {
      if (a.place && b.place) return a.place - b.place;
      if (a.place) return -1;
      if (b.place) return 1;
      return (b.stage + b.frac) - (a.stage + a.frac);
    });
  }
  rankOf(id: string) { return this.standings().findIndex((p) => p.id === id) + 1; }

  // ================================================================= wire protocol
  /** Guests send to the host; the host applies locally and relays. */
  private sendUp(m: Msg) {
    if (!this.t) return;
    if (this.isHost) this.t.broadcast({ ...m, from: this.meId });
    else this.t.send(m);
  }

  private onMessage(m: Msg, from: string) {
    if (this.isHost) this.hostHandle(m, from);
    else this.guestHandle(m);
  }

  private hostHandle(m: Msg, from: string) {
    const t = this.t!;
    if (m.t === 'hello') {
      if (this.phase !== 'lobby' || this.players.size >= MAX_PLAYERS) {
        t.sendTo(from, { t: 'reject', reason: this.phase !== 'lobby' ? 'That race has already started.' : 'That room is full (4 bakers max).' });
        setTimeout(() => t.drop(from), 300);
        return;
      }
      const taken = new Set([...this.players.values()].map((p) => p.color));
      const color = taken.has(String(m.color)) ? PLAYER_COLORS.find((c) => !taken.has(c)) ?? String(m.color) : String(m.color);
      this.players.set(from, this.blankPlayer(from, String(m.name).slice(0, 24), color));
      this.broadcastRoom();
      return;
    }
    const p = this.players.get(from);
    if (!p) return;
    this.apply(p, m);
    if (m.t === 'finished') this.assignPlace(p);
    if (m.t === 'leave') { this.dropPeer(from); return; } // frees their slot in the lobby
    // Lobby changes and finish order go out as a full snapshot; live updates are relayed as-is.
    if (['identity', 'ready', 'finished'].includes(m.t)) this.broadcastRoom();
    else t.broadcast({ ...m, from }, from);
    this.changed();
  }

  private guestHandle(m: Msg) {
    switch (m.t) {
      case 'room': {
        const me = this.me;
        const incoming = new Map<string, RacePlayer>();
        for (const p of m.players as RacePlayer[]) {
          const prev = this.players.get(p.id);
          // Keep our own live progress and any photos we already have.
          incoming.set(p.id, p.id === this.meId && me ? { ...p, stage: me.stage, frac: me.frac, status: me.status, photo: me.photo } : { ...p, photo: prev?.photo });
        }
        this.players = incoming;
        if (m.recipe) this.takeRecipe(m.recipe);
        this.changed();
        break;
      }
      case 'reject': this.closeWith(String(m.reason)); break;
      case 'start': if (m.recipe) this.takeRecipe(m.recipe); this.beginCountdown(); break;
      case 'rematch': this.toLobby(); break;
      default: {
        const p = this.players.get(String(m.from));
        if (p) { this.apply(p, m); this.changed(); }
      }
    }
  }

  private apply(p: RacePlayer, m: Msg) {
    switch (m.t) {
      case 'identity': p.name = String(m.name).slice(0, 24); p.color = String(m.color); break;
      case 'ready': p.ready = !!m.ready; break;
      case 'progress': p.stage = Number(m.stage); p.frac = Number(m.frac); p.status = String(m.status); break;
      case 'stageDone':
        p.stagesDone = Math.max(p.stagesDone, Number(m.stage) + 1); p.stars += Number(m.stars); p.mistakes += Number(m.mistakes);
        p.frac = 1; p.status = `${STAGE_LABEL[RACE_STAGES[Number(m.stage)]]} done!`;
        this.fire('stage-done', p);
        break;
      case 'finished': p.finishedAt = Number(m.time); p.status = 'Finished!'; break;
      case 'photo': p.photo = String(m.url); this.fire('photo', p); break;
    }
  }

  private assignPlace(p: RacePlayer) {
    if (p.place) return;
    p.place = [...this.players.values()].filter((x) => x.place).length + 1;
    this.broadcastRoom();
  }

  private broadcastRoom() {
    const players = [...this.players.values()].map(({ photo: _photo, ...rest }) => rest);
    this.t?.broadcast({ t: 'room', players, phase: this.phase, recipe: this.recipe });
    this.changed();
  }

  private dropPeer(id: string) {
    const p = this.players.get(id);
    if (!p || !p.connected) return;
    p.connected = false;
    p.status = 'Left the race';
    if (this.phase === 'lobby') this.players.delete(id);
    this.t?.drop(id);
    this.broadcastRoom();
  }
}

export const race = new RaceSession();
