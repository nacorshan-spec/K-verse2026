import express from 'express';
import { one, query } from '../db.js';
import { config, integrations } from '../config.js';
import { escapeLike, fail, pageParams, queryString, safeJson } from '../util.js';
import { mediaUrl, recordView } from './helpers.js';

export const publicRouter = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ------------------------------------------------------------------ DTO mapping
export function companyDto(c: Record<string, any>) {
  return {
    id: c.id,
    name: c.name,
    slug: c.slug,
    description: c.description ?? '',
    about: c.about ?? '',
    company_type: c.company_type ?? '',
    country: c.country ?? '',
    website: c.website ?? null,
    contact_email: c.contact_email ?? null,
    socials: safeJson(c.socials, {}),
    representative_name: c.representative_name ?? null,
    verified: Boolean(c.verified),
    featured: Boolean(c.featured),
    is_luven: Boolean(c.is_luven),
    logo_url: mediaUrl(c.logo_media_id),
    banner_url: mediaUrl(c.banner_media_id),
    followers: Number(c.followers ?? 0),
    artist_count: c.artist_count !== undefined ? Number(c.artist_count) : undefined,
    group_count: c.group_count !== undefined ? Number(c.group_count) : undefined,
    release_count: c.release_count !== undefined ? Number(c.release_count) : undefined,
    created_at: c.created_at,
    is_following: c.is_following !== undefined ? Boolean(c.is_following) : undefined,
  };
}

export function artistDto(a: Record<string, any>) {
  return {
    id: a.id,
    stage_name: a.stage_name,
    slug: a.slug,
    real_name: a.real_name ?? null,
    bio: a.bio ?? '',
    position: a.position ?? null,
    debut_date: a.debut_date ?? null,
    nationality: a.nationality ?? null,
    socials: safeJson(a.socials, {}),
    featured: Boolean(a.featured),
    views: Number(a.views ?? 0),
    profile_url: mediaUrl(a.profile_media_id),
    cover_url: mediaUrl(a.cover_media_id),
    company_id: a.company_id,
    company_name: a.company_name ?? undefined,
    company_slug: a.company_slug ?? undefined,
    company_logo_url: a.company_logo_media_id ? mediaUrl(a.company_logo_media_id) : undefined,
    groups: a.groups ?? undefined,
    followers: Number(a.followers ?? 0),
    is_following: a.is_following !== undefined ? Boolean(a.is_following) : undefined,
    created_at: a.created_at,
  };
}

export function groupDto(g: Record<string, any>) {
  return {
    id: g.id,
    name: g.name,
    slug: g.slug,
    description: g.description ?? '',
    debut_date: g.debut_date ?? null,
    featured: Boolean(g.featured),
    views: Number(g.views ?? 0),
    logo_url: mediaUrl(g.logo_media_id),
    cover_url: mediaUrl(g.cover_media_id),
    company_id: g.company_id,
    company_name: g.company_name ?? undefined,
    company_slug: g.company_slug ?? undefined,
    followers: Number(g.followers ?? 0),
    is_following: g.is_following !== undefined ? Boolean(g.is_following) : undefined,
    created_at: g.created_at,
  };
}

export function releaseDto(r: Record<string, any>) {
  return {
    id: r.id,
    title: r.title,
    slug: r.slug,
    release_type: r.release_type,
    description: r.description ?? '',
    release_date: r.release_date ?? null,
    music_video_url: r.music_video_url ?? null,
    streaming_links: safeJson(r.streaming_links, {}),
    credits: r.credits ?? null,
    featured: Boolean(r.featured),
    views: Number(r.views ?? 0),
    cover_url: mediaUrl(r.cover_media_id),
    company_id: r.company_id,
    company_name: r.company_name ?? undefined,
    company_slug: r.company_slug ?? undefined,
    artist_id: r.artist_id ?? null,
    artist_name: r.artist_name ?? null,
    artist_slug: r.artist_slug ?? null,
    group_id: r.group_id ?? null,
    group_name: r.group_name ?? null,
    group_slug: r.group_slug ?? null,
    track_count: r.track_count !== undefined ? Number(r.track_count) : undefined,
    status: r.status,
    published_at: r.published_at ?? null,
    created_at: r.created_at,
  };
}

export function editorialDto(a: Record<string, any>) {
  return {
    id: a.id,
    title: a.title,
    slug: a.slug,
    content: a.content ?? '',
    excerpt: a.excerpt ?? '',
    category: a.category,
    featured: Boolean(a.featured),
    views: Number(a.views ?? 0),
    cover_url: mediaUrl(a.cover_media_id),
    company_id: a.company_id ?? null,
    company_name: a.company_name ?? undefined,
    company_slug: a.company_slug ?? undefined,
    company_logo_url: a.company_logo_media_id ? mediaUrl(a.company_logo_media_id) : undefined,
    author_name: a.author_name ?? undefined,
    status: a.status,
    published_at: a.published_at ?? null,
    created_at: a.created_at,
  };
}

