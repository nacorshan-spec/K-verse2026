import { insertRow, one, query, type Row } from './db.js';
import { logActivity } from './auth.js';
import { config } from './config.js';
import { notifyArtistFollowers, notifyCompanyFollowers, notifyGroupFollowers } from './notify.js';
import { now, safeJson, uuid } from './util.js';

export const JOB_NAMES = [
  'publish_content',
  'notifications',
  'engagement_enqueue',
  'engagement_process',
  'shop_maintenance',
  'cleanup',
  'daily_maintenance',
] as const;
export type JobName = (typeof JOB_NAMES)[number];

export const JOB_LABELS: Record<JobName, string> = {
  publish_content: 'Publish scheduled releases, announcements, news and events',
  notifications: 'Upcoming event reminders and notification delivery',
  engagement_enqueue: 'Plan upcoming community engagement activity',
  engagement_process: 'Process due community engagement activity',
  shop_maintenance: 'Shop: expire unpaid orders',
  cleanup: 'Cleanup expired records',
  daily_maintenance: 'Daily platform maintenance',
};

const CADENCE_MS: Record<JobName, number> = {
  publish_content: 60_000,
  engagement_process: 60_000,
  notifications: 5 * 60_000,
  engagement_enqueue: 10 * 60_000,
  shop_maintenance: 15 * 60_000,
  cleanup: 6 * 3600_000,
  daily_maintenance: 24 * 3600_000,
};

// ------------------------------------------------------------------ engagement settings
export interface EngagementSettings {
  enabled: boolean;
  interval_minutes: number;
  max_per_run: number;
  like_rate: number;
  comment_rate: number;
  min_delay_minutes: number;
  max_delay_minutes: number;
  active_utc_start: number;
  active_utc_end: number;
  max_actions_per_user_per_day: number;
  comment_templates: string[];
  max_likes_per_post: number;
  max_comments_per_post: number;
  lookback_hours: number;
  actor_pool_size: number;
}

const num = (v: unknown, d: number, min: number, max: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : d;
};

export async function getEngagementSettings(): Promise<EngagementSettings> {
  const row = await one<{ value: unknown }>('select value from platform_settings where key = $1', ['engagement']);
  const raw = safeJson<Record<string, any>>(row?.value, {});
  const templatesRaw: unknown[] = Array.isArray(raw.comment_templates) ? raw.comment_templates : [];
  const templates = templatesRaw
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 1)
    .map((t) => t.trim().slice(0, 300))
    .slice(0, 40);
  return {
    enabled: raw.enabled !== false,
    interval_minutes: Math.trunc(num(raw.interval_minutes, 15, 1, 1440)),
    max_per_run: Math.trunc(num(raw.max_per_run, 6, 0, 50)),
    like_rate: num(raw.like_rate, 0.65, 0, 1),
    comment_rate: num(raw.comment_rate, 0.35, 0, 1),
    min_delay_minutes: Math.trunc(num(raw.min_delay_minutes, 5, 0, 1440)),
    max_delay_minutes: Math.trunc(num(raw.max_delay_minutes, 180, 0, 4320)),
    active_utc_start: Math.trunc(num(raw.active_utc_start, 0, 0, 23)),
    active_utc_end: Math.trunc(num(raw.active_utc_end, 24, 1, 24)),
    max_actions_per_user_per_day: Math.trunc(num(raw.max_actions_per_user_per_day, 12, 0, 200)),
    comment_templates: templates.length
      ? templates
      : ['This is incredible — the visuals are next level.', 'Adding this straight to my playlist.', 'The details in this are unreal.'],
    max_likes_per_post: Math.trunc(num(raw.max_likes_per_post, 3, 0, 20)),
    max_comments_per_post: Math.trunc(num(raw.max_comments_per_post, 1, 0, 10)),
    lookback_hours: Math.trunc(num(raw.lookback_hours, 48, 1, 168)),
    actor_pool_size: Math.trunc(num(raw.actor_pool_size, 10, 1, 40)),
  };
}

// ------------------------------------------------------------------ managed community accounts
const ACTOR_NAMES: Array<[string, string]> = [
  ['Haneul', 'haneul.wave'],
  ['Yuna', 'yuna.notes'],
  ['Mirae', 'mirae.fm'],
  ['Jiwoo', 'jiwoo.letters'],
  ['Sora', 'sora.lights'],
  ['Riku', 'riku.frames'],
  ['Dami', 'dami.pages'],
  ['Elias', 'elias.sound'],
  ['Noor', 'noor.day'],
  ['Chaeyoung', 'chaeyoung.loop'],
  ['Theo', 'theo.room'],
  ['Ari', 'ari.club'],
];

