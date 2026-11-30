import type { App } from '../app';
import type { Scene } from '../core/SceneManager';
import { sfx } from '../core/audio';
import { el } from '../ui/dom';
import { avatar } from '../ui/RaceUi';
import { race, randomName, PLAYER_COLORS, CODE_ALPHABET, MAX_PLAYERS } from '../net/RaceSession';
import { TransportError } from '../net/protocol';
import { geminiEnabled } from '../core/gemini';
import { RecipePicker } from '../ui/RecipePicker';
import { recipeBookButton } from '../ui/RecipeBook';

type View = 'home' | 'join' | 'room';

const ICON_HOME = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M4 11l8-7 8 7v8a1 1 0 01-1 1h-4v-6H9v6H5a1 1 0 01-1-1z" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linejoin="round"/></svg>';
const ICON_DICE = '<svg viewBox="0 0 24 24" width="18" height="18"><rect x="4" y="4" width="16" height="16" rx="4" fill="none" stroke="currentColor" stroke-width="2.4"/><circle cx="9" cy="9" r="1.6" fill="currentColor"/><circle cx="15" cy="15" r="1.6" fill="currentColor"/><circle cx="15" cy="9" r="1.6" fill="currentColor"/><circle cx="9" cy="15" r="1.6" fill="currentColor"/></svg>';

/**
 * Multiplayer lobby: pick a name/colour, create or join a room with a
 * 4-letter code (big pinchable keypad for hand players), ready up, race.
 */
export class LobbyScene implements Scene {
  private root!: HTMLDivElement;
  private card!: HTMLDivElement;
  private status!: HTMLDivElement;
  private view: View = 'home';
  private code = '';
  private busy = false;
  private unsub: (() => void)[] = [];
  private onKey = (e: KeyboardEvent) => this.key(e);
  /** Host's recipe box — kept across re-renders so typing isn't lost. */
  private picker: RecipePicker | null = null;

  constructor(private app: App) {}

  mount(host: HTMLElement) {
    const home = el('button', { class: 'icon-btn lobby-home', type: 'button', 'aria-label': 'Back to menu', html: ICON_HOME });
    home.addEventListener('click', () => this.goHome());
    this.card = el('div', { class: 'lobby-card' });
    this.status = el('div', { class: 'lobby-status', role: 'status' });
    this.root = el('div', { class: 'landing lobby' },
      el('div', { class: 'awning', 'aria-hidden': 'true' }),
      home,
      el('div', { class: 'lobby-wrap' },
        el('h1', { class: 'lobby-title' }, 'Bake-Off'),
        el('p', { class: 'lobby-sub' }, 'Race up to 3 friends on their own devices — the host picks the recipe, first one out of the oven wins!'),
        this.card, this.status));
    host.append(this.root);
    this.app.cursor.showForPointer = false;
    this.app.cam.setPlacement('bottom-right');
    this.unsub.push(race.subscribe(() => { if (this.view === 'room') this.render(); }));
    this.unsub.push(race.on('closed', (r) => { this.view = 'home'; this.render(); this.say(String(r), 'bad'); }));
    this.unsub.push(race.on('reconnecting', (on) => {
      if (on) this.say('Connection dropped — getting you back in…', 'wait');
      else { this.render(); this.say('You’re back in!'); }
    }));
    addEventListener('keydown', this.onKey);

    if (race.active) this.view = 'room';
    else if (race.pendingJoin) { this.code = race.pendingJoin.toUpperCase().slice(0, 4); race.pendingJoin = ''; this.view = 'join'; }
    this.render();
    if (this.view === 'join' && this.code.length === 4) void this.join();
  }

  update() { /* DOM-driven scene */ }

  unmount() {
    this.unsub.forEach((u) => u());
    removeEventListener('keydown', this.onKey);
    this.root.remove();
  }

  private goHome() {
    sfx.click();
    if (race.active) race.leave();
    void this.app.manager.go('landing', { kicker: 'See you soon', title: 'Back to the bakery' });
  }

  private say(text: string, tone: 'ok' | 'wait' | 'bad' = 'ok') {
    this.status.textContent = text;
    this.status.dataset.tone = tone;
  }

  // ================================================================= views
  private render() {
    this.card.replaceChildren();
    this.card.dataset.view = this.view;
    if (this.view === 'home') this.renderHome();
    else if (this.view === 'join') this.renderJoin();
    else this.renderRoom();
  }

