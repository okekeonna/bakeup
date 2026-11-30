import type { App } from '../../app';
import type { Scene } from '../../core/SceneManager';
import { game } from '../../core/GameState';
import { sfx } from '../../core/audio';
import { createFitCanvas, rr, type FitCanvas } from '../../core/canvas';
import { Particles } from '../../core/particles';
import { palette } from '../../core/palette';
import { clamp } from '../../core/math';
import {
  CAKE, TOPPINGS, drawCake, drawStand, drawStudio, drawToppingAt, onCake,
  type CakeState, type Deco, type SprinkleType, type ToppingId,
} from '../../art/decorate';
import { crustColor } from '../../art/oven';
import { recipeLook, tinted, blend, bakeOne } from '../../data/recipeLook';
import { sprite, ingredientSprite } from '../../art/sprites';
import { inkStroke, sparkle } from '../../art/style';
import { Guide } from '../../ui/Guide';
import { StageHud } from '../../ui/StageHud';
import { el } from '../../ui/dom';
import { race } from '../../net/RaceSession';
import { isPastryPan } from '../../data/recipes';
import { pastryColor } from '../../art/pastry';

type Tool = 'frost' | 'pipe' | 'sprinkle' | 'topping' | 'eraser';
type Phase = 'intro' | 'edit' | 'photo';

const FROSTINGS: [string, string][] = [
  ['Strawberry', '#F7B6C8'], ['Mint', '#A9E5D1'], ['Lemon', '#FBE08C'],
  ['Lavender', '#D2C0F2'], ['Vanilla', '#FFF6E6'], ['Chocolate', '#9A6A52'],
];
const PIPES: [string, string][] = [
  ['White', '#FFFFFF'], ['Pink', '#EE8FAB'], ['Mint', '#7ACDB3'],
  ['Lemon', '#F6C552'], ['Lavender', '#A88BDD'], ['Chocolate', '#7A4E3A'],
];
const SIZES: [string, number][] = [['S', 5], ['M', 8], ['L', 12]];
const SPRINKLES: [SprinkleType, string][] = [['rainbow', 'Rainbow'], ['dots', 'Dots'], ['hearts', 'Hearts'], ['stars', 'Stars'], ['pearls', 'Pearls']];
const BRUSH = 16; // sprinkle / eraser radius in cake units

const tips = (one: string): Record<Tool, string> => ({
  frost: `Tap a colour to coat your ${one}. Try “Drip” for a fancy drippy edge!`,
  pipe: 'Pinch (or press) and drag to pipe icing. Borders, swirls, your name — anything!',
  sprinkle: 'Hold and sweep to shake on sprinkles.',
  topping: 'Pick a topping, then pinch (or press) to place it. Keep pinching to add more!',
  eraser: 'Drag over anything you want to remove.',
});

/**
 * Bonus stage — free-form cake decorating. No score: frost, pipe, sprinkle
 * and top the cake, then take a polaroid photo to keep.
 */
export class DecorateScene implements Scene {
  private root!: HTMLDivElement;
  private fc!: FitCanvas;
  private hud!: StageHud;
  private guide!: Guide;
  private tray!: HTMLDivElement;
  private items!: HTMLDivElement;
  private tabs = new Map<Tool, HTMLButtonElement>();
  private undoBtn!: HTMLButtonElement;
  private fx = new Particles();

  private phase: Phase = 'intro';
  private t = 0;
  private tool: Tool = 'frost';
  private pipeColor = PIPES[0][1];
  private pipeSize = 8;
  private sprinkleType: SprinkleType = 'rainbow';
  private topping: ToppingId = 'strawberry';
  private tipped = new Set<Tool>();

  private cake: CakeState;
  /** "cupcake" / "cookie" / "cake". */
  private one = 'cake';
  private history: string[] = [];
  private stroke: Extract<Deco, { kind: 'pipe' | 'sprinkles' }> | null = null;
  private strokeActive = false;
  private sprinkleAcc = 0;
  private lastU = 0; private lastV = 0;
  private pressSnapshot: string | null = null;

  // layout
  private W = 0; private H = 0; private s = 1; private k = 1; private cx = 0; private baseY = 0;

  private onKey = (e: KeyboardEvent) => {
    if ((e.key === 'z' && (e.ctrlKey || e.metaKey))) { e.preventDefault(); this.undo(); }
  };