/**
 * Platform-managed community accounts used only by the controlled engagement engine.
 * They cannot sign in (no password) and are flagged is_automated so every automated record stays auditable.
 */
export async function ensureEngagementActors(): Promise<Array<{ id: string; display_name: string }>> {
  const settings = await getEngagementSettings();
  const existing = await query<{ id: string; display_name: string }>(
    `select u.id, p.display_name from users u join profiles p on p.user_id = u.id
      where u.is_automated = true and u.status = 'active' order by u.created_at asc`,
  );
  const actors = [...existing];
  for (let i = actors.length; i < settings.actor_pool_size; i += 1) {
    const base = ACTOR_NAMES[i % ACTOR_NAMES.length]!;
    const round = Math.floor(i / ACTOR_NAMES.length) + 1;
    const name = round > 1 ? `${base[0]} ${String.fromCharCode(64 + round)}` : base[0];
    const email = `fan${i + 1}@fan.k-verse.internal`;
    if (await one('select id from users where lower(email) = $1', [email])) continue;
    let handle = round > 1 ? `${base[1]}${round}` : base[1];
    if (await one('select user_id from profiles where lower(handle) = lower($1)', [handle])) handle = `${base[1]}${i + 1}`;
    if (await one('select user_id from profiles where lower(handle) = lower($1)', [handle])) handle = `${base[1]}${uuid().slice(0, 6)}`;
    const ts = now().toISOString();
    const id = uuid();
    try {
      await insertRow('users', {
        id,
        email,
        password_hash: null,
        status: 'active',
        email_verified_at: ts,
        is_automated: true,
        created_at: ts,
        updated_at: ts,
      });
      await insertRow('profiles', {
        user_id: id,
        display_name: name,
        handle,
        bio: null,
        created_at: ts,
        updated_at: ts,
      });
      actors.push({ id, display_name: name });
    } catch {
      // ignore unique conflicts on concurrent creation
    }
  }
  return actors;
}

function randomInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function hourInWindow(date: Date, s: EngagementSettings): boolean {
  if (s.active_utc_start === 0 && s.active_utc_end >= 24) return true;
  const h = date.getUTCHours();
  if (s.active_utc_start <= s.active_utc_end) return h >= s.active_utc_start && h < s.active_utc_end;
  return h >= s.active_utc_start || h < s.active_utc_end;
}

function withinActiveWindow(date: Date, s: EngagementSettings): Date {
  if (s.active_utc_start === 0 && s.active_utc_end >= 24) return date;
  if (hourInWindow(date, s)) return date;
  const out = new Date(date);
  const h = out.getUTCHours();
  if (h >= s.active_utc_end) out.setUTCDate(out.getUTCDate() + 1);
  out.setUTCHours(s.active_utc_start, randomInt(3, 50), 0, 0);
  return out;
}

