import express from 'express';
import { driver, insertRow, one, query, tx, type Row } from '../db.js';
import { grantRole, logActivity, requireAdmin, requireSuperAdmin, revokeRole } from '../auth.js';
import { config } from '../config.js';
import {
  ensureEngagementActors,
  ensureJobRows,
  getEngagementSettings,
  JOB_LABELS,
  JOB_NAMES,
  runJob,
  type JobName,
} from '../jobs.js';
import { notifyAdmins, notifyCompanyFollowers, notifyUser, type NotificationType } from '../notify.js';
import { escapeLike, fail, isEmail, now, pageParams, queryString, safeJson, uniqueSlug, uuid } from '../util.js';
import { clientIntegrations, mediaUrl, requireUuidParam } from './helpers.js';
import { applyOrderStatus, getShopSettings, paymentsAvailable } from './shop.js';

export const adminRouter = express.Router();

// ------------------------------------------------------------------ helpers
const paged = (items: Row[], total: number, page: number, limit: number) => ({
  items,
  total,
  page,
  page_size: limit,
  pages: Math.max(1, Math.ceil(total / limit)),
});

const clamp = (value: unknown, fallback: number, min: number, max: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};
const clampInt = (value: unknown, fallback: number, min: number, max: number): number => Math.trunc(clamp(value, fallback, min, max));

type SettingKey = 'platform' | 'invite' | 'shop' | 'engagement' | 'luven';
const SETTING_KEYS: SettingKey[] = ['platform', 'invite', 'shop', 'engagement', 'luven'];

const SETTING_DEFAULTS: Record<SettingKey, Record<string, any>> = {
  platform: {
    site_name: 'K-VERSE',
    operator: 'K-ENTERTAINMENT',
    tagline: 'Your company. Your artists. Your community. One K-VERSE.',
    announcement_bar: '',
    support_email: '',
    registration_open: true,
    community_posting_open: true,
    maintenance_mode: false,
  },
  invite: {
    enabled: true,
    heading: "YOU'RE INVITED TO JOIN K-VERSE!",
    body: "K-ENTERTAINMENT invites entertainment companies, agencies, and independent labels to become part of K-VERSE.\n\nGet your own free company website, manage your artists, publish releases and announcements, and grow your community—all in one platform.\n\nYou can continue using Discord while building your company's presence on K-VERSE.\n\nInterested? Submit your Company Application today!\n\nWe look forward to welcoming you to K-VERSE.",
    cta_label: 'Submit your Company Application',
  },
  shop: {
    enabled: true,
    currency: 'USD',
  },
  engagement: {
    enabled: true,
    interval_minutes: 15,
    max_per_run: 6,
    like_rate: 0.65,
    comment_rate: 0.35,
    min_delay_minutes: 5,
    max_delay_minutes: 180,
    active_utc_start: 0,
    active_utc_end: 24,
    max_actions_per_user_per_day: 12,
    max_likes_per_post: 3,
    max_comments_per_post: 1,
    lookback_hours: 48,
    actor_pool_size: 10,
    comment_templates: [
      'This is amazing — congrats to the team!',
      'Been waiting for this all week.',
      'The styling here is unreal.',
      'Adding this straight to my playlist.',
    ],
  },
  luven: {
    featured: true,
    headline: 'LUVEN',
    tagline: 'Featured artist of K-VERSE',
    spotlight_note: '',
  },
};

async function settingValue(key: SettingKey): Promise<Record<string, any>> {
  const row = await one('select value from platform_settings where key = $1', [key]);
  return { ...SETTING_DEFAULTS[key], ...safeJson<Record<string, any>>(row?.value, {}) };
}

function sanitizeSetting(key: SettingKey, input: Record<string, unknown>, current: Record<string, any>): Record<string, any> {
  const src: Record<string, any> = { ...current, ...input };
  const text = (value: unknown, max: number, fallback: string): string =>
    typeof value === 'string' ? value.trim().slice(0, max) : fallback;
  const flag = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback);

  if (key === 'platform') {
    const supportEmail = text(src.support_email, 120, String(current.support_email ?? ''));
    if (supportEmail && !isEmail(supportEmail)) fail(400, 'Support email must be a valid email address', { support_email: 'invalid' });
    return {
      site_name: text(src.site_name, 60, 'K-VERSE') || 'K-VERSE',
      operator: text(src.operator, 60, 'K-ENTERTAINMENT') || 'K-ENTERTAINMENT',
      tagline: text(src.tagline, 160, String(current.tagline ?? '')),
      announcement_bar: text(src.announcement_bar, 240, ''),
      support_email: supportEmail,
      registration_open: flag(src.registration_open, true),
      community_posting_open: flag(src.community_posting_open, true),
      maintenance_mode: flag(src.maintenance_mode, false),
    };
  }

  if (key === 'invite') {
    const heading = text(src.heading, 120, '');
    const body = text(src.body, 3000, '');
    if (heading.length < 3) fail(400, 'Invitation heading is required', { heading: 'required' });
    if (body.length < 20) fail(400, 'Invitation body must be at least 20 characters', { body: 'too_short' });
    return {
      enabled: flag(src.enabled, true),
      heading,
      body,
      cta_label: text(src.cta_label, 40, 'Submit your Company Application') || 'Submit your Company Application',
    };
  }

  if (key === 'shop') {
    return {
      enabled: flag(src.enabled, true),
      currency: text(src.currency, 3, 'USD').toUpperCase() || 'USD',
    };
  }

  if (key === 'luven') {
    return {
      featured: flag(src.featured, true),
      headline: text(src.headline, 120, 'LUVEN') || 'LUVEN',
      tagline: text(src.tagline, 200, ''),
      spotlight_note: text(src.spotlight_note, 600, ''),
    };
  }

  // engagement
  const rawTemplates = Array.isArray(src.comment_templates) ? src.comment_templates : current.comment_templates;
  const templates = (Array.isArray(rawTemplates) ? rawTemplates : [])
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.trim().slice(0, 300))
    .filter((t) => t.length > 1)
    .slice(0, 40);
  if (templates.length === 0) fail(400, 'Add at least one comment template', { comment_templates: 'required' });
  const minDelay = clampInt(src.min_delay_minutes, 5, 0, 1440);
  const maxDelay = clampInt(src.max_delay_minutes, 180, minDelay, 4320);
  return {
    enabled: flag(src.enabled, true),
    interval_minutes: clampInt(src.interval_minutes, 15, 1, 1440),
    max_per_run: clampInt(src.max_per_run, 6, 0, 50),
    like_rate: clamp(src.like_rate, 0.65, 0, 1),
    comment_rate: clamp(src.comment_rate, 0.35, 0, 1),
    min_delay_minutes: minDelay,
    max_delay_minutes: maxDelay,
    active_utc_start: clampInt(src.active_utc_start, 0, 0, 23),
    active_utc_end: clampInt(src.active_utc_end, 24, 1, 24),
    max_actions_per_user_per_day: clampInt(src.max_actions_per_user_per_day, 12, 0, 200),
    max_likes_per_post: clampInt(src.max_likes_per_post, 3, 0, 20),
    max_comments_per_post: clampInt(src.max_comments_per_post, 1, 0, 10),
    lookback_hours: clampInt(src.lookback_hours, 48, 1, 168),
    actor_pool_size: clampInt(src.actor_pool_size, 10, 1, 40),
    comment_templates: templates,
  };
}