  constructor(private app: App) {
    const d = game.state.cake?.doneness;
    const bake = d === 'Burnt' ? 1.38 : d === 'A little dry' ? 1.15 : 1;
    const recipe = game.state.recipe;
    const look = recipeLook(recipe);
    const crust = isPastryPan(recipe.pan) ? pastryColor(bake)
      : look.tint ? blend(crustColor(bake), look.tint, look.strength * 0.85) : crustColor(bake);
    this.cake = {
      crust, frosting: { color: null, style: 'full' }, frostAnim: 1, decos: [],
      pan: recipe.pan ?? 'round', sponge: tinted('#F7DDA8', look), speckles: look.speckles,
    };
    this.one = bakeOne(recipe);
  }

  // ================================================================= lifecycle
  mount(host: HTMLElement) {
    sfx.music('stage');
    this.root = el('div', { class: 'decorate' });
    this.fc = createFitCanvas('game-canvas');
    this.root.append(this.fc.canvas);
    host.append(this.root);
    this.hud = new StageHud(this.root, { stage: 5, badge: 'Bonus', title: `Decorate your ${this.one}`, timer: false, onHome: () => this.goHome() });
    this.guide = new Guide(this.root);
    this.guide.root.classList.add('guide-top');
    this.buildTray();
    this.app.cursor.showForPointer = true;
    this.app.cam.setPlacement('bottom-right');
    this.layout();
    addEventListener('keydown', this.onKey);
  }

  onRevealed() {
    this.phase = 'edit';
    this.guide.say(`It’s your ${this.one} — decorate it however you like! Pick a tool from the tray. Press Finish when you’re ready for a photo.`,
      { title: 'Decorating time!', mood: 'cheer', ms: 8000 });
    this.tipped.add('frost');
  }

  unmount() {
    removeEventListener('keydown', this.onKey);
    this.guide.destroy();
    this.hud.destroy();
    this.root.remove();
  }

  private goHome() {
    if (this.app.manager.transitioning) return;
    sfx.click();
    void this.app.manager.go('landing', { kicker: 'See you soon', title: 'Back to the bakery' });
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
    this.k = Math.min(this.W * 0.21, this.H * 0.25) / CAKE.R;
    this.cx = this.W / 2;
    this.baseY = this.H * 0.55;
  }

  // ================================================================= tray UI
  private buildTray() {
    this.items = el('div', { class: 'dt-items' });
    const tabs = el('div', { class: 'dt-tabs' });
    const tabDefs: [Tool, string, string][] = [
      ['frost', 'Frost', iconFrost()], ['pipe', 'Pipe', iconPipe()], ['sprinkle', 'Sprinkles', iconSprinkle()],
      ['topping', 'Toppings', toppingSprite('strawberry')], ['eraser', 'Eraser', iconEraser()],
    ];
    for (const [tool, label, img] of tabDefs) {
      const b = el('button', { class: 'dt-tab', type: 'button' }, el('img', { src: img, alt: '' }), el('span', {}, label));
      b.addEventListener('click', () => this.setTool(tool));
      this.tabs.set(tool, b);
      tabs.append(b);
    }
    this.undoBtn = el('button', { class: 'dt-act', type: 'button' }, 'Undo');
    this.undoBtn.addEventListener('click', () => this.undo());
    const clear = el('button', { class: 'dt-act', type: 'button' }, 'Clear');
    clear.addEventListener('click', () => this.clearAll());
    const finish = el('button', { class: 'dt-finish', type: 'button' }, 'Finish!');
    finish.addEventListener('click', () => this.finish());
    this.tray = el('div', { class: 'deco-tray', 'data-ui': '' },
      el('div', { class: 'dt-main' }, tabs, this.items),
      el('div', { class: 'dt-actions' }, this.undoBtn, clear, finish));
    this.root.append(this.tray);
    this.setTool('frost', true);
  }

  private setTool(tool: Tool, silent = false) {
    this.tool = tool;
    if (!silent) sfx.click();
    for (const [k, b] of this.tabs) b.classList.toggle('on', k === tool);
    this.renderItems();
    if (!silent && !this.tipped.has(tool)) {
      this.tipped.add(tool);
      this.guide.say(tips(this.one)[tool], { tone: 'tip', mood: 'wow', ms: 4500 });
    }
  }