// ------------------------------------------------------------------ job: scheduled publishing
async function jobPublishContent(): Promise<Record<string, unknown>> {
  const releases = await query(
    `update releases set status = 'published', published_at = coalesce(scheduled_for, now()), updated_at = now()
      where status = 'scheduled' and scheduled_for is not null and scheduled_for <= now()
      returning *`,
  );
  for (const r of releases) {
    const payload = {
      type: 'new_release' as const,
      title: `New release: ${String(r.title)}`,
      body: r.description ? String(r.description).slice(0, 280) : undefined,
      link: `/releases/${String(r.slug)}`,
      entityType: 'release',
      entityId: String(r.id),
    };
    if (r.company_id) await notifyCompanyFollowers(String(r.company_id), payload);
    if (r.artist_id) await notifyArtistFollowers(String(r.artist_id), payload);
    if (r.group_id) await notifyGroupFollowers(String(r.group_id), payload);
  }

  const announcements = await query(
    `update announcements set status = 'published', published_at = coalesce(scheduled_for, now()), updated_at = now()
      where status = 'scheduled' and scheduled_for is not null and scheduled_for <= now()
      returning *`,
  );
  for (const a of announcements) {
    if (!a.company_id) continue;
    await notifyCompanyFollowers(String(a.company_id), {
      type: 'company_announcement',
      title: `New announcement: ${String(a.title)}`,
      body: a.excerpt ? String(a.excerpt).slice(0, 280) : undefined,
      link: `/announcements/${String(a.slug)}`,
      entityType: 'announcement',
      entityId: String(a.id),
    });
  }

  const news = await query(
    `update news set status = 'published', published_at = coalesce(scheduled_for, now()), updated_at = now()
      where status = 'scheduled' and scheduled_for is not null and scheduled_for <= now()
      returning *`,
  );
  for (const n of news) {
    if (!n.company_id) continue;
    await notifyCompanyFollowers(String(n.company_id), {
      type: 'company_announcement',
      title: `News: ${String(n.title)}`,
      body: n.excerpt ? String(n.excerpt).slice(0, 280) : undefined,
      link: `/news/${String(n.slug)}`,
      entityType: 'news',
      entityId: String(n.id),
    });
  }

  const events = await query(
    `update events set status = 'published', published_at = coalesce(scheduled_for, now()), updated_at = now()
      where status = 'scheduled' and scheduled_for is not null and scheduled_for <= now()
      returning *`,
  );
  for (const e of events) {
    const payload = {
      type: 'upcoming_event' as const,
      title: `Upcoming event: ${String(e.title)}`,
      body: e.venue ? `Venue: ${String(e.venue)}` : undefined,
      link: `/events/${String(e.slug)}`,
      entityType: 'event',
      entityId: String(e.id),
    };
    if (e.company_id) await notifyCompanyFollowers(String(e.company_id), payload);
    if (e.artist_id) await notifyArtistFollowers(String(e.artist_id), payload);
    if (e.group_id) await notifyGroupFollowers(String(e.group_id), payload);
  }

  return { releases: releases.length, announcements: announcements.length, news: news.length, events: events.length };
}

// ------------------------------------------------------------------ job: notifications (event reminders)
async function jobNotifications(): Promise<Record<string, unknown>> {
  const state = await one<{ last_result: unknown }>('select last_result from scheduled_jobs where name = $1', ['notifications']);
  const parsed = safeJson<{ reminded?: unknown }>(state?.last_result, {});
  const reminded = new Set<string>(Array.isArray(parsed.reminded) ? parsed.reminded.filter((v): v is string => typeof v === 'string') : []);

  const upcoming = await query(
    `select * from events
      where status = 'published' and start_at > now() and start_at <= now() + interval '24 hours'
      order by start_at asc limit 40`,
  );
  let sent = 0;
  for (const e of upcoming) {
    if (reminded.has(String(e.id))) continue;
    const payload = {
      type: 'upcoming_event' as const,
      title: `Starting soon: ${String(e.title)}`,
      body: 'This event starts within the next 24 hours.',
      link: `/events/${String(e.slug)}`,
      entityType: 'event',
      entityId: String(e.id),
    };
    if (e.company_id) await notifyCompanyFollowers(String(e.company_id), payload);
    if (e.artist_id) await notifyArtistFollowers(String(e.artist_id), payload);
    if (e.group_id) await notifyGroupFollowers(String(e.group_id), payload);
    reminded.add(String(e.id));
    sent += 1;
  }

  const keep: string[] = [];
  if (reminded.size > 0) {
    const ids = [...reminded];
    const ph = ids.map((_, i) => `$${i + 1}`).join(', ');
    const stillUpcoming = await query<{ id: string }>(`select id from events where id in (${ph}) and start_at > now()`, ids);
    for (const r of stillUpcoming) keep.push(String(r.id));
  }
  return { reminders: sent, reminded: keep };
}