// ------------------------------------------------------------------ overview & analytics
adminRouter.get('/admin/overview', async (req, res) => {
  requireAdmin(req);
  await ensureJobRows();
  const [
    users,
    companies,
    pendingApps,
    artists,
    groups,
    releases,
    announcements,
    events,
    posts,
    reports,
    orders,
    sales,
    media,
    recentApps,
    recentUsers,
    jobs,
    runs,
    activity,
  ] = await Promise.all([
    one<{ c: number }>('select count(*)::int as c from users where is_automated = false'),
    one<{ c: number }>("select count(*)::int as c from companies where status = 'approved'"),
    one<{ c: number }>("select count(*)::int as c from company_applications where status in ('pending','under_review')"),
    one<{ c: number }>("select count(*)::int as c from artists where status = 'published'"),
    one<{ c: number }>("select count(*)::int as c from groups where status = 'published'"),
    one<{ c: number }>("select count(*)::int as c from releases where status = 'published'"),
    one<{ c: number }>("select count(*)::int as c from announcements where status = 'published'"),
    one<{ c: number }>("select count(*)::int as c from events where status = 'published'"),
    one<{ c: number }>("select count(*)::int as c from community_posts where status = 'published'"),
    one<{ c: number }>("select count(*)::int as c from post_reports where status = 'open'"),
    one<{ c: number; pending: number }>(
      "select count(*)::int as c, count(*) filter (where status = 'pending_payment')::int as pending from orders",
    ),
    one<{ gross: number; net: number; c: number }>(
      'select coalesce(sum(gross_cents),0)::int as gross, coalesce(sum(net_cents),0)::int as net, count(*)::int as c from sales',
    ),
    one<{ c: number; bytes: string }>(
      'select count(*)::int as c, coalesce(sum(size_bytes),0)::bigint as bytes from media',
    ),
    query(
      `select a.id, a.company_name, a.status, a.created_at, u.email as applicant_email
         from company_applications a join users u on u.id = a.applicant_user_id
        order by a.created_at desc limit 6`,
    ),
    query(
      `select u.id, u.email, u.created_at, p.display_name
         from users u left join profiles p on p.user_id = u.id
        where u.is_automated = false
        order by u.created_at desc limit 6`,
    ),
    query('select name, last_run_at, last_status, last_error from scheduled_jobs order by name asc'),
    query('select id, name, status, trigger, started_at, finished_at, error from job_runs order by started_at desc limit 8'),
    query(
      `select l.id, l.action, l.entity_type, l.created_at, p.display_name as actor_name, u.email as actor_email
         from activity_logs l left join users u on u.id = l.user_id left join profiles p on p.user_id = l.user_id
        order by l.created_at desc limit 10`,
    ),
  ]);

  res.json({
    stats: {
      users: users?.c ?? 0,
      companies: companies?.c ?? 0,
      pending_applications: pendingApps?.c ?? 0,
      artists: artists?.c ?? 0,
      groups: groups?.c ?? 0,
      releases: releases?.c ?? 0,
      announcements: announcements?.c ?? 0,
      events: events?.c ?? 0,
      community_posts: posts?.c ?? 0,
      open_reports: reports?.c ?? 0,
      orders: orders?.c ?? 0,
      pending_orders: orders?.pending ?? 0,
      sales_count: sales?.c ?? 0,
      gross_cents: sales?.gross ?? 0,
      net_cents: sales?.net ?? 0,
      media_count: media?.c ?? 0,
      media_bytes: Number(media?.bytes ?? 0),
    },
    recent_applications: recentApps,
    recent_users: recentUsers,
    jobs,
    recent_job_runs: runs,
    recent_activity: activity,
    integrations: clientIntegrations(),
    database: driver(),
  });
});

adminRouter.get('/admin/analytics', async (req, res) => {
  requireAdmin(req);
  const [growth, roleSplit, topCompanies, topReleases, topArtists, engagement, dailyPosts] = await Promise.all([
    query(
      `select to_char(d.day, 'YYYY-MM-DD') as day,
              (select count(*)::int from users u where u.is_automated = false and u.created_at >= d.day and u.created_at < d.day + interval '1 day') as users,
              (select count(*)::int from community_posts p where p.created_at >= d.day and p.created_at < d.day + interval '1 day') as posts,
              (select count(*)::int from orders o where o.created_at >= d.day and o.created_at < d.day + interval '1 day') as orders
         from generate_series(now() - interval '13 days', now(), interval '1 day') as d(day)
        order by d.day asc`,
    ),
    query(
      `select ur.role, count(*)::int as users from user_roles ur group by ur.role order by users desc`,
    ),
    query(
      `select c.id, c.name, c.slug, c.featured,
              (select count(*)::int from follows f where f.target_type = 'company' and f.target_id = c.id) as followers,
              (select coalesce(sum(p.like_count + p.comment_count + p.share_count), 0)::int from community_posts p where p.company_id = c.id) as engagement,
              (select count(*)::int from orders o where o.company_id = c.id and o.status in ('paid','fulfilled')) as paid_orders
         from companies c where c.status = 'approved'
        order by followers desc, engagement desc limit 10`,
    ),
    query(
      `select r.id, r.title, r.slug, r.views, r.like_count, c.name as company_name
         from releases r join companies c on c.id = r.company_id
        where r.status = 'published' order by r.views desc, r.like_count desc limit 10`,
    ),
    query(
      `select a.id, a.stage_name as name, a.slug, a.views, a.followers, c.name as company_name
         from artists a join companies c on c.id = a.company_id
        where a.status = 'published' order by a.views desc, a.followers desc limit 10`,
    ),
    one<{ likes: number; comments: number; shares: number; posts: number }>(
      `select coalesce(sum(like_count),0)::int as likes, coalesce(sum(comment_count),0)::int as comments,
              coalesce(sum(share_count),0)::int as shares, count(*)::int as posts
         from community_posts where status = 'published'`,
    ),
    query(
      `select count(*)::int as total,
              count(*) filter (where is_automated = true)::int as automated,
              count(distinct author_user_id)::int as authors,
              min(created_at) as first_post, max(created_at) as last_post
         from community_posts`,
    ),
  ]);

  res.json({
    growth,
    role_split: roleSplit,
    top_companies: topCompanies,
    top_releases: topReleases,
    top_artists: topArtists,
    engagement: engagement ?? { likes: 0, comments: 0, shares: 0, posts: 0 },
    community: dailyPosts[0] ?? null,
  });
});