  private identity() {
    const name = el('span', { class: 'id-name' }, race.name);
    const reroll = el('button', { class: 'dt-chip id-reroll', type: 'button', html: `${ICON_DICE}<span>New name</span>` });
    reroll.addEventListener('click', () => { sfx.click(); race.setIdentity(randomName(), race.color); this.render(); });
    const swatches = el('div', { class: 'id-colors' }, ...PLAYER_COLORS.map((c) => {
      const b = el('button', { class: `dt-swatch${race.color === c ? ' on' : ''}`, type: 'button', 'aria-label': 'Colour' });
      b.style.setProperty('--c', c);
      b.addEventListener('click', () => { sfx.click(); race.setIdentity(race.name, c); this.render(); });
      return b;
    }));
    return el('div', { class: 'identity' }, avatar({ color: race.color }, 'rv-av big'), el('div', { class: 'id-main' }, el('small', {}, 'You are'), name, el('div', { class: 'id-row' }, reroll, swatches)));
  }

  private renderHome() {
    const create = el('button', { class: 'control-card lobby-choice', type: 'button' },
      el('span', { class: 'cc-text' }, el('b', {}, 'Create a room'), el('small', {}, 'Get a code to share with friends')));
    create.addEventListener('click', () => void this.create());
    const join = el('button', { class: 'control-card lobby-choice', type: 'button' },
      el('span', { class: 'cc-text' }, el('b', {}, 'Join a room'), el('small', {}, 'Type the 4-letter code from your host')));
    join.addEventListener('click', () => { sfx.click(); this.view = 'join'; this.code = ''; this.render(); this.say(''); });
    this.card.append(this.identity(), el('div', { class: 'lobby-choices' }, create, join));
  }

  private renderJoin() {
    const boxes = el('div', { class: 'code-boxes' }, ...Array.from({ length: 4 }, (_, i) => el('span', { class: i === this.code.length ? 'cur' : '' }, this.code[i] ?? '')));
    const pad = el('div', { class: 'keypad' }, ...CODE_ALPHABET.split('').map((ch) => {
      const b = el('button', { class: 'key', type: 'button' }, ch);
      b.addEventListener('click', () => this.typeChar(ch));
      return b;
    }));
    const del = el('button', { class: 'key key-wide', type: 'button' }, '⌫ Delete');
    del.addEventListener('click', () => { this.code = this.code.slice(0, -1); sfx.click(); this.render(); });
    const back = el('button', { class: 'btn-soft', type: 'button' }, 'Back');
    back.addEventListener('click', () => { sfx.click(); this.view = 'home'; this.render(); this.say(''); });
    const go = el('button', { class: 'btn-start lobby-go', type: 'button' }, el('span', { class: 'btn-start-label' }, 'Join'));
    go.disabled = this.code.length < 4 || this.busy;
    go.addEventListener('click', () => void this.join());
    this.card.append(el('div', { class: 'join-head' }, el('b', {}, 'Enter room code'), boxes), pad, el('div', { class: 'lobby-actions' }, back, del, go));
  }

