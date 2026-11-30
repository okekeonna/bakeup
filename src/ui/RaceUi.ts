import { el, wait } from './dom';
import { mascotSprite } from '../art/sprites';
import { race, RACE_STAGES, STAGE_LABEL, type RacePlayer } from '../net/RaceSession';
import { sfx } from '../core/audio';
import type { InputController } from '../core/input/InputController';

export const ordinal = (n: number) => `${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}`;

/** Round avatar: Chef Bun on the player's colour. */
export function avatar(p: Pick<RacePlayer, 'color'>, cls = 'rv-av') {
  const a = el('span', { class: cls }, el('img', { src: mascotSprite('happy'), alt: '' }));
  a.style.setProperty('--pc', p.color);
  return a;
}

interface CardEls { root: HTMLDivElement; name: HTMLElement; place: HTMLElement; pips: HTMLElement[]; bar: HTMLElement; status: HTMLElement }

/**
 * Live rival progress in the bottom-right corner while racing. Stacks above
 * the webcam bubble in hand mode (see `.cam.on ~ .rivals` in CSS).
 */
export class RivalPanel {
  readonly root: HTMLDivElement;
  private meChip: HTMLDivElement;
  private notice: HTMLDivElement;
  private cards = new Map<string, CardEls>();
  private dirty = true;

  constructor(parent: HTMLElement, private input: InputController) {
    this.meChip = el('div', { class: 'rv-me' });
    this.notice = el('div', { class: 'rv-notice' });
    this.root = el('div', { class: 'rivals', 'data-ui': '' }, this.meChip, this.notice);
    parent.append(this.root);
    race.subscribe(() => { this.dirty = true; });
    race.on('stage-done', (p) => this.flash((p as RacePlayer).id));
    race.on('closed', (reason) => this.showNotice(String(reason)));
    race.on('reconnecting', (on) => this.showNotice(on ? 'Connection dropped — keep baking, we’re reconnecting…' : 'You’re back in the race!', !!on));
  }

  private noticeTimer = 0;
  /** `hold` keeps the notice up until another one replaces it. */
  private showNotice(text: string, hold = false) {
    clearTimeout(this.noticeTimer);
    this.notice.textContent = text;
    this.notice.classList.add('show');
    this.root.classList.add('on');
    if (!hold) this.noticeTimer = window.setTimeout(() => { this.notice.classList.remove('show'); this.dirty = true; }, 6000);
  }

  private flash(id: string) {
    const c = this.cards.get(id);
    if (!c) return;
    c.root.classList.remove('flash'); void c.root.offsetWidth; c.root.classList.add('flash');
    sfx.tick(0.8);
  }

  private card(p: RacePlayer): CardEls {
    const name = el('b');
    const place = el('span', { class: 'rv-place' });
    const pips = RACE_STAGES.map((s) => el('i', { title: STAGE_LABEL[s] }));
    const bar = el('i');
    const status = el('div', { class: 'rv-status' });
    const root = el('div', { class: 'rv-card' },
      avatar(p),
      el('div', { class: 'rv-body' },
        el('div', { class: 'rv-top' }, name, place),
        el('div', { class: 'rv-pips' }, ...pips),
        el('div', { class: 'rv-bar' }, bar),
        status));
    return { root, name, place, pips, bar, status };
  }

  render() {
    const show = race.active && race.phase === 'racing' && ([...RACE_STAGES, 'decorate'] as string[]).includes(race.scene);
    this.root.classList.toggle('on', show || this.notice.classList.contains('show'));
    // Fade out of the way when the cursor/hand reaches for something underneath.
    if (show) {
      const r = this.root.getBoundingClientRect(), i = this.input;
      this.root.classList.toggle('peek', i.visible && i.x > r.left - 30 && i.x < r.right + 30 && i.y > r.top - 30 && i.y < r.bottom + 30);
    }
    if (!show || !this.dirty) return;
    this.dirty = false;
    const rivals = race.rivals();
    const seen = new Set<string>();
    for (const p of rivals) {
      seen.add(p.id);
      let c = this.cards.get(p.id);
      if (!c) { c = this.card(p); this.cards.set(p.id, c); this.root.append(c.root); }
      c.root.style.setProperty('--pc', p.color);
      c.root.classList.toggle('gone', !p.connected);
      c.root.classList.toggle('finished', !!p.place);
      c.name.textContent = p.name;
      c.place.textContent = p.place ? ordinal(p.place) : '';
      c.pips.forEach((pip, i) => {
        pip.className = i < p.stagesDone ? 'done' : i === p.stage && !p.place ? 'cur' : '';
      });
      const frac = p.place ? 1 : p.frac;
      c.bar.style.width = `${Math.round(frac * 100)}%`;
      c.status.textContent = p.connected ? (p.place ? `Finished in ${fmt(p.finishedAt ?? 0)}` : p.away ? 'Reconnecting…' : p.status) : 'Left the race';
    }
    for (const [id, c] of this.cards) if (!seen.has(id)) { c.root.remove(); this.cards.delete(id); }
    const me = race.me;
    if (me) {
      const total = race.players.size;
      this.meChip.textContent = me.place ? `You finished ${ordinal(me.place)}!` : `You’re ${ordinal(race.rankOf(me.id))} of ${total}`;
      this.meChip.style.setProperty('--pc', me.color);
    }
  }
}

export function fmt(sec: number) {
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/** Big 3-2-1-Bake! overlay shared by every player when the host starts. */
export async function runCountdown(parent: HTMLElement) {
  const num = el('div', { class: 'cd-num' });
  const wrap = el('div', { class: 'countdown' }, el('div', { class: 'cd-kicker' }, 'Bake-Off starts in'), num);
  parent.append(wrap);
  for (const n of ['3', '2', '1', 'Bake!']) {
    num.textContent = n;
    num.classList.remove('pop'); void num.offsetWidth; num.classList.add('pop');
    if (n === 'Bake!') sfx.fanfare(); else sfx.click();
    await wait(n === 'Bake!' ? 700 : 900);
  }
  wrap.classList.add('out');
  setTimeout(() => wrap.remove(), 500);
}
