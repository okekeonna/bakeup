/**
 * Server side of the multiplayer relay (never imported by browser code).
 * Runs in api/room.ts on Vercel and in the Vite dev server locally.
 *
 * Each room is one capped Redis stream that everybody reads with their own
 * cursor, so a lost response never loses a message. Keys expire on their own.
 * Tokens are HMACs, so checking who is calling costs no Redis commands.
 */
import { Redis } from '@upstash/redis';

export interface RelayEnv { KV_REST_API_URL?: string; KV_REST_API_TOKEN?: string }
export interface RelayReply { status: number; json: Record<string, unknown> }
interface Item { to: string; f: unknown }

const TTL = 3600; // seconds a room survives without its host
const MAX_ENTRIES = 300;
const PAGE = 40;
/** Largest request we accept; the client splits its batches well below this. */
const MAX_CHARS = 400_000;

const codeKey = (code: string) => `bk:c:${code}`;
const roomKey = (rid: string) => `bk:r:${rid}`;
const reply = (status: number, json: Record<string, unknown>): RelayReply => ({ status, json });

async function sign(secret: string, text: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`relay|${text}`)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

function sameText(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function handleRelay(env: RelayEnv, raw: unknown): Promise<RelayReply> {
  const { KV_REST_API_URL: url, KV_REST_API_TOKEN: secret } = env;
  if (!url || !secret) return reply(503, { error: 'unconfigured' });
  if (!raw || typeof raw !== 'object') return reply(400, { error: 'bad-request' });
  const b = raw as Record<string, unknown>;
  const code = String(b.code ?? '');
  if (!/^[A-Z]{4}$/.test(code)) return reply(400, { error: 'bad-request' });
  if (JSON.stringify(b).length > MAX_CHARS) return reply(413, { error: 'too-big' });

  // Raw replies: we store JSON text ourselves and parse it below.
  const redis = new Redis({ url, token: secret, automaticDeserialization: false, enableTelemetry: false });
  const empty = { d: '{"from":"","items":[]}' };
  try {
    if (b.op === 'create') {
      const rid = crypto.randomUUID();
      if (!await redis.set(codeKey(code), rid, { nx: true, ex: TTL })) return reply(409, { error: 'taken' });
      const p = redis.pipeline();
      p.xadd(roomKey(rid), '*', empty);
      p.expire(roomKey(rid), TTL);
      const [cursor] = await p.exec() as [string, number];
      return reply(200, { rid, id: 'host', token: await sign(secret, `${code}|${rid}|host`), cursor });
    }

    if (b.op === 'join') {
      const rid = await redis.get<string>(codeKey(code));
      if (!rid) return reply(404, { error: 'not-found' });
      const id = `g${crypto.randomUUID()}`;
      const cursor = await redis.xadd(roomKey(rid), '*', empty, { nomkStream: true });
      if (!cursor) return reply(404, { error: 'not-found' });
      return reply(200, { rid, id, token: await sign(secret, `${code}|${rid}|${id}`), cursor });
    }

    // Everything else needs a signed identity.
    const rid = String(b.rid ?? ''), id = String(b.id ?? '');
    if (!sameText(String(b.token ?? ''), await sign(secret, `${code}|${rid}|${id}`))) return reply(403, { error: 'forbidden' });
    const isHost = id === 'host';
    const items = (Array.isArray(b.items) ? b.items as Item[] : [])
      .filter((i) => i && typeof i.to === 'string' && (isHost || i.to === 'host'));
    const entry = { d: JSON.stringify({ from: id, items }) };
    const opts = { nomkStream: true, trim: { type: 'MAXLEN' as const, comparison: '=' as const, threshold: MAX_ENTRIES } };

    if (b.op === 'close') {
      const p = redis.pipeline();
      if (items.length) p.xadd(roomKey(rid), '*', entry, opts);
      // Leave the goodbye readable for a moment, then everything is gone.
      if (isHost) { p.del(codeKey(code)); p.expire(roomKey(rid), 120); }
      if (items.length || isHost) await p.exec();
      return reply(200, {});
    }

    if (b.op === 'sync') {
      const cursor = String(b.cursor ?? '');
      if (!/^\d+-\d+$/.test(cursor)) return reply(400, { error: 'bad-request' });
      const p = redis.pipeline();
      p.xrange(roomKey(rid), `(${cursor}`, '+', PAGE);
      if (items.length) p.xadd(roomKey(rid), '*', entry, opts);
      if (isHost && b.keep) { p.expire(roomKey(rid), TTL); p.expire(codeKey(code), TTL); }
      const res = await p.exec() as unknown[];
      if (items.length && !res[1]) return reply(410, { error: 'gone' });
      const rows = (res[0] ?? []) as [string, string[]][];
      const got: { from: string; f: unknown }[] = [];
      for (const [, fields] of rows) {
        const e = JSON.parse(fields[1]) as { from: string; items: Item[] };
        for (const i of e.items) if (i.to === id) got.push({ from: e.from, f: i.f });
      }
      return reply(200, { items: got, cursor: rows.length ? rows[rows.length - 1][0] : cursor, more: rows.length === PAGE });
    }
    return reply(400, { error: 'bad-request' });
  } catch (e) {
    const text = e instanceof Error ? e.message : '';
    console.error('relay:', text.slice(0, 200));
    return reply(503, { error: /max (requests|daily|monthly)|limit (exceeded|reached)|quota/i.test(text) ? 'limit' : 'unavailable' });
  }
}