  private renderRoom() {
    const refocus = !!this.picker?.focused;
    const code = el('div', { class: 'code-boxes big' }, ...race.code.split('').map((c) => el('span', {}, c)));
    const link = `${location.origin}${location.pathname}?room=${race.code}`;
    const copy = el('button', { class: 'dt-chip', type: 'button' }, 'Copy invite link');
    copy.addEventListener('click', () => {
      sfx.click();
      navigator.clipboard?.writeText(link).then(() => this.say('Invite link copied — send it to your friends!'), () => this.say(link));
    });
    const players = [...race.players.values()].filter((p) => p.connected);
    const slots = el('div', { class: 'slots' });
    for (let i = 0; i < MAX_PLAYERS; i++) {
      const p = players[i];
      if (!p) { slots.append(el('div', { class: 'slot empty' }, el('span', {}, 'Waiting for a baker…'))); continue; }
      const isHostPlayer = i === 0; // host is always listed first
      slots.append(el('div', { class: `slot${p.ready ? ' ready' : ''}${p.id === race.meId ? ' me' : ''}` },
        avatar(p, 'rv-av big'),
        el('b', {}, p.name + (p.id === race.meId ? ' (you)' : '')),
        el('small', {}, isHostPlayer ? 'Host' : p.away ? 'Reconnecting…' : p.ready ? 'Ready!' : 'Not ready')));
    }
    const actions = el('div', { class: 'lobby-actions' });
    const leave = el('button', { class: 'btn-soft', type: 'button' }, 'Leave room');
    leave.addEventListener('click', () => { sfx.click(); race.leave(); this.view = 'home'; this.render(); this.say('You left the room.'); });
    actions.append(leave);
    if (race.isHost) {
      const start = el('button', { class: 'btn-start lobby-go', type: 'button' }, el('span', { class: 'btn-start-label' }, 'Start race'));
      start.disabled = !race.canStart();
      start.addEventListener('click', () => { sfx.click(); race.startRace(); });
      actions.append(start);
      this.say(players.length < 2 ? 'Share the code — you need at least one friend to race.' : race.canStart() ? 'Everyone’s ready. Start the race!' : 'Waiting for everyone to be ready…', players.length < 2 || !race.canStart() ? 'wait' : 'ok');
    } else {
      const me = race.me;
      const ready = el('button', { class: `btn-start lobby-go${me?.ready ? ' is-ready' : ''}`, type: 'button' }, el('span', { class: 'btn-start-label' }, me?.ready ? 'Ready ✓' : 'I’m ready!'));
      ready.addEventListener('click', () => { sfx.click(); race.setReady(!race.me?.ready); });
      actions.append(ready);
      this.say(me?.ready ? 'Waiting for the host to start…' : 'Press “I’m ready!” when you’re set.', me?.ready ? 'wait' : 'ok');
    }
    this.card.append(
      el('div', { class: 'room-head' }, el('small', {}, 'Room code'), code, copy),
      slots, this.recipeSection(), actions);
    if (refocus) this.picker?.focus();
  }

  /** Host picks what everyone bakes (checked by Gemini); guests see the choice. */
  private recipeSection() {
    const r = race.recipe;
    const current = el('div', { class: 'room-recipe' },
      el('div', { class: 'room-recipe-head' },
        el('small', {}, race.isHost ? 'Everyone will bake' : 'Your host picked'),
        el('b', {}, r.name)),
      el('div', { class: 'recipe-preview' }, recipeBookButton(() => race.recipe)));
    if (!race.isHost || !geminiEnabled()) return current;
    if (!this.picker) {
      this.picker = new RecipePicker({
        heading: 'Choose what the room bakes',
        onApproved: (rec) => { race.setRecipe(rec); },
        // Keep the room's current recipe until the host gets a new one approved.
        onCleared: () => {},
        preview: false,
      });
    }
    return el('div', { class: 'room-recipe-wrap' }, this.picker.root, current);
  }

  // ================================================================= actions
  private typeChar(ch: string) {
    if (this.code.length >= 4) return;
    sfx.click();
    this.code += ch;
    this.render();
    if (this.code.length === 4) void this.join();
  }

  private key(e: KeyboardEvent) {
    if (this.view !== 'join' || this.busy) return;
    const k = e.key.toUpperCase();
    if (k.length === 1 && CODE_ALPHABET.includes(k)) this.typeChar(k);
    else if (e.key === 'Backspace') { this.code = this.code.slice(0, -1); this.render(); }
    else if (e.key === 'Enter' && this.code.length === 4) void this.join();
  }

  private async create() {
    if (this.busy) return;
    this.busy = true;
    sfx.click();
    this.say('Opening your bakery…', 'wait');
    try {
      await race.create();
      this.view = 'room';
      this.render();
    } catch (e) {
      this.say(e instanceof TransportError ? e.message : 'Couldn’t create a room — try again.', 'bad');
    } finally { this.busy = false; }
  }

  private async join() {
    if (this.busy || this.code.length < 4) return;
    this.busy = true;
    this.render();
    this.say(`Knocking on room ${this.code}…`, 'wait');
    try {
      await race.join(this.code);
      sfx.correct();
      this.view = 'room';
      this.render();
    } catch (e) {
      sfx.wrong();
      this.say(e instanceof TransportError ? e.message : 'Couldn’t join — check the code and try again.', 'bad');
      this.code = '';
      this.render();
    } finally { this.busy = false; if (this.view === 'join') this.render(); }
  }
}
