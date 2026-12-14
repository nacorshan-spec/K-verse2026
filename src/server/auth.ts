import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { insertRow, one, query } from './db.js';
import { COMPANY_PERMISSIONS, config, type CompanyPermission } from './config.js';
import { clientIp, fail, isHttps, now, parseCookies, randomToken, sha256, uuid } from './util.js';

export const SESSION_COOKIE = 'kv_sid';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface CompanyAccess {
  companyId: string;
  slug: string;
  name: string;
  memberRole: 'owner' | 'admin' | 'staff';
  permissions: Set<string>;
}

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  handle: string | null;
  avatarMediaId: string | null;
  roles: string[];
  isAdmin: boolean;
  isSuperAdmin: boolean;
  emailVerified: boolean;
  companies: CompanyAccess[];
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser | null;
    }
  }
}

// ------------------------------------------------------------------ passwords
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${key.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string | null | undefined): boolean {
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltHex, hashHex] = parts;
  try {
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function validatePassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < 8) {
    fail(400, 'Password must be at least 8 characters long', { password: 'too_short' });
  }
  if ((password as string).length > 200) fail(400, 'Password is too long', { password: 'too_long' });
  if (!/[A-Za-z]/.test(password as string) || !/[0-9]/.test(password as string)) {
    fail(400, 'Password must include at least one letter and one number', { password: 'weak' });
  }
  return password as string;
}

// ------------------------------------------------------------------ sessions
export function sessionCookie(req: Request, token: string, maxAgeMs: number): string {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
  ];
  if (isHttps(req) || config.appUrl.startsWith('https://')) parts.push('Secure');
  return parts.join('; ');
}

export function clearSessionCookie(req: Request): string {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttps(req) || config.appUrl.startsWith('https://')) parts.push('Secure');
  return parts.join('; ');
}

export async function createSession(userId: string, req: Request, res: Response): Promise<string> {
  const token = randomToken(32);
  await insertRow('user_sessions', {
    id: uuid(),
    user_id: userId,
    token_hash: sha256(token),
    user_agent: String(req.headers['user-agent'] ?? '').slice(0, 300),
    ip: clientIp(req),
    expires_at: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
  });
  res.append('Set-Cookie', sessionCookie(req, token, SESSION_TTL_MS));
  return token;
}

export async function revokeSession(req: Request): Promise<void> {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE];
  if (!token) return;
  await query('update user_sessions set revoked_at = now() where token_hash = $1 and revoked_at is null', [sha256(token)]);
}

export function sessionTokenFromRequest(req: Request): string | null {
  const cookies = parseCookies(req);
  return cookies[SESSION_COOKIE] ?? null;
}

// ------------------------------------------------------------------ user loading
async function loadUser(userId: string): Promise<AuthUser | null> {
  const row = await one(
    `select u.id, u.email, u.status, u.email_verified_at, p.display_name, p.handle, p.avatar_media_id
       from users u join profiles p on p.user_id = u.id
      where u.id = $1`,
    [userId],
  );
  if (!row || row.status !== 'active') return null;

  const roleRows = await query<{ role: string }>('select role from user_roles where user_id = $1', [userId]);
  const roles = roleRows.map((r) => r.role);

  const memberRows = await query(
    `select cm.company_id, cm.role as member_role, c.slug, c.name
       from company_members cm
       join companies c on c.id = cm.company_id
      where cm.user_id = $1 and cm.status = 'active'`,
    [userId],
  );
  const permissionRows = await query<{ company_id: string; permission: string; granted: boolean }>(
    `select company_id, permission, granted from company_permissions where user_id = $1`,
    [userId],
  );
  const companies: CompanyAccess[] = memberRows.map((m) => {
    const permissions = new Set<string>();
    if (m.member_role === 'owner' || m.member_role === 'admin') {
      for (const p of COMPANY_PERMISSIONS) permissions.add(p);
    } else {
      const explicit = permissionRows.filter((p) => p.company_id === m.company_id);
      if (explicit.length === 0) {
        for (const p of ['artists', 'releases', 'announcements', 'news', 'events', 'media']) permissions.add(p);
      } else {
        for (const p of explicit) if (p.granted) permissions.add(p.permission);
      }
    }
    return {
      companyId: m.company_id,
      slug: m.slug,
      name: m.name,
      memberRole: m.member_role as CompanyAccess['memberRole'],
      permissions,
    };
  });

  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    handle: row.handle ?? null,
    avatarMediaId: row.avatar_media_id ?? null,
    roles,
    isAdmin: roles.includes('super_admin') || roles.includes('platform_admin'),
    isSuperAdmin: roles.includes('super_admin'),
    emailVerified: Boolean(row.email_verified_at),
    companies,
  };
}