// ------------------------------------------------------------------ job: engagement enqueue
async function jobEngagementEnqueue(): Promise<Record<string, unknown>> {
  const settings = await getEngagementSettings();
  if (!settings.enabled) return { enqueued: 0, reason: 'disabled' };
  if (settings.max_per_run <= 0) return { enqueued: 0, reason: 'rate_limit_zero' };
  if (settings.max_likes_per_post <= 0 && settings.max_comments_per_post <= 0) return { enqueued: 0 };

  const actors = await ensureEngagementActors();
  if (actors.length === 0) return { enqueued: 0, reason: 'no_actors' };

  const cutoff = new Date(Date.now() - settings.lookback_hours * 3600_000).toISOString();
  const posts = await query(
    `select p.id, p.author_user_id,
            (select count(*)::int from engagement_tasks t where t.post_id = p.id and t.kind = 'like') as like_tasks,
            (select count(*)::int from engagement_tasks t where t.post_id = p.id and t.kind = 'comment') as comment_tasks
       from community_posts p
      where p.status = 'published' and p.created_at > $1
      order by p.created_at desc
      limit 25`,
    [cutoff],
  );
  if (posts.length === 0) return { enqueued: 0 };

  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const doneTodayRows = await query<{ actor_user_id: string; c: number }>(
    `select actor_user_id, count(*)::int as c from engagement_tasks
      where status in ('done', 'pending') and (processed_at >= $1 or scheduled_at >= $1)
      group by actor_user_id`,
    [dayStart.toISOString()],
  );
  const usedToday = new Map(doneTodayRows.map((r) => [String(r.actor_user_id), Number(r.c)]));
  const usedThisRun = new Set<string>();

  let enqueued = 0;
  for (const post of posts) {
    if (enqueued >= settings.max_per_run) break;
    const existing = await query<{ actor_user_id: string; kind: string }>(
      'select actor_user_id, kind from engagement_tasks where post_id = $1',
      [post.id],
    );
    const takenKeys = new Set(existing.map((e) => `${e.kind}:${e.actor_user_id}`));

    const likeRoom = Math.max(0, settings.max_likes_per_post - Number(post.like_tasks ?? 0));
    const commentRoom = Math.max(0, settings.max_comments_per_post - Number(post.comment_tasks ?? 0));

    const plan: Array<{ kind: 'like' | 'comment'; count: number }> = [];
    const wantLikes = likeRoom > 0 && Math.random() < settings.like_rate ? Math.min(likeRoom, randomInt(1, Math.min(likeRoom, 2))) : 0;
    const wantComments = commentRoom > 0 && Math.random() < settings.comment_rate ? 1 : 0;
    if (wantLikes > 0) plan.push({ kind: 'like', count: wantLikes });
    if (wantComments > 0) plan.push({ kind: 'comment', count: wantComments });
    if (plan.length === 0) continue;

    const candidates = actors
      .map((a) => ({ ...a, score: Math.random() }))
      .sort((a, b) => a.score - b.score)
      .map((a) => a.id);

    for (const item of plan) {
      let created = 0;
      for (const actorId of candidates) {
        if (created >= item.count || enqueued >= settings.max_per_run) break;
        if (actorId === post.author_user_id) continue;
        if (usedThisRun.has(actorId)) continue;
        if ((usedToday.get(actorId) ?? 0) >= settings.max_actions_per_user_per_day) continue;
        if (takenKeys.has(`${item.kind}:${actorId}`)) continue;

        const delaySeconds = randomInt(settings.min_delay_minutes * 60, Math.max(settings.min_delay_minutes, settings.max_delay_minutes) * 60);
        const when = withinActiveWindow(new Date(Date.now() + delaySeconds * 1000), settings);
        const first = randomInt(0, Math.floor((Date.now() + 2 * 3600_000) / 1000));
        void first;
        // Spread tasks for the same actor with a small jitter window.
        when.setUTCSeconds(when.getUTCSeconds() + randomInt(0, 60));

        const inserted = await query(
          `insert into engagement_tasks (id, post_id, kind, actor_user_id, scheduled_at, status, created_at)
           values ($1, $2, $3, $4, $5, 'pending', now())
           on conflict (post_id, actor_user_id, kind) do nothing
           returning id`,
          [uuid(), post.id, item.kind, actorId, when.toISOString()],
        );
        if (inserted.length === 0) continue;
        const taskId = String(inserted[0]!.id);
        takenKeys.add(`${item.kind}:${actorId}`);
        usedThisRun.add(actorId);
        usedToday.set(actorId, (usedToday.get(actorId) ?? 0) + 1);
        created += 1;
        enqueued += 1;
        await insertRow('engagement_logs', {
          id: uuid(),
          task_id: taskId,
          user_id: actorId,
          action: 'task_scheduled',
          detail: JSON.stringify({ post_id: post.id, kind: item.kind, scheduled_at: when.toISOString() }),
          created_at: now().toISOString(),
        });
      }
    }
  }
  return { enqueued };
}

