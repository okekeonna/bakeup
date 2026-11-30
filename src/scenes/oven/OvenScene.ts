import type { App } from '../../app';
import type { Scene } from '../../core/SceneManager';
import { game, type StageId } from '../../core/GameState';
import { sfx } from '../../core/audio';
import { createFitCanvas, type FitCanvas } from '../../core/canvas';
import { Particles } from '../../core/particles';
import { palette } from '../../core/palette';
import { clamp, damp, ease, lerp, Spring } from '../../core/math';
import { Picker, beginCarry, followCursor, type Candidate } from '../../core/interaction';
import { drawKitchen } from '../../art/kitchen';
import {
  OVEN, drawOven, drawTin, drawCoolingRack, drawSkewer, drawSideCounter, drawFloorStrip, drawDialGuide, crustColor,
  type CakeLook,
} from '../../art/oven';
import { decorSprite, panSprite, dessertSprite, ingredientSprite } from '../../art/sprites';
import { blinkAmount, inkStroke, type Mood } from '../../art/style';
import { Guide } from '../../ui/Guide';
import { Checklist } from '../../ui/Checklist';
import { StageHud, fmtTime, starsFor } from '../../ui/StageHud';
import { el } from '../../ui/dom';
import { race } from '../../net/RaceSession';
import { isPastryPan, bakeFamily } from '../../data/recipes';
import { pastryColor } from '../../art/pastry';
import { recipeLook, bakeNoun, bakeOne, panName, blend, tinted } from '../../data/recipeLook';
import { drawCake, drawStand } from '../../art/decorate';

type Phase = 'intro' | 'play' | 'complete';
type Stage = 'preheat' | 'load' | 'bake' | 'unload' | 'reveal';
type Target = 'knob' | 'tin' | 'handle';
type TinState = 'counter' | 'held' | 'returning' | 'toOven' | 'inOven' | 'toRack' | 'onRack' | 'gone';

const BAKE_SPEED = 1.25; // baked minutes per real second
const TIN_S = 1.2; // tin drawing scale relative to the oven
const TEMP_MAX = 250;
const DEG_PER_RAD = TEMP_MAX / (Math.PI * 1.5);

/**
 * Stage 4 — Oven Baking. Preheat with a turn-the-dial gesture, load the tin,
 * watch the bake, open the door at the right moment and pass the skewer test.
 */
export class OvenScene implements Scene {
  private root!: HTMLDivElement;
  private fc!: FitCanvas;
  private hud!: StageHud;
  private list!: Checklist;
  private guide!: Guide;
  private picker!: Picker<Target>;
  private fx = new Particles();

  private phase: Phase = 'intro';
  private stage: Stage = 'preheat';
  private t = 0;
  private playTime = 0;
  private mistakes = 0;
  private recipeBake = game.state.recipe.bake;
  /** Perfect bake time for this recipe (game minutes); visuals and clock scale from it. */
  private ideal = (this.recipeBake.done[0] + this.recipeBake.done[1]) / 2;
  private rlook = recipeLook(game.state.recipe);
  /** "cupcakes" / "cake" and the matching pan, for messages. */
  private noun = bakeNoun(game.state.recipe);
  private panWord = panName(game.state.recipe.pan);
  private air = game.state.batter?.air ?? 0.9;

  // oven
  private setTemp = 0;
  private curTemp = 20;
  private heating = false;
  private preheated = false;
  private dialHeld = false;
  private dialPrev = 0;
  private lastClick = 0;
  private dialGuideA = 0;
  private open = 0;
  private doorHeld = false;
  private doorGrabY = 0;
  private doorBase = 0;
  private peeked = false;
  private ovenMood: Mood = 'happy';
  private ovenMoodT = 0;

  // bake
  private baking = false;
  private bakeMin = 0;
  private sank = false;
  private done = false;
  private doneness = '';
  private said = new Set<string>();
  private alarmT = 0;
  private skT = -1;
  private skWet = false;

  // tin
  private tin: TinState = 'counter';
  /** The carried tin's body (bottom-centre position). */
  private b = { x: 0, y: 0, rot: 0, grabDX: 0, grabDY: 0 };
  private fx0 = 0; private fy0 = 0; private p = 0;
  private tinSquash = new Spring(0, 0, 380, 12);

  private revealT = -1;
  private coachT = 0;
  private par = 0;

  // layout
  private W = 0; private H = 0; private s = 1; private os = 1;
  private ox = 0; private oy = 0; private floorY = 0; private counterX = 0; private counterTop = 0;

  constructor(private app: App) {}

  // ================================================================= lifecycle
  mount(host: HTMLElement) {
    sfx.music('stage');
    this.root = el('div', { class: 'oven-stage' });
    this.fc = createFitCanvas('game-canvas');
    this.root.append(this.fc.canvas);
    host.append(this.root);
    this.hud = new StageHud(this.root, { stage: 4, title: 'Oven Baking', onHome: () => this.goHome() });
    this.list = new Checklist(this.root, 'Baking steps', game.state.recipe.name, [
      { id: 'preheat', img: decorSprite('oven'), label: `Preheat ${this.recipeBake.temp}°C` },
      { id: 'load', img: panSprite(game.state.recipe.pan, false), label: `${this.noun[0].toUpperCase()}${this.noun.slice(1)} in` },
      { id: 'bake', img: panSprite(game.state.recipe.pan, true), label: 'Bake till golden' },
      { id: 'reveal', img: dessertSprite(game.state.recipe.pan), label: 'Cool & reveal' },
    ], true);
    this.guide = new Guide(this.root);
    this.picker = new Picker<Target>(this.app.input);
    this.app.cursor.showForPointer = true;
    this.app.cam.setPlacement('bottom-right');
    this.layout();
    this.refresh();
  }