// ------------------------------------------------------------------ users
adminRouter.get('/admin/users', async (req, res) => {
  requireAdmin(req);
  const { limit, offset, page } = pageParams(req, 20);
  const q = queryString(req, 'q', 120).trim();
  const status = queryString(req, 'status', 20);
  const role = queryString(req, 'role', 40);
  const params: unknown[] = [];
  const conds: string[] = [];
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    conds.push(`(u.email ilike $${params.length} escape '\\' or coalesce(p.display_name,'') ilike $${params.length} escape '\\' or coalesce(p.handle,'') ilike $${params.length} escape '\\')`);
  }
  if (status && ['active', 'suspended', 'disabled'].includes(status)) {
    params.push(status);
    conds.push(`u.status = $${params.length}`);
  }
  if (role) {
    params.push(role);
    conds.push(`exists (select 1 from user_roles ur2 where ur2.user_id = u.id and ur2.role = $${params.length})`);
  }
  const where = conds.length ? `where ${conds.join(' and ')}` : '';
  const from = 'from users u left join profiles p on p.user_id = u.id';
  const total = await one<{ c: number }>(`select count(*)::int as c ${from} ${where}`, params);
  const items = await query(
    `select u.id, u.email, u.status, u.email_verified_at, u.last_login_at, u.created_at,
            p.display_name, p.handle, p.avatar_media_id,
            (select coalesce(array_agg(ur.role order by ur.role), '{}') from user_roles ur where ur.user_id = u.id) as roles,
            (select count(*)::int from follows f where f.follower_user_id = u.id) as following_count,
            (select count(*)::int from community_posts cp where cp.author_user_id = u.id) as post_count
       ${from} ${where} order by u.created_at desc limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, limit, offset],
  );
  res.json(paged(items.map((u) => ({ ...u, avatar_url: mediaUrl(u.avatar_media_id) })), total?.c ?? 0, page, limit));
});

adminRouter.patch('/admin/users/:id', async (req, res) => {
  const actor = requireAdmin(req);
  const id = requireUuidParam(req.params.id, 'user');
  const user = await one('select id, email, status from users where id = $1', [id]);
  if (!user) fail(404, 'User not found');
  const status = String(req.body?.status ?? '');
  if (!['active', 'suspended', 'disabled'].includes(status)) fail(400, 'Status must be active, suspended or disabled');
  if (id === actor.id && status !== 'active') fail(400, 'You cannot suspend or disable your own account');
  if (status !== 'active') {
    const superCount = await one<{ c: number }>(
      `select count(*)::int as c from user_roles ur join users u on u.id = ur.user_id
        where ur.role = 'super_admin' and u.status = 'active' and u.id <> $1`,
      [id],
    );
    const targetIsSuper = await one(
      `select 1 from user_roles where user_id = $1 and role = 'super_admin' limit 1`,
      [id],
    );
    if (targetIsSuper && (superCount?.c ?? 0) === 0) fail(400, 'At least one active super administrator must remain');
  }
  await query('update users set status = $2, updated_at = now() where id = $1', [id, status]);
  if (status !== 'active') {
    await query('update user_sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [id]);
  }
  await logActivity(actor.id, 'user.status', 'user', id, { status }, req.ip);
  await notifyUser(id, {
    type: 'admin_notice',
    title: status === 'active' ? 'Your account has been restored' : 'Your account has been restricted',
    body:
      status === 'active'
        ? 'Your K-VERSE account is active again.'
        : 'An administrator restricted your K-VERSE account. Contact platform support if you believe this is a mistake.',
    link: '/account',
  });
  res.json({ ok: true, status });
});

adminRouter.post('/admin/users/:id/roles', async (req, res) => {
  const actor = requireAdmin(req);
  const id = requireUuidParam(req.params.id, 'user');
  const user = await one('select id, email from users where id = $1', [id]);
  if (!user) fail(404, 'User not found');
  const role = String(req.body?.role ?? '');
  const action = String(req.body?.action ?? 'grant');
  if (role === 'super_admin') requireSuperAdmin(req);
  const allowed = ['super_admin', 'platform_admin', 'company_owner', 'company_staff', 'artist', 'user'];
  if (!allowed.includes(role)) fail(400, 'Invalid role');
  if (!['grant', 'revoke'].includes(action)) fail(400, 'Action must be grant or revoke');
  if (action === 'revoke' && id === actor.id && (role === 'super_admin' || role === 'platform_admin')) {
    fail(400, 'You cannot remove your own administrator role');
  }
  if (action === 'revoke' && role === 'super_admin') {
    const remaining = await one<{ c: number }>(
      `select count(*)::int as c from user_roles ur join users u on u.id = ur.user_id
        where ur.role = 'super_admin' and u.status = 'active' and u.id <> $1`,
      [id],
    );
    if ((remaining?.c ?? 0) === 0) fail(400, 'At least one active super administrator must remain');
  }
  if (action === 'grant') {
    await grantRole(id, role);
  } else {
    await revokeRole(id, role);
  }
  await logActivity(actor.id, `user.role_${action}`, 'user', id, { role }, req.ip);
  res.json({ ok: true });
});

// ------------------------------------------------------------------ company applications
adminRouter.get('/admin/applications', async (req, res) => {
  requireAdmin(req);
  const { limit, offset, page } = pageParams(req, 20);
  const q = queryString(req, 'q', 120).trim();
  const status = queryString(req, 'status', 30);
  const params: unknown[] = [];
  const conds: string[] = [];
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    conds.push(`(a.company_name ilike $${params.length} escape '\\' or coalesce(a.contact_email,'') ilike $${params.length} escape '\\' or u.email ilike $${params.length} escape '\\')`);
  }
  if (status && ['pending', 'under_review', 'approved', 'rejected'].includes(status)) {
    params.push(status);
    conds.push(`a.status = $${params.length}`);
  }
  const where = conds.length ? `where ${conds.join(' and ')}` : '';
  const from = `from company_applications a join users u on u.id = a.applicant_user_id left join profiles p on p.user_id = a.applicant_user_id`;
  const total = await one<{ c: number }>(`select count(*)::int as c ${from} ${where}`, params);
  const items = await query(
    `select a.*, u.email as applicant_email, p.display_name as applicant_name, p.handle as applicant_handle
       ${from} ${where} order by a.created_at desc limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, limit, offset],
  );
  res.json(
    paged(
      items.map((a) => ({
        ...a,
        logo_url: mediaUrl(a.logo_media_id),
        banner_url: mediaUrl(a.banner_media_id),
      })),
      total?.c ?? 0,
      page,
      limit,
    ),
  );
});

adminRouter.get('/admin/applications/:id', async (req, res) => {
  requireAdmin(req);
  const id = requireUuidParam(req.params.id, 'application');
  const row = await one(
    `select a.*, u.email as applicant_email, p.display_name as applicant_name, p.handle as applicant_handle, p.bio as applicant_bio
       from company_applications a join users u on u.id = a.applicant_user_id left join profiles p on p.user_id = a.applicant_user_id
      where a.id = $1`,
    [id],
  );
  if (!row) fail(404, 'Application not found');
  res.json({
    application: {
      ...row,
      logo_url: mediaUrl(row.logo_media_id),
      banner_url: mediaUrl(row.banner_media_id),
    },
  });
});