// ------------------------------------------------------------------ job: engagement process
async function jobEngagementProcess(): Promise<Record<string, unknown>> {
  const settings = await getEngagementSettings();
  if (!settings.enabled) return { processed: 0, reason: 'disabled' };
  if (settings.max_per_run <= 0) return { processed: 0, reason: 'rate_limit_zero' };
  if (!hourInWindow(new Date(), settings)) return { processed: 0, reason: 'outside_active_hours' };

  const due = await query(
    `select t.*, p.status as post_status
       from engagement_tasks t join community_posts p on p.id = t.post_id
      where t.status = 'pending' and t.scheduled_at <= now()
      order by t.scheduled_at asc
      limit 40`,
  );
  let processed = 0;
  let likes = 0;
  let comments = 0;
  let skipped = 0;
  let failed = 0;
  const perActor = new Map<string, number>();
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);

  for (const task of due) {
    if (processed >= settings.max_per_run) break;
    try {
      if (task.post_status !== 'published') {
        await query(`update engagement_tasks set status = 'cancelled', processed_at = now(), last_error = 'post_not_published' where id = $1`, [task.id]);
        skipped += 1;
        continue;
      }
      const actor = await one<{ id: string; status: string; is_automated: boolean }>('select id, status, is_automated from users where id = $1', [task.actor_user_id]);
      if (!actor || actor.status !== 'active') {
        await query(`update engagement_tasks set status = 'cancelled', processed_at = now(), last_error = 'actor_unavailable' where id = $1`, [task.id]);
        skipped += 1;
        continue;
      }
      // At most one action per actor per run keeps pacing natural; remaining tasks stay queued.
      if ((perActor.get(String(task.actor_user_id)) ?? 0) >= 1) continue;
      if ((perActor.get(String(task.actor_user_id)) ?? 0) === 0 && !perActor.has(String(task.actor_user_id))) {
        // no-op placeholder to keep structure simple
      }
      // Skip once a per-actor cap was already hit in this loop; check daily cap lazily.
      if (perActor.get(String(task.actor_user_id)) === undefined && perActor.get(`skip:${String(task.actor_user_id)}`)) continue;

      const doneToday = await one<{ c: number }>(
        `select count(*)::int as c from engagement_tasks where actor_user_id = $1 and status = 'done' and processed_at >= $2`,
        [task.actor_user_id, dayStart.toISOString()],
      );
      if ((doneToday?.c ?? 0) >= settings.max_actions_per_user_per_day) {
        await query(`update engagement_tasks set status = 'cancelled', processed_at = now(), last_error = 'daily_cap_reached' where id = $1`, [task.id]);
        skipped += 1;
        continue;
      }
      const ts = now().toISOString();
      if (task.kind === 'like') {
        const inserted = await query(
          `insert into post_likes (id, post_id, user_id, is_automated, created_at)
           values ($1, $2, $3, true, $4)
           on conflict (post_id, user_id) do nothing
           returning id`,
          [uuid(), task.post_id, task.actor_user_id, ts],
        );
        if (inserted.length > 0) {
          await query(`update community_posts set like_count = (select count(*)::int from post_likes where post_id = $1) where id = $1`, [task.post_id]);
          await insertRow('engagement_logs', {
            id: uuid(),
            task_id: task.id,
            user_id: task.actor_user_id,
            action: 'like',
            detail: JSON.stringify({ post_id: task.post_id }),
            created_at: ts,
          });
          await query(`update engagement_tasks set status = 'done', processed_at = now(), attempts = attempts + 1 where id = $1`, [task.id]);
          likes += 1;
        } else {
          await query(`update engagement_tasks set status = 'done', processed_at = now(), last_error = 'already_liked' where id = $1`, [task.id]);
          skipped += 1;
        }
      } else if (task.kind === 'comment') {
        const templates = settings.comment_templates;
        const text = templates[randomInt(0, templates.length - 1)]!.slice(0, 500);
        const cid = uuid();
        await insertRow('post_comments', {
          id: cid,
          post_id: task.post_id,
          user_id: task.actor_user_id,
          parent_id: null,
          content: text,
          status: 'published',
          is_automated: true,
          created_at: ts,
          updated_at: ts,
        });
        await query(
          `update community_posts set comment_count = (select count(*)::int from post_comments where post_id = $1 and status = 'published') where id = $1`,
          [task.post_id],
        );
        await insertRow('engagement_logs', {
          id: uuid(),
          task_id: task.id,
          user_id: task.actor_user_id,
          action: 'comment',
          detail: JSON.stringify({ post_id: task.post_id, comment_id: cid }),
          created_at: ts,
        });
        await query(`update engagement_tasks set status = 'done', processed_at = now(), attempts = attempts + 1 where id = $1`, [task.id]);
        comments += 1;
      } else {
        await query(`update engagement_tasks set status = 'cancelled', processed_at = now(), last_error = 'unsupported_kind' where id = $1`, [task.id]);
        skipped += 1;
        continue;
      }
      perActor.set(String(task.actor_user_id), 1);
      processed += 1;
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message.slice(0, 300) : 'Unknown error';
      await query(
        `update engagement_tasks
            set attempts = attempts + 1, last_error = $2,
                status = case when attempts + 1 >= 3 then 'failed' else 'pending' end,
                scheduled_at = case when attempts + 1 >= 3 then scheduled_at else now() + interval '10 minutes' end
          where id = $1`,
        [task.id, message],
      ).catch(() => undefined);
    }
  }
  return { processed, likes, comments, skipped, failed };
}

