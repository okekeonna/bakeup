/** Every game message is a small JSON-able object tagged with `t`. */
export interface Msg { t: string; [k: string]: unknown }

/** What actually travels over a link (direct or relay). */
export type Frame =
  /** Guest introduces itself, or comes back after a dropout. `a` counts attempts. */
  | { k: 'hi'; id: string; key: string; a: number; ack: number; fresh: boolean }
  /** Host accepts the link. */
  | { k: 'ok'; a: number; ack: number }
  /** The room (or this player's place in it) no longer exists. */
  | { k: 'gone'; why: string }
  /** Numbered message: kept and resent until acknowledged. */
  | { k: 'm'; n: number; ack: number; m: Msg }
  /** Live update: only the newest matters, so it's never resent. */
  | { k: 'v'; ack: number; m: Msg }
  /** Keep-alive / acknowledgement. */
  | { k: 'p'; ack: number };

export class TransportError extends Error {
  constructor(public code: 'taken' | 'not-found' | 'network' | 'timeout' | 'limit' | 'gone' | 'unconfigured', message: string) { super(message); }
}