  private renderItems() {
    const box = this.items;
    box.replaceChildren();
    const swatch = (color: string, name: string, on: boolean, fn: () => void) => {
      const b = el('button', { class: `dt-swatch${on ? ' on' : ''}`, type: 'button', 'aria-label': name, title: name });
      b.style.setProperty('--c', color);
      b.addEventListener('click', () => { fn(); this.renderItems(); });
      return b;
    };
    const chip = (label: string, on: boolean, fn: () => void) => {
      const b = el('button', { class: `dt-chip${on ? ' on' : ''}`, type: 'button' }, label);
      b.addEventListener('click', () => { fn(); this.renderItems(); });
      return b;
    };
    const pic = (src: string, name: string, on: boolean, fn: () => void) => {
      const b = el('button', { class: `dt-pic${on ? ' on' : ''}`, type: 'button', 'aria-label': name, title: name }, el('img', { src, alt: '' }));
      b.addEventListener('click', () => { fn(); this.renderItems(); });
      return b;
    };
    const f = this.cake.frosting;
    switch (this.tool) {
      case 'frost':
        box.append(
          chip('Full coat', f.style === 'full', () => this.frost(f.color ?? FROSTINGS[0][1], 'full')),
          chip('Drip', f.style === 'drip', () => this.frost(f.color ?? FROSTINGS[0][1], 'drip')),
          el('span', { class: 'dt-sep' }),
          ...FROSTINGS.map(([n, c]) => swatch(c, n, f.color === c, () => this.frost(c, f.style))),
          chip('Plain', !f.color, () => this.frost(null, f.style)),
        );
        break;
      case 'pipe':
        box.append(
          ...PIPES.map(([n, c]) => swatch(c, n, this.pipeColor === c, () => { this.pipeColor = c; sfx.click(); })),
          el('span', { class: 'dt-sep' }),
          ...SIZES.map(([n, v]) => chip(n, this.pipeSize === v, () => { this.pipeSize = v; sfx.click(); })),
        );
        break;
      case 'sprinkle':
        box.append(...SPRINKLES.map(([type, n]) => pic(sprinkleSprite(type), n, this.sprinkleType === type, () => { this.sprinkleType = type; sfx.click(); })));
        break;
      case 'topping':
        box.append(...(Object.keys(TOPPINGS) as ToppingId[]).map((id) => pic(toppingSprite(id), TOPPINGS[id].name, this.topping === id, () => { this.topping = id; sfx.click(); })));
        break;
      case 'eraser':
        box.append(el('span', { class: 'dt-note' }, 'Drag over decorations to wipe them away.'));
        break;
    }
    this.undoBtn.disabled = this.history.length === 0;
  }

  // ================================================================= editing
  private snapshot() { return JSON.stringify({ f: this.cake.frosting, d: this.cake.decos }); }
  private push(snap: string) {
    this.history.push(snap);
    if (this.history.length > 80) this.history.shift();
    this.undoBtn.disabled = false;
  }

  private frost(color: string | null, style: 'full' | 'drip') {
    const f = this.cake.frosting;
    if (f.color === color && f.style === style) return;
    this.push(this.snapshot());
    this.cake.frosting = { color, style };
    this.cake.frostAnim = 0;
    sfx.plop();
    if (color) {
      const top = this.toScreen(0, -CAKE.H);
      this.fx.burst(top.x, top.y, { n: 14, shape: 'sparkle', speed: 260, size: 9, gravity: 220 });
    }
  }

  private undo() {
    if (this.phase !== 'edit') return;
    const s = this.history.pop();
    if (!s) return;
    const o = JSON.parse(s);
    this.cake.frosting = o.f;
    this.cake.decos = o.d;
    this.cake.frostAnim = 1;
    sfx.undo();
    this.renderItems();
  }

  private clearAll() {
    if (this.phase !== 'edit') return;
    if (!this.cake.decos.length && !this.cake.frosting.color) return;
    this.push(this.snapshot());
    this.cake.decos = [];
    this.cake.frosting = { color: null, style: this.cake.frosting.style };
    sfx.whoosh();
    this.renderItems();
  }

  private toCake(x: number, y: number) { return { u: (x - this.cx) / this.k, v: (y - this.baseY) / this.k }; }
  private toScreen(u: number, v: number) { return { x: this.cx + u * this.k, y: this.baseY + v * this.k }; }