export function eventDto(e: Record<string, any>) {
  const nowIso = new Date().toISOString();
  const end = e.end_at ?? e.start_at;
  const phase = String(end) < nowIso ? 'past' : String(e.start_at) <= nowIso ? 'ongoing' : 'upcoming';
  return {
    id: e.id,
    title: e.title,
    slug: e.slug,
    description: e.description ?? '',
    cover_url: mediaUrl(e.cover_media_id),
    start_at: e.start_at,
    end_at: e.end_at ?? null,
    venue: e.venue ?? null,
    online_url: e.online_url ?? null,
    ticket_url: e.ticket_url ?? null,
    featured: Boolean(e.featured),
    status: e.status,
    phase,
    company_id: e.company_id ?? null,
    company_name: e.company_name ?? undefined,
    company_slug: e.company_slug ?? undefined,
    artist_id: e.artist_id ?? null,
    artist_name: e.artist_name ?? null,
    artist_slug: e.artist_slug ?? null,
    group_id: e.group_id ?? null,
    group_name: e.group_name ?? null,
    group_slug: e.group_slug ?? null,
    created_at: e.created_at,
  };
}

// ------------------------------------------------------------------ shared builders
const FOLLOW_COUNT = (type: string, alias: string) =>
  `(select count(*)::int from follows f where f.target_type = '${type}' and f.target_id = ${alias}.id) as followers`;

const POSTGRES_COMPANY_CARD = `
  select c.*,
         (select count(*)::int from follows f where f.target_type = 'company' and f.target_id = c.id) as followers,
         (select count(*)::int from artists a where a.company_id = c.id and a.status = 'published') as artist_count,
         (select count(*)::int from "groups" g where g.company_id = c.id and g.status = 'published') as group_count,
         (select count(*)::int from releases r where r.company_id = c.id and r.status = 'published') as release_count
    from companies c`;

const RELEASE_SELECT = `
  select r.*, c.name as company_name, c.slug as company_slug,
         a.stage_name as artist_name, a.slug as artist_slug,
         g.name as group_name, g.slug as group_slug,
         (select count(*)::int from release_tracks t where t.release_id = r.id) as track_count
    from releases r
    join companies c on c.id = r.company_id
    left join artists a on a.id = r.artist_id
    left join "groups" g on g.id = r.group_id`;

const ARTIST_SELECT = `
  select a.*, c.name as company_name, c.slug as company_slug, c.logo_media_id as company_logo_media_id,
         ${FOLLOW_COUNT('artist', 'a')},
         (select string_agg(g.name, ', ' order by g.name) from group_members gm join "groups" g on g.id = gm.group_id
           where gm.artist_id = a.id and g.status = 'published') as groups
    from artists a join companies c on c.id = a.company_id`;

const GROUP_SELECT = `
  select g.*, c.name as company_name, c.slug as company_slug, ${FOLLOW_COUNT('group', 'g')}
    from "groups" g join companies c on c.id = g.company_id`;

const EDITORIAL_SELECT = (table: string) => `
  select t.*, c.name as company_name, c.slug as company_slug, c.logo_media_id as company_logo_media_id,
         p.display_name as author_name
    from ${table} t
    left join companies c on c.id = t.company_id
    left join profiles p on p.user_id = t.author_user_id`;

const EVENT_SELECT = `
  select e.*, c.name as company_name, c.slug as company_slug,
         a.stage_name as artist_name, a.slug as artist_slug,
         g.name as group_name, g.slug as group_slug
    from events e
    left join companies c on c.id = e.company_id
    left join artists a on a.id = e.artist_id
    left join "groups" g on g.id = e.group_id`;

async function followSet(req: express.Request, type: string, ids: string[]): Promise<Set<string>> {
  if (!req.user || ids.length === 0) return new Set();
  const rows = await query<{ target_id: string }>(
    `select target_id from follows where follower_user_id = $1 and target_type = $2 and target_id = any($3::uuid[])`,
    [req.user.id, type, ids],
  );
  return new Set(rows.map((r) => r.target_id));
}

async function publishedCompanyId(slug: string): Promise<Record<string, any>> {
  const company = await one('select * from companies where slug = $1', [slug]);
  if (!company) fail(404, 'Company not found');
  if (company!.status !== 'approved' && !reqIsAdminOrMember(company!)) {
    // handled below by callers passing req
  }
  return company!;
}

function reqIsAdminOrMember(_company: Record<string, any>): boolean {
  return false;
}

