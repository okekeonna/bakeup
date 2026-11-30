import type { App } from '../app';
import type { Scene } from '../core/SceneManager';
import { sfx } from '../core/audio';
import { game } from '../core/GameState';
import { bakeOne } from '../data/recipeLook';
import { createFitCanvas, type FitCanvas } from '../core/canvas';
import { Particles } from '../core/particles';
import { clamp } from '../core/math';
import { drawStudio } from '../art/decorate';
import { decorSprite } from '../art/sprites';
import { el } from '../ui/dom';
import { avatar, fmt, ordinal } from '../ui/RaceUi';
import { race, RACE_STAGES, STAGE_LABEL, type RacePlayer } from '../net/RaceSession';

/**
 * Bake-Off results: live podium, still-baking list and a gallery of
 * everyone's decorated bakes as photos arrive.
 */
export class PodiumScene implements Scene {
  private root!: HTMLDivElement;
  private fc!: FitCanvas;
  private board!: HTMLDivElement;
  private fx = new Particles();
  private t = 0;
  private unsub: (() => void)[] = [];
  private dirty = true;
  private placesSeen = 0;

  constructor(private app: App) {}

  mount(host: HTMLElement) {
    this.fc = createFitCanvas('game-canvas');
    this.board = el('div', { class: 'podium-board', 'data-ui': '' });
    this.root = el('div', { class: 'podium' }, this.fc.canvas, this.board);
    host.append(this.root);
    this.app.cursor.showForPointer = true;
    this.unsub.push(race.subscribe(() => { this.dirty = true; }));
    this.unsub.push(race.on('photo', () => sfx.plop()));
  }

  onRevealed() {
    sfx.fanfare();
    this.fc.resize();
    this.fx.rain(this.fc.w, 160);
  }

  unmount() { this.unsub.forEach((u) => u()); this.root.remove(); }

  private leave() {
    sfx.click();
    race.leave();
    void this.app.manager.go('landing', { kicker: 'See you soon', title: 'Back to the bakery' });
  }

  private render() {
    const st = race.standings();
    const finished = st.filter((p) => p.place);
    const baking = st.filter((p) => !p.place && p.connected);
    if (finished.length > this.placesSeen) { this.placesSeen = finished.length; if (this.t > 1) { sfx.correct(); this.fx.burst(this.fc.w / 2, this.fc.h * 0.35, { n: 30, shape: 'sparkle', speed: 420, size: 12 }); } }

    const block = (p: RacePlayer | undefined, place: number) => {
      const b = el('div', { class: `pod pod-${place}` });
      if (p) {
        b.append(avatar(p, 'rv-av big'), el('b', {}, p.name + (p.id === race.meId ? ' (you)' : '')),
          el('small', {}, `${fmt(p.finishedAt ?? 0)} · ★ ${p.stars}/12`));
      } else b.append(el('span', { class: 'pod-wait' }, '…'));
      b.append(el('div', { class: 'pod-step' }, ordinal(place)));
      return b;
    };
    const podium = el('div', { class: 'pods' }, block(finished[1], 2), block(finished[0], 1), block(finished[2], 3));

    const still = el('div', { class: 'still' });
    if (baking.length) {
      still.append(el('div', { class: 'sec-title' }, 'Still baking…'));
      for (const p of baking) {
        const pips = el('span', { class: 'rv-pips' }, ...RACE_STAGES.map((s, i) => el('i', { class: i < p.stagesDone ? 'done' : i === p.stage ? 'cur' : '', title: STAGE_LABEL[s] })));
        const bar = el('div', { class: 'rv-bar' }, el('i'));
        (bar.firstChild as HTMLElement).style.width = `${Math.round(p.frac * 100)}%`;
        const row = el('div', { class: 'still-row' }, avatar(p), el('b', {}, p.name), pips, bar, el('small', {}, p.away ? 'Reconnecting…' : p.status));
        row.style.setProperty('--pc', p.color);
        still.append(row);
      }
    }
    const left = st.filter((p) => !p.place && !p.connected);
    for (const p of left) still.append(el('div', { class: 'still-row gone' }, avatar(p), el('b', {}, p.name), el('small', {}, 'Left the race')));

    // game's recipe, not race's: it survives the room closing.
    const one = bakeOne(game.state.recipe);
    const photos = st.filter((p) => p.photo);
    const gallery = el('div', { class: 'gallery' },
      el('div', { class: 'sec-title' }, 'Bake gallery'),
      photos.length
        ? el('div', { class: 'gal-row' }, ...photos.map((p, i) => {
          const f = el('figure', {}, el('img', { src: p.photo!, alt: `${p.name}’s ${one}` }), el('figcaption', {}, p.name));
          f.style.rotate = `${(i % 2 ? 2 : -2.5)}deg`;
          return f;
        }))
        : el('p', { class: 'gal-empty' }, `Decorate your ${one} to share a photo here!`));

    const deco = el('button', { class: 'btn-next ready', type: 'button' }, el('span', {}, 'Decorate & share'), el('small', {}, `Show off your ${one}`));
    deco.addEventListener('click', () => {
      sfx.click();
      void this.app.manager.go('decorate', { kicker: 'Bonus stage', title: 'Decorate!', subtitle: 'Your photo goes to the gallery', icons: [decorSprite('strawberry'), decorSprite('cupcake'), decorSprite('donut')] });
    });
    const leave = el('button', { class: 'btn-soft', type: 'button' }, 'Leave');
    leave.addEventListener('click', () => this.leave());
    const actions = el('div', { class: 'rc-actions' }, leave, deco);
    if (race.isHost) {
      const rematch = el('button', { class: 'btn-soft', type: 'button' }, 'Rematch');
      rematch.addEventListener('click', () => { sfx.click(); race.rematch(); });
      actions.prepend(rematch);
    }
    const me = race.me;
    const sub = !race.active ? 'The room has closed.'
      : me?.place ? (baking.length ? `You finished ${ordinal(me.place)}! Waiting for the others…` : left.length ? 'Race over — what a bake-off!' : 'Everyone’s finished — what a bake-off!')
      : 'Results so far';
    this.board.replaceChildren(
      el('div', { class: 'rc-ribbon pod-ribbon' }, 'Bake-Off Results'),
      el('p', { class: 'pod-sub' }, sub),
      podium, still, gallery, actions);
  }

  update(dt: number) {
    this.t += dt;
    const fc = this.fc;
    fc.resize();
    if (this.dirty) { this.dirty = false; this.render(); }
    const ctx = fc.begin();
    drawStudio(ctx, fc.w, fc.h, fc.h * 0.86, this.t, clamp(Math.min(fc.w / 1440, fc.h / 900), 0.55, 1.3));
    this.fx.update(dt);
    this.fx.draw(ctx);
  }
}
