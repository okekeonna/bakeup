/**
 * Vercel function: POST /api/room. The multiplayer relay, for networks that
 * block direct (WebRTC) connections. Needs the Upstash KV_REST_API_* variables.
 */
// Explicit .js: Vercel runs functions as native ESM, which needs file extensions.
import { handleRelay, type RelayEnv } from '../src/net/relayCore.js';

declare const process: { env: RelayEnv };

interface Req { method?: string; body?: unknown }
interface Res {
  status(code: number): Res;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
}

export default async function handler(req: Req, res: Res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return; }
  const r = await handleRelay(process.env, typeof req.body === 'string' ? safeJson(req.body) : req.body);
  res.status(r.status).json(r.json);
}

function safeJson(s: string): unknown {
  try { return JSON.parse(s); } catch { return null; }
}
