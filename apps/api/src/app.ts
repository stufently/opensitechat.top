import Fastify from 'fastify';
import { Pool } from 'pg';
import type { AppConfig } from '../../../packages/contracts/src/config.js';
import { schemaReady } from '../../../packages/db/src/migrate.js';
export async function buildApp(config: AppConfig) {
  const app = Fastify({ logger: config.log ? { level: 'info', redact: ['req.headers.authorization','req.headers.cookie','res.headers["set-cookie"]','body'] } : false, bodyLimit: 65536, trustProxy: false });
  const pool = new Pool({ connectionString: config.tenantUrl, max: 10 });
  app.get('/health/live', async () => ({ ok: true }));
  app.get('/health/ready', async (_req, reply) => { if (!(await schemaReady(pool))) return reply.code(503).send({ ok: false }); return { ok: true }; });
  app.addHook('onClose', async () => { await pool.end(); });
  return app;
}