// ------------------------------------------------------------------ home
publicRouter.get('/public/home', async (_req, res) => {
  const [featuredCompanies, featuredArtists, featuredGroups, latestReleases, latestAnnouncements, latestNews, upcomingEvents, communityPosts, trendingPosts, featuredMedia, luven] =
    await Promise.all([
      query(`${POSTGRES_COMPANY_CARD} where c.status = 'approved' order by c.featured desc, c.verified desc, c.created_at desc limit 8`),
      query(`${ARTIST_SELECT} where a.status = 'published' and c.status = 'approved' order by a.featured desc, a.views desc, a.created_at desc limit 8`),
      query(`${GROUP_SELECT} where g.status = 'published' and c.status = 'approved' order by g.featured desc, g.created_at desc limit 6`),
      query(`${RELEASE_SELECT} where r.status = 'published' and c.status = 'approved' order by r.featured desc, r.release_date desc nulls last, r.published_at desc limit 8`),
      query(`${EDITORIAL_SELECT('announcements')} where t.status = 'published' order by t.featured desc, t.published_at desc limit 6`),
      query(`${EDITORIAL_SELECT('news')} where t.status = 'published' order by t.featured desc, t.published_at desc limit 6`),
      query(`${EVENT_SELECT} where e.status = 'published' and coalesce(e.end_at, e.start_at) >= now() - interval '1 day' order by e.start_at asc limit 6`),
      query(
        `select p.id, p.content, p.like_count, p.comment_count, p.share_count, p.created_at, p.is_automated,
                pr.display_name as author_name, pr.handle as author_handle, pr.avatar_media_id as author_avatar_media_id,
                c.name as company_name, c.slug as company_slug, c.logo_media_id as company_logo_media_id
           from community_posts p
           join profiles pr on pr.user_id = p.author_user_id
           left join companies c on c.id = p.company_id
          where p.status = 'published'
          order by p.created_at desc limit 5`,
      ),
      query(
        `select p.id, p.content, p.like_count, p.comment_count, p.share_count, p.created_at,
                pr.display_name as author_name, pr.handle as author_handle, pr.avatar_media_id as author_avatar_media_id
           from community_posts p
           join profiles pr on pr.user_id = p.author_user_id
          where p.status = 'published' and p.created_at > now() - interval '14 days'
          order by (p.like_count * 2 + p.comment_count * 3 + p.share_count * 2) desc, p.created_at desc limit 4`,
      ),
      query(
        `select m.id, m.kind, m.title, m.folder, m.url, m.storage, m.company_id, m.created_at, c.name as company_name, c.slug as company_slug
           from media m left join companies c on c.id = m.company_id
          where m.folder in ('photos', 'media', 'releases', 'covers')
            and (m.company_id is null or c.status = 'approved')
          order by m.created_at desc limit 10`,
      ),
      one(`select c.*, ${'' } (select count(*)::int from follows f where f.target_type = 'company' and f.target_id = c.id) as followers
             from companies c where c.is_luven = true and c.status = 'approved' limit 1`),
    ]);

  const mediaIds = (await query<{ media_id: string }>(
    `select pm.media_id from post_media pm where pm.post_id = any($1::uuid[])`,
    [communityPosts.map((p) => p.id).concat(trendingPosts.map((p) => p.id))],
  )).length;

  res.json({
    platform: {
      name: 'K-VERSE',
      operator: 'K-ENTERTAINMENT',
      tagline: 'Your company. Your artists. Your community. One K-VERSE.',
      stats: await platformStats(),
    },
    featured_companies: featuredCompanies.map(companyDto),
    featured_artists: featuredArtists.map(artistDto),
    featured_groups: featuredGroups.map(groupDto),
    latest_releases: latestReleases.map(releaseDto),
    latest_announcements: latestAnnouncements.map(editorialDto),
    latest_news: latestNews.map(editorialDto),
    upcoming_events: upcomingEvents.map(eventDto),
    community_posts: communityPosts.map((p) => ({
      id: p.id,
      content: p.content,
      like_count: p.like_count,
      comment_count: p.comment_count,
      share_count: p.share_count,
      created_at: p.created_at,
      author_name: p.author_name,
      author_handle: p.author_handle,
      author_avatar_url: mediaUrl(p.author_avatar_media_id),
      company_name: p.company_name ?? null,
      company_slug: p.company_slug ?? null,
      company_logo_url: mediaUrl(p.company_logo_media_id),
      media_count: 0,
    })),
    trending_posts: trendingPosts.map((p) => ({
      id: p.id,
      content: p.content,
      like_count: p.like_count,
      comment_count: p.comment_count,
      share_count: p.share_count,
      created_at: p.created_at,
      author_name: p.author_name,
      author_handle: p.author_handle,
      author_avatar_url: mediaUrl(p.author_avatar_media_id),
    })),
    featured_media: featuredMedia.map((m) => ({
      id: m.id,
      kind: m.kind,
      title: m.title ?? 'Featured media',
      folder: m.folder,
      url: mediaUrl(m.id),
      external_url: m.storage === 'link' ? m.url : null,
      company_name: m.company_name ?? null,
      company_slug: m.company_slug ?? null,
    })),
    luven: luven ? { ...companyDto(luven), followers: Number(luven.followers ?? 0) } : null,
    media_refs: mediaIds,
  });
});

async function platformStats() {
  const row = await one(
    `select
       (select count(*)::int from users where status = 'active' and is_automated = false) as members,
       (select count(*)::int from companies where status = 'approved') as companies,
       (select count(*)::int from artists where status = 'published') as artists,
       (select count(*)::int from "groups" where status = 'published') as groups,
       (select count(*)::int from releases where status = 'published') as releases,
       (select count(*)::int from events where status = 'published' and coalesce(end_at, start_at) >= now()) as events`,
  );
  return row ?? { members: 0, companies: 0, artists: 0, groups: 0, releases: 0, events: 0 };
}

// ------------------------------------------------------------------ public settings & pages
publicRouter.get('/public/settings', async (_req, res) => {
  const rows = await query('select key, value from platform_settings');
  const map = Object.fromEntries(rows.map((r) => [r.key, safeJson<Record<string, any>>(r.value, {})]));
  res.json({
    platform: {
      name: 'K-VERSE',
      operator: 'K-ENTERTAINMENT',
      tagline: map.platform?.tagline ?? 'Your company. Your artists. Your community. One K-VERSE.',
      registration_open: map.platform?.registration_open !== false,
      invite_text: map.invite ?? {},
    },
    shop: { enabled: map.shop?.enabled !== false, payments_enabled: Boolean(config.stripeSecretKey), currency: map.shop?.currency ?? 'USD' },
    integrations: {
      database: integrations.database,
      storage: integrations.storage,
      email: integrations.email,
      google: integrations.google,
      payments: integrations.payments,
      external_cron: integrations.externalCron,
    },
  });
});

publicRouter.get('/public/pages/:key', async (req, res) => {
  const row = await one('select key, title, body, updated_at from pages where key = $1', [req.params.key]);
  if (!row) fail(404, 'Page not found');
  res.json({ page: row });
});