  onRevealed() {
    this.phase = 'play';
    this.hud.showCoach(this.app.input.mode,
      '<b>Pinch</b> the knob, then <b>circle</b> your hand clockwise',
      '<b>Drag around</b> the knob clockwise to turn it up');
    this.coachT = 7;
    this.guide.say(`Last stop: the oven! Turn the temperature knob to ${this.recipeBake.temp}°C so it can preheat.`,
      { title: 'Time to bake', mood: 'cheer', ms: 8000 });
  }

  unmount() {
    this.guide.destroy();
    this.hud.destroy();
    this.root.remove();
  }

  private goHome() {
    if (this.app.manager.transitioning) return;
    sfx.click();
    void this.app.manager.go('landing', { kicker: 'See you soon', title: 'Back to the bakery' });
  }

  private podium() {
    sfx.click();
    void this.app.manager.go('podium', { kicker: 'Bake-Off', title: 'Results are in!' });
  }

  private decorate() {
    sfx.click();
    void this.app.manager.go('decorate', {
      kicker: 'Bonus stage', title: 'Decorate!', subtitle: 'Make it yours — anything goes',
      icons: [decorSprite('strawberry'), decorSprite('cupcake'), decorSprite('donut')],
    });
  }

  private bakeAgain() {
    sfx.click();
    game.resetRun();
    void this.app.manager.go('grocery', {
      kicker: 'Stage 1 of 4', title: 'Grocery Aisle Run', subtitle: 'A brand new bake!',
      icons: game.state.recipe.shoppingList.map((id) => ingredientSprite(id)),
    });
  }

  private layout() {
    this.fc.resize();
    this.W = this.fc.w; this.H = this.fc.h;
    this.s = clamp(Math.min(this.W / 1440, this.H / 900), 0.55, 1.3);
    this.os = Math.min((this.H * 0.66) / OVEN.h, (this.W * 0.34) / OVEN.w);
    this.ox = this.W * 0.47;
    this.oy = this.H * 0.93;
    this.floorY = this.H * 0.84;
    this.counterX = this.W * 0.72;
    this.counterTop = this.H * 0.62;
  }

  // ================================================================= geometry
  private O(lx: number, ly: number) { return { x: this.ox + lx * this.os, y: this.oy + ly * this.os }; }
  private knobPos() { const k = OVEN.knob; return { ...this.O(k.x, k.y), r: k.r * this.os }; }
  private handlePos() {
    const d = OVEN.door;
    const a = this.open * Math.PI / 2;
    const h = d.hinge - d.top;
    const y = this.open < 0.02 ? d.top + 16 : d.hinge - h * Math.cos(a) + 16 * Math.cos(a);
    return this.O(0, y);
  }
  private tinHome() { return { x: this.W * 0.8, y: this.counterTop - 12 * this.s }; }
  private rackPos() { return { x: this.W * 0.92, y: this.counterTop - 10 * this.s }; }
  private inOvenPos() { return this.O(0, OVEN.rackY); }
  /** Tin bottom-centre → its visual centre (tin+cake ≈ 90 units tall). */
  private tinCenter(x: number, y: number) { return { x, y: y - 40 * this.os }; }

  private nearOven(x: number, y: number, pad: number) {
    const c = OVEN.cavity;
    const a = this.O(c.x, c.y), b = this.O(c.x + c.w, c.y + c.h);
    return x > a.x - pad && x < b.x + pad && y > a.y - pad && y < b.y + pad;
  }
  private nearRack(x: number, y: number) {
    const r = this.rackPos();
    return Math.abs(x - r.x) < 140 * this.os && Math.abs(y - (r.y - 30 * this.os)) < 110 * this.os;
  }

  private look(): CakeLook {
    const f = this.bakeMin / this.ideal;
    const rise = clamp(this.bakeMin / (this.ideal * 0.67)) * (0.55 + this.air * 0.45) * (this.sank ? 0.55 : 1);
    const mood: Mood = f < 0.55 ? 'sleepy' : f < 0.9 ? 'happy' : f <= 1.15 ? 'cheer' : f < 1.3 ? 'wow' : 'oops';
    return { rise, bake: f, sunk: this.sank, mood, blink: blinkAmount(this.t, 6), pan: game.state.recipe.pan,
      tint: this.rlook.tint ? { color: this.rlook.tint, k: this.rlook.strength } : null, speckles: this.rlook.speckles };
  }