  private handleInput(dt: number) {
    const input = this.app.input;
    if (!input.visible || input.overDom) { if (!input.down) this.endStroke(); return; }
    const { u, v } = this.toCake(input.x, input.y);
    const inCake = onCake(u, v, this.cake.pan);
    if (inCake && this.tool !== 'frost') input.hint = 'hover';

    if (input.justPressed && !input.consumed) {
      if (this.tool === 'frost' && inCake) {
        if (!this.cake.frosting.color) this.guide.say(`Pick a frosting colour in the tray below to coat your ${this.one}.`, { tone: 'tip', mood: 'wow', ms: 3500 });
      } else if (this.tool === 'topping' && inCake) {
        this.push(this.snapshot());
        this.cake.decos.push({ kind: 'topping', id: this.topping, u, v: v + 2, rot: (Math.random() - 0.5) * 0.5, scale: 0.92 + Math.random() * 0.18, born: this.t });
        sfx.plop();
        const p = this.toScreen(u, v);
        this.fx.burst(p.x, p.y, { n: 6, shape: 'sparkle', speed: 160, size: 7, gravity: 150, life: 0.5 });
      } else if (this.tool === 'pipe' || this.tool === 'sprinkle' || this.tool === 'eraser') {
        this.pressSnapshot = this.snapshot();
        this.strokeActive = true;
        this.stroke = null;
        this.lastU = u; this.lastV = v;
      }
    }

    if (this.strokeActive && input.down) {
      if (this.tool === 'pipe') {
        if (inCake) {
          if (!this.stroke || this.stroke.kind !== 'pipe') {
            this.stroke = { kind: 'pipe', color: this.pipeColor, size: this.pipeSize, pts: [u, v] };
            this.cake.decos.push(this.stroke);
          } else if (Math.hypot(u - this.lastU, v - this.lastV) > 1.2) {
            this.stroke.pts.push(u, v);
          }
          this.lastU = u; this.lastV = v;
        } else this.stroke = null; // lift the bag off the cake; re-entering starts a new line
      } else if (this.tool === 'sprinkle') {
        if (!this.stroke || this.stroke.kind !== 'sprinkles') {
          this.stroke = { kind: 'sprinkles', type: this.sprinkleType, items: [] };
          this.cake.decos.push(this.stroke);
        }
        const moved = Math.hypot(u - this.lastU, v - this.lastV);
        this.sprinkleAcc += dt * 28 + moved * 0.35;
        this.lastU = u; this.lastV = v;
        while (this.sprinkleAcc >= 1) {
          this.sprinkleAcc -= 1;
          const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * BRUSH;
          const su = u + Math.cos(a) * r, sv = v + Math.sin(a) * r * 0.8;
          if (!onCake(su, sv, this.cake.pan)) continue;
          this.stroke.items.push({ u: su, v: sv, rot: Math.random() * Math.PI, c: (Math.random() * 6) | 0, born: this.t });
          if (Math.random() < 0.15) sfx.tick(Math.random());
        }
      } else if (this.tool === 'eraser') {
        this.erase(u, v);
      }
    }
    if (this.strokeActive && !input.down) this.endStroke();
  }

  private erase(u: number, v: number) {
    const r2 = BRUSH * BRUSH;
    const near = (a: number, b: number) => (a - u) ** 2 + (b - v) ** 2 < r2;
    const out: Deco[] = [];
    for (const d of this.cake.decos) {
      if (d.kind === 'topping') { if (!near(d.u, d.v - 10)) out.push(d); }
      else if (d.kind === 'sprinkles') { d.items = d.items.filter((s) => !near(s.u, s.v)); if (d.items.length) out.push(d); }
      else {
        // split piping lines where the eraser passes
        let cur: number[] = [];
        const flush = () => { if (cur.length >= 2) out.push({ ...d, pts: cur }); cur = []; };
        for (let i = 0; i < d.pts.length; i += 2) {
          if (near(d.pts[i], d.pts[i + 1])) flush(); else cur.push(d.pts[i], d.pts[i + 1]);
        }
        flush();
      }
    }
    this.cake.decos = out;
  }

  private endStroke() {
    if (!this.strokeActive) return;
    this.strokeActive = false;
    this.stroke = null;
    if (this.pressSnapshot && this.pressSnapshot !== this.snapshot()) this.push(this.pressSnapshot);
    this.pressSnapshot = null;
    this.renderItems();
  }