// ------------------------------------------------------------------ companies
publicRouter.get('/public/companies', async (req, res) => {
  const q = queryString(req, 'q', 80);
  const type = queryString(req, 'type', 60);
  const country = queryString(req, 'country', 60);
  const sort = queryString(req, 'sort', 20);
  const featured = req.query.featured === '1';
  const { limit, offset } = pageParams(req, 12, 48);
  const where = [`c.status = 'approved'`];
  const params: unknown[] = [];
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    where.push(`(c.name ilike $${params.length} or c.description ilike $${params.length})`);
  }
  if (type) {
    params.push(type);
    where.push(`c.company_type = $${params.length}`);
  }
  if (country) {
    params.push(country);
    where.push(`c.country = $${params.length}`);
  }
  if (featured) where.push('c.featured = true');
  const order = sort === 'name' ? 'c.name asc' : sort === 'newest' ? 'c.created_at desc' : 'c.featured desc, c.verified desc, followers desc, c.created_at desc';
  const rows = await query(`${POSTGRES_COMPANY_CARD} where ${where.join(' and ')} order by ${order} limit ${limit} offset ${offset}`, params);
  const total = await one(`select count(*)::int as c from companies c where ${where.join(' and ')}`, params);
  const types = await query<{ company_type: string }>(`select distinct company_type from companies where status = 'approved' and company_type is not null order by 1`);
  const countries = await query<{ country: string }>(`select distinct country from companies where status = 'approved' and country is not null order by 1`);
  res.json({
    items: rows.map(companyDto),
    total: total?.c ?? 0,
    page: Math.floor(offset / limit) + 1,
    filters: { types: types.map((t) => t.company_type), countries: countries.map((c) => c.country) },
  });
});

publicRouter.get('/public/companies/:slug', async (req, res) => {
  const company = await one(`${POSTGRES_COMPANY_CARD} where c.slug = $1`, [req.params.slug]);
  if (!company) fail(404, 'Company not found');
  if (company!.status !== 'approved') {
    const allowed = req.user?.isAdmin || req.user?.companies.some((c) => c.companyId === company!.id);
    if (!allowed) fail(404, 'Company not found');
  }
  const id = company!.id;
  await recordView('company', id, req);
  const [artists, groups, releases, announcements, news, events, media, followed] = await Promise.all([
    query(`${ARTIST_SELECT} where a.company_id = $1 and a.status = 'published' order by a.featured desc, a.stage_name asc`, [id]),
    query(`${GROUP_SELECT} where g.company_id = $1 and g.status = 'published' order by g.featured desc, g.name asc`, [id]),
    query(`${RELEASE_SELECT} where r.company_id = $1 and r.status = 'published' order by r.release_date desc nulls last limit 24`, [id]),
    query(`${EDITORIAL_SELECT('announcements')} where t.company_id = $1 and t.status = 'published' order by t.published_at desc limit 12`, [id]),
    query(`${EDITORIAL_SELECT('news')} where t.company_id = $1 and t.status = 'published' order by t.published_at desc limit 12`, [id]),
    query(`${EVENT_SELECT} where e.company_id = $1 and e.status = 'published' order by e.start_at desc limit 12`, [id]),
    query(`select m.* from media m where m.company_id = $1 and m.folder in ('photos','media','covers') order by m.created_at desc limit 24`, [id]),
    followSet(req, 'company', [id]),
  ]);
  res.json({
    company: { ...companyDto(company!), is_following: followed.has(id), views: Number(company!.views ?? 0) },
    artists: artists.map(artistDto),
    groups: groups.map(groupDto),
    releases: releases.map(releaseDto),
    announcements: announcements.map(editorialDto),
    news: news.map(editorialDto),
    events: events.map(eventDto),
    media: media.map((m) => ({ id: m.id, kind: m.kind, title: m.title ?? 'Media', folder: m.folder, url: mediaUrl(m.id), external_url: m.storage === 'link' ? m.url : null, created_at: m.created_at })),
    products: (await query(`select * from products where company_id = $1 and status = 'active' order by created_at desc limit 12`, [id])).map(productCardDto),
  });
});

export function productCardDto(p: Record<string, any>) {
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    description: p.description ?? '',
    price_cents: Number(p.price_cents),
    currency: p.currency,
    category: p.category ?? null,
    inventory: Number(p.inventory),
    status: p.status,
    cover_url: mediaUrl(p.cover_media_id),
    company_id: p.company_id,
    company_name: p.company_name ?? undefined,
    company_slug: p.company_slug ?? undefined,
    created_at: p.created_at,
  };
}

// ------------------------------------------------------------------ artists & groups
publicRouter.get('/public/artists', async (req, res) => {
  const q = queryString(req, 'q', 80);
  const company = queryString(req, 'company', 80);
  const featured = req.query.featured === '1';
  const { limit, offset } = pageParams(req, 16, 48);
  const where = [`a.status = 'published'`, `c.status = 'approved'`];
  const params: unknown[] = [];
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    where.push(`(a.stage_name ilike $${params.length} or a.real_name ilike $${params.length} or a.position ilike $${params.length})`);
  }
  if (company) {
    params.push(company);
    where.push(`(c.slug = $${params.length} or c.id::text = $${params.length})`);
  }
  if (featured) where.push('a.featured = true');
  const rows = await query(`${ARTIST_SELECT} where ${where.join(' and ')} order by a.featured desc, a.stage_name asc limit ${limit} offset ${offset}`, params);
  const total = await one(`select count(*)::int as c from artists a join companies c on c.id = a.company_id where ${where.join(' and ')}`, params);
  const followed = await followSet(req, 'artist', rows.map((r) => r.id));
  res.json({
    items: rows.map((r) => ({ ...artistDto(r), is_following: followed.has(r.id) })),
    total: total?.c ?? 0,
    page: Math.floor(offset / limit) + 1,
  });
});