  // ================================================================= interaction
  private candidates(): Candidate<Target>[] {
    const out: Candidate<Target>[] = [];
    if (this.stage === 'preheat' && !this.heating) {
      const k = this.knobPos();
      out.push({ item: 'knob', box: { cx: k.x, cy: k.y, hw: k.r * 1.3, hh: k.r * 1.3 } });
    }
    if (this.tin === 'counter' && (this.heating || this.stage === 'load')) {
      const h = this.tinHome(), c = this.tinCenter(h.x, h.y);
      out.push({ item: 'tin', box: { cx: c.x, cy: c.y, hw: 85 * this.os, hh: 55 * this.os } });
    }
    if (this.tin === 'inOven' && this.stage === 'unload' && this.open > 0.8) {
      const h = this.inOvenPos(), c = this.tinCenter(h.x, h.y);
      out.push({ item: 'tin', box: { cx: c.x, cy: c.y, hw: 85 * this.os, hh: 55 * this.os }, bonus: -0.5 });
    }
    if (this.stage === 'bake' && this.skT < 0) {
      const h = this.handlePos();
      out.push({ item: 'handle', box: { cx: h.x, cy: h.y, hw: 150 * this.os, hh: 22 * this.os } });
    }
    return out;
  }

  private grab(target: Target) {
    sfx.grab();
    this.picker.clear();
    const input = this.app.input;
    if (this.coachT > 0) { this.coachT = 0; this.hud.hideCoach(); }
    if (target === 'knob') {
      const k = this.knobPos();
      this.dialHeld = true;
      this.dialPrev = Math.atan2(input.y - k.y, input.x - k.x);
    } else if (target === 'handle') {
      this.doorHeld = true;
      this.doorGrabY = input.y;
      this.doorBase = this.open;
    } else {
      const from = this.tin === 'counter' ? this.tinHome() : this.inOvenPos();
      this.b.x = from.x; this.b.y = from.y;
      beginCarry(this.b, input);
      this.tin = 'held';
      this.tinSquash.kick(-6);
    }
  }

  private releaseDial() {
    this.dialHeld = false;
    const v = Math.round(this.setTemp / 5) * 5;
    this.setTemp = v;
    const { temp, tempTol } = this.recipeBake;
    if (Math.abs(v - temp) <= tempTol) {
      this.heating = true;
      sfx.correct();
      this.ovenMood = 'wow'; this.ovenMoodT = 2;
      this.guide.say(`${v}°C is the sweet spot for these ${this.noun}. The oven’s heating up — wait for the ding! You can get the ${this.panWord} ready meanwhile.`,
        { title: 'Preheating…', tone: 'good', mood: 'cheer', ms: 7000 });
      return;
    }
    this.mistakes++;
    sfx.wrong();
    this.ovenMood = 'oops'; this.ovenMoodT = 2;
    if (v < 60) this.guide.say(`That’s barely warm! Turn it clockwise up to ${temp}°C.`, { title: 'Turn it up', tone: 'oops', mood: 'oops', ms: 5000 });
    else if (v < temp) this.guide.say(`Too cool — at ${v}°C the ${this.noun} would bake slowly and come out pale and dense. Aim for ${temp}°C.`, { title: `${v}°C is too low`, tone: 'oops', mood: 'oops', ms: 6500 });
    else this.guide.say(`Too hot — at ${v}°C the outside burns and cracks before the middle cooks. Turn it back to ${temp}°C.`, { title: `${v}°C is too hot`, tone: 'oops', mood: 'oops', ms: 6500 });
  }

  private releaseTin(lost: boolean) {
    const c = this.tinCenter(this.b.x, this.b.y);
    if (!lost && this.stage !== 'unload' && this.nearOven(c.x, c.y, 50 * this.os)) {
      if (!this.preheated) {
        this.mistakes++;
        sfx.wrong();
        this.guide.say('Wait for the ding! A cold oven warms the batter slowly, so it can’t rise properly.', { title: 'Not hot yet', tone: 'oops', mood: 'oops', ms: 6000 });
        this.sendTin('returning');
        return;
      }
      this.sendTin('toOven');
      return;
    }
    if (!lost && this.stage === 'unload' && this.nearRack(c.x, c.y)) { this.sendTin('toRack'); return; }
    sfx.release();
    if (lost) this.guide.say('I lost sight of your hand, so I put the tin back.', { tone: 'tip', mood: 'wow', ms: 3500 });
    this.sendTin(this.stage === 'unload' ? 'toOven' : 'returning');
  }

  private sendTin(s: TinState) {
    this.tin = s; this.fx0 = this.b.x; this.fy0 = this.b.y; this.p = 0;
  }

  private peek() {
    this.peeked = true;
    const b = this.recipeBake;
    if (this.bakeMin < b.earliestPeek) {
      if (!this.sank) {
        this.sank = true;
        this.mistakes++;
        sfx.wrong();
        this.ovenMood = 'oops'; this.ovenMoodT = 2.5;
        this.guide.say(bakeFamily(game.state.recipe) === 'pastry'
          ? 'Opening the door early lets the steam escape, and the puffing layers flop back down. Close it and let them keep baking!'
          : `Opening the door early lets cold air rush in, and the half-set ${this.noun} sinks in the middle. Close it and let it keep baking!`,
          { title: 'Too early — it sank!', tone: 'oops', mood: 'oops', ms: 8000 });
      } else {
        this.guide.say('Still too early — keep that door closed!', { title: 'Patience', tone: 'tip', mood: 'oops', ms: 3500 });
      }
      return;
    }
    // Skewer test
    this.skT = 0;
    this.skWet = this.bakeMin < b.done[0];
    this.guide.say(this.text().check, { title: 'Is it done?', tone: 'tip', mood: 'wow', ms: 3000 });
  }