adminRouter.patch('/admin/applications/:id/status', async (req, res) => {
  const actor = requireAdmin(req);
  const id = requireUuidParam(req.params.id, 'application');
  const app = await one('select * from company_applications where id = $1', [id]);
  if (!app) fail(404, 'Application not found');

  const next = String(req.body?.status ?? '');
  const notes = typeof req.body?.review_notes === 'string' ? req.body.review_notes.trim().slice(0, 2000) : null;
  if (!['under_review', 'approved', 'rejected'].includes(next)) {
    fail(400, 'Status must be under_review, approved or rejected');
  }
  if (!['pending', 'under_review'].includes(app.status)) {
    fail(409, 'Only pending or under-review applications can be updated');
  }
  if (next === 'rejected' && !notes) {
    fail(400, 'Review notes are required when rejecting an application', { review_notes: 'required' });
  }
  if (app.status === 'under_review' && next === 'under_review') fail(409, 'Application is already under review');

  if (next === 'under_review') {
    await query(
      `update company_applications set status = 'under_review', review_notes = coalesce($2, review_notes), reviewed_by = $3, updated_at = now() where id = $1`,
      [id, notes, actor.id],
    );
    await notifyUser(app.applicant_user_id, {
      type: 'application_status',
      title: 'Your company application is under review',
      body: `The K-ENTERTAINMENT team is reviewing your application for ${app.company_name}.`,
      link: '/dashboard/application',
    });
    await logActivity(actor.id, 'application.under_review', 'company_application', id, undefined, req.ip);
    return res.json({ ok: true, status: 'under_review' });
  }

  if (next === 'rejected') {
    await query(
      `update company_applications set status = 'rejected', review_notes = $2, reviewed_by = $3, reviewed_at = now(), updated_at = now() where id = $1`,
      [id, notes, actor.id],
    );
    await notifyUser(app.applicant_user_id, {
      type: 'application_rejected',
      title: 'Company application update',
      body: `Your application for ${app.company_name} was not approved this time. Reviewer notes: ${notes}`,
      link: '/dashboard/application',
    });
    await logActivity(actor.id, 'application.rejected', 'company_application', id, { reason: notes }, req.ip);
    return res.json({ ok: true, status: 'rejected' });
  }

  // approve
  const applicant = await one('select id, email, status from users where id = $1', [app.applicant_user_id]);
  if (!applicant || applicant.status !== 'active') fail(400, 'The applicant account is not active');
  const conflict = await one('select id, name from companies where lower(name) = lower($1) limit 1', [app.company_name]);
  if (conflict) fail(409, 'A company with this name already exists on K-VERSE');

  const ts = now().toISOString();
  const slug = await uniqueSlug('companies', 'slug', String(app.company_name));
  const companyId = await tx(async (q) => {
    const newId = uuid();
    await q(
      `insert into companies (id, owner_user_id, name, slug, logo_media_id, banner_media_id, description, about,
                              company_type, country, website, contact_email, socials, representative_name, status,
                              featured, is_luven, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,'approved',false,false,$15,$15)`,
      [
        newId,
        app.applicant_user_id,
        app.company_name,
        slug,
        app.logo_media_id ?? null,
        app.banner_media_id ?? null,
        app.description ?? null,
        app.about ?? app.description ?? null,
        app.company_type ?? null,
        app.country ?? null,
        app.website ?? null,
        app.contact_email ?? null,
        JSON.stringify(safeJson(app.socials, {})),
        app.representative_name ?? null,
        ts,
      ],
    );
    await q(
      `insert into company_members (id, company_id, user_id, role, status, invited_by, created_at, updated_at)
       values ($1,$2,$3,'owner','active',$4,$5,$5)`,
      [uuid(), newId, app.applicant_user_id, actor.id, ts],
    );
    await q(
      `update company_applications
          set status = 'approved', review_notes = coalesce($2, review_notes), reviewed_by = $3, reviewed_at = now(),
              approved_company_id = $4, updated_at = now()
        where id = $1`,
      [id, notes, actor.id, newId],
    );
    return newId;
  });

  await grantRole(app.applicant_user_id, 'company_owner');
  await notifyUser(app.applicant_user_id, {
    type: 'application_approved',
    title: `${app.company_name} is live on K-VERSE`,
    body: 'Your company application was approved. Your company website and management dashboard are ready.',
    link: `/company/${slug}`,
  });
  await logActivity(actor.id, 'application.approved', 'company_application', id, { company_id: companyId, slug }, req.ip);
  res.json({ ok: true, status: 'approved', company: { id: companyId, slug } });
});