publicRouter.get('/public/artists/:slug', async (req, res) => {
  const slug = req.params.slug;
  const row = UUID_RE.test(slug)
    ? await one(`${ARTIST_SELECT} where a.id = $1`, [slug])
    : await one(`${ARTIST_SELECT} where a.slug = $1`, [slug]);
  if (!row) fail(404, 'Artist not found');
  const allowed = row!.status === 'published' || req.user?.isAdmin || req.user?.companies.some((c) => c.companyId === row!.company_id);
  if (!allowed) fail(404, 'Artist not found');
  await recordView('artist', row!.id, req);
  const id = row!.id;
  const [releases, groups, announcements, media, followed] = await Promise.all([
    query(`${RELEASE_SELECT} where r.artist_id = $1 and r.status = 'published' order by r.release_date desc nulls last`, [id]),
    query(
      `select g.*, c.name as company_name, c.slug as company_slug, ${FOLLOW_COUNT('group', 'g')}
         from group_members gm join "groups" g on g.id = gm.group_id join companies c on c.id = g.company_id
        where gm.artist_id = $1 and g.status = 'published'`,
      [id],
    ),
    query(`${EDITORIAL_SELECT('announcements')} where t.company_id = $1 and t.status = 'published' order by t.published_at desc limit 8`, [row!.company_id]),
    query(`select m.* from media m where m.company_id = $1 and m.folder in ('photos','media','artists','covers') order by m.created_at desc limit 16`, [row!.company_id]),
    followSet(req, 'artist', [id]),
  ]);
  res.json({
    artist: { ...artistDto(row!), is_following: followed.has(id), views: Number(row!.views ?? 0) + 1 },
    releases: releases.map(releaseDto),
    groups: groups.map(groupDto),
    announcements: announcements.map(editorialDto),
    media: media.map((m) => ({ id: m.id, kind: m.kind, title: m.title ?? 'Media', url: mediaUrl(m.id), external_url: m.storage === 'link' ? m.url : null })),
  });
});

publicRouter.get('/public/groups', async (req, res) => {
  const q = queryString(req, 'q', 80);
  const company = queryString(req, 'company', 80);
  const { limit, offset } = pageParams(req, 16, 48);
  const where = [`g.status = 'published'`, `c.status = 'approved'`];
  const params: unknown[] = [];
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    where.push(`g.name ilike $${params.length}`);
  }
  if (company) {
    params.push(company);
    where.push(`c.slug = $${params.length}`);
  }
  const rows = await query(`${GROUP_SELECT} where ${where.join(' and ')} order by g.featured desc, g.name asc limit ${limit} offset ${offset}`, params);
  const total = await one(`select count(*)::int as c from "groups" g join companies c on c.id = g.company_id where ${where.join(' and ')}`, params);
  const followed = await followSet(req, 'group', rows.map((r) => r.id));
  res.json({ items: rows.map((r) => ({ ...groupDto(r), is_following: followed.has(r.id) })), total: total?.c ?? 0 });
});

publicRouter.get('/public/groups/:slug', async (req, res) => {
  const slug = req.params.slug;
  const row = UUID_RE.test(slug) ? await one(`${GROUP_SELECT} where g.id = $1`, [slug]) : await one(`${GROUP_SELECT} where g.slug = $1`, [slug]);
  if (!row) fail(404, 'Group not found');
  const allowed = row!.status === 'published' || req.user?.isAdmin || req.user?.companies.some((c) => c.companyId === row!.company_id);
  if (!allowed) fail(404, 'Group not found');
  await recordView('group', row!.id, req);
  const id = row!.id;
  const [members, releases, media, followed] = await Promise.all([
    query(
      `select a.*, gm.position as group_position, c.name as company_name, c.slug as company_slug, ${FOLLOW_COUNT('artist', 'a')}
         from group_members gm join artists a on a.id = gm.artist_id join companies c on c.id = a.company_id
        where gm.group_id = $1 order by a.stage_name asc`,
      [id],
    ),
    query(`${RELEASE_SELECT} where r.group_id = $1 and r.status = 'published' order by r.release_date desc nulls last`, [id]),
    query(`select m.* from media m where m.company_id = $1 and m.folder in ('photos','media','covers') order by m.created_at desc limit 16`, [row!.company_id]),
    followSet(req, 'group', [id]),
  ]);
  const releaseIds = releases.map((r) => r.id);
  const tracks = releaseIds.length
    ? await query(`select * from release_tracks where release_id = any($1::uuid[]) order by track_number asc`, [releaseIds])
    : [];
  res.json({
    group: { ...groupDto(row!), is_following: followed.has(id), views: Number(row!.views ?? 0) + 1 },
    members: members.map((m) => artistDto(m)),
    releases: releases.map((r) => ({ ...releaseDto(r), tracklist: tracks.filter((t) => t.release_id === r.id) })),
    media: media.map((m) => ({ id: m.id, kind: m.kind, title: m.title ?? 'Media', url: mediaUrl(m.id), external_url: m.storage === 'link' ? m.url : null })),
  });
});

