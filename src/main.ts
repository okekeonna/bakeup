import './ui/styles.css';
import { applyPaletteToCSS } from './core/palette';
import { SceneManager } from './core/SceneManager';
import { input } from './core/input/InputController';
import { CursorOverlay } from './core/input/CursorOverlay';
import { WebcamPreview } from './core/input/WebcamPreview';
import { game } from './core/GameState';
import { sfx } from './core/audio';
import { el } from './ui/dom';
import type { App } from './app';
import { LandingScene } from './scenes/LandingScene';
import { GroceryAisleScene } from './scenes/grocery/GroceryAisleScene';
import { PrepScene } from './scenes/prep/PrepScene';
import { MixingScene } from './scenes/mixing/MixingScene';
import { OvenScene } from './scenes/oven/OvenScene';
import { DecorateScene } from './scenes/decorate/DecorateScene';
import { LobbyScene } from './scenes/LobbyScene';
import { PodiumScene } from './scenes/PodiumScene';
import { LaminateScene } from './scenes/laminate/LaminateScene';
import { RECIPES, registerRecipeIngredients, type Recipe } from './data/recipes';
import { race } from './net/RaceSession';
import { RivalPanel, runCountdown } from './ui/RaceUi';
import { ingredientSprite } from './art/sprites';

async function boot() {
  applyPaletteToCSS();
  // Canvas text needs the web fonts ready before we bake sprites.
  await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 1500))]);

  const root = document.getElementById('app')!;
  const app = {} as App;
  app.input = input;
  app.manager = new SceneManager(root, {
    landing: () => new LandingScene(app),
    grocery: () => new GroceryAisleScene(app),
    prep: () => new PrepScene(app),
    mixing: () => new MixingScene(app),
    oven: () => new OvenScene(app),
    decorate: () => new DecorateScene(app),
    lobby: () => new LobbyScene(app),
    podium: () => new PodiumScene(app),
    laminate: () => new LaminateScene(app),
  });
  app.manager.onChange = (key) => race.onScene(key);
  app.cam = new WebcamPreview(input, root);
  app.cursor = new CursorOverlay(input, root);
  const rivals = new RivalPanel(root, input);

  // Multiplayer: everyone runs the same countdown, then starts the race together.
  race.on('start', async () => {
    await runCountdown(root);
    if (race.phase !== 'countdown') return; // the room closed or went back to the lobby
    game.resetRun();
    game.setRecipe(race.recipe); // everyone bakes the host's pick
    race.beginRacing();
    void app.manager.go('grocery', {
      kicker: 'Bake-Off · Stage 1 of 4', title: 'Grocery Aisle Run', subtitle: 'Race your friends to the oven!',
      icons: game.state.recipe.shoppingList.map((id) => ingredientSprite(id)),
    });
  });
  race.on('rematch', () => {
    game.resetRun();
    void app.manager.go('lobby', { kicker: 'Rematch!', title: 'Back to the lobby' });
  });

  // Closing the tab counts as leaving, so nobody waits for a player who's gone.
  addEventListener('pagehide', (e) => { if (!e.persisted && race.active) race.leave(); });

  // Sound toggle (global)
  const sound = el('button', { class: 'icon-btn sound-btn', type: 'button', 'aria-label': 'Toggle sound' });
  const paintSound = () => {
    sound.innerHTML = game.state.muted
      ? '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M17 9l5 6M22 9l-5 6" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>'
      : '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M16.5 8.5a5 5 0 010 7M19 6a8.5 8.5 0 010 12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';
  };
  sound.addEventListener('click', () => {
    sfx.unlock();
    game.set({ muted: !game.state.muted });
    sfx.setMuted(game.state.muted);
    paintSound();
    sfx.click();
  });
  sfx.setMuted(game.state.muted);
  paintSound();
  root.append(sound);
  addEventListener('pointerdown', () => sfx.unlock(), { once: true });
  addEventListener('keydown', () => sfx.unlock(), { once: true });
  // Keep the loop going when the player tabs away and back.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) sfx.wake(); });
  // Soft tick when the mouse moves onto any button.
  document.addEventListener('pointerover', (e) => {
    if ((e as PointerEvent).pointerType !== 'mouse') return;
    const btn = (e.target as Element).closest?.('button');
    if (btn && !btn.contains(e.relatedTarget as Node)) sfx.hover();
  });

  // Dev shortcuts: ?scene=grocery jumps straight into the stage.
  const params = new URLSearchParams(location.search);
  const wanted = params.get('scene') ?? '';
  // Dev/testing: ?recipe=croissants (or lemonLoaf, chocChipCookies) bakes a built-in recipe without Gemini.
  const preset = params.get('recipe') as keyof typeof RECIPES | null;
  if (preset && RECIPES[preset]) { const r = RECIPES[preset] as Recipe; registerRecipeIngredients(r); game.setRecipe(r); }
  const room = params.get('room');
  if (room) race.pendingJoin = room;
  const startScene = room ? 'lobby' : ['grocery', 'prep', 'mixing', 'laminate', 'oven', 'decorate', 'lobby'].includes(wanted) ? wanted : 'landing';
  await app.manager.go(startScene);

  let last = performance.now();
  const frame = (now: number) => {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    input.update(dt, now);
    app.manager.update(dt, now);
    input.postUpdate(dt);
    app.cam.render();
    rivals.render();
    app.cursor.render(dt);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__bake = { app, game, input, race };
}

void boot();