// ------------------------------------------------------------------ companies
adminRouter.get('/admin/companies', async (req, res) => {
  requireAdmin(req);
  const { limit, offset, page } = pageParams(req, 20);
  const q = queryString(req, 'q', 120).trim();
  const status = queryString(req, 'status', 20);
  const params: unknown[] = [];
  const conds: string[] = [];
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    conds.push(`(c.name ilike $${params.length} escape '\\' or c.slug ilike $${params.length} escape '\\' or o.email ilike $${params.length} escape '\\')`);
  }
  if (status && ['approved', 'suspended'].includes(status)) {
    params.push(status);
    conds.push(`c.status = $${params.length}`);
  }
  const where = conds.length ? `where ${conds.join(' and ')}` : '';
  const from = `from companies c join users o on o.id = c.owner_user_id left join profiles p on p.user_id = c.owner_user_id`;
  const total = await one<{ c: number }>(`select count(*)::int as c ${from} ${where}`, params);
  const items = await query(
    `select c.id, c.name, c.slug, c.status, c.featured, c.is_luven, c.company_type, c.country, c.created_at,
            c.owner_user_id, c.logo_media_id, c.banner_media_id, c.description, c.website, c.contact_email,
            o.email as owner_email, p.display_name as owner_name,
            (select count(*)::int from company_members m where m.company_id = c.id and m.status = 'active') as member_count,
            (select count(*)::int from artists a where a.company_id = c.id) as artist_count,
            (select count(*)::int from releases r where r.company_id = c.id) as release_count,
            (select count(*)::int from follows f where f.target_type = 'company' and f.target_id = c.id) as followers
       ${from} ${where} order by c.created_at desc limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, limit, offset],
  );
  res.json(
    paged(
      items.map((c) => ({ ...c, logo_url: mediaUrl(c.logo_media_id), banner_url: mediaUrl(c.banner_media_id) })),
      total?.c ?? 0,
      page,
      limit,
    ),
  );
});

adminRouter.patch('/admin/companies/:id', async (req, res) => {
  const actor = requireAdmin(req);
  const id = requireUuidParam(req.params.id, 'company');
  const company = await one('select * from companies where id = $1', [id]);
  if (!company) fail(404, 'Company not found');
  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };

  if (typeof req.body?.featured === 'boolean') {
    if (company.is_luven && req.body.featured === false) {
      // LUVEN stays featured; allow but keep luven section independent.
    }
    push('featured', req.body.featured);
  }
  if (company.is_luven) {
    if (req.body?.status === 'suspended') fail(400, 'The featured LUVEN profile cannot be suspended');
  } else if (typeof req.body?.status === 'string') {
    if (!['approved', 'suspended'].includes(req.body.status)) fail(400, 'Status must be approved or suspended');
    push('status', req.body.status);
  }
  if (typeof req.body?.is_luven === 'boolean' && !company.is_luven && req.body.is_luven === true) {
    fail(400, 'The LUVEN profile is managed from the LUVEN module');
  }
  if (sets.length === 0) fail(400, 'No supported fields to update');

  params.push(now().toISOString());
  const tsIdx = params.length;
  params.push(id);
  await query(`update companies set ${sets.join(', ')}, updated_at = $${tsIdx} where id = $${params.length}`, params);

  if (req.body?.status === 'suspended' && company.status !== 'suspended') {
    await notifyUser(company.owner_user_id, {
      type: 'admin_notice',
      title: `${company.name} has been suspended`,
      body: 'Your company presence on K-VERSE is suspended. Contact platform support for details.',
      link: '/dashboard',
    });
  }
  if (req.body?.status === 'approved' && company.status === 'suspended') {
    await notifyUser(company.owner_user_id, {
      type: 'admin_notice',
      title: `${company.name} has been restored`,
      body: 'Your company presence on K-VERSE is active again.',
      link: `/company/${company.slug}`,
    });
  }
  await logActivity(actor.id, 'admin.company_update', 'company', id, {
    featured: req.body?.featured,
    status: req.body?.status,
  }, req.ip);
  const updated = await one('select * from companies where id = $1', [id]);
  res.json({
    ok: true,
    company: { ...updated, logo_url: mediaUrl(updated?.logo_media_id), banner_url: mediaUrl(updated?.banner_media_id) },
  });
});

adminRouter.post('/admin/companies/:id/transfer', async (req, res) => {
  const actor = requireAdmin(req);
  const id = requireUuidParam(req.params.id, 'company');
  const company = await one('select * from companies where id = $1', [id]);
  if (!company) fail(404, 'Company not found');
  if (company.is_luven) fail(400, 'The LUVEN profile owner cannot be changed');
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!email || !isEmail(email)) fail(400, 'Enter the email of an existing K-VERSE account', { email: 'invalid' });
  const target = await one('select id, email, status from users where lower(email) = $1 limit 1', [email]);
  if (!target) fail(404, 'No K-VERSE account uses that email');
  if (target.status !== 'active') fail(400, 'The new owner account is not active');
  if (target.id === company.owner_user_id) fail(400, 'That user already owns this company');

  const ts = now().toISOString();
  await tx(async (q) => {
    await q('update companies set owner_user_id = $2, updated_at = $3 where id = $1', [id, target.id, ts]);
    const existing = await q('select id from company_members where company_id = $1 and user_id = $2', [id, target.id]);
    if (existing.length > 0) {
      await q(`update company_members set role = 'owner', status = 'active', updated_at = $3 where company_id = $1 and user_id = $2`, [id, target.id, ts]);
    } else {
      await q(
        `insert into company_members (id, company_id, user_id, role, status, invited_by, created_at, updated_at)
         values ($1,$2,$3,'owner','active',$4,$5,$5)`,
        [uuid(), id, target.id, actor.id, ts],
      );
    }
    await q(`update company_members set role = 'admin', updated_at = $3 where company_id = $1 and user_id = $2 and role = 'owner'`, [id, company.owner_user_id, ts]);
  });
  await grantRole(target.id, 'company_owner');
  const stillOwner = await one('select 1 from companies where owner_user_id = $1 limit 1', [company.owner_user_id]);
  if (!stillOwner) await revokeRole(String(company.owner_user_id), 'company_owner');

  await notifyUser(target.id, {
    type: 'admin_notice',
    title: `You now own ${company.name} on K-VERSE`,
    body: 'Platform administration transferred company ownership to your account.',
    link: '/dashboard',
  });
  await notifyUser(String(company.owner_user_id), {
    type: 'admin_notice',
    title: `${company.name} ownership changed`,
    body: 'Ownership of this company was transferred by platform administration. You remain listed as staff unless removed.',
    link: '/account',
  });
  await logActivity(actor.id, 'admin.company_transfer', 'company', id, { to: target.email }, req.ip);
  res.json({ ok: true });
});

// ------------------------------------------------------------------ moderation
adminRouter.get('/admin/moderation', async (req, res) => {
  requireAdmin(req);
  const { limit, offset, page } = pageParams(req, 20);
  const status = queryString(req, 'status', 20);
  const params: unknown[] = [];
  const conds: string[] = [];
  if (status && ['open', 'resolved', 'dismissed'].includes(status)) {
    params.push(status);
    conds.push(`r.status = $${params.length}`);
  }
  const where = conds.length ? `where ${conds.join(' and ')}` : '';
  const from = `from post_reports r
      join community_posts p on p.id = r.post_id
      left join profiles pa on pa.user_id = p.author_user_id
      left join users ua on ua.id = p.author_user_id
      left join profiles rr on rr.user_id = r.reporter_user_id`;
  const total = await one<{ c: number }>(`select count(*)::int as c ${from} ${where}`, params);
  const items = await query(
    `select r.id, r.post_id, r.reason, r.notes, r.status, r.created_at, r.resolved_at,
            left(p.content, 400) as post_excerpt, p.status as post_status, p.like_count, p.comment_count,
            coalesce(pa.display_name, ua.email, 'Deleted user') as post_author,
            pa.handle as post_author_handle,
            coalesce(rr.display_name, 'Member') as reporter_name
       ${from} ${where} order by case when r.status = 'open' then 0 else 1 end, r.created_at desc
      limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, limit, offset],
  );
  const openCount = await one<{ c: number }>("select count(*)::int as c from post_reports where status = 'open'");
  res.json({ ...paged(items, total?.c ?? 0, page, limit), open_count: openCount?.c ?? 0 });

  void status;
});

adminRouter.patch('/admin/reports/:id', async (req, res) => {
  const actor = requireAdmin(req);
  const id = requireUuidParam(req.params.id, 'report');
  const report = await one('select * from post_reports where id = $1', [id]);
  if (!report) fail(404, 'Report not found');
  const next = String(req.body?.status ?? 'resolved');
  if (!['open', 'resolved', 'dismissed'].includes(next)) fail(400, 'Status must be open, resolved or dismissed');
  const removePost = req.body?.remove_post === true;

  if (removePost) {
    const post = await one('select id, author_user_id, content, status from community_posts where id = $1', [report.post_id]);
    if (!post) fail(404, 'Reported post no longer exists');
    await query(`update community_posts set status = 'removed', updated_at = now() where id = $1`, [post.id]);
    await query(
      `update post_reports set status = 'resolved', resolved_by = $2, resolved_at = now() where post_id = $1 and status = 'open'`,
      [post.id, actor.id],
    );
    await notifyUser(String(post.author_user_id), {
      type: 'admin_notice',
      title: 'A community post was removed',
      body: 'One of your community posts was removed after review by K-VERSE moderation.',
      link: '/community',
    });
  } else {
    await query(
      `update post_reports
          set status = $2,
              resolved_by = case when $2 = 'open' then null else $3 end,
              resolved_at = case when $2 = 'open' then null else now() end
        where id = $1`,
      [id, next, actor.id],
    );
  }
  await logActivity(actor.id, 'moderation.report', 'post_report', id, { status: next, remove_post: removePost, post_id: report.post_id }, req.ip);
  res.json({ ok: true, status: removePost ? 'resolved' : next, post_removed: removePost });
});