// ------------------------------------------------------------------ job: shop maintenance
async function jobShopMaintenance(): Promise<Record<string, unknown>> {
  const cutoff = new Date(Date.now() - 48 * 3600_000).toISOString();
  const expired = await query(
    `update orders set status = 'cancelled', updated_at = now()
      where status = 'pending_payment' and created_at < $1
      returning id`,
    [cutoff],
  );
  if (expired.length > 0) {
    await logActivity(null, 'shop.expired_orders', 'order', null, { count: expired.length });
  }
  return { expired_orders: expired.length };
}

// ------------------------------------------------------------------ job: cleanup
async function jobCleanup(): Promise<Record<string, unknown>> {
  const tokens = (await query(`delete from auth_tokens where expires_at < now() - interval '1 day' returning id`)).length;
  const sessions = (await query(`delete from user_sessions where expires_at < now() - interval '30 days' or revoked_at < now() - interval '7 days' returning id`)).length;
  const views = (await query(`delete from view_events where created_at < now() - interval '180 days' returning id`)).length;
  const engagementLogs = (await query(`delete from engagement_logs where created_at < now() - interval '120 days' returning id`)).length;
  const tasks = (await query(`delete from engagement_tasks where status in ('done', 'cancelled', 'failed') and created_at < now() - interval '45 days' returning id`)).length;
  const runs = (await query(`delete from job_runs where started_at < now() - interval '30 days' returning id`)).length;
  const notifications = (await query(`delete from notifications where read_at is not null and read_at < now() - interval '180 days' returning id`)).length;
  return { tokens, sessions, view_events: views, engagement_logs: engagementLogs, engagement_tasks: tasks, job_runs: runs, notifications };
}

