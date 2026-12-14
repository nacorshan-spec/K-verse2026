import { app } from './app.js';
import { config } from './config.js';
import { closeDb, driver, initDb, migrate } from './db.js';
import { ensureJobRows, startScheduler } from './jobs.js';
import { ensureAdmin, seedIfEmpty } from './seed.js';

async function main(): Promise<void> {
  await initDb();
  const applied = await migrate();
  if (applied.length > 0) console.log(`[k-verse] applied migrations: ${applied.length}`);
  const seeded = await seedIfEmpty();
  await ensureAdmin();
  await ensureJobRows();
  console.log(`[k-verse] database: ${driver()}${seeded ? ' (seeded)' : ''}`);

  const server = app.listen(config.port, '0.0.0.0', () => {
    console.log(`[k-verse] listening on http://0.0.0.0:${config.port}`);
  });
  startScheduler();

  const shutdown = async (signal: string) => {
    console.log(`[k-verse] ${signal} received, shutting down`);
    server.close();
    try {
      await closeDb();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[k-verse] fatal startup error', err);
  process.exit(1);
});
