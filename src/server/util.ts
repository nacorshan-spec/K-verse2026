import crypto from 'node:crypto';
import type { Request } from 'express';
import { query } from './db.js';

export class HttpError extends Error {
  status: number;
  details?: Record<string, string>;
  constructor(status: number, message: string, details?: Record<string, string>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export const fail: (status: number, message: string, details?: Record<string, string>) => never = (
  status: number,
  message: string,
  details?: Record<string, string>,
) => {
  throw new HttpError(status, message, details);
};

export const uuid = (): string => crypto.randomUUID();
export const now = (): Date => new Date();
export const sha256 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex');
export const randomToken = (bytes = 32): string => crypto.randomBytes(bytes).toString('base64url');

export function slugify(input: string): string {
  const s = input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'item';
}

/** Finds a free slug for a table/column, optionally scoped to a company or parent row. */
export async function uniqueSlug(
  table: string,
  column: string,
  base: string,
  scope?: { column: string; value: string },
): Promise<string> {
  const root = slugify(base);
  for (let i = 0; i < 200; i += 1) {
    const candidate = i === 0 ? root : `${root}-${i + 1}`;
    const params: unknown[] = [candidate];
    let sql = `select 1 from ${table} where ${column} = $1`;
    if (scope) {
      params.push(scope.value);
      sql += ` and ${scope.column} = $2`;
    }
    sql += ' limit 1';
    const rows = await query(sql, params);
    if (rows.length === 0) return candidate;
  }
  return `${root}-${crypto.randomBytes(3).toString('hex')}`;
}

// ------------------------------------------------------------------ validation
export type FieldType = 'string' | 'text' | 'slug' | 'email' | 'url' | 'int' | 'bool' | 'date' | 'ts' | 'json' | 'enum' | 'uuid';
export interface FieldRule {
  type: FieldType;
  required?: boolean;
  max?: number;
  min?: number;
  values?: readonly string[];
  nullable?: boolean;
}
export type FieldSpec = Record<string, FieldRule>;

const label = (col: string) => col.replace(/_/g, ' ');

export function isEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(value) && value.length <= 254;
}

function coerce(col: string, raw: unknown, rule: FieldRule): unknown {
  const name = label(col);
  if (raw === null || raw === undefined || raw === '') {
    if (rule.nullable || rule.type === 'json' && raw === null) return null;
    if (raw === null || raw === undefined) {
      if (rule.required) fail(400, `${name} is required`, { [col]: 'required' });
      return null;
    }
  }
  switch (rule.type) {
    case 'string':
    case 'text': {
      if (typeof raw !== 'string') fail(400, `${name} must be text`, { [col]: 'invalid' });
      const value = (raw as string).trim();
      const max = rule.max ?? (rule.type === 'text' ? 20000 : 300);
      if (value.length > max) fail(400, `${name} must be at most ${max} characters`, { [col]: 'too_long' });
      if (rule.required && value.length === 0) fail(400, `${name} is required`, { [col]: 'required' });
      if (value.length === 0 && rule.nullable) return null;
      return value;
    }
    case 'slug': {
      if (typeof raw !== 'string') fail(400, `${name} must be text`, { [col]: 'invalid' });
      return slugify(raw as string);
    }
    case 'email': {
      if (typeof raw !== 'string' || !isEmail(raw.trim())) fail(400, `${name} must be a valid email`, { [col]: 'invalid' });
      return (raw as string).trim().toLowerCase();
    }
    case 'url': {
      if (typeof raw !== 'string') fail(400, `${name} must be a URL`, { [col]: 'invalid' });
      const value = (raw as string).trim();
      if (value.length > 500) fail(400, `${name} is too long`, { [col]: 'too_long' });
      if (value === '') return null;
      if (!/^https?:\/\/[^\s]+$/i.test(value)) fail(400, `${name} must start with http:// or https://`, { [col]: 'invalid' });
      return value;
    }
    case 'int': {
      const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
      if (!Number.isInteger(n)) fail(400, `${name} must be a whole number`, { [col]: 'invalid' });
      if (rule.min !== undefined && n < rule.min) fail(400, `${name} must be at least ${rule.min}`, { [col]: 'too_small' });
      if (rule.max !== undefined && n > rule.max) fail(400, `${name} must be at most ${rule.max}`, { [col]: 'too_large' });
      return n;
    }
    case 'bool': {
      if (typeof raw === 'boolean') return raw;
      if (raw === 'true' || raw === 1 || raw === '1') return true;
      if (raw === 'false' || raw === 0 || raw === '0') return false;
      fail(400, `${name} must be true or false`, { [col]: 'invalid' });
      return null;
    }
    case 'date': {
      if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) fail(400, `${name} must be a date (YYYY-MM-DD)`, { [col]: 'invalid' });
      const value = (raw as string).trim();
      const parsed = new Date(`${value}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime())) fail(400, `${name} is not a valid date`, { [col]: 'invalid' });
      return value;
    }
    case 'ts': {
      const value = raw instanceof Date ? raw : new Date(String(raw));
      if (Number.isNaN(value.getTime())) fail(400, `${name} must be a valid date and time`, { [col]: 'invalid' });
      return value.toISOString();
    }
    case 'json': {
      if (typeof raw === 'string') {
        try {
          return JSON.stringify(JSON.parse(raw));
        } catch {
          fail(400, `${name} must be valid JSON`, { [col]: 'invalid' });
        }
      }
      if (typeof raw !== 'object') fail(400, `${name} must be an object`, { [col]: 'invalid' });
      return JSON.stringify(raw);
    }
    case 'enum': {
      if (typeof raw !== 'string' || !(rule.values ?? []).includes(raw)) {
        fail(400, `${name} must be one of: ${(rule.values ?? []).join(', ')}`, { [col]: 'invalid' });
      }
      return raw;
    }
    case 'uuid': {
      if (typeof raw !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
        fail(400, `${name} is invalid`, { [col]: 'invalid' });
      }
      return raw;
    }
    default:
      return raw;
  }
}

export function collectFields(
  body: unknown,
  spec: FieldSpec,
  mode: 'create' | 'update' = 'create',
): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Invalid request body');
  const source = body as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [col, rule] of Object.entries(spec)) {
    const provided = Object.prototype.hasOwnProperty.call(source, col) && source[col] !== undefined;
    if (!provided) {
      if (rule.required && mode === 'create') fail(400, `${label(col)} is required`, { [col]: 'required' });
      continue;
    }
    const raw = source[col];
    if ((raw === null || raw === '') && mode === 'update' && rule.required) fail(400, `${label(col)} cannot be empty`, { [col]: 'required' });
    out[col] = coerce(col, raw, rule);
  }
  if (mode === 'update' && Object.keys(out).length === 0) fail(400, 'No fields to update');
  return out;
}

export function getParam(req: Request, name: string): string {
  const value = req.params[name];
  return typeof value === 'string' ? value : '';
}

export function pageParams(req: Request, defaultLimit = 12, maxLimit = 60): { limit: number; offset: number; page: number } {
  const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, Number.parseInt(String(req.query.limit ?? String(defaultLimit)), 10) || defaultLimit));
  return { limit, offset: (page - 1) * limit, page };
}

export const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (m) => `\\${m}`);

export function queryString(req: Request, name: string, max = 200): string {
  const raw = req.query[name];
  const value = Array.isArray(raw) ? String(raw[0] ?? '') : String(raw ?? '');
  return value.trim().slice(0, max);
}

export function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie ?? '';
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      out[key] = part.slice(idx + 1).trim();
    }
  }
  return out;
}

export function clientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) return forwarded.split(',')[0].trim().slice(0, 64);
  return (req.ip ?? 'unknown').slice(0, 64);
}

export function isHttps(req: Request): boolean {
  const proto = req.headers['x-forwarded-proto'];
  return req.secure || (typeof proto === 'string' && proto.split(',')[0].trim() === 'https');
}

// ------------------------------------------------------------------ rate limiting (in-memory sliding window)
type Bucket = { hits: number[]; };
const buckets = new Map<string, Bucket>();

export function rateLimit(key: string, limit: number, windowMs: number): void {
  const nowMs = Date.now();
  const bucket = buckets.get(key) ?? { hits: [] };
  bucket.hits = bucket.hits.filter((t) => nowMs - t < windowMs);
  if (bucket.hits.length >= limit) {
    buckets.set(key, bucket);
    fail(429, 'Too many requests. Please wait a moment and try again.');
  }
  bucket.hits.push(nowMs);
  buckets.set(key, bucket);
  if (buckets.size > 5000) {
    for (const [k, b] of buckets) {
      if (b.hits.length === 0 || nowMs - b.hits[b.hits.length - 1] > windowMs) buckets.delete(k);
    }
  }
}

export function safeJson<T = unknown>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value as T;
  try {
    return JSON.parse(String(value)) as T;
  } catch {
    return fallback;
  }
}