// ------------------------------------------------------------------ job: daily maintenance
async function jobDailyMaintenance(): Promise<Record<string, unknown>> {
  await query(
    `update community_posts p
        set like_count = coalesce((select count(*)::int from post_likes l where l.post_id = p.id), 0),
            comment_count = coalesce((select count(*)::int from post_comments c where c.post_id = p.id and c.status = 'published'), 0),
            share_count = coalesce((select count(*)::int from post_shares s where s.post_id = p.id), 0)`,
  );
  const counts = await one<Record<string, number>>(
    `select (select count(*)::int from users where is_automated = false) as users,
            (select count(*)::int from companies where status = 'approved') as companies,
            (select count(*)::int from artists where status = 'published') as artists,
            (select count(*)::int from releases where status = 'published') as releases,
            (select count(*)::int from community_posts where status = 'published') as posts,
            (select count(*)::int from media) as media`,
  );
  const summary = { last_daily_run: now().toISOString(), ...(counts ?? {}) };
  await query(
    `insert into platform_settings (key, value, updated_at) values ('maintenance', $1, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [JSON.stringify(summary)],
  );
  await logActivity(null, 'maintenance.daily', null, null, summary);
  return summary;
}

// ------------------------------------------------------------------ runner
const JOB_FUNCS: Record<JobName, () => Promise<Record<string, unknown>>> = {
  publish_content: jobPublishContent,
  notifications: jobNotifications,
  engagement_enqueue: jobEngagementEnqueue,
  engagement_process: jobEngagementProcess,
  shop_maintenance: jobShopMaintenance,
  cleanup: jobCleanup,
  daily_maintenance: jobDailyMaintenance,
};

export async function ensureJobRows(): Promise<void> {
  for (const name of JOB_NAMES) {
    await query(`insert into scheduled_jobs (name) values ($1) on conflict (name) do nothing`, [name]);
  }
}

export interface JobRunResult {
  name: JobName;
  status: 'success' | 'error';
  result: Record<string, unknown>;
  error?: string;
  runId: string;
}

export async function runJob(
  name: JobName,
  trigger: 'cron' | 'scheduler' | 'manual' = 'scheduler',
  actorUserId: string | null = null,
): Promise<JobRunResult> {
  const runId = uuid();
  await query(
    `insert into job_runs (id, name, status, trigger, result, started_at) values ($1, $2, 'running', $3, '{}'::jsonb, now())`,
    [runId, name, trigger],
  );
  try {
    const result = (await JOB_FUNCS[name]()) ?? {};
    await query(`update job_runs set status = 'success', result = $2, finished_at = now() where id = $1`, [runId, JSON.stringify(result)]);
    await query(
      `insert into scheduled_jobs (name, last_run_at, last_status, last_result, last_error, run_count, updated_at)
       values ($1, now(), 'success', $2, null, 1, now())
       on conflict (name) do update
         set last_run_at = now(), last_status = 'success', last_result = excluded.last_result,
             last_error = null, run_count = scheduled_jobs.run_count + 1, updated_at = now()`,
      [name, JSON.stringify(result)],
    );
    if (trigger === 'manual' || name === 'daily_maintenance') {
      await logActivity(actorUserId, `job.${name}`, 'job', null, { trigger, status: 'success' });
    }
    return { name, status: 'success', result, runId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await query(`update job_runs set status = 'error', error = $2, finished_at = now() where id = $1`, [runId, message.slice(0, 1000)]).catch(() => undefined);
    await query(
      `insert into scheduled_jobs (name, last_run_at, last_status, last_error, run_count, updated_at)
       values ($1, now(), 'error', $2, 1, now())
       on conflict (name) do update
         set last_run_at = now(), last_status = 'error', last_error = excluded.last_error,
             run_count = scheduled_jobs.run_count + 1, updated_at = now()`,
      [name, message.slice(0, 1000)],
    ).catch(() => undefined);
    await logActivity(actorUserId, `job.${name}`, 'job', null, { trigger, status: 'error', error: message.slice(0, 300) });
    return { name, status: 'error', result: {}, error: message, runId };
  }
}

let ticking = false;

/** Runs every job whose cadence is due. Safe to call frequently; idempotent per schedule. */
export async function runAllDueJobs(
  trigger: 'cron' | 'scheduler' | 'manual' = 'scheduler',
  force = false,
): Promise<{ ran: JobName[]; results: JobRunResult[] }> {
  if (ticking) return { ran: [], results: [] };
  ticking = true;
  const ran: JobName[] = [];
  const results: JobRunResult[] = [];
  try {
    await ensureJobRows();
    const rows = await query<{ name: string; last_run_at: string | null }>('select name, last_run_at from scheduled_jobs');
    const lastRuns = new Map(rows.map((r) => [String(r.name), r.last_run_at]));
    for (const name of JOB_NAMES) {
      const last = lastRuns.get(name);
      const lastMs = last ? new Date(last).getTime() : 0;
      let due = force || !last || Date.now() - lastMs >= CADENCE_MS[name];
      if (name === 'daily_maintenance' && !force && last) {
        const todayUtc = new Date().toISOString().slice(0, 10);
        due = new Date(last).toISOString().slice(0, 10) !== todayUtc;
      }
      if (!due) continue;
      const result = await runJob(name, trigger);
      ran.push(name);
      results.push(result);
    }
  } finally {
    ticking = false;
  }
  return { ran, results };
}

export function startScheduler(): NodeJS.Timeout | null {
  if (!config.schedulerEnabled) return null;
  const tick = () => {
    runAllDueJobs('scheduler').catch(() => undefined);
  };
  const startup = setTimeout(tick, 5000);
  if (typeof startup.unref === 'function') startup.unref();
  const timer = setInterval(tick, 60_000);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}