// ------------------------------------------------------------------ community spotlight (admin view)
adminRouter.get('/admin/community', async (req, res) => {
  requireAdmin(req);
  const { limit, offset, page } = pageParams(req, 20);
  const status = queryString(req, 'status', 20);
  const automated = queryString(req, 'automated', 10);
  const params: unknown[] = [];
  const conds: string[] = [];
  if (status && ['published', 'removed'].includes(status)) {
    params.push(status);
    conds.push(`p.status = $${params.length}`);
  }
  if (automated === 'true' || automated === 'false') {
    params.push(automated === 'true');
    conds.push(`p.is_automated = $${params.length}`);
  }
  const where = conds.length ? `where ${conds.join(' and ')}` : '';
  const from = `from community_posts p join users u on u.id = p.author_user_id left join profiles pr on pr.user_id = p.author_user_id`;
  const total = await one<{ c: number }>(`select count(*)::int as c ${from} ${where}`, params);
  const items = await query(
    `select p.id, p.author_user_id, p.content, p.status, p.is_automated, p.like_count, p.comment_count, p.share_count,
            p.created_at, pr.display_name as author_name, pr.handle as author_handle, u.email as author_email,
            (select count(*)::int from post_reports r where r.post_id = p.id and r.status = 'open') as open_reports
       ${from} ${where} order by p.created_at desc limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, limit, offset],
  );
  res.json(paged(items, total?.c ?? 0, page, limit));
});

// ------------------------------------------------------------------ LUVEN
adminRouter.get('/admin/luven', async (req, res) => {
  requireAdmin(req);
  const settings = await settingValue('luven');
  const company = await one('select * from companies where is_luven = true order by created_at asc limit 1');
  if (!company) return res.json({ luven: null, settings });
  const [artists, releases, announcements, media, followerStats] = await Promise.all([
    query(
      `select a.id, a.stage_name as name, a.slug, a.featured, a.status, a.views, a.profile_media_id
         from artists a where a.company_id = $1 order by a.featured desc, a.stage_name asc limit 24`,
      [company.id],
    ),
    query(
      `select r.id, r.title, r.slug, r.featured, r.status, r.views, r.release_date, r.cover_media_id
         from releases r where r.company_id = $1 order by r.release_date desc nulls last limit 24`,
      [company.id],
    ),
    query(
      `select t.id, t.title, t.slug, t.status, t.published_at from announcements t
        where t.company_id = $1 order by t.published_at desc nulls last limit 12`,
      [company.id],
    ),
    query('select id, kind, title, folder, created_at from media where company_id = $1 order by created_at desc limit 24', [
      company.id,
    ]),
    one<{ followers: number; posts: number; likes: number }>(
      `select (select count(*)::int from follows f where f.target_type = 'company' and f.target_id = $1) as followers,
              (select count(*)::int from community_posts p where p.company_id = $1 and p.status = 'published') as posts,
              (select coalesce(sum(p.like_count),0)::int from community_posts p where p.company_id = $1 and p.status = 'published') as likes`,
      [company.id],
    ),
  ]);
  res.json({
    settings,
    company: {
      id: company.id,
      name: company.name,
      slug: company.slug,
      description: company.description,
      about: company.about,
      country: company.country,
      company_type: company.company_type,
      website: company.website,
      contact_email: company.contact_email,
      socials: safeJson(company.socials, {}),
      logo_media_id: company.logo_media_id,
      banner_media_id: company.banner_media_id,
      logo_url: mediaUrl(company.logo_media_id),
      banner_url: mediaUrl(company.banner_media_id),
      featured: company.featured,
      status: company.status,
      updated_at: company.updated_at,
    },
    artists: artists.map((a) => ({ ...a, image_url: mediaUrl(a.profile_media_id) })),
    releases: releases.map((r) => ({ ...r, cover_url: mediaUrl(r.cover_media_id) })),
    announcements,
    media: media.map((m) => ({ ...m, url: mediaUrl(m.id) })),
    stats: followerStats ?? { followers: 0, posts: 0, likes: 0 },
  });
});

adminRouter.patch('/admin/luven', async (req, res) => {
  const actor = requireAdmin(req);
  const company = await one('select * from companies where is_luven = true order by created_at asc limit 1');
  if (!company) fail(404, 'LUVEN profile is not initialized');

  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  const body = req.body ?? {};
  if (typeof body.description === 'string') push('description', body.description.trim().slice(0, 2000));
  if (typeof body.about === 'string') push('about', body.about.trim().slice(0, 6000));
  if (typeof body.country === 'string') push('country', body.country.trim().slice(0, 80));
  if (typeof body.website === 'string') {
    const website = body.website.trim().slice(0, 300);
    if (website && !/^https?:\/\//i.test(website)) fail(400, 'Website must start with http:// or https://', { website: 'invalid' });
    push('website', website || null);
  }
  if (typeof body.contact_email === 'string') {
    const email = body.contact_email.trim().toLowerCase().slice(0, 160);
    if (email && !isEmail(email)) fail(400, 'Contact email is invalid', { contact_email: 'invalid' });
    push('contact_email', email || null);
  }
  if (body.logo_media_id === null || typeof body.logo_media_id === 'string') {
    push('logo_media_id', body.logo_media_id || null);
  }
  if (body.banner_media_id === null || typeof body.banner_media_id === 'string') {
    push('banner_media_id', body.banner_media_id || null);
  }
  if (body.socials && typeof body.socials === 'object' && !Array.isArray(body.socials)) {
    push('socials', JSON.stringify(safeJson(body.socials, {})));
  }
  if (typeof body.featured === 'boolean') push('featured', body.featured);

  if (sets.length > 0) {
    params.push(now().toISOString());
    const tsIdx = params.length;
    params.push(company.id);
    await query(`update companies set ${sets.join(', ')}, updated_at = $${tsIdx} where id = $${params.length}`, params);
  }

  let settings: Record<string, any> | undefined;
  if (body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)) {
    const current = await settingValue('luven');
    settings = sanitizeSetting('luven', body.settings as Record<string, unknown>, current);
    await query(
      `insert into platform_settings (key, value, updated_by, updated_at) values ('luven', $1, $2, now())
       on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
      [JSON.stringify(settings), actor.id],
    );
  }
  await logActivity(actor.id, 'admin.luven_update', 'company', company.id, { fields: Object.keys(body).slice(0, 20) }, req.ip);
  res.json({ ok: true, settings: settings ?? (await settingValue('luven')) });
});

adminRouter.post('/admin/luven/feature', async (req, res) => {
  const actor = requireAdmin(req);
  const company = await one('select id from companies where is_luven = true limit 1');
  if (!company) fail(404, 'LUVEN profile is not initialized');
  const type = String(req.body?.type ?? '');
  const id = requireUuidParam(req.body?.id, 'id');
  const featured = req.body?.featured === true;
  const tables: Record<string, string> = { artist: 'artists', release: 'releases' };
  const table = tables[type];
  if (!table) fail(400, 'Type must be artist or release');
  const row = await one(`select id, company_id from ${table} where id = $1`, [id]);
  if (!row) fail(404, 'Record not found');
  if (row.company_id !== company.id) fail(400, 'Only LUVEN records can be highlighted here');
  await query(`update ${table} set featured = $2, updated_at = now() where id = $1`, [id, featured]);
  await logActivity(actor.id, 'admin.luven_feature', table, id, { featured }, req.ip);
  res.json({ ok: true, featured });
});

