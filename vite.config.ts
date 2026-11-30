import { defineConfig, loadEnv } from 'vite';

/** Serves /api/room in `npm run dev`, with the same code Vercel runs. */
export default defineConfig(({ mode }) => ({
  plugins: [{
    name: 'bakeitup-relay-dev',
    configureServer(server) {
      const env = loadEnv(mode, server.config.root, 'KV_');
      server.middlewares.use('/api/room', async (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        if (req.method !== 'POST') { res.statusCode = 405; res.end('{"error":"POST only"}'); return; }
        try {
          let text = '';
          req.setEncoding('utf8');
          for await (const chunk of req) text += chunk;
          let body: unknown = null;
          try { body = JSON.parse(text); } catch { /* handled as a bad request */ }
          const { handleRelay } = await server.ssrLoadModule('/src/net/relayCore.ts');
          const r = await handleRelay(env, body);
          res.statusCode = r.status;
          res.end(JSON.stringify(r.json));
        } catch (e) {
          console.error(e);
          res.statusCode = 500;
          res.end('{"error":"unavailable"}');
        }
      });
    },
  }],
}));