  private finishSkewer() {
    this.skT = -1;
    if (this.skWet) {
      this.guide.say(this.text().wet, { title: 'Not quite done', tone: 'tip', mood: 'happy', ms: 6000 });
      return;
    }
    this.takeOut();
  }

  private takeOut() {
    const b = this.recipeBake;
    this.done = true;
    this.baking = false;
    this.stage = 'unload';
    const m = this.bakeMin;
    if (m <= b.done[1]) {
      this.doneness = 'Golden & perfect';
      sfx.correct();
      this.ovenMood = 'cheer'; this.ovenMoodT = 3;
      this.guide.say(this.text().perfect,
        { title: 'Done to perfection ✓', tone: 'good', mood: 'cheer', ms: 8000 });
    } else if (m <= b.dry) {
      this.doneness = 'A little dry';
      this.mistakes++;
      sfx.correct();
      this.guide.say(this.text().dry,
        { title: 'A little over-baked', tone: 'tip', mood: 'wow', ms: 8000 });
    } else {
      this.doneness = 'Burnt';
      this.mistakes++;
      sfx.wrong();
      this.guide.say('Oh no, it’s burnt! Sugar caramelises and then scorches if it bakes too long. Let’s cool it and learn for next time.',
        { title: 'Burnt!', tone: 'oops', mood: 'oops', ms: 8000 });
    }
    this.fx.burst(this.ox, this.O(0, OVEN.rackY - 60).y, { n: 18, shape: 'sparkle', speed: 300, size: 10, gravity: 200 });
    this.list.setChecked('bake', true);
    this.refresh();
  }

  private startReveal() {
    this.stage = 'reveal';
    this.revealT = 0;
    this.guide.say('Cool it on the rack so it doesn’t go soggy, then decorate. Ready for the big reveal?', { title: 'Cooling down…', tone: 'tip', mood: 'wow', ms: 4000 });
  }

  private refresh() {
    const order: Stage[] = ['preheat', 'load', 'bake', 'reveal'];
    const idx = this.stage === 'unload' ? 3 : order.indexOf(this.stage);
    let n = 0;
    order.forEach((s, i) => {
      const doneNow = i < idx || (s === 'reveal' && this.phase === 'complete');
      if (doneNow) n++;
      this.list.setChecked(s, doneNow);
    });
    this.list.setProgress(n);
    this.list.setActive(this.phase === 'complete' ? null : this.stage === 'unload' ? 'reveal' : this.stage);
  }

  private say(key: string, fn: () => void) { if (!this.said.has(key)) { this.said.add(key); fn(); } }

  private complete() {
    this.phase = 'complete';
    this.refresh();
    const stars = starsFor(this.mistakes);
    game.set({ cake: { doneness: this.doneness, sank: this.sank } });
    game.completeStage('oven', { timeSec: this.playTime, mistakes: this.mistakes, stars });
    sfx.fanfare();
    this.fx.rain(this.W, 220);
    const nm = game.state.recipe.name;
    const article = /s$/i.test(nm) ? '' : /^[aeiou]/i.test(nm) ? 'an ' : 'a ';
    this.guide.say(`You baked ${article}${nm} from shopping list to golden ${this.noun}. Chef Bun is SO proud of you!`,
      { title: 'You did it!', tone: 'good', mood: 'cheer', ms: 0 });

    const res = game.state.results;
    const stages: [StageId, string, string][] = [
      ['grocery', 'Shop', ingredientSprite('flour', 'cheer')],
      ['prep', 'Prep', ingredientSprite('eggs', 'cheer')],
      ['mixing', 'Mix', decorSprite('whisk')],
      ['oven', 'Bake', panSprite(game.state.recipe.pan, true)],
    ];
    const played = stages.filter(([id]) => res[id]);
    const total = played.reduce((a, [id]) => a + (res[id]?.stars ?? 0), 0);
    const time = played.reduce((a, [id]) => a + (res[id]?.timeSec ?? 0), 0);
    const overall = Math.max(1, Math.round(total / Math.max(1, played.length)));
    setTimeout(() => this.hud.showResult({
      ribbon: 'Certified Baker!', stars: overall,
      verdict: this.doneness === 'Golden & perfect' && !this.sank ? `Golden, perfectly baked ${this.noun} — bakery quality!` : this.sank ? 'Tasty, if a little sunken — patience with that oven door!' : `Your ${this.noun} came out: ${this.doneness.toLowerCase()}. Practice makes perfect!`,
      stats: [
        { value: `${total}/${played.length * 3}`, label: 'total stars' },
        { value: this.sank && this.doneness === 'Golden & perfect' ? 'Golden but sunk' : this.doneness, label: `your ${this.noun}` },
        { value: fmtTime(time), label: 'total time' },
      ],
      items: stages.map(([id, name, img]) => ({
        img, name,
        caption: res[id] ? '★'.repeat(res[id]!.stars) + '☆'.repeat(3 - res[id]!.stars) : 'skipped',
      })),
      next: race.active
        ? { label: 'See the results', sub: 'Bake-Off podium', onClick: () => this.podium() }
        : { label: `Decorate your ${bakeOne(game.state.recipe)}!`, sub: 'Bonus stage', onClick: () => this.decorate() },
      onReplay: () => this.bakeAgain(), onHome: () => this.goHome(),
    }), 2600);
  }