// ------------------------------------------------------------------ shop & sales
adminRouter.get('/admin/shop', async (req, res) => {
  requireAdmin(req);
  const [settings, stats, productCount, orderCount, totals, lowStock] = await Promise.all([
    getShopSettings(),
    Promise.resolve(null),
    one<{ c: number }>('select count(*)::int as c from products'),
    one<{ c: number }>(
      "select count(*)::int as c from orders where status in ('paid','fulfilled')",
    ),
    one<{ gross: number; net: number; fees: number; sales: number }>(
      'select coalesce(sum(gross_cents),0)::int as gross, coalesce(sum(net_cents),0)::int as net, coalesce(sum(fee_cents),0)::int as fees, count(*)::int as sales from sales',
    ),
    query(
      `select p.id, p.name, p.inventory, p.status, c.name as company_name
         from products p join companies c on c.id = p.company_id
        where p.status = 'active' and p.inventory <= 5 order by p.inventory asc limit 10`,
    ),
  ]);
  res.json({
    settings,
    payments_configured: Boolean(config.stripeSecretKey),
    checkout_available: paymentsAvailable(settings),
    stats: {
      products: productCount?.c ?? 0,
      paid_orders: orderCount?.c ?? 0,
      sales_count: totals?.sales ?? 0,
      gross_cents: totals?.gross ?? 0,
      net_cents: totals?.net ?? 0,
      fee_cents: totals?.fees ?? 0,
    },
    low_stock: lowStock,
    debug: stats,
  });
});

adminRouter.get('/admin/products', async (req, res) => {
  requireAdmin(req);
  const { limit, offset, page } = pageParams(req, 20);
  const q = queryString(req, 'q', 120).trim();
  const status = queryString(req, 'status', 20);
  const params: unknown[] = [];
  const conds: string[] = [];
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    conds.push(`(p.name ilike $${params.length} escape '\\' or c.name ilike $${params.length} escape '\\')`);
  }
  if (status && ['draft', 'active', 'archived'].includes(status)) {
    params.push(status);
    conds.push(`p.status = $${params.length}`);
  }
  const where = conds.length ? `where ${conds.join(' and ')}` : '';
  const from = 'from products p join companies c on c.id = p.company_id';
  const total = await one<{ c: number }>(`select count(*)::int as c ${from} ${where}`, params);
  const items = await query(
    `select p.*, c.name as company_name, c.slug as company_slug
       ${from} ${where} order by p.created_at desc limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, limit, offset],
  );
  res.json(
    paged(
      items.map((p) => ({ ...p, cover_url: mediaUrl(p.cover_media_id) })),
      total?.c ?? 0,
      page,
      limit,
    ),
  );
});

adminRouter.patch('/admin/products/:id', async (req, res) => {
  const actor = requireAdmin(req);
  const id = requireUuidParam(req.params.id, 'product');
  const product = await one('select * from products where id = $1', [id]);
  if (!product) fail(404, 'Product not found');
  const status = String(req.body?.status ?? '');
  if (!['draft', 'active', 'archived'].includes(status)) fail(400, 'Status must be draft, active or archived');
  await query('update products set status = $2, updated_at = now() where id = $1', [id, status]);
  await logActivity(actor.id, 'admin.product_status', 'product', id, { status }, req.ip);
  res.json({ ok: true, status });
});

adminRouter.get('/admin/orders', async (req, res) => {
  requireAdmin(req);
  const { limit, offset, page } = pageParams(req, 20);
  const q = queryString(req, 'q', 120).trim();
  const status = queryString(req, 'status', 24);
  const params: unknown[] = [];
  const conds: string[] = [];
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    conds.push(`(o.order_number ilike $${params.length} escape '\\' or coalesce(o.customer_email,'') ilike $${params.length} escape '\\' or c.name ilike $${params.length} escape '\\')`);
  }
  if (status && ['pending_payment', 'paid', 'fulfilled', 'cancelled', 'refunded'].includes(status)) {
    params.push(status);
    conds.push(`o.status = $${params.length}`);
  }
  const where = conds.length ? `where ${conds.join(' and ')}` : '';
  const from = 'from orders o join companies c on c.id = o.company_id';
  const total = await one<{ c: number }>(`select count(*)::int as c ${from} ${where}`, params);
  const items = await query(
    `select o.*, c.name as company_name,
            (select count(*)::int from order_items oi where oi.order_id = o.id) as item_count
       ${from} ${where} order by o.created_at desc limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, limit, offset],
  );
  res.json(paged(items, total?.c ?? 0, page, limit));
});

adminRouter.get('/admin/orders/:id', async (req, res) => {
  requireAdmin(req);
  const id = requireUuidParam(req.params.id, 'order');
  const order = await one(
    `select o.*, c.name as company_name, c.slug as company_slug from orders o join companies c on c.id = o.company_id where o.id = $1`,
    [id],
  );
  if (!order) fail(404, 'Order not found');
  const items = await query(
    `select oi.*, p.name as product_name, p.slug as product_slug, p.cover_media_id
       from order_items oi left join products p on p.id = oi.product_id where oi.order_id = $1`,
    [id],
  );
  const sales = await query('select * from sales where order_id = $1 order by recorded_at desc', [id]);
  res.json({
    order,
    items: items.map((i) => ({ ...i, cover_url: mediaUrl(i.cover_media_id) })),
    sales,
  });
});

adminRouter.patch('/admin/orders/:id/status', async (req, res) => {
  const actor = requireAdmin(req);
  const id = requireUuidParam(req.params.id, 'order');
  const order = await one('select * from orders where id = $1', [id]);
  if (!order) fail(404, 'Order not found');
  const next = String(req.body?.status ?? '');
  if (!['fulfilled', 'cancelled', 'refunded'].includes(next)) {
    fail(400, 'Administrators can mark orders fulfilled, cancelled or refunded', { status: 'invalid' });
  }
  if (order.status === next) fail(409, `Order is already ${next}`);
  const restock = req.body?.restock !== false;
  let updated: Row | null = null;
  try {
    updated = await applyOrderStatus(order, next, actor.id, { restock });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Invalid order status change';
    fail(409, message);
  }
  if (!updated) fail(409, 'Invalid order status change');
  if (order.buyer_user_id) {
    await notifyUser(String(order.buyer_user_id), {
      type: 'admin_notice',
      title: `Order ${order.order_number} updated`,
      body: `Your order status is now ${next}.`,
      link: '/shop/orders',
    });
  }
  await logActivity(actor.id, 'admin.order_status', 'order', id, { from: order.status, to: next, restock }, req.ip);
  res.json({ ok: true, order: updated });
});