  // ================================================================= photo
  private finish() {
    if (this.phase !== 'edit') return;
    this.endStroke();
    this.phase = 'photo';
    this.tray.classList.add('away');
    sfx.click2();
    const flash = el('div', { class: 'photo-flash' });
    this.root.append(flash);
    setTimeout(() => flash.remove(), 900);
    const url = this.renderPolaroid();
    if (race.active) void shrink(url).then((small) => race.sendPhoto(small));
    const tops = this.cake.decos.filter((d) => d.kind === 'topping').length;
    const sprinkles = this.cake.decos.reduce((a, d) => a + (d.kind === 'sprinkles' ? d.items.length : 0), 0);
    const pipes = this.cake.decos.filter((d) => d.kind === 'pipe').length;
    const bits: string[] = [];
    if (this.cake.frosting.color) bits.push('that frosting');
    if (tops) bits.push(`${tops} topping${tops === 1 ? '' : 's'}`);
    if (sprinkles) bits.push(`${sprinkles} sprinkles`);
    if (pipes) bits.push(`${pipes} piped line${pipes === 1 ? '' : 's'}`);
    const praise = bits.length ? `Look at ${bits.join(', ').replace(/, ([^,]*)$/, ' and $1')}! A true masterpiece.` : `Simple and classic — a perfect ${this.one}!`;
    game.completeStage('decorate', { timeSec: this.t, mistakes: 0, stars: 3 });
    setTimeout(() => {
      sfx.fanfare();
      this.fx.rain(this.W, 160);
      this.guide.say(praise, { title: 'Picture perfect!', tone: 'good', mood: 'cheer', ms: 0 });
      this.showPhoto(url);
    }, 450);
  }

  private showPhoto(url: string) {
    const save = el('button', { class: 'btn-next ready', type: 'button' }, el('span', {}, 'Save photo'), el('small', {}, 'Download PNG'));
    save.addEventListener('click', () => {
      sfx.click();
      const a = el('a', { href: url, download: `my-${game.state.recipe.id}.png` });
      document.body.append(a); a.click(); a.remove();
    });
    const keep = el('button', { class: 'btn-soft', type: 'button' }, 'Keep decorating');
    const wrap = el('div', { class: 'result-wrap photo-wrap', 'data-ui': '' },
      el('div', { class: 'photo-card' },
        el('img', { class: 'photo-img', src: url, alt: `Your decorated ${this.one}` }),
        el('div', { class: 'rc-actions' }, keep, save)));
    const again = el('button', { class: 'btn-soft', type: 'button' }, 'Bake again');
    again.addEventListener('click', () => this.bakeAgain());
    const menu = el('button', { class: 'btn-soft', type: 'button' }, 'Main menu');
    menu.addEventListener('click', () => this.goHome());
    if (race.active) {
      const back = el('button', { class: 'btn-soft', type: 'button' }, 'Back to podium');
      back.addEventListener('click', () => { sfx.click(); void this.app.manager.go('podium', { kicker: 'Bake-Off', title: 'Bake gallery' }); });
      wrap.querySelector('.photo-card .rc-actions')!.append(back);
    } else wrap.querySelector('.photo-card .rc-actions')!.append(again, menu);
    keep.addEventListener('click', () => {
      sfx.click();
      wrap.remove();
      this.tray.classList.remove('away');
      this.guide.quiet();
      this.phase = 'edit';
    });
    this.hud.root.append(wrap);
  }