  // ================================================================= frame
  update(dt: number) {
    this.t += dt;
    const input = this.app.input;
    if (this.fc.resize()) this.layout();
    this.par = damp(this.par, input.visible ? input.x / this.W - 0.5 : 0, 3, dt);
    if (this.ovenMoodT > 0) this.ovenMoodT -= dt;
    if (this.phase === 'play') {
      this.playTime += dt;
      this.hud.setTimer(this.playTime);
      if (this.coachT > 0 && (this.coachT -= dt) <= 0) this.hud.hideCoach();
    }

    // --- input ------------------------------------------------------------------
    const busy = this.dialHeld || this.doorHeld || this.tin === 'held';
    if (this.phase === 'play' && !busy) {
      const tgt = this.picker.update(this.candidates());
      if (tgt) this.grab(tgt);
    } else if (!busy) this.picker.clear();

    if (this.dialHeld) {
      const k = this.knobPos();
      const a = Math.atan2(input.y - k.y, input.x - k.x);
      let d = a - this.dialPrev;
      if (d > Math.PI) d -= Math.PI * 2;
      if (d < -Math.PI) d += Math.PI * 2;
      this.dialPrev = a;
      if (Math.hypot(input.x - k.x, input.y - k.y) > 12) this.setTemp = clamp(this.setTemp + d * DEG_PER_RAD, 0, TEMP_MAX);
      const step5 = Math.round(this.setTemp / 5);
      if (step5 !== this.lastClick) { this.lastClick = step5; sfx.click2(); }
      input.hint = 'grab';
      if (!input.down) this.releaseDial();
    }
    if (this.doorHeld) {
      const dh = (OVEN.door.hinge - OVEN.door.top) * this.os;
      this.open = clamp(this.doorBase + (input.y - this.doorGrabY) / (dh * 0.8));
      input.hint = 'grab';
      if (this.open > 0.55 && !this.peeked) this.peek();
      if (!input.down) this.doorHeld = false;
    }
    if (this.tin === 'held') {
      followCursor(this.b, input, dt, this.t, 40 * this.os);
      const c = this.tinCenter(this.b.x, this.b.y);
      const target = this.stage === 'unload' ? this.nearRack(c.x, c.y) : this.nearOven(c.x, c.y, 50 * this.os);
      input.hint = target ? 'drop' : 'grab';
      if (!input.down) { this.releaseTin(input.lostRelease); }
    }

    // --- door target ----------------------------------------------------------------
    if (!this.doorHeld) {
      const c = this.tinCenter(this.b.x, this.b.y);
      const wantOpen = this.done || (this.tin === 'held' && this.stage !== 'unload' && this.nearOven(c.x, c.y, 220 * this.os)) || this.tin === 'toOven' || this.skT >= 0;
      this.open = damp(this.open, wantOpen ? 1 : 0, 8, dt);
      if (this.open < 0.2) this.peeked = false;
    }

    // --- tin tweens -----------------------------------------------------------------
    if (this.tin === 'returning' || this.tin === 'toOven' || this.tin === 'toRack') {
      this.p = Math.min(1, this.p + dt / 0.5);
      const dst = this.tin === 'returning' ? this.tinHome() : this.tin === 'toOven' ? this.inOvenPos() : this.rackPos();
      const k = ease.outCubic(this.p);
      this.b.x = lerp(this.fx0, dst.x, k);
      this.b.y = lerp(this.fy0, dst.y, k) - Math.sin(Math.PI * this.p) * 40 * this.s;
      this.b.rot = damp(this.b.rot, 0, 10, dt);
      if (this.p >= 1) {
        this.tinSquash.kick(10);
        if (this.tin === 'returning') this.tin = 'counter';
        else if (this.tin === 'toRack') { this.tin = 'onRack'; sfx.plop(); this.startReveal(); }
        else {
          this.tin = 'inOven';
          if (!this.baking && !this.done) {
            this.baking = true;
            this.stage = 'bake';
            sfx.plop();
            this.refresh();
            this.guide.say('In it goes! Now we wait… watch it rise and turn golden through the window. No peeking too early!',
              { title: 'Baking ✓', tone: 'good', mood: 'cheer', ms: 7000 });
          }
        }
      }
    }
    this.tinSquash.update(dt);

    // --- oven physics ------------------------------------------------------------------
    if (this.heating) {
      const target = this.open > 0.3 ? Math.max(120, this.setTemp - 60) : this.setTemp;
      const rate = this.curTemp < target ? 46 : -26;
      this.curTemp = this.curTemp < target ? Math.min(target, this.curTemp + rate * dt) : Math.max(target, this.curTemp + rate * dt);
      if (!this.preheated && this.curTemp >= this.setTemp - 1) {
        this.preheated = true;
        this.stage = 'load';
        sfx.ding();
        this.ovenMood = 'cheer'; this.ovenMoodT = 2;
        this.guide.say('Ding! Preheated. A hot oven gives the batter a quick burst of heat, so it rises evenly. Pop the tin inside!',
          { title: 'Oven ready ✓', tone: 'good', mood: 'cheer', ms: 7000 });
        this.refresh();
      }
    }
    if (this.baking && this.open < 0.3) {
      this.bakeMin += dt * BAKE_SPEED * (this.ideal / 24) * clamp(this.curTemp / this.setTemp, 0.3, 1);
      if (race.racing) race.reportFrac((2 + clamp(this.bakeMin / this.recipeBake.done[0])) / 4);
      const b = this.recipeBake;
      if (this.bakeMin > 17) this.say('smell', () => this.guide.say('Mmm, smell that? When the top looks golden, pull the door handle down and we’ll test it.', { title: 'Smells amazing', tone: 'tip', mood: 'wow', ms: 6500 }));
      if (this.bakeMin > b.done[1]) this.say('dark', () => this.guide.say('It’s getting dark — open the door and take it out soon!', { title: 'Hurry!', tone: 'oops', mood: 'wow', ms: 5000 }));
      if (this.bakeMin > b.dry) {
        this.say('smoke', () => this.guide.say('Smoke! It’s burning — open the door now!', { title: 'Smoke alarm!', tone: 'oops', mood: 'oops', ms: 5000 }));
        this.alarmT -= dt;
        if (this.alarmT <= 0) { this.alarmT = 0.8; sfx.alarm(); }
      }
      if (this.bakeMin > b.dry + 8 && !this.done) { this.bakeMin = b.dry + 8; this.takeOut(); }
    }
    // smoke & aroma
    if (this.baking || this.done) {
      const f = this.bakeMin / this.ideal;
      const top = this.O(0, -540);
      if (f > 1.3 && Math.random() < 0.5) this.fx.burst(this.ox + (Math.random() - 0.5) * 300 * this.os, top.y, { n: 1, shape: 'puff', colors: ['#8C7A72', '#A89890'], speed: 60, gravity: -120, size: 22, life: 1.6, drag: 0.5 });
    }

    // --- skewer ------------------------------------------------------------------------
    if (this.skT >= 0) {
      this.skT += dt;
      if (this.skT > 1.5) this.finishSkewer();
    }

    // --- reveal ------------------------------------------------------------------------
    if (this.revealT >= 0) {
      const prev = this.revealT;
      this.revealT += dt;
      if (prev < 1.6 && this.revealT >= 1.6) {
        this.tin = 'gone';
        const r = this.rackPos();
        this.fx.burst(r.x, r.y - 40 * this.os, { n: 30, shape: 'sparkle', speed: 420, size: 12, gravity: 150 });
        this.fx.burst(this.W / 2, this.H * 0.5, { n: 16, shape: 'heart', colors: [palette.pinkDeep, palette.pink], speed: 300, size: 10, gravity: -40, life: 1.4 });
        this.complete();
      }
    }

    this.dialGuideA = damp(this.dialGuideA, this.dialHeld ? 1 : 0, 10, dt);
    this.fx.update(dt);
    this.render();
  }