adminRouter.get('/admin/sales', async (req, res) => {
  requireAdmin(req);
  const { limit, offset, page } = pageParams(req, 20);
  const [totals, byCompany, byMonth, recent, total] = await Promise.all([
    one<{ gross: number; net: number; fees: number; count: number }>(
      'select coalesce(sum(gross_cents),0)::int as gross, coalesce(sum(net_cents),0)::int as net, coalesce(sum(fee_cents),0)::int as fees, count(*)::int as count from sales',
    ),
    query(
      `select c.id, c.name, c.slug,
              coalesce(sum(s.gross_cents),0)::int as gross_cents,
              coalesce(sum(s.net_cents),0)::int as net_cents,
              coalesce(sum(s.fee_cents),0)::int as fee_cents,
              count(s.id)::int as sales_count
         from sales s join companies c on c.id = s.company_id
        group by c.id, c.name, c.slug order by gross_cents desc limit 20`,
    ),
    query(
      `select to_char(recorded_at, 'YYYY-MM') as month,
              coalesce(sum(gross_cents),0)::int as gross_cents,
              count(*)::int as sales_count
         from sales where recorded_at > now() - interval '12 months'
        group by 1 order by 1 asc`,
    ),
    query(
      `select s.id, s.gross_cents, s.fee_cents, s.net_cents, s.currency, s.recorded_at,
              o.order_number, o.customer_email, o.status as order_status, c.name as company_name
         from sales s join orders o on o.id = s.order_id join companies c on c.id = s.company_id
        order by s.recorded_at desc limit $1 offset $2`,
      [limit, offset],
    ),
    one<{ c: number }>('select count(*)::int as c from sales'),
  ]);
  res.json({
    totals: totals ?? { gross: 0, net: 0, fees: 0, count: 0 },
    by_company: byCompany,
    by_month: byMonth,
    recent: paged(recent, total?.c ?? 0, page, limit),
  });
});

// ------------------------------------------------------------------ jobs
adminRouter.get('/admin/jobs', async (req, res) => {
  requireAdmin(req);
  await ensureJobRows();
  const [jobs, runs, runsMeta, engagement] = await Promise.all([
    query('select * from scheduled_jobs order by name asc'),
    query(
      `select jr.id, jr.name, jr.status, jr.trigger, jr.result, jr.error, jr.started_at, jr.finished_at
         from job_runs jr order by jr.started_at desc limit 30`,
    ),
    one<{ c: number }>('select count(*)::int as c from job_runs'),
    getEngagementSettings(),
  ]);
  const byName = new Map(jobs.map((j) => [String(j.name), j]));
  res.json({
    scheduler_running: true,
    cron_endpoint: '/api/cron',
    cron_secret_configured: Boolean(config.cronSecret),
    recommended_schedule: '0 0 * * *',
    jobs: JOB_NAMES.map((name: JobName) => ({
      name,
      label: JOB_LABELS[name],
      ...(byName.get(name) ?? { last_run_at: null, last_status: null, last_error: null }),
    })),
    runs: paged(runs, runsMeta?.c ?? 0, 1, 30),
    engagement,
  });
});

adminRouter.post('/admin/jobs/run-due', async (req, res) => {
  requireAdmin(req);
  const { runAllDueJobs } = await import('../jobs.js');
  const result = await runAllDueJobs('manual', req.body?.force === true);
  await logActivity(req.user!.id, 'jobs.run_due', 'scheduled_jobs', null, { ran: result.ran }, req.ip);
  res.json({ ok: true, ...result });
});

adminRouter.post('/admin/jobs/engagement/actors', async (req, res) => {
  requireAdmin(req);
  const actors = await ensureEngagementActors();
  await logActivity(req.user!.id, 'jobs.engagement_actors', 'users', null, { count: actors.length }, req.ip);
  res.json({ ok: true, count: actors.length });
});

adminRouter.post('/admin/jobs/:name/run', async (req, res) => {
  const actor = requireAdmin(req);
  const name = String(req.params.name);
  if (!(JOB_NAMES as readonly string[]).includes(name)) fail(404, 'Unknown job');
  const result = await runJob(name as JobName, 'manual', actor.id);
  await logActivity(actor.id, 'jobs.run', 'scheduled_jobs', name, { status: result.status }, req.ip);
  res.json({ ok: result.status === 'success', run: result });
});

// ------------------------------------------------------------------ activity logs
adminRouter.get('/admin/logs', async (req, res) => {
  requireAdmin(req);
  const { limit, offset, page } = pageParams(req, 25);
  const action = queryString(req, 'action', 80).trim();
  const entity = queryString(req, 'entity', 60).trim();
  const params: unknown[] = [];
  const conds: string[] = [];
  if (action) {
    params.push(`%${escapeLike(action)}%`);
    conds.push(`l.action ilike $${params.length} escape '\\'`);
  }
  if (entity) {
    params.push(entity);
    conds.push(`l.entity_type = $${params.length}`);
  }
  const where = conds.length ? `where ${conds.join(' and ')}` : '';
  const from = 'from activity_logs l left join users u on u.id = l.user_id left join profiles p on p.user_id = l.user_id';
  const total = await one<{ c: number }>(`select count(*)::int as c ${from} ${where}`, params);
  const items = await query(
    `select l.id, l.user_id, l.action, l.entity_type, l.entity_id, l.meta, l.ip, l.created_at,
            u.email as actor_email, p.display_name as actor_name
       ${from} ${where} order by l.created_at desc limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, limit, offset],
  );
  res.json(paged(items, total?.c ?? 0, page, limit));
});

// ------------------------------------------------------------------ platform settings & health
adminRouter.get('/admin/settings', async (req, res) => {
  requireAdmin(req);
  const entries = await Promise.all(SETTING_KEYS.map(async (key) => [key, await settingValue(key)] as const));
  res.json({
    settings: Object.fromEntries(entries),
    integrations: clientIntegrations(),
    payments_configured: Boolean(config.stripeSecretKey),
    stripe_webhook_configured: Boolean(config.stripeWebhookSecret),
  });
});

adminRouter.put('/admin/settings/:key', async (req, res) => {
  const actor = requireAdmin(req);
  const key = String(req.params.key) as SettingKey;
  if (!SETTING_KEYS.includes(key)) fail(404, 'Unknown settings group');
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : null;
  if (!body) fail(400, 'Settings payload must be a JSON object');
  const current = await settingValue(key);
  const next = sanitizeSetting(key, body, current);
  await query(
    `insert into platform_settings (key, value, updated_by, updated_at) values ($1, $2, $3, now())
     on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
    [key, JSON.stringify(next), actor.id],
  );
  await logActivity(actor.id, 'settings.update', 'platform_settings', null, { key, fields: Object.keys(body).slice(0, 20) }, req.ip);
  if (key === 'platform' && next.maintenance_mode !== current.maintenance_mode) {
    await notifyAdmins({
      type: 'admin_notice',
      title: next.maintenance_mode ? 'Maintenance mode enabled' : 'Maintenance mode disabled',
      body: next.maintenance_mode
        ? 'Administrators switched platform maintenance mode on.'
        : 'Administrators switched platform maintenance mode off.',
      link: '/admin/settings',
    } satisfies Parameters<typeof notifyAdmins>[0]);
  }
  res.json({ key, value: next });
});

adminRouter.get('/admin/health', async (req, res) => {
  requireAdmin(req);
  const [jobs, failedRuns, engagement] = await Promise.all([
    query('select name, last_run_at, last_status, last_error from scheduled_jobs order by name asc'),
    one<{ c: number }>("select count(*)::int as c from job_runs where status = 'error' and started_at > now() - interval '24 hours'"),
    getEngagementSettings(),
  ]);
  res.json({
    database: driver(),
    storage: clientIntegrations().storage,
    integrations: clientIntegrations(),
    jobs,
    failed_runs_24h: failedRuns?.c ?? 0,
    engagement_enabled: engagement.enabled,
    memory_mb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    uptime_seconds: Math.round(process.uptime()),
  });
});

export const _adminInternals = { sanitizeSetting, settingValue, SETTING_DEFAULTS };
export type { NotificationType };
export { notifyCompanyFollowers };