  /** Draws a keepsake polaroid of the cake into an offscreen canvas. */
  private renderPolaroid(): string {
    const W = 720, H = 880, P = 40, PH = 640;
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = palette.white; ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = palette.ink; ctx.lineWidth = 8; ctx.strokeRect(4, 4, W - 8, H - 8);
    // photo area
    ctx.save();
    rr(ctx, P, P, W - P * 2, PH, 18); ctx.clip();
    const g = ctx.createLinearGradient(0, P, 0, P + PH);
    g.addColorStop(0, palette.pinkLight); g.addColorStop(0.7, palette.cream); g.addColorStop(1, palette.creamDeep);
    ctx.fillStyle = g; ctx.fillRect(P, P, W - P * 2, PH);
    for (let i = 0; i < 12; i++) sparkle(ctx, P + 40 + ((i * 197) % (W - P * 2 - 80)), P + 40 + ((i * 131) % 300), 6 + (i % 3) * 4, i % 2 ? palette.white : palette.yellow);
    const sc = 1.85;
    ctx.translate(W / 2, P + PH * 0.66);
    ctx.scale(sc, sc);
    ctx.fillStyle = 'rgba(90,58,46,0.14)';
    ctx.beginPath(); ctx.ellipse(0, 70, 120, 14, 0, 0, Math.PI * 2); ctx.fill();
    drawStand(ctx);
    drawCake(ctx, { ...this.cake, frostAnim: 1 }, this.t + 10);
    ctx.restore();
    rr(ctx, P, P, W - P * 2, PH, 18); inkStroke(ctx, 4);
    // caption
    ctx.fillStyle = palette.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.font = '700 40px Fredoka, Nunito, sans-serif';
    ctx.fillText(`My ${game.state.recipe.name}`, W / 2, P + PH + 70);
    ctx.font = '700 22px Nunito, sans-serif';
    ctx.fillStyle = palette.inkSoft;
    const date = new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
    ctx.fillText(`Baked & decorated by me · ${date}`, W / 2, P + PH + 120);
    ctx.font = '700 18px Fredoka, Nunito, sans-serif';
    ctx.fillStyle = palette.pinkDeep;
    ctx.fillText('♥ BakeItUp', W / 2, P + PH + 160);
    return c.toDataURL('image/png');
  }

  // ================================================================= frame
  update(dt: number) {
    this.t += dt;
    if (this.fc.resize()) this.layout();
    if (this.cake.frostAnim < 1) this.cake.frostAnim = Math.min(1, this.cake.frostAnim + dt / 0.6);
    if (this.phase === 'edit') this.handleInput(dt);
    this.fx.update(dt);
    this.render();
  }

  private render() {
    const ctx = this.fc.begin();
    const k = this.k;
    drawStudio(ctx, this.W, this.H, this.baseY + 66 * k, this.t, this.s);
    ctx.fillStyle = 'rgba(90,58,46,0.14)';
    ctx.beginPath(); ctx.ellipse(this.cx, this.baseY + 70 * k, 110 * k, 14 * k, 0, 0, Math.PI * 2); ctx.fill();
    ctx.save(); ctx.translate(this.cx, this.baseY); ctx.scale(k, k);
    drawStand(ctx);
    drawCake(ctx, this.cake, this.t);
    ctx.restore();

    // tool cursor previews
    const input = this.app.input;
    if (this.phase === 'edit' && input.visible && !input.overDom) {
      const { u, v } = this.toCake(input.x, input.y);
      const inCake = onCake(u, v, this.cake.pan);
      ctx.save(); ctx.translate(this.cx, this.baseY); ctx.scale(k, k);
      if (this.tool === 'topping') {
        ctx.globalAlpha = inCake ? 0.7 : 0.3;
        drawToppingAt(ctx, this.topping, u, v + 2, 0, 1, this.t);
      } else if (this.tool === 'sprinkle' || this.tool === 'eraser') {
        ctx.setLineDash([5, 5]);
        ctx.beginPath(); ctx.ellipse(u, v, BRUSH, BRUSH * 0.8, 0, 0, Math.PI * 2);
        inkStroke(ctx, 2 / k * 1.5, inCake ? palette.ink : 'rgba(90,58,46,0.35)');
      } else if (this.tool === 'pipe' && inCake) {
        ctx.beginPath(); ctx.arc(u, v, this.pipeSize / 2, 0, Math.PI * 2);
        ctx.fillStyle = this.pipeColor; ctx.globalAlpha = 0.8; ctx.fill(); inkStroke(ctx, 1.5);
      }
      ctx.restore();
    }
    this.fx.draw(ctx);
  }

  // ================================================================= debug (smoke tests)
  debug() {
    const top = this.toScreen(0, -CAKE.H), side = this.toScreen(0, -CAKE.H / 2);
    return {
      phase: this.phase, tool: this.tool, frosting: this.cake.frosting, history: this.history.length,
      counts: {
        toppings: this.cake.decos.filter((d) => d.kind === 'topping').length,
        pipes: this.cake.decos.filter((d) => d.kind === 'pipe').length,
        sprinkles: this.cake.decos.reduce((a, d) => a + (d.kind === 'sprinkles' ? d.items.length : 0), 0),
      },
      top, side, k: this.k, cx: this.cx, baseY: this.baseY,
    };
  }
}