  // ================================================================= render
  private render() {
    const ctx = this.fc.begin();
    const t = this.t;
    const K = { W: this.W, H: this.H, s: this.s, counterBack: this.floorY, counterFront: this.floorY, vpX: this.W / 2, vpY: this.H * 0.3 };
    drawKitchen(ctx, K, t, this.par);
    drawFloorStrip(ctx, this.floorY, this.W, this.H, this.s);
    drawSideCounter(ctx, this.counterX, this.counterTop, this.W, this.H, this.s);

    // cooling rack
    const rk = this.rackPos();
    const tinHeld = this.tin === 'held';
    const c = this.tinCenter(this.b.x, this.b.y);
    ctx.save(); ctx.translate(rk.x, rk.y + 10 * this.s); ctx.scale(this.os, this.os);
    drawCoolingRack(ctx, this.stage === 'unload' && tinHeld && this.nearRack(c.x, c.y) ? 1 : this.stage === 'unload' ? 0.3 + 0.2 * Math.sin(t * 4) : 0);
    ctx.restore();

    // tin on counter / rack
    const look = this.look();
    const hp = this.picker.hovered;
    if (this.tin === 'counter') {
      const h = this.tinHome();
      const glow = hp === 'tin' ? 1 : (this.stage === 'load' ? 0.4 + 0.25 * Math.sin(t * 4) : 0);
      this.glowAt(ctx, h.x, h.y - 40 * this.os, 100 * this.os, 60 * this.os, glow);
      this.tinAt(ctx, h.x, h.y, look);
    }
    if (this.tin === 'onRack') {
      // steam while cooling
      for (let i = 0; i < 3; i++) this.wisp(ctx, rk.x - 30 * this.os + i * 30 * this.os, rk.y - 90 * this.os, i, 0.6);
      this.tinAt(ctx, this.b.x, this.b.y, look);
    }

    // oven
    const curMood: Mood = this.ovenMoodT > 0 ? this.ovenMood : this.bakeMin / this.ideal > 1.3 && !this.done ? 'oops' : this.heating && !this.preheated ? 'wow' : this.baking ? 'happy' : 'happy';
    const timer = this.baking || this.done ? `${Math.floor(this.bakeMin)}:${String(Math.floor((this.bakeMin % 1) * 60)).padStart(2, '0')}` : null;
    const heat = this.heating ? clamp((this.curTemp - 20) / 160) : 0;
    ctx.save(); ctx.translate(this.ox, this.oy); ctx.scale(this.os, this.os);
    drawOven(ctx, {
      heat, light: this.heating && !this.preheated, mood: curMood, blink: blinkAmount(t, 8), t,
      open: this.open, setTemp: this.setTemp, curTemp: this.curTemp,
      tempOk: Math.abs(this.setTemp - this.recipeBake.temp) <= this.recipeBake.tempTol,
      timer,
      knobGlow: hp === 'knob' || this.dialHeld ? 1 : this.stage === 'preheat' && !this.heating ? 0.35 + 0.25 * Math.sin(t * 4) : 0,
      handleGlow: hp === 'handle' || this.doorHeld ? 1 : this.stage === 'bake' && this.bakeMin > 17 ? 0.35 + 0.25 * Math.sin(t * 4) : 0,
    }, () => {
      if (this.tin === 'inOven') {
        ctx.save(); ctx.translate(0, OVEN.rackY); ctx.scale(TIN_S, TIN_S);
        drawTin(ctx, look);
        if (this.skT >= 0) this.drawSkewerAnim(ctx);
        ctx.restore();
      }
    });
    ctx.restore();

    // aroma wisps above the oven when nearly done
    const f = this.bakeMin / this.ideal;
    if (this.baking && f > 0.75 && f < 1.3) {
      const top = this.O(0, -545);
      for (let i = 0; i < 3; i++) this.wisp(ctx, top.x - 60 * this.os + i * 60 * this.os, top.y, i, 1);
    }

    // dial guide
    const k = this.knobPos();
    drawDialGuide(ctx, k.x, k.y, k.r + 34 * this.os, this.setTemp, this.recipeBake.temp, this.recipeBake.tempTol, TEMP_MAX, this.dialGuideA);
    if (this.dialHeld) this.tag(ctx, `${Math.round(this.setTemp / 5) * 5}°C`, k.x, k.y - k.r - 60 * this.os, Math.abs(this.setTemp - this.recipeBake.temp) <= this.recipeBake.tempTol ? palette.green : palette.white);

    // carried tin on top
    if (this.tin === 'held' || this.tin === 'returning' || this.tin === 'toOven' || this.tin === 'toRack') {
      if (this.tin === 'held') {
        const target = this.stage === 'unload' ? this.nearRack(c.x, c.y) : this.nearOven(c.x, c.y, 50 * this.os);
        if (target) this.tag(ctx, this.stage === 'unload' ? 'Onto the rack!' : 'Into the oven!', c.x, c.y - 90 * this.os, palette.green);
      }
      this.tinAt(ctx, this.b.x, this.b.y, look, this.b.rot);
    }

    // hover tags
    if (hp && this.phase === 'play' && !this.dialHeld && !this.doorHeld && this.tin !== 'held') {
      if (hp === 'knob') this.tag(ctx, 'Temperature · turn', k.x, k.y - k.r - 40 * this.os, palette.white);
      if (hp === 'handle') { const h = this.handlePos(); this.tag(ctx, 'Door · pull down', h.x, h.y - 40 * this.os, palette.white); }
      if (hp === 'tin') { const p = this.tin === 'counter' ? this.tinHome() : this.inOvenPos(); this.tag(ctx, `${this.panWord[0].toUpperCase()}${this.panWord.slice(1)} · move`, p.x, p.y - 120 * this.os, palette.white); }
    }

    // reveal: the finished cake
    if (this.revealT >= 1.6) {
      const k2 = ease.outBack(clamp((this.revealT - 1.6) / 0.8));
      ctx.fillStyle = `rgba(255,248,236,${0.55 * clamp((this.revealT - 1.6) / 0.5)})`;
      ctx.fillRect(0, 0, this.W, this.H);
      // the actual bake: round cake, cupcake or cookie, in its baked colour
      const sc = this.s * 1.75 * k2;
      ctx.save(); ctx.translate(this.W / 2, this.H * 0.74); ctx.scale(sc, sc);
      ctx.rotate(Math.sin(t * 1.4) * 0.015);
      const lk = this.look();
      drawStand(ctx);
      drawCake(ctx, { crust: this.revealCrust(lk.bake), frosting: { color: null, style: 'full' }, frostAnim: 1, decos: [], pan: game.state.recipe.pan ?? 'round', sponge: tinted('#F7DDA8', this.rlook), speckles: this.rlook.speckles }, t);
      ctx.restore();
    }
    this.fx.draw(ctx);
  }

