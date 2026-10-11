import { Pool } from 'pg';
import { loadConfig } from '../../../packages/contracts/src/config.js';
import { schemaReady } from '../../../packages/db/src/migrate.js';
const config = loadConfig(); const pool = new Pool({ connectionString: config.jobUrl });
if (!(await schemaReady(pool))) throw new Error('Worker schema is not ready');
const timer = setInterval(() => {}, 15_000);
for (const signal of ['SIGINT','SIGTERM'] as const) process.on(signal, () => { clearInterval(timer); pool.end().then(() => process.exit(0)); });
