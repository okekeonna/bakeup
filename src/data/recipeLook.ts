/**
 * How a recipe looks: batter / sponge / crust colours shifted by its extra
 * ingredients (cocoa makes it brown, matcha green…), and which extras stay
 * visible as speckles (chocolate chips, blueberries). Shared by mixing, the
 * oven and decorating so every stage shows the same bake.
 */
import { INGREDIENTS } from './ingredients';
import type { Recipe, PanType } from './recipes';

/** How strongly each kind of extra colours the batter, per gram relative to the flour. */
const KIND_WEIGHT = { powder: 1.6, liquid: 0.45, chunks: 0.12 } as const;

const parse = (c: string) => {
  const m = /^#([0-9a-f]{6})$/i.exec(c.trim());
  if (m) { const n = parseInt(m[1], 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  const r = /rgb\((\d+),\s*(\d+),\s*(\d+)\)/.exec(c);
  return r ? [+r[1], +r[2], +r[3]] : [217, 179, 140];
};
const hex = (rgb: number[]) => `#${rgb.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')}`;

/** Blend two colours (any #rrggbb / rgb()) → #rrggbb. */
export function blend(a: string, b: string, t: number) {
  const pa = parse(a), pb = parse(b);
  return hex(pa.map((v, i) => v + (pb[i] - v) * t));
}

export interface RecipeLook {
  /** Colour the extras push the batter towards, or null for a plain bake. */
  tint: string | null;
  /** 0..0.75 — how far towards `tint` to shift batter/sponge colours. */
  strength: number;
  /** Colours of extras that stay visible as speckles (chips, berries, nuts). */
  speckles: string[];
}

const cache = new WeakMap<Recipe, RecipeLook>();

export function recipeLook(recipe: Recipe): RecipeLook {
  const hit = cache.get(recipe);
  if (hit) return hit;
  const flour = recipe.prepSteps.find((s) => s.id === 'flour')?.amount ?? 175;
  let wSum = 0;
  let rgb = [0, 0, 0];
  const speckles: string[] = [];
  for (const st of recipe.prepSteps) {
    const c = INGREDIENTS[st.id]?.custom;
    if (!c) continue;
    if (c.kind === 'chunks') speckles.push(c.color);
    const w = (st.amount / flour) * KIND_WEIGHT[c.kind];
    const p = parse(c.color);
    rgb = rgb.map((v, i) => v + p[i] * w);
    wSum += w;
  }
  let look: RecipeLook = wSum > 0
    ? { tint: hex(rgb.map((v) => v / wSum)), strength: Math.min(0.75, wSum), speckles }
    : { tint: null, strength: 0, speckles };
  // An explicit crumb colour (red velvet, matcha…) wins over the ingredient blend.
  if (recipe.spongeColor && /^#[0-9a-f]{6}$/i.test(recipe.spongeColor)) look = { tint: recipe.spongeColor, strength: 0.7, speckles };
  cache.set(recipe, look);
  return look;
}

/** Shift a base batter/sponge/crust colour by the recipe's extras. */
export function tinted(base: string, look: RecipeLook, scale = 1) {
  return look.tint ? blend(base, look.tint, look.strength * scale) : base;
}

const NOUNS: Record<PanType, [one: string, many: string, pan: string]> = {
  round: ['cake', 'cake', 'cake tin'],
  loaf: ['loaf', 'loaf', 'loaf tin'],
  muffin: ['cupcake', 'cupcakes', 'muffin tray'],
  sheet: ['cookie', 'cookies', 'baking sheet'],
  croissant: ['croissant', 'croissants', 'baking tray'],
  painAuChocolat: ['pain au chocolat', 'pains au chocolat', 'baking tray'],
  danish: ['danish', 'danishes', 'baking tray'],
};
const nouns = (pan: PanType | undefined) => NOUNS[pan ?? 'round'] ?? NOUNS.round;

/** Brownies and muffins share a tin with cakes and cupcakes, so check the name too. */
function bakeNames(recipe: Recipe): readonly [one: string, many: string, pan: string] {
  const base = nouns(recipe.pan);
  if (base === NOUNS.round && /\bbrownies?\b(?!.*\bcake)/i.test(recipe.name)) return ['brownie', 'brownies', base[2]];
  if (base === NOUNS.muffin && /\bmuffins?\b/i.test(recipe.name)) return ['muffin', 'muffins', base[2]];
  return base;
}

/** "cupcakes" / "cookies" / "croissants" / "cake", for friendly text. */
export const bakeNoun = (recipe: Recipe) => bakeNames(recipe)[1];
/** One of them: "cupcake" / "cookie" / "croissant" / "cake". */
export const bakeOne = (recipe: Recipe) => bakeNames(recipe)[0];
/** The pan's name: "muffin tray" / "baking sheet" / "loaf tin" / "cake tin"… */
export const panName = (pan: PanType | undefined) => nouns(pan)[2];