/** Downscale the polaroid to a small JPEG so it travels quickly to friends. */
function shrink(url: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = 360; c.height = 440;
      c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', 0.8));
    };
    img.src = url;
  });
}

// ================================================================= tray icons
function toppingSprite(id: ToppingId) {
  return sprite(`top:${id}`, 56, 56, (ctx) => {
    const h = TOPPINGS[id].h;
    const sc = Math.min(1.6, 42 / h);
    ctx.translate(28, 50); ctx.scale(sc, sc);
    TOPPINGS[id].draw(ctx, 0.3);
  });
}

function sprinkleSprite(type: SprinkleType) {
  return sprite(`spr:${type}`, 56, 56, (ctx) => {
    ctx.translate(28, 28); ctx.scale(2, 2);
    for (let i = 0; i < 9; i++) {
      const a = i * 2.4, r = 3 + (i % 3) * 3.5;
      ctx.save(); ctx.translate(Math.cos(a) * r, Math.sin(a) * r); ctx.rotate(a);
      const cols = [palette.pinkDeep, palette.mintDeep, palette.yellowDeep, palette.purpleDeep, palette.greenDeep, palette.coral];
      ctx.fillStyle = cols[i % cols.length];
      ctx.beginPath();
      if (type === 'rainbow') ctx.roundRect(-3.5, -1.3, 7, 2.6, 1.3);
      else if (type === 'dots') ctx.arc(0, 0, 1.8, 0, Math.PI * 2);
      else if (type === 'pearls') { ctx.fillStyle = i % 3 ? '#FFFFFF' : palette.yellowDeep; ctx.arc(0, 0, 2.4, 0, Math.PI * 2); }
      else if (type === 'hearts') { ctx.fillStyle = i % 2 ? palette.pinkDeep : palette.coral; ctx.moveTo(0, 2.4); ctx.bezierCurveTo(-4.5, -1, -2.5, -4.5, 0, -2); ctx.bezierCurveTo(2.5, -4.5, 4.5, -1, 0, 2.4); }
      else { ctx.restore(); sparkle(ctx, Math.cos(a) * r, Math.sin(a) * r, 3.6, i % 2 ? palette.yellowDeep : palette.white); continue; }
      ctx.fill();
      if (type === 'pearls') { ctx.strokeStyle = 'rgba(90,58,46,0.5)'; ctx.lineWidth = 0.6; ctx.stroke(); }
      ctx.restore();
    }
  });
}

function iconFrost() {
  return sprite('icon:frost', 56, 56, (ctx) => {
    ctx.translate(28, 46); ctx.scale(0.22, 0.22);
    drawCake(ctx, { crust: '#F0BC5E', frosting: { color: '#F7B6C8', style: 'drip' }, frostAnim: 1, decos: [] }, 0);
  });
}
function iconPipe() {
  return sprite('icon:pipe', 56, 56, (ctx) => {
    ctx.translate(28, 28); ctx.rotate(0.7);
    ctx.beginPath(); ctx.moveTo(-12, -18); ctx.lineTo(12, -18); ctx.lineTo(3, 14); ctx.lineTo(-3, 14); ctx.closePath();
    ctx.fillStyle = palette.white; ctx.fill(); inkStroke(ctx, 2.4);
    ctx.beginPath(); ctx.moveTo(-12, -18); ctx.quadraticCurveTo(0, -26, 12, -18); ctx.fillStyle = palette.pink; ctx.fill(); inkStroke(ctx, 2.4);
    ctx.beginPath(); ctx.moveTo(-3, 14); ctx.lineTo(3, 14); ctx.lineTo(0, 21); ctx.closePath(); ctx.fillStyle = palette.purpleDeep; ctx.fill(); inkStroke(ctx, 2);
  });
}
function iconSprinkle() { return sprinkleSprite('rainbow'); }
function iconEraser() {
  return sprite('icon:eraser', 56, 56, (ctx) => {
    ctx.translate(28, 28); ctx.rotate(-0.5);
    rr(ctx, -16, -9, 32, 18, 5); ctx.fillStyle = palette.pink; ctx.fill(); inkStroke(ctx, 2.4);
    rr(ctx, 4, -9, 12, 18, 4); ctx.fillStyle = palette.mint; ctx.fill(); inkStroke(ctx, 2.4);
  });
}