// ------------------------------------------------------------------ releases
publicRouter.get('/public/releases', async (req, res) => {
  const q = queryString(req, 'q', 80);
  const type = queryString(req, 'type', 40);
  const company = queryString(req, 'company', 80);
  const artist = queryString(req, 'artist', 80);
  const sort = queryString(req, 'sort', 20);
  const featured = req.query.featured === '1';
  const { limit, offset } = pageParams(req, 12, 48);
  const where = [`r.status = 'published'`, `c.status = 'approved'`];
  const params: unknown[] = [];
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    where.push(`(r.title ilike $${params.length} or a.stage_name ilike $${params.length} or g.name ilike $${params.length} or c.name ilike $${params.length})`);
  }
  if (type) {
    params.push(type);
    where.push(`r.release_type = $${params.length}`);
  }
  if (company) {
    params.push(company);
    where.push(`(c.slug = $${params.length} or c.id::text = $${params.length})`);
  }
  if (artist) {
    params.push(artist);
    where.push(`(a.slug = $${params.length} or a.id::text = $${params.length} or g.slug = $${params.length} or g.id::text = $${params.length})`);
  }
  if (featured) where.push('r.featured = true');
  const order = sort === 'title' ? 'r.title asc' : sort === 'newest' ? 'r.published_at desc nulls last' : 'r.featured desc, r.release_date desc nulls last, r.published_at desc';
  const rows = await query(`${RELEASE_SELECT} where ${where.join(' and ')} order by ${order} limit ${limit} offset ${offset}`, params);
  const total = await one(
    `select count(*)::int as c from releases r join companies c on c.id = r.company_id
       left join artists a on a.id = r.artist_id left join "groups" g on g.id = r.group_id
     where ${where.join(' and ')}`,
    params,
  );
  const types = ['Single', 'Digital Single', 'EP', 'Mini Album', 'Full Album', 'Special Release', 'OST', 'Other Projects'];
  res.json({ items: rows.map(releaseDto), total: total?.c ?? 0, page: Math.floor(offset / limit) + 1, types });
});

publicRouter.get('/public/releases/:slug', async (req, res) => {
  const slug = req.params.slug;
  const row = UUID_RE.test(slug) ? await one(`${RELEASE_SELECT} where r.id = $1`, [slug]) : await one(`${RELEASE_SELECT} where r.slug = $1`, [slug]);
  if (!row) fail(404, 'Release not found');
  const allowed = row!.status === 'published' || req.user?.isAdmin || req.user?.companies.some((c) => c.companyId === row!.company_id);
  if (!allowed) fail(404, 'Release not found');
  await recordView('release', row!.id, req);
  const tracks = await query('select * from release_tracks where release_id = $1 order by track_number asc', [row!.id]);
  const related = await query(
    `${RELEASE_SELECT} where r.company_id = $1 and r.status = 'published' and r.id <> $2 order by r.release_date desc nulls last limit 4`,
    [row!.company_id, row!.id],
  );
  res.json({
    release: { ...releaseDto(row!), views: Number(row!.views ?? 0) + 1, tracklist: tracks.map((t) => ({ id: t.id, track_number: t.track_number, title: t.title, duration: t.duration ?? null, credits: t.credits ?? null })) },
    related: related.map(releaseDto),
  });
});

// ------------------------------------------------------------------ announcements & news
function editorialRoutes(base: string, table: 'announcements' | 'news', viewType: 'announcement' | 'news') {
  publicRouter.get(`/public/${base}`, async (req, res) => {
    const q = queryString(req, 'q', 80);
    const category = queryString(req, 'category', 60);
    const company = queryString(req, 'company', 80);
    const featured = req.query.featured === '1';
    const { limit, offset } = pageParams(req, 12, 48);
    const where = [`t.status = 'published'`, `(t.company_id is null or c.status = 'approved')`];
    const params: unknown[] = [];
    if (q) {
      params.push(`%${escapeLike(q)}%`);
      where.push(`(t.title ilike $${params.length} or t.excerpt ilike $${params.length} or t.content ilike $${params.length})`);
    }
    if (category) {
      params.push(category);
      where.push(`t.category = $${params.length}`);
    }
    if (company) {
      params.push(company);
      where.push(`(c.slug = $${params.length} or c.id::text = $${params.length})`);
    }
    if (featured) where.push('t.featured = true');
    const rows = await query(`${EDITORIAL_SELECT(table)} where ${where.join(' and ')} order by t.featured desc, t.published_at desc limit ${limit} offset ${offset}`, params);
    const total = await one(`select count(*)::int as c from ${table} t left join companies c on c.id = t.company_id where ${where.join(' and ')}`, params);
    res.json({
      items: rows.map(editorialDto),
      total: total?.c ?? 0,
      page: Math.floor(offset / limit) + 1,
      categories: ['Official Notice', 'Artist Update', 'Release Announcement', 'Event Announcement', 'Company News', 'Important Information'],
    });
  });

  publicRouter.get(`/public/${base}/:slug`, async (req, res) => {
    const slug = req.params.slug;
    const row = UUID_RE.test(slug) ? await one(`${EDITORIAL_SELECT(table)} where t.id = $1`, [slug]) : await one(`${EDITORIAL_SELECT(table)} where t.slug = $1`, [slug]);
    if (!row) fail(404, 'Article not found');
    const companyOk = !row!.company_id || row!.company_slug !== null;
    const allowed = (row!.status === 'published' && companyOk) || req.user?.isAdmin || req.user?.companies.some((c) => c.companyId === row!.company_id);
    if (!allowed) fail(404, 'Article not found');
    await recordView(viewType, row!.id, req);
    const related = await query(
      `${EDITORIAL_SELECT(table)} where t.status = 'published' and t.id <> $1 ${row!.company_id ? 'and t.company_id = $2' : ''} order by t.published_at desc limit 4`,
      row!.company_id ? [row!.id, row!.company_id] : [row!.id],
    );
    res.json({ item: { ...editorialDto(row!), views: Number(row!.views ?? 0) + 1 }, related: related.map(editorialDto) });
  });
}
editorialRoutes('announcements', 'announcements', 'announcement');
editorialRoutes('news', 'news', 'news');

