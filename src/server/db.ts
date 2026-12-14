import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { config } from './config.js';

export type Row = Record<string, any>;
export type QueryFn = <T = Row>(sql: string, params?: unknown[]) => Promise<T[]>;

let pool: pg.Pool | null = null;
let embedded: PGlite | null = null;

export const driver = (): string => (pool ? 'postgres' : 'embedded-postgres');

export async function initDb(): Promise<void> {
  if (config.databaseUrl) {
    const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(config.databaseUrl);
    pool = new pg.Pool({
      connectionString: config.databaseUrl,
      max: 6,
      ssl: isLocal ? undefined : { rejectUnauthorized: false },
    });
    await pool.query('select 1');
    return;
  }
  fs.mkdirSync(config.pgliteDir, { recursive: true });
  embedded = new PGlite(config.pgliteDir);
  await embedded.waitReady;
  await embedded.exec('select 1');
}

export async function closeDb(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
  if (embedded) {
    await embedded.close();
    embedded = null;
  }
}

export async function query<T = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
  if (pool) {
    const result = await pool.query(sql, params as any[]);
    return result.rows as T[];
  }
  if (!embedded) throw new Error('Database is not initialised');
  const result = await embedded.query<T>(sql, params as any[]);
  return result.rows;
}

export async function one<T = Row>(sql: string, params: unknown[] = []): Promise<T | null> {
  const rows = await query<T>(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

export async function exec(sql: string): Promise<void> {
  if (pool) {
    await pool.query(sql);
    return;
  }
  if (!embedded) throw new Error('Database is not initialised');
  await embedded.exec(sql);
}

export async function tx<T>(fn: (q: QueryFn) => Promise<T>): Promise<T> {
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('begin');
      const result = await fn(async (sql, params = []) => (await client.query(sql, params as any[])).rows);
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  if (!embedded) throw new Error('Database is not initialised');
  return embedded.transaction(async (t) => {
    const runner: QueryFn = async (sql, params = []) => (await t.query(sql, params as any[])).rows as any;
    return fn(runner);
  });
}

/** Inserts a row built from explicitly validated columns. */
export async function insertRow(
  table: string,
  data: Row,
  options: { id?: string; returning?: string; q?: QueryFn } = {},
): Promise<Row> {
  const runner: QueryFn | null = options.q ?? null;
  const cols = Object.keys(data);
  const params = cols.map((c) => data[c] ?? null);
  const placeholders = cols.map((_, i) => `$${i + 1}`);
  const sql = `insert into ${table} (${cols.join(', ')}) values (${placeholders.join(', ')}) returning ${options.returning ?? '*'}`;
  if (runner) {
    const rows = await runner(sql, params);
    return rows[0] as Row;
  }
  const rows = await query(sql, params);
  return rows[0];
}

/** Updates whitelisted columns of a row by id (or by a custom where clause). */
export async function updateRow(
  table: string,
  id: string,
  data: Row,
  options: { q?: QueryFn; touch?: boolean } = {},
): Promise<Row | null> {
  const cols = Object.keys(data);
  if (cols.length === 0) return null;
  const params: unknown[] = cols.map((c) => data[c] ?? null);
  const sets = cols.map((c, i) => `${c} = $${i + 1}`);
  params.push(id);
  const sql = `update ${table} set ${sets.join(', ')}${options.touch ? ', updated_at = now()' : ''} where id = $${params.length} returning *`;
  if (options.q) {
    const rows = await options.q(sql, params);
    return (rows[0] as Row) ?? null;
  }
  const rows = await query(sql, params);
  return rows[0] ?? null;
}

export async function countRows(sql: string, params: unknown[] = []): Promise<number> {
  const row = await one<{ n: number }>(sql, params);
  return Number(row?.n ?? 0);
}

// ------------------------------------------------------------------ migrations
function migrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'migrations'),
    path.join(here, '..', 'migrations'),
    path.join(process.cwd(), 'dist', 'migrations'),
    path.join(process.cwd(), 'supabase', 'migrations'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
  }
  throw new Error('Migration directory not found');
}

export async function migrate(): Promise<string[]> {
  const dir = migrationsDir();
  await exec(`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
  const applied = new Set((await query<{ name: string }>('select name from schema_migrations')).map((r) => r.name));
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const ran: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    if (pool) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query(sql);
        await client.query('insert into schema_migrations (name) values ($1)', [file]);
        await client.query('commit');
      } catch (error) {
        await client.query('rollback').catch(() => undefined);
        client.release();
        throw error;
      }
      client.release();
    } else if (embedded) {
      await embedded.transaction(async (t) => {
        await t.exec(sql);
        await t.query('insert into schema_migrations (name) values ($1)', [file]);
      });
    }
    ran.push(file);
  }
  return ran;
}