  /** Doneness wording that fits the bake (sponge skewer test vs. pastry colour vs. cookie edges). */
  private text() {
    const pan = this.panWord;
    const fam = bakeFamily(game.state.recipe);
    if (fam === 'pastry') return {
      check: 'Let’s check: tap one and look at the colour of the layers…',
      wet: 'Still pale and soft — the layers need longer to puff up and turn crisp. Close the door and keep baking.',
      perfect: `Deep golden, puffed and flaky — the butter steamed the layers apart perfectly! Move the ${pan} onto the cooling rack.`,
      dry: `A bit dark on the edges — pastry browns fast at the end. Onto the cooling rack it goes!`,
    };
    if (fam === 'cookie') return {
      check: 'Let’s check: are the edges golden while the middles are still a little soft?',
      wet: 'The middles are still raw dough — give them a couple more minutes.',
      perfect: `Golden edges, soft middles — perfect! Cookies keep firming up as they cool. Move the ${pan} onto the cooling rack.`,
      dry: 'Crunchy all the way through — a minute or two less keeps cookies chewy. Onto the cooling rack!',
    };
    return {
      check: 'Let’s do the skewer test: poke it into the middle and see what comes out…',
      wet: 'Wet batter on the skewer — the middle isn’t set yet. Close the door and give it a few more minutes.',
      perfect: `The skewer comes out clean and the top is golden and springy — perfectly baked! Move the ${pan} onto the cooling rack.`,
      dry: 'Clean skewer, but the crust is dark — a few minutes too long dries a sponge out. Onto the cooling rack it goes!',
    };
  }

