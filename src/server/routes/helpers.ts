import { logActivity } from '../auth.js';
import multer from 'multer';
import type { Request } from 'express';
import { config, integrations } from '../config.js';
import { one, query } from '../db.js';
import type { Row } from '../db.js';
import { isMediaPublic } from '../media.js';
import { fail, safeJson } from '../util.js';

export const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 26 * 1024 * 1024, files: 1 } });

export const mediaUrl = (id?: string | null): string | null => (id ? `/api/media/${id}/content` : null);

export function originOf(req: Request): string {
  if (config.appUrl) return config.appUrl;
  return `${req.protocol}://${req.get('host')}`;
}

export function clientIntegrations() {
  return {
    database: integrations.database,
    storage: integrations.storage,
    email: integrations.email,
    google: integrations.google,
    payments: integrations.payments,
    externalCron: integrations.externalCron,
  };
}

/** Full account payload for the signed-in session. */
export async function mePayload(userId: string): Promise<Record<string, any> | null> {
  const u = await one(
    `select u.id, u.email, u.email_verified_at, u.created_at,
            p.display_name, p.handle, p.bio, p.country, p.website, p.socials,
            p.avatar_media_id, p.cover_media_id
       from users u join profiles p on p.user_id = u.id
      where u.id = $1`,
    [userId],
  );
  if (!u) return null;
  const roles = await query<{ role: string }>('select role from user_roles where user_id = $1', [userId]);
  const members = await query(
    `select cm.company_id, cm.role as member_role, c.name, c.slug, c.logo_media_id, c.status as company_status
       from company_members cm join companies c on c.id = cm.company_id
      where cm.user_id = $1 and cm.status = 'active'
      order by cm.created_at asc`,
    [userId],
  );
  return {
    id: u.id,
    email: u.email,
    verified: Boolean(u.email_verified_at),
    created_at: u.created_at,
    display_name: u.display_name,
    handle: u.handle ?? null,
    bio: u.bio ?? null,
    country: u.country ?? null,
    website: u.website ?? null,
    socials: safeJson<Record<string, string>>(u.socials, {}),
    avatar_url: mediaUrl(u.avatar_media_id),
    cover_url: mediaUrl(u.cover_media_id),
    roles: roles.map((r) => r.role),
    is_admin: roles.some((r) => r.role === 'platform_admin' || r.role === 'super_admin'),
    is_super_admin: roles.some((r) => r.role === 'super_admin'),
    companies: members.map((m) => ({
      id: m.company_id,
      name: m.name,
      slug: m.slug,
      logo_url: mediaUrl(m.logo_media_id),
      membership_role: m.member_role,
      active: m.company_status === 'approved',
    })),
    integrations: clientIntegrations(),
  };
}

export async function canAccessMedia(req: Request, media: Row): Promise<boolean> {
  if (media.storage === 'link') return true;
  if (await isMediaPublic(media)) return true;
  const user = req.user;
  if (!user) return false;
  if (user.isAdmin) return true;
  if (media.uploaded_by && media.uploaded_by === user.id) return true;
  if (media.company_id && user.companies.some((c) => c.companyId === media.company_id)) return true;
  return false;
}

/** Resolves a slug-or-id parameter against a table. */
export async function findByIdOrSlug(table: string, value: string, slugColumn = 'slug'): Promise<Row | null> {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    return one(`select * from ${table} where id = $1`, [value]);
  }
  return one(`select * from ${table} where ${slugColumn} = $1 limit 1`, [value]);
}

export function requireUuidParam(value: unknown, field = 'id'): string {
  const v = String(value ?? '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
    fail(400, 'Invalid identifier', { [field]: 'invalid' });
  }
  return v;
}

/** Common status/schedule rules for publishable editorial content. */
export function publishingFields(body: Record<string, any>, scheduledColumn = 'scheduled_for'): { status?: string; scheduled_for?: string | null; published_at?: string | null } {
  const out: { status?: string; scheduled_for?: string | null; published_at?: string | null } = {};
  if (typeof body.status === 'string') out.status = body.status;
  if (body[scheduledColumn] !== undefined) {
    if (body[scheduledColumn] === null || body[scheduledColumn] === '') out.scheduled_for = null;
    else {
      const d = new Date(body[scheduledColumn]);
      if (Number.isNaN(d.getTime())) fail(400, 'Scheduled time must be a valid date and time', { scheduled_for: 'invalid' });
      out.scheduled_for = d.toISOString();
    }
  }
  if (out.status === 'scheduled' && !out.scheduled_for) fail(400, 'Scheduled content needs a publish date and time', { scheduled_for: 'required' });
  return out;
}

const VIEW_TABLES: Record<string, string> = {
  company: 'companies',
  artist: 'artists',
  group: '"groups"',
  release: 'releases',
  announcement: 'announcements',
  news: 'news',
  event: 'events',
};

/** Records a unique daily view per viewer and bumps the entity view counter. */
export async function recordView(entityType: string, entityId: string, req: Request): Promise<void> {
  try {
    const viewer = req.user ? `u:${req.user.id}` : `ip:${(req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0] ?? req.ip ?? 'unknown'}`;
    const day = new Date().toISOString().slice(0, 10);
    const inserted = await query(
      `insert into view_events (id, entity_type, entity_id, viewer_key, view_day)
       values ($1, $2, $3, $4, $5) on conflict (entity_type, entity_id, viewer_key, view_day) do nothing
       returning id`,
      [crypto.randomUUID(), entityType, entityId, viewer.slice(0, 80), day],
    );
    const table = VIEW_TABLES[entityType];
    if (inserted.length > 0 && table) {
      await query(`update ${table} set views = views + 1 where id = $1`, [entityId]);
    }
  } catch {
    // analytics are best-effort
  }
}

/** Logs an activity for the currently authenticated request user. */
export function logReq(
  req: Request,
  action: string,
  entityType?: string | null,
  entityId?: string | null,
  meta: Record<string, unknown> = {},
): Promise<void> {
  return logActivity(req.user?.id ?? null, action, entityType ?? null, entityId ?? null, meta, req.ip);
}