// ------------------------------------------------------------------ events
publicRouter.get('/public/events', async (req, res) => {
  const q = queryString(req, 'q', 80);
  const company = queryString(req, 'company', 80);
  const when = queryString(req, 'when', 20);
  const { limit, offset } = pageParams(req, 12, 48);
  const where = [`e.status = 'published'`, `(e.company_id is null or c.status = 'approved')`];
  const params: unknown[] = [];
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    where.push(`(e.title ilike $${params.length} or e.venue ilike $${params.length})`);
  }
  if (company) {
    params.push(company);
    where.push(`(c.slug = $${params.length} or c.id::text = $${params.length})`);
  }
  if (when === 'past') where.push(`coalesce(e.end_at, e.start_at) < now()`);
  else if (when === 'upcoming') where.push(`coalesce(e.end_at, e.start_at) >= now()`);
  else if (when === 'ongoing') where.push(`e.start_at <= now() and coalesce(e.end_at, e.start_at) >= now()`);
  const rows = await query(
    `${EVENT_SELECT} where ${where.join(' and ')} order by (case when coalesce(e.end_at, e.start_at) >= now() then 0 else 1 end), e.start_at ${when === 'past' ? 'desc' : 'asc'} limit ${limit} offset ${offset}`,
    params,
  );
  const total = await one(`select count(*)::int as c from events e left join companies c on c.id = e.company_id where ${where.join(' and ')}`, params);
  res.json({ items: rows.map(eventDto), total: total?.c ?? 0 });
});

publicRouter.get('/public/events/:slug', async (req, res) => {
  const slug = req.params.slug;
  const row = UUID_RE.test(slug) ? await one(`${EVENT_SELECT} where e.id = $1`, [slug]) : await one(`${EVENT_SELECT} where e.slug = $1`, [slug]);
  if (!row) fail(404, 'Event not found');
  const allowed = row!.status === 'published' || req.user?.isAdmin || req.user?.companies.some((c) => c.companyId === row!.company_id);
  if (!allowed) fail(404, 'Event not found');
  await recordView('event', row!.id, req);
  res.json({ event: eventDto(row!) });
});

// ------------------------------------------------------------------ LUVEN
publicRouter.get('/public/luven', async (_req, res) => {
  const company = await one(
    `select c.*, (select count(*)::int from follows f where f.target_type = 'company' and f.target_id = c.id) as followers
       from companies c where c.is_luven = true and c.status = 'approved' limit 1`,
  );
  if (!company) return res.json({ luven: null });
  const id = company.id;
  const [artists, releases, announcements, news, events, media, posts] = await Promise.all([
    query(`${ARTIST_SELECT} where a.company_id = $1 and a.status = 'published' order by a.featured desc, a.stage_name asc`, [id]),
    query(`${RELEASE_SELECT} where r.company_id = $1 and r.status = 'published' order by r.release_date desc nulls last limit 12`, [id]),
    query(`${EDITORIAL_SELECT('announcements')} where t.company_id = $1 and t.status = 'published' order by t.published_at desc limit 8`, [id]),
    query(`${EDITORIAL_SELECT('news')} where t.company_id = $1 and t.status = 'published' order by t.published_at desc limit 8`, [id]),
    query(`${EVENT_SELECT} where e.company_id = $1 and e.status = 'published' order by e.start_at desc limit 6`, [id]),
    query(`select m.* from media m where m.company_id = $1 order by m.created_at desc limit 24`, [id]),
    query(
      `select p.id, p.content, p.like_count, p.comment_count, p.share_count, p.created_at, pr.display_name as author_name, pr.handle as author_handle
         from community_posts p join profiles pr on pr.user_id = p.author_user_id
        where p.company_id = $1 and p.status = 'published' order by p.created_at desc limit 12`,
      [id],
    ),
  ]);
  const engagement = await one(
    `select coalesce(sum(p.like_count),0)::int as likes, coalesce(sum(p.comment_count),0)::int as comments, coalesce(sum(p.share_count),0)::int as shares
       from community_posts p where p.company_id = $1 and p.status = 'published'`,
    [id],
  );
  res.json({
    luven: {
      company: companyDto(company),
      artists: artists.map(artistDto),
      releases: releases.map(releaseDto),
      announcements: announcements.map(editorialDto),
      news: news.map(editorialDto),
      events: events.map(eventDto),
      media: media.map((m) => ({ id: m.id, kind: m.kind, title: m.title ?? 'Media', folder: m.folder, url: mediaUrl(m.id), external_url: m.storage === 'link' ? m.url : null })),
      posts: posts.map((p) => ({ ...p, author_avatar_url: null })),
      engagement: engagement ?? { likes: 0, comments: 0, shares: 0 },
    },
  });
});