  /** Crust colour of the finished bake, including the recipe tint (e.g. cocoa). */
  private revealCrust(bake: number) {
    if (isPastryPan(game.state.recipe.pan)) return pastryColor(bake);
    const base = crustColor(bake);
    return this.rlook.tint ? blend(base, this.rlook.tint, this.rlook.strength * 0.85) : base;
  }

  private tinAt(ctx: CanvasRenderingContext2D, x: number, y: number, look: CakeLook, rot = 0) {
    const sq = this.tinSquash.x * 0.01;
    ctx.save(); ctx.translate(x, y); ctx.rotate(rot); ctx.scale(this.os * TIN_S * (1 + sq), this.os * TIN_S * (1 - sq));
    drawTin(ctx, look);
    ctx.restore();
  }

  private drawSkewerAnim(ctx: CanvasRenderingContext2D) {
    // oven-local, translated to the rack. Poke down, pause, pull out.
    const k = this.skT;
    const depth = k < 0.4 ? ease.outCubic(k / 0.4) : k < 0.8 ? 1 : 1 - ease.inCubic(clamp((k - 0.8) / 0.4));
    const tipY = lerp(-170, -40, depth);
    const cakeLike = bakeFamily(game.state.recipe) === 'cake';
    if (cakeLike) { // only sponges get the skewer; pastries & cookies are judged by colour
      ctx.save(); ctx.translate(14, tipY);
      drawSkewer(ctx, 120, this.skWet && k > 0.8 ? 1 : 0);
      ctx.restore();
    }
    if (k > 1.0) {
      ctx.save(); ctx.globalAlpha = clamp((k - 1) / 0.2);
      ctx.font = '700 22px Fredoka, Nunito, sans-serif'; ctx.textAlign = 'center';
      ctx.fillStyle = this.skWet ? palette.coral : palette.green;
      ctx.strokeStyle = palette.ink; ctx.lineWidth = 5;
      const txt = cakeLike ? (this.skWet ? 'Wet!' : 'Clean!') : (this.skWet ? 'Still pale!' : 'Golden!');
      ctx.strokeText(txt, 70, -190); ctx.fillText(txt, 70, -190);
      ctx.restore();
    }
  }

  private wisp(ctx: CanvasRenderingContext2D, x: number, y: number, i: number, a: number) {
    const ph = (this.t * 0.6 + i * 0.33) % 1;
    ctx.save();
    ctx.globalAlpha = a * Math.sin(ph * Math.PI) * 0.7;
    ctx.beginPath();
    for (let j = 0; j <= 10; j++) {
      const yy = y - ph * 60 * this.os - j * 6 * this.os;
      const xx = x + Math.sin(j * 0.7 + this.t * 3 + i) * 8 * this.os;
      if (j === 0) ctx.moveTo(xx, yy); else ctx.lineTo(xx, yy);
    }
    ctx.strokeStyle = palette.white; ctx.lineWidth = 5 * this.os; ctx.lineCap = 'round'; ctx.stroke();
    ctx.restore();
  }

  private glowAt(ctx: CanvasRenderingContext2D, x: number, y: number, rx: number, ry: number, a: number) {
    if (a < 0.02) return;
    ctx.save(); ctx.globalAlpha = a * 0.5; ctx.fillStyle = palette.mint;
    ctx.beginPath(); ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  private tag(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, bg: string) {
    ctx.font = '700 15px Fredoka, Nunito, sans-serif';
    const w = ctx.measureText(text).width + 26;
    const cx = clamp(x, w / 2 + 8, this.W - w / 2 - 8);
    ctx.save(); ctx.translate(cx, y);
    ctx.beginPath(); ctx.roundRect(-w / 2, -15, w, 30, 15);
    ctx.fillStyle = bg; ctx.fill(); inkStroke(ctx, 2.4);
    ctx.fillStyle = palette.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(text, 0, 1);
    ctx.restore();
  }

  // ================================================================= debug (smoke tests)
  debug() {
    const k = this.knobPos(), h = this.handlePos(), home = this.tinHome(), r = this.rackPos(), ov = this.inOvenPos();
    return {
      phase: this.phase, stage: this.stage, mistakes: this.mistakes, setTemp: this.setTemp, curTemp: this.curTemp,
      preheated: this.preheated, baking: this.baking, bakeMin: this.bakeMin, sank: this.sank, done: this.done,
      doneness: this.doneness, tin: this.tin, open: this.open, color: crustColor(this.bakeMin / this.ideal),
      knob: { x: k.x, y: k.y }, handle: { x: h.x, y: h.y },
      tinHome: this.tinCenter(home.x, home.y), tinOven: this.tinCenter(ov.x, ov.y),
      oven: this.O(0, OVEN.rackY - 60), rack: { x: r.x, y: r.y - 30 * this.os },
    };
  }
}