export async function attachUser(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const token = sessionTokenFromRequest(req);
    req.user = null;
    if (!token) return next();
    const session = await one<{ user_id: string; expires_at: string }>(
      `select user_id, expires_at from user_sessions
        where token_hash = $1 and revoked_at is null and expires_at > now()`,
      [sha256(token)],
    );
    if (!session) return next();
    req.user = await loadUser(session.user_id);
    return next();
  } catch (error) {
    return next(error);
  }
}

export const currentUser = (req: Request): AuthUser | null => req.user ?? null;

export function requireUser(req: Request): AuthUser {
  const user = req.user;
  if (!user) fail(401, 'Sign in required');
  return user as AuthUser;
}

export function requireAdmin(req: Request): AuthUser {
  const user = requireUser(req);
  if (!user.isAdmin) fail(403, 'Administrator access required');
  return user;
}

export function requireSuperAdmin(req: Request): AuthUser {
  const user = requireUser(req);
  if (!user.isSuperAdmin) fail(403, 'Super administrator access required');
  return user;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export interface CompanyContext {
  company: Record<string, any>;
  access: CompanyAccess;
}

/** Resolves a company by id or slug and enforces membership + permission on the server. */
export async function requireCompanyAccess(
  req: Request,
  companyIdOrSlug: string,
  permission?: CompanyPermission,
): Promise<CompanyContext> {
  const user = requireUser(req);
  const company = isUuid(companyIdOrSlug)
    ? await one('select * from companies where id = $1', [companyIdOrSlug])
    : await one('select * from companies where slug = $1', [companyIdOrSlug]);
  if (!company) fail(404, 'Company not found');

  if (user.isAdmin) {
    return {
      company: company as Record<string, any>,
      access: {
        companyId: company!.id,
        slug: company!.slug,
        name: company!.name,
        memberRole: 'owner',
        permissions: new Set<string>(COMPANY_PERMISSIONS),
      },
    };
  }

  const access = user.companies.find((c) => c.companyId === company!.id);
  if (!access) fail(403, 'You do not have access to this company');
  const granted = access as CompanyAccess;
  if (company!.status !== 'approved' && granted.memberRole === 'staff') fail(403, 'Company is not active');
  if (permission && granted.memberRole === 'staff' && !granted.permissions.has(permission)) {
    fail(403, `Your role does not include the "${permission}" permission`);
  }
  return { company: company as Record<string, any>, access: granted };
}

export async function logActivity(
  userId: string | null,
  action: string,
  entityType?: string | null,
  entityId?: string | null,
  meta: Record<string, unknown> = {},
  ip?: string,
): Promise<void> {
  try {
    await insertRow('activity_logs', {
      id: uuid(),
      user_id: userId,
      action,
      entity_type: entityType ?? null,
      entity_id: entityId && isUuid(entityId) ? entityId : null,
      meta: JSON.stringify(meta),
      ip: ip ?? null,
      created_at: now().toISOString(),
    });
  } catch {
    // activity logging must never break the request path
  }
}

export async function grantRole(userId: string, role: string, companyId?: string | null): Promise<void> {
  await query(
    `insert into user_roles (id, user_id, role, company_id)
     values ($1, $2, $3, $4)
     on conflict do nothing`,
    [uuid(), userId, role, companyId ?? null],
  );
}

export async function revokeRole(userId: string, role: string, companyId?: string | null): Promise<void> {
  if (companyId) {
    await query('delete from user_roles where user_id = $1 and role = $2 and company_id = $3', [userId, role, companyId]);
  } else {
    await query('delete from user_roles where user_id = $1 and role = $2 and company_id is null', [userId, role]);
  }
}