// ------------------------------------------------------------------ discover & search
publicRouter.get('/public/discover', async (_req, res) => {
  const [companies, artists, groups, releases, trending, events] = await Promise.all([
    query(`${POSTGRES_COMPANY_CARD} where c.status = 'approved' and c.featured = true order by followers desc limit 6`),
    query(`${ARTIST_SELECT} where a.status = 'published' and a.featured = true and c.status = 'approved' order by a.views desc limit 8`),
    query(`${GROUP_SELECT} where g.status = 'published' and g.featured = true and c.status = 'approved' limit 6`),
    query(`${RELEASE_SELECT} where r.status = 'published' and r.featured = true and c.status = 'approved' order by r.release_date desc nulls last limit 8`),
    query(`select p.id, p.content, p.like_count, p.comment_count, p.share_count, p.created_at, pr.display_name as author_name, pr.handle as author_handle
             from community_posts p join profiles pr on pr.user_id = p.author_user_id
            where p.status = 'published' and p.created_at > now() - interval '14 days'
            order by (p.like_count * 2 + p.comment_count * 3 + p.share_count * 2) desc, p.created_at desc limit 6`),
    query(`${EVENT_SELECT} where e.status = 'published' and coalesce(e.end_at, e.start_at) >= now() order by e.start_at asc limit 6`),
  ]);
  res.json({
    companies: companies.map(companyDto),
    artists: artists.map(artistDto),
    groups: groups.map(groupDto),
    releases: releases.map(releaseDto),
    trending_posts: trending,
    upcoming_events: events.map(eventDto),
  });
});

publicRouter.get('/public/search', async (req, res) => {
  const q = queryString(req, 'q', 100).trim();
  const type = queryString(req, 'type', 20) || 'all';
  if (q.length < 2) return res.json({ query: q, results: {}, total: 0 });
  const like = `%${escapeLike(q)}%`;
  const want = (t: string) => type === 'all' || type === t;
  const [companies, artists, groups, releases, announcements, news, events, posts] = await Promise.all([
    want('companies')
      ? query(`${POSTGRES_COMPANY_CARD} where c.status = 'approved' and (c.name ilike $1 or c.description ilike $1 or c.company_type ilike $1) limit 6`, [like])
      : [],
    want('artists')
      ? query(`${ARTIST_SELECT} where a.status = 'published' and c.status = 'approved' and (a.stage_name ilike $1 or a.real_name ilike $1 or a.position ilike $1) limit 6`, [like])
      : [],
    want('groups')
      ? query(`${GROUP_SELECT} where g.status = 'published' and c.status = 'approved' and (g.name ilike $1 or g.description ilike $1) limit 6`, [like])
      : [],
    want('releases')
      ? query(
          `${RELEASE_SELECT} where r.status = 'published' and c.status = 'approved' and (r.title ilike $1 or r.description ilike $1 or a.stage_name ilike $1 or g.name ilike $1) limit 6`,
          [like],
        )
      : [],
    want('announcements')
      ? query(`${EDITORIAL_SELECT('announcements')} where t.status = 'published' and (t.title ilike $1 or t.content ilike $1) limit 6`, [like])
      : [],
    want('news')
      ? query(`${EDITORIAL_SELECT('news')} where t.status = 'published' and (t.title ilike $1 or t.content ilike $1) limit 6`, [like])
      : [],
    want('events')
      ? query(`${EVENT_SELECT} where e.status = 'published' and (e.title ilike $1 or e.description ilike $1 or e.venue ilike $1) order by e.start_at desc limit 6`, [like])
      : [],
    want('posts')
      ? query(
          `select p.id, p.content, p.like_count, p.comment_count, p.created_at, pr.display_name as author_name, pr.handle as author_handle
             from community_posts p join profiles pr on pr.user_id = p.author_user_id
            where p.status = 'published' and p.content ilike $1 order by p.created_at desc limit 6`,
          [like],
        )
      : [],
  ]);
  const results = {
    companies: companies.map(companyDto),
    artists: artists.map(artistDto),
    groups: groups.map(groupDto),
    releases: releases.map(releaseDto),
    announcements: announcements.map(editorialDto),
    news: news.map(editorialDto),
    events: events.map(eventDto),
    posts,
  };
  const total = Object.values(results).reduce((sum, list) => sum + list.length, 0);
  res.json({ query: q, type, results, total });
});

// ------------------------------------------------------------------ public member profiles
publicRouter.get('/public/users/:handle', async (req, res) => {
  const handle = String(req.params.handle).toLowerCase();
  const profile = await one(
    `select p.user_id, p.display_name, p.handle, p.bio, p.country, p.website, p.socials, p.avatar_media_id, p.cover_media_id, p.created_at
       from profiles p join users u on u.id = p.user_id
      where lower(p.handle) = $1 and u.status = 'active'`,
    [handle],
  );
  if (!profile) fail(404, 'Member not found');
  const posts = await query(
    `select id, content, like_count, comment_count, share_count, created_at from community_posts
      where author_user_id = $1 and status = 'published' order by created_at desc limit 12`,
    [profile!.user_id],
  );
  res.json({
    profile: {
      display_name: profile!.display_name,
      handle: profile!.handle,
      bio: profile!.bio ?? '',
      country: profile!.country ?? null,
      website: profile!.website ?? null,
      socials: safeJson(profile!.socials, {}),
      avatar_url: mediaUrl(profile!.avatar_media_id),
      cover_url: mediaUrl(profile!.cover_media_id),
      joined_at: profile!.created_at,
    },
    posts,
  });
});

void publishedCompanyId;
