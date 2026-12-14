import { insertRow, query, one } from './db.js';
import { now, uuid } from './util.js';

export type NotificationType =
  | 'application_received'
  | 'application_approved'
  | 'application_rejected'
  | 'application_status'
  | 'new_follower'
  | 'post_like'
  | 'new_comment'
  | 'comment_reply'
  | 'company_announcement'
  | 'artist_update'
  | 'new_release'
  | 'upcoming_event'
  | 'admin_notice'
  | 'order_update';

export interface NotifyPayload {
  type: NotificationType;
  title: string;
  body?: string;
  link?: string;
  actorId?: string | null;
  entityType?: string;
  entityId?: string;
  meta?: Record<string, unknown>;
}

const PREF_KEY: Partial<Record<NotificationType, string>> = {
  new_follower: 'follows',
  post_like: 'likes',
  new_comment: 'comments',
  comment_reply: 'comments',
  company_announcement: 'announcements',
  artist_update: 'artists',
  new_release: 'releases',
  upcoming_event: 'events',
};

async function preferenceAllows(userId: string, type: NotificationType): Promise<boolean> {
  const key = PREF_KEY[type];
  if (!key) return true;
  const row = await one<{ prefs: unknown }>('select prefs from notification_preferences where user_id = $1', [userId]);
  if (!row) return true;
  let prefs: Record<string, boolean> = {};
  try {
    prefs = typeof row.prefs === 'string' ? JSON.parse(row.prefs) : ((row.prefs as Record<string, boolean>) ?? {});
  } catch {
    prefs = {};
  }
  return prefs[key] !== false;
}

/** Creates a single in-app notification (deduplicated for repeated actor/entity/type combos). */
export async function notifyUser(userId: string, payload: NotifyPayload): Promise<void> {
  try {
    if (payload.actorId && payload.actorId === userId) return;
    if (!(await preferenceAllows(userId, payload.type))) return;
    if (payload.actorId) {
      const existing = await one(
        `select 1 from notifications
          where user_id = $1 and actor_user_id = $2 and type = $3 and read_at is null
            and meta->>'entityType' = $4 and meta->>'entityId' = $5
          limit 1`,
        [userId, payload.actorId, payload.type, payload.entityType ?? '', payload.entityId ?? ''],
      );
      if (existing) return;
    }
    const meta = {
      ...(payload.meta ?? {}),
      entityType: payload.entityType ?? null,
      entityId: payload.entityId ?? null,
    };
    await insertRow('notifications', {
      id: uuid(),
      user_id: userId,
      type: payload.type,
      title: payload.title,
      body: payload.body ?? null,
      link: payload.link ?? null,
      actor_user_id: payload.actorId ?? null,
      meta: JSON.stringify(meta),
      created_at: now().toISOString(),
    });
  } catch {
    // notifications must never break the request path
  }
}

export async function notifyUsers(userIds: string[], payload: NotifyPayload, excludeUserId?: string): Promise<void> {
  const unique = Array.from(new Set(userIds)).filter((id) => id && id !== excludeUserId);
  for (const id of unique.slice(0, 500)) await notifyUser(id, payload);
}

export async function notifyAdmins(payload: NotifyPayload, superOnly = false): Promise<void> {
  const rows = await query<{ user_id: string }>(
    superOnly
      ? `select distinct user_id from user_roles where role = 'super_admin'`
      : `select distinct user_id from user_roles where role in ('super_admin', 'platform_admin')`,
  );
  await notifyUsers(rows.map((r) => r.user_id), payload);
}

/** Notifies fans who follow a company. */
export async function notifyCompanyFollowers(companyId: string, payload: NotifyPayload, excludeUserId?: string): Promise<void> {
  const rows = await query<{ follower_user_id: string }>(
    `select follower_user_id from follows where target_type = 'company' and target_id = $1`,
    [companyId],
  );
  await notifyUsers(rows.map((r) => r.follower_user_id), payload, excludeUserId);
}

export async function notifyArtistFollowers(artistId: string, payload: NotifyPayload, excludeUserId?: string): Promise<void> {
  const rows = await query<{ follower_user_id: string }>(
    `select follower_user_id from follows where target_type = 'artist' and target_id = $1`,
    [artistId],
  );
  await notifyUsers(rows.map((r) => r.follower_user_id), payload, excludeUserId);
}

export async function notifyGroupFollowers(groupId: string, payload: NotifyPayload, excludeUserId?: string): Promise<void> {
  const rows = await query<{ follower_user_id: string }>(
    `select follower_user_id from follows where target_type = 'group' and target_id = $1`,
    [groupId],
  );
  await notifyUsers(rows.map((r) => r.follower_user_id), payload, excludeUserId);
}
