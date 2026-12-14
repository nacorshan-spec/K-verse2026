import express from 'express';
import { insertRow, one, query } from '../db.js';
import { grantRole, requireCompanyAccess, revokeRole, requireUser, type CompanyContext } from '../auth.js';
import { COMPANY_PERMISSIONS, config } from '../config.js';
import { notifyArtistFollowers, notifyCompanyFollowers, notifyUser } from '../notify.js';
import { sendMail } from '../mail.js';
import { fail, now, pageParams, queryString, randomToken, safeJson, sha256, slugify, uniqueSlug, uuid } from '../util.js';
import { publishingFields } from './helpers.js';
import { logReq } from './helpers.js';

export const companyRouter = express.Router();

// ------------------------------------------------------------------ small input helpers
const strOrNull = (v: unknown, max = 20000): string | null => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (s.length > max) fail(400, `A field is too long (max ${max} characters)`);
  return s.length ? s : null;
};
const strOr = (v: unknown, d: string, max = 20000): string => strOrNull(v, max) ?? d;
const boolOf = (v: unknown, d = false): boolean => (v === undefined || v === null ? d : v === true || v === 1 || v === 'true' || v === '1');
const intOf = (v: unknown, d = 0): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : d;
};
const tsOrNull = (v: unknown, label: string): string | null => {
  if (v === undefined || v === null || v === '') return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) fail(400, `${label} must be a valid date and time`);
  return d.toISOString();
};
const dateOrNull = (v: unknown, label: string): string | null => {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}/.test(s)) fail(400, `${label} must be a date (YYYY-MM-DD)`);
  return s.slice(0, 10);
};
const jsonOf = (v: unknown, fallback: unknown): unknown => {
  if (v === undefined) return fallback;
  if (typeof v === 'string') return v;
  return JSON.stringify(v ?? fallback);
};
const httpUrl = (v: unknown, label: string): string | null => {
  const s = strOrNull(v, 500);
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) fail(400, `${label} must start with http:// or https://`);
  return s;
};

async function ctxOf(req: express.Request, permission?: string): Promise<CompanyContext> {
  return requireCompanyAccess(req, String(req.params.companyId), permission as any);
}

async function optionalMedia(id: unknown, companyId: string, label: string): Promise<string | null> {
  const s = strOrNull(id, 60);
  if (!s) return null;
  const m = await one('select id, company_id from media where id = $1', [s]);
  if (!m) fail(400, `${label} does not exist`);
  if (m!.company_id && m!.company_id !== companyId) fail(400, `${label} belongs to another company`);
  return m!.id;
}

async function companyArtist(companyId: string, v: unknown): Promise<string | null> {
  const s = strOrNull(v, 60);
  if (!s) return null;
  const a = await one('select id from artists where id = $1 and company_id = $2', [s, companyId]);
  if (!a) fail(400, 'Artist must belong to your company');
  return s;
}
async function companyGroup(companyId: string, v: unknown): Promise<string | null> {
  const s = strOrNull(v, 60);
  if (!s) return null;
  const g = await one('select id from "groups" where id = $1 and company_id = $2', [s, companyId]);
  if (!g) fail(400, 'Group must belong to your company');
  return s;
}

function requireOwnerLevel(req: express.Request, ctx: CompanyContext): void {
  if (req.user!.isAdmin) return;
  if (ctx.access.memberRole !== 'owner') fail(403, 'Only the company owner can manage staff');
}

// ------------------------------------------------------------------ overview
companyRouter.get('/:companyId/overview', async (req, res) => {
  const { company, access } = await ctxOf(req, 'analytics');
  const cid = company.id as string;
  const counts = await one(
    `select
       (select count(*)::int from artists where company_id = $1 and status <> 'archived') as artists,
       (select count(*)::int from "groups" where company_id = $1 and status <> 'archived') as groups,
       (select count(*)::int from releases where company_id = $1 and status <> 'archived') as releases,
       (select count(*)::int from releases where company_id = $1 and status = 'scheduled') as scheduled_releases,
       (select count(*)::int from announcements where company_id = $1 and status = 'published') as announcements,
       (select count(*)::int from news where company_id = $1 and status = 'published') as news,
       (select count(*)::int from events where company_id = $1 and status = 'published') as events,
       (select count(*)::int from products where company_id = $1 and status <> 'archived') as products,
       (select count(*)::int from orders where company_id = $1) as orders,
       (select count(*)::int from orders where company_id = $1 and status in ('paid','fulfilled')) as paid_orders,
       (select coalesce(sum(net_cents), 0)::int from sales where company_id = $1) as net_sales_cents,
       (select count(*)::int from company_members where company_id = $1 and status = 'active') as staff,
       (select count(*)::int from follows where target_type = 'company' and target_id = $1) as followers,
       (select count(*)::int from community_posts where company_id = $1 and status = 'published') as posts,
       (select count(*)::int from notifications where user_id = $2 and read_at is null) as unread_notifications`,
    [cid, req.user!.id],
  );
  const recentActivity = await query(
    'select * from activity_logs where company_id = $1 order by created_at desc limit 8',
    [cid],
  );
  const upcoming = await query(
    `select id, title, slug, start_at, venue, cover_media_id from events
      where company_id = $1 and status = 'published' and start_at >= now() order by start_at limit 4`,
    [cid],
  );
  const recentPosts = await query(
    `select p.id, p.content, p.created_at, p.like_count, p.comment_count, pr.display_name as author_name
       from community_posts p join profiles pr on pr.user_id = p.author_user_id
      where p.company_id = $1 and p.status = 'published' order by p.created_at desc limit 5`,
    [cid],
  );
  res.json({
    company: { id: company.id, name: company.name, slug: company.slug, status: company.status, logo_url: company.logo_media_id ? `/api/media/${company.logo_media_id}/content` : null },
    access: { memberRole: access.memberRole, permissions: Array.from(access.permissions) },
    counts,
    recentActivity: recentActivity.map((r) => ({ ...r, meta: safeJson(r.meta, {}) })),
    upcoming,
    recentPosts,
  });
});

// ------------------------------------------------------------------ profile
companyRouter.get('/:companyId/profile', async (req, res) => {
  const { company } = await ctxOf(req);
  res.json({ company: { ...company, socials: safeJson(company.socials, {}) } });
});

companyRouter.patch('/:companyId/profile', async (req, res) => {
  const { company } = await ctxOf(req, 'profile');
  const b = req.body ?? {};
  const sets: string[] = [];
  const vals: unknown[] = [];
  const push = (col: string, val: unknown) => {
    vals.push(val);
    sets.push(`${col} = $${vals.length}`);
  };
  if (b.name !== undefined) {
    const name = strOrNull(b.name, 160);
    if (!name) fail(400, 'Company name is required', { name: 'required' });
    push('name', name);
  }
  if (b.description !== undefined) push('description', strOrNull(b.description, 2000));
  if (b.about !== undefined) push('about', strOrNull(b.about, 20000));
  if (b.company_type !== undefined) push('company_type', strOrNull(b.company_type, 80));
  if (b.country !== undefined) push('country', strOrNull(b.country, 80));
  if (b.website !== undefined) push('website', httpUrl(b.website, 'Website'));
  if (b.contact_email !== undefined) push('contact_email', strOrNull(b.contact_email, 200));
  if (b.representative_name !== undefined) push('representative_name', strOrNull(b.representative_name, 160));
  if (b.socials !== undefined) push('socials', jsonOf(b.socials, {}));
  if (b.logo_media_id !== undefined) push('logo_media_id', await optionalMedia(b.logo_media_id, company.id, 'Logo'));
  if (b.banner_media_id !== undefined) push('banner_media_id', await optionalMedia(b.banner_media_id, company.id, 'Banner'));
  if (sets.length) {
    vals.push(now().toISOString(), company.id);
    await query(`update companies set ${sets.join(', ')}, updated_at = $${vals.length - 1} where id = $${vals.length}`, vals);
  }
  await logReq(req, 'company.update', 'company', company.id);
  const fresh = await one('select * from companies where id = $1', [company.id]);
  res.json({ company: { ...fresh, socials: safeJson(fresh!.socials, {}) } });
});

// ------------------------------------------------------------------ artists
companyRouter.get('/:companyId/artists', async (req, res) => {
  const { company } = await ctxOf(req, 'artists');
  const status = queryString(req, 'status', 20);
  const q = queryString(req, 'q', 80);
  const params: unknown[] = [company.id];
  let where = 'where a.company_id = $1';
  if (status && ['draft', 'published', 'archived'].includes(status)) {
    params.push(status);
    where += ` and a.status = $${params.length}`;
  }
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    where += ` and a.stage_name ilike $${params.length}`;
  }
  const rows = await query(
    `select a.*, (select count(*)::int from follows f where f.target_type = 'artist' and f.target_id = a.id) as followers
       from artists a ${where} order by a.created_at desc limit 200`,
    params,
  );
  res.json({
    artists: rows.map((r) => ({
      ...r,
      socials: safeJson(r.socials, {}),
      profile_url: r.profile_media_id ? `/api/media/${r.profile_media_id}/content` : null,
      cover_url: r.cover_media_id ? `/api/media/${r.cover_media_id}/content` : null,
    })),
  });
});

companyRouter.post('/:companyId/artists', async (req, res) => {
  const { company } = await ctxOf(req, 'artists');
  const b = req.body ?? {};
  const stageName = strOrNull(b.stage_name, 160);
  if (!stageName) fail(400, 'Stage name is required', { stage_name: 'required' });
  const id = uuid();
  const slug = await uniqueSlug('artists', 'slug', strOr(b.slug, stageName ?? ''), { column: 'company_id', value: company.id });
  const status = ['draft', 'published', 'archived'].includes(String(b.status)) ? String(b.status) : 'draft';
  const ts = now().toISOString();
  await insertRow('artists', {
    id,
    company_id: company.id,
    stage_name: stageName,
    slug,
    real_name: strOrNull(b.real_name, 160),
    profile_media_id: await optionalMedia(b.profile_media_id, company.id, 'Profile image'),
    cover_media_id: await optionalMedia(b.cover_media_id, company.id, 'Cover image'),
    bio: strOrNull(b.bio, 20000),
    position: strOrNull(b.position, 160),
    debut_date: dateOrNull(b.debut_date, 'Debut date'),
    nationality: strOrNull(b.nationality, 100),
    socials: jsonOf(b.socials, {}),
    status,
    featured: boolOf(b.featured, false),
    created_at: ts,
    updated_at: ts,
  });
  await logReq(req, 'artist.create', 'artist', id, { company_id: company.id });
  const row = await one('select * from artists where id = $1', [id]);
  res.status(201).json({ artist: { ...row, socials: safeJson(row!.socials, {}) } });
});

companyRouter.patch('/:companyId/artists/:id', async (req, res) => {
  const { company } = await ctxOf(req, 'artists');
  const id = String(req.params.id);
  const existing = await one('select * from artists where id = $1 and company_id = $2', [id, company.id]);
  if (!existing) fail(404, 'Artist not found');
  const b = req.body ?? {};
  const sets: string[] = [];
  const vals: unknown[] = [];
  const push = (col: string, val: unknown) => {
    vals.push(val);
    sets.push(`${col} = $${vals.length}`);
  };
  if (b.stage_name !== undefined) {
    const v = strOrNull(b.stage_name, 160);
    if (!v) fail(400, 'Stage name is required');
    push('stage_name', v);
  }
  if (b.real_name !== undefined) push('real_name', strOrNull(b.real_name, 160));
  if (b.bio !== undefined) push('bio', strOrNull(b.bio, 20000));
  if (b.position !== undefined) push('position', strOrNull(b.position, 160));
  if (b.debut_date !== undefined) push('debut_date', dateOrNull(b.debut_date, 'Debut date'));
  if (b.nationality !== undefined) push('nationality', strOrNull(b.nationality, 100));
  if (b.socials !== undefined) push('socials', jsonOf(b.socials, {}));
  if (b.profile_media_id !== undefined) push('profile_media_id', await optionalMedia(b.profile_media_id, company.id, 'Profile image'));
  if (b.cover_media_id !== undefined) push('cover_media_id', await optionalMedia(b.cover_media_id, company.id, 'Cover image'));
  if (b.status !== undefined) {
    if (!['draft', 'published', 'archived'].includes(String(b.status))) fail(400, 'Invalid artist status');
    push('status', String(b.status));
  }
  if (b.featured !== undefined) push('featured', boolOf(b.featured, false));
  if (sets.length) {
    vals.push(now().toISOString(), id, company.id);
    await query(`update artists set ${sets.join(', ')}, updated_at = $${vals.length - 1} where id = $${vals.length} and company_id = $${vals.length + 1}`, vals);
  }
  await logReq(req, 'artist.update', 'artist', id, { company_id: company.id });
  const row = await one('select * from artists where id = $1', [id]);
  if (row && existing!.status !== 'published' && row.status === 'published') {
    await notifyArtistFollowers(id, {
      type: 'artist_update',
      title: `${row.stage_name} is now live on K-VERSE`,
      body: `${company.name} published an artist profile.`,
      link: `/artists/${row.slug}`,
      entityType: 'artist',
      entityId: id,
    });
  }
  res.json({ artist: { ...row, socials: safeJson(row!.socials, {}) } });
});

companyRouter.delete('/:companyId/artists/:id', async (req, res) => {
  const { company } = await ctxOf(req, 'artists');
  const id = String(req.params.id);
  await query(`update artists set status = 'archived', updated_at = $1 where id = $2 and company_id = $3`, [now().toISOString(), id, company.id]);
  await logReq(req, 'artist.archive', 'artist', id, { company_id: company.id });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ groups
companyRouter.get('/:companyId/groups', async (req, res) => {
  const { company } = await ctxOf(req, 'groups');
  const rows = await query(
    `select g.*, (select count(*)::int from follows f where f.target_type = 'group' and f.target_id = g.id) as followers
       from "groups" g where g.company_id = $1 order by g.created_at desc limit 200`,
    [company.id],
  );
  const ids = rows.map((r) => r.id as string);
  const members = ids.length
    ? await query(
        `select gm.group_id, gm.artist_id, gm.position, a.stage_name, a.slug, a.profile_media_id, a.status
           from group_members gm join artists a on a.id = gm.artist_id where gm.group_id = any($1::uuid[])`,
        [ids],
      )
    : [];
  res.json({
    groups: rows.map((g) => ({
      ...g,
      logo_url: g.logo_media_id ? `/api/media/${g.logo_media_id}/content` : null,
      cover_url: g.cover_media_id ? `/api/media/${g.cover_media_id}/content` : null,
      members: members
        .filter((m) => m.group_id === g.id)
        .map((m) => ({
          artist_id: m.artist_id,
          stage_name: m.stage_name,
          slug: m.slug,
          position: m.position,
          profile_url: m.profile_media_id ? `/api/media/${m.profile_media_id}/content` : null,
        })),
    })),
  });
});

async function syncGroupMembers(groupId: string, companyId: string, raw: unknown): Promise<void> {
  if (raw === undefined) return;
  const list = Array.isArray(raw) ? raw : [];
  const clean: { artist_id: string; position: string | null }[] = [];
  for (const item of list.slice(0, 40)) {
    const artistId = typeof item === 'string' ? item : String((item as any)?.artist_id ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(artistId)) fail(400, 'Invalid group member');
    await companyArtist(companyId, artistId);
    const position = typeof item === 'object' && item ? strOrNull((item as any).position, 100) : null;
    if (!clean.some((c) => c.artist_id === artistId)) clean.push({ artist_id: artistId, position });
  }
  await query('delete from group_members where group_id = $1', [groupId]);
  for (const c of clean) {
    await insertRow('group_members', { id: uuid(), group_id: groupId, artist_id: c.artist_id, position: c.position, created_at: now().toISOString() });
  }
}

companyRouter.post('/:companyId/groups', async (req, res) => {
  const { company } = await ctxOf(req, 'groups');
  const b = req.body ?? {};
  const name = strOrNull(b.name, 160);
  if (!name) fail(400, 'Group name is required', { name: 'required' });
  const id = uuid();
  const slug = await uniqueSlug('groups', 'slug', strOr(b.slug, name ?? ''), { column: 'company_id', value: company.id });
  const status = ['draft', 'published', 'archived'].includes(String(b.status)) ? String(b.status) : 'draft';
  const ts = now().toISOString();
  await insertRow('groups', {
    id,
    company_id: company.id,
    name,
    slug,
    logo_media_id: await optionalMedia(b.logo_media_id, company.id, 'Logo'),
    cover_media_id: await optionalMedia(b.cover_media_id, company.id, 'Cover image'),
    description: strOrNull(b.description, 20000),
    debut_date: dateOrNull(b.debut_date, 'Debut date'),
    status,
    featured: boolOf(b.featured, false),
    created_at: ts,
    updated_at: ts,
  });
  await syncGroupMembers(id, company.id, b.members ?? b.member_ids);
  await logReq(req, 'group.create', 'group', id, { company_id: company.id });
  const row = await one('select * from "groups" where id = $1', [id]);
  res.status(201).json({ group: row });
});

companyRouter.patch('/:companyId/groups/:id', async (req, res) => {
  const { company } = await ctxOf(req, 'groups');
  const id = String(req.params.id);
  const existing = await one('select * from "groups" where id = $1 and company_id = $2', [id, company.id]);
  if (!existing) fail(404, 'Group not found');
  const b = req.body ?? {};
  const sets: string[] = [];
  const vals: unknown[] = [];
  const push = (col: string, val: unknown) => {
    vals.push(val);
    sets.push(`${col} = $${vals.length}`);
  };
  if (b.name !== undefined) {
    const v = strOrNull(b.name, 160);
    if (!v) fail(400, 'Group name is required');
    push('name', v);
  }
  if (b.description !== undefined) push('description', strOrNull(b.description, 20000));
  if (b.debut_date !== undefined) push('debut_date', dateOrNull(b.debut_date, 'Debut date'));
  if (b.logo_media_id !== undefined) push('logo_media_id', await optionalMedia(b.logo_media_id, company.id, 'Logo'));
  if (b.cover_media_id !== undefined) push('cover_media_id', await optionalMedia(b.cover_media_id, company.id, 'Cover image'));
  if (b.status !== undefined) {
    if (!['draft', 'published', 'archived'].includes(String(b.status))) fail(400, 'Invalid group status');
    push('status', String(b.status));
  }
  if (b.featured !== undefined) push('featured', boolOf(b.featured, false));
  if (sets.length) {
    vals.push(now().toISOString(), id, company.id);
    await query(`update "groups" set ${sets.join(', ')}, updated_at = $${vals.length - 1} where id = $${vals.length} and company_id = $${vals.length + 1}`, vals);
  }
  if (b.members !== undefined || b.member_ids !== undefined) await syncGroupMembers(id, company.id, b.members ?? b.member_ids);
  await logReq(req, 'group.update', 'group', id, { company_id: company.id });
  const row = await one('select * from "groups" where id = $1', [id]);
  res.json({ group: row });
});

companyRouter.delete('/:companyId/groups/:id', async (req, res) => {
  const { company } = await ctxOf(req, 'groups');
  const id = String(req.params.id);
  await query(`update "groups" set status = 'archived', updated_at = $1 where id = $2 and company_id = $3`, [now().toISOString(), id, company.id]);
  await logReq(req, 'group.archive', 'group', id, { company_id: company.id });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ releases
const RELEASE_TYPES = ['Single', 'Digital Single', 'EP', 'Mini Album', 'Full Album', 'Special Release', 'OST', 'Other Projects'];

async function syncTracks(releaseId: string, raw: unknown): Promise<void> {
  if (raw === undefined) return;
  const list = Array.isArray(raw) ? raw : [];
  await query('delete from release_tracks where release_id = $1', [releaseId]);
  let n = 0;
  for (const item of list.slice(0, 60)) {
    const title = strOrNull(typeof item === 'string' ? item : (item as any)?.title, 200);
    if (!title) continue;
    n += 1;
    await insertRow('release_tracks', {
      id: uuid(),
      release_id: releaseId,
      track_number: intOf((item as any)?.track_number, n),
      title,
      duration: strOrNull((item as any)?.duration, 20),
      credits: strOrNull((item as any)?.credits, 2000),
      created_at: now().toISOString(),
    });
  }
}

async function releaseDtoForCompany(id: string) {
  const row = await one('select * from releases where id = $1', [id]);
  if (!row) return null;
  const tracks = await query('select * from release_tracks where release_id = $1 order by track_number, created_at', [id]);
  return {
    ...row,
    streaming_links: safeJson(row.streaming_links, {}),
    cover_url: row.cover_media_id ? `/api/media/${row.cover_media_id}/content` : null,
    tracks,
  };
}

companyRouter.get('/:companyId/releases', async (req, res) => {
  const { company } = await ctxOf(req, 'releases');
  const rows = await query(
    `select r.*, a.stage_name as artist_name, g.name as group_name
       from releases r
       left join artists a on a.id = r.artist_id
       left join "groups" g on g.id = r.group_id
      where r.company_id = $1 order by coalesce(r.release_date, r.created_at::date) desc, r.created_at desc limit 200`,
    [company.id],
  );
  res.json({
    releases: rows.map((r) => ({
      ...r,
      streaming_links: safeJson(r.streaming_links, {}),
      cover_url: r.cover_media_id ? `/api/media/${r.cover_media_id}/content` : null,
    })),
  });
});

companyRouter.post('/:companyId/releases', async (req, res) => {
  const { company } = await ctxOf(req, 'releases');
  const b = req.body ?? {};
  const title = strOrNull(b.title, 200);
  if (!title) fail(400, 'Release title is required', { title: 'required' });
  const releaseType = RELEASE_TYPES.includes(String(b.release_type)) ? String(b.release_type) : 'Single';
  const pub = publishingFields(b);
  const status = pub.status && ['draft', 'scheduled', 'published', 'archived'].includes(pub.status) ? pub.status : 'draft';
  if (status === 'scheduled' && !pub.scheduled_for) fail(400, 'Scheduled releases need a publish date and time', { scheduled_for: 'required' });
  const id = uuid();
  const slug = await uniqueSlug('releases', 'slug', strOr(b.slug, title ?? ''), { column: 'company_id', value: company.id });
  const ts = now().toISOString();
  await insertRow('releases', {
    id,
    company_id: company.id,
    title,
    slug,
    cover_media_id: await optionalMedia(b.cover_media_id, company.id, 'Cover artwork'),
    release_type: releaseType,
    description: strOrNull(b.description, 20000),
    release_date: dateOrNull(b.release_date, 'Release date'),
    music_video_url: httpUrl(b.music_video_url, 'Music video URL'),
    streaming_links: jsonOf(b.streaming_links, {}),
    credits: strOrNull(b.credits, 5000),
    artist_id: await companyArtist(company.id, b.artist_id),
    group_id: await companyGroup(company.id, b.group_id),
    status,
    scheduled_for: status === 'scheduled' ? pub.scheduled_for ?? null : null,
    published_at: status === 'published' ? ts : null,
    featured: boolOf(b.featured, false),
    created_at: ts,
    updated_at: ts,
  });
  await syncTracks(id, b.tracklist ?? b.tracks);
  await logReq(req, 'release.create', 'release', id, { company_id: company.id });
  res.status(201).json({ release: await releaseDtoForCompany(id) });
});

companyRouter.patch('/:companyId/releases/:id', async (req, res) => {
  const { company } = await ctxOf(req, 'releases');
  const id = String(req.params.id);
  const existing = await one('select * from releases where id = $1 and company_id = $2', [id, company.id]);
  if (!existing) fail(404, 'Release not found');
  const b = req.body ?? {};
  const sets: string[] = [];
  const vals: unknown[] = [];
  const push = (col: string, val: unknown) => {
    vals.push(val);
    sets.push(`${col} = $${vals.length}`);
  };
  if (b.title !== undefined) {
    const v = strOrNull(b.title, 200);
    if (!v) fail(400, 'Release title is required');
    push('title', v);
  }
  if (b.release_type !== undefined) {
    if (!RELEASE_TYPES.includes(String(b.release_type))) fail(400, 'Invalid release type');
    push('release_type', String(b.release_type));
  }
  if (b.description !== undefined) push('description', strOrNull(b.description, 20000));
  if (b.release_date !== undefined) push('release_date', dateOrNull(b.release_date, 'Release date'));
  if (b.music_video_url !== undefined) push('music_video_url', httpUrl(b.music_video_url, 'Music video URL'));
  if (b.streaming_links !== undefined) push('streaming_links', jsonOf(b.streaming_links, {}));
  if (b.credits !== undefined) push('credits', strOrNull(b.credits, 5000));
  if (b.cover_media_id !== undefined) push('cover_media_id', await optionalMedia(b.cover_media_id, company.id, 'Cover artwork'));
  if (b.artist_id !== undefined) push('artist_id', await companyArtist(company.id, b.artist_id));
  if (b.group_id !== undefined) push('group_id', await companyGroup(company.id, b.group_id));
  if (b.featured !== undefined) push('featured', boolOf(b.featured, false));
  const pub = publishingFields(b);
  if (pub.status !== undefined) {
    if (!['draft', 'scheduled', 'published', 'archived'].includes(pub.status)) fail(400, 'Invalid release status');
    push('status', pub.status);
    if (pub.status === 'scheduled') push('scheduled_for', pub.scheduled_for ?? null);
    else if (pub.scheduled_for !== undefined) push('scheduled_for', pub.scheduled_for);
    if (pub.status === 'published' && existing!.status !== 'published') push('published_at', now().toISOString());
  }
  if (sets.length) {
    vals.push(now().toISOString(), id, company.id);
    await query(`update releases set ${sets.join(', ')}, updated_at = $${vals.length - 1} where id = $${vals.length} and company_id = $${vals.length + 1}`, vals);
  }
  await syncTracks(id, b.tracklist ?? b.tracks);
  await logReq(req, 'release.update', 'release', id, { company_id: company.id });
  const fresh = await one('select * from releases where id = $1', [id]);
  if (fresh && fresh.status === 'published' && existing!.status !== 'published') {
    await notifyCompanyFollowers(
      company.id,
      {
        type: 'new_release',
        title: `${company.name}: new release — ${fresh.title}`,
        body: `${fresh.release_type} out now on K-VERSE.`,
        link: `/releases/${fresh.slug}`,
        entityType: 'release',
        entityId: id,
      },
      company.owner_user_id,
    );
  }
  res.json({ release: await releaseDtoForCompany(id) });
});

companyRouter.delete('/:companyId/releases/:id', async (req, res) => {
  const { company } = await ctxOf(req, 'releases');
  const id = String(req.params.id);
  await query(`update releases set status = 'archived', updated_at = $1 where id = $2 and company_id = $3`, [now().toISOString(), id, company.id]);
  await logReq(req, 'release.archive', 'release', id, { company_id: company.id });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ announcements & news
const CONTENT_TABLES = ['announcements', 'news'] as const;
const CONTENT_CATEGORIES = ['Official Notice', 'Artist Update', 'Release Announcement', 'Event Announcement', 'Company News', 'Important Information'];

function contentRouterFor(table: 'announcements' | 'news', permission: 'announcements' | 'news') {
  const base = `/:companyId/${table}`;
  const r = express.Router();

  r.get(base, async (req, res) => {
    const { company } = await ctxOf(req, permission);
    const rows = await query(`select * from ${table} where company_id = $1 order by coalesce(published_at, created_at) desc limit 200`, [company.id]);
    res.json({ items: rows });
  });

  r.get(`${base}/:id`, async (req, res) => {
    const { company } = await ctxOf(req, permission);
    const row = await one(`select * from ${table} where id = $1 and company_id = $2`, [String(req.params.id), company.id]);
    if (!row) fail(404, 'Not found');
    res.json({ item: row });
  });

  r.post(base, async (req, res) => {
    const { company } = await ctxOf(req, permission);
    const b = req.body ?? {};
    const title = strOrNull(b.title, 250);
    if (!title) fail(400, 'Title is required', { title: 'required' });
    const category = CONTENT_CATEGORIES.includes(String(b.category)) ? String(b.category) : 'Official Notice';
    const pub = publishingFields(b);
    const status = pub.status && ['draft', 'scheduled', 'published', 'archived'].includes(pub.status) ? pub.status : 'draft';
    if (status === 'scheduled' && !pub.scheduled_for) fail(400, 'Scheduled content needs a publish date and time', { scheduled_for: 'required' });
    const id = uuid();
    const slug = await uniqueSlug(table, 'slug', strOr(b.slug, title ?? ''), { column: 'company_id', value: company.id });
    const ts = now().toISOString();
    await insertRow(table, {
      id,
      company_id: company.id,
      title,
      slug,
      content: strOr(b.content, ''),
      excerpt: strOrNull(b.excerpt, 500) ?? (strOr(b.content, '').slice(0, 220) || null),
      cover_media_id: await optionalMedia(b.cover_media_id, company.id, 'Cover image'),
      category,
      author_user_id: req.user!.id,
      status,
      scheduled_for: status === 'scheduled' ? pub.scheduled_for ?? null : null,
      published_at: status === 'published' ? ts : null,
      featured: boolOf(b.featured, false),
      created_at: ts,
      updated_at: ts,
    });
    await logReq(req, `${table}.create`, table, id, { company_id: company.id });
    res.status(201).json({ item: await one(`select * from ${table} where id = $1`, [id]) });
  });

  r.patch(`${base}/:id`, async (req, res) => {
    const { company } = await ctxOf(req, permission);
    const id = String(req.params.id);
    const existing = await one(`select * from ${table} where id = $1 and company_id = $2`, [id, company.id]);
    if (!existing) fail(404, 'Not found');
    const b = req.body ?? {};
    const sets: string[] = [];
    const vals: unknown[] = [];
    const push = (col: string, val: unknown) => {
      vals.push(val);
      sets.push(`${col} = $${vals.length}`);
    };
    if (b.title !== undefined) {
      const v = strOrNull(b.title, 250);
      if (!v) fail(400, 'Title is required');
      push('title', v);
    }
    if (b.content !== undefined) push('content', strOr(b.content, ''));
    if (b.excerpt !== undefined) push('excerpt', strOrNull(b.excerpt, 500));
    if (b.category !== undefined) {
      if (!CONTENT_CATEGORIES.includes(String(b.category))) fail(400, 'Invalid category');
      push('category', String(b.category));
    }
    if (b.cover_media_id !== undefined) push('cover_media_id', await optionalMedia(b.cover_media_id, company.id, 'Cover image'));
    if (b.featured !== undefined) push('featured', boolOf(b.featured, false));
    const pub = publishingFields(b);
    if (pub.status !== undefined) {
      if (!['draft', 'scheduled', 'published', 'archived'].includes(pub.status)) fail(400, 'Invalid status');
      push('status', pub.status);
      if (pub.status === 'scheduled') push('scheduled_for', pub.scheduled_for ?? null);
      else if (pub.scheduled_for !== undefined) push('scheduled_for', pub.scheduled_for);
      if (pub.status === 'published' && existing!.status !== 'published') push('published_at', now().toISOString());
    }
    if (sets.length) {
      vals.push(now().toISOString(), id, company.id);
      await query(`update ${table} set ${sets.join(', ')}, updated_at = $${vals.length - 1} where id = $${vals.length} and company_id = $${vals.length + 1}`, vals);
    }
    await logReq(req, `${table}.update`, table, id, { company_id: company.id });
    const fresh = await one(`select * from ${table} where id = $1`, [id]);
    if (fresh && fresh.status === 'published' && existing!.status !== 'published') {
      await notifyCompanyFollowers(
        company.id,
        {
          type: 'company_announcement',
          title: `${company.name}: ${fresh.title}`,
          body: String(fresh.excerpt ?? '').slice(0, 180) || 'New from your followed company.',
          link: `/${table}/${fresh.slug}`,
          entityType: table,
          entityId: id,
        },
        company.owner_user_id,
      );
    }
    res.json({ item: fresh });
  });

  r.delete(`${base}/:id`, async (req, res) => {
    const { company } = await ctxOf(req, permission);
    const id = String(req.params.id);
    await query(`update ${table} set status = 'archived', updated_at = $1 where id = $2 and company_id = $3`, [now().toISOString(), id, company.id]);
    await logReq(req, `${table}.archive`, table, id, { company_id: company.id });
    res.json({ ok: true });
  });

  return r;
}

companyRouter.use(contentRouterFor('announcements', 'announcements'));
companyRouter.use(contentRouterFor('news', 'news'));

// ------------------------------------------------------------------ events
companyRouter.get('/:companyId/events', async (req, res) => {
  const { company } = await ctxOf(req, 'events');
  const rows = await query(
    `select e.*, a.stage_name as artist_name, g.name as group_name
       from events e left join artists a on a.id = e.artist_id left join "groups" g on g.id = e.group_id
      where e.company_id = $1 order by e.start_at desc limit 200`,
    [company.id],
  );
  res.json({ events: rows });
});

companyRouter.post('/:companyId/events', async (req, res) => {
  const { company } = await ctxOf(req, 'events');
  const b = req.body ?? {};
  const title = strOrNull(b.title, 250);
  if (!title) fail(400, 'Event title is required', { title: 'required' });
  const startAt = tsOrNull(b.start_at, 'Start date');
  if (!startAt) fail(400, 'Start date is required', { start_at: 'required' });
  const endAt = tsOrNull(b.end_at, 'End date');
  if (endAt && new Date(endAt) < new Date(startAt!)) fail(400, 'End date must be after the start date');
  const pub = publishingFields(b);
  const status = pub.status && ['draft', 'scheduled', 'published', 'cancelled', 'archived'].includes(pub.status) ? pub.status : 'draft';
  if (status === 'scheduled' && !pub.scheduled_for) fail(400, 'Scheduled events need a publish date and time', { scheduled_for: 'required' });
  const id = uuid();
  const slug = await uniqueSlug('events', 'slug', strOr(b.slug, title ?? ''), { column: 'company_id', value: company.id });
  const ts = now().toISOString();
  await insertRow('events', {
    id,
    company_id: company.id,
    title,
    slug,
    description: strOrNull(b.description, 20000),
    cover_media_id: await optionalMedia(b.cover_media_id, company.id, 'Cover image'),
    artist_id: await companyArtist(company.id, b.artist_id),
    group_id: await companyGroup(company.id, b.group_id),
    start_at: startAt,
    end_at: endAt,
    venue: strOrNull(b.venue, 250),
    online_url: httpUrl(b.online_url, 'Online event link'),
    ticket_url: httpUrl(b.ticket_url, 'Ticket link'),
    status,
    scheduled_for: status === 'scheduled' ? pub.scheduled_for ?? null : null,
    published_at: status === 'published' ? ts : null,
    featured: boolOf(b.featured, false),
    created_at: ts,
    updated_at: ts,
  });
  await logReq(req, 'event.create', 'event', id, { company_id: company.id });
  res.status(201).json({ event: await one('select * from events where id = $1', [id]) });
});

companyRouter.patch('/:companyId/events/:id', async (req, res) => {
  const { company } = await ctxOf(req, 'events');
  const id = String(req.params.id);
  const existing = await one('select * from events where id = $1 and company_id = $2', [id, company.id]);
  if (!existing) fail(404, 'Event not found');
  const b = req.body ?? {};
  const sets: string[] = [];
  const vals: unknown[] = [];
  const push = (col: string, val: unknown) => {
    vals.push(val);
    sets.push(`${col} = $${vals.length}`);
  };
  if (b.title !== undefined) {
    const v = strOrNull(b.title, 250);
    if (!v) fail(400, 'Event title is required');
    push('title', v);
  }
  if (b.description !== undefined) push('description', strOrNull(b.description, 20000));
  if (b.cover_media_id !== undefined) push('cover_media_id', await optionalMedia(b.cover_media_id, company.id, 'Cover image'));
  if (b.artist_id !== undefined) push('artist_id', await companyArtist(company.id, b.artist_id));
  if (b.group_id !== undefined) push('group_id', await companyGroup(company.id, b.group_id));
  if (b.start_at !== undefined) {
    const v = tsOrNull(b.start_at, 'Start date');
    if (!v) fail(400, 'Start date is required');
    push('start_at', v);
  }
  if (b.end_at !== undefined) push('end_at', tsOrNull(b.end_at, 'End date'));
  if (b.venue !== undefined) push('venue', strOrNull(b.venue, 250));
  if (b.online_url !== undefined) push('online_url', httpUrl(b.online_url, 'Online event link'));
  if (b.ticket_url !== undefined) push('ticket_url', httpUrl(b.ticket_url, 'Ticket link'));
  if (b.featured !== undefined) push('featured', boolOf(b.featured, false));
  const pub = publishingFields(b);
  if (pub.status !== undefined) {
    if (!['draft', 'scheduled', 'published', 'cancelled', 'archived'].includes(pub.status)) fail(400, 'Invalid event status');
    push('status', pub.status);
    if (pub.status === 'scheduled') push('scheduled_for', pub.scheduled_for ?? null);
    else if (pub.scheduled_for !== undefined) push('scheduled_for', pub.scheduled_for);
    if (pub.status === 'published' && existing!.status !== 'published') push('published_at', now().toISOString());
  }
  if (sets.length) {
    vals.push(now().toISOString(), id, company.id);
    await query(`update events set ${sets.join(', ')}, updated_at = $${vals.length - 1} where id = $${vals.length} and company_id = $${vals.length + 1}`, vals);
  }
  await logReq(req, 'event.update', 'event', id, { company_id: company.id });
  const fresh = await one('select * from events where id = $1', [id]);
  if (fresh && fresh.status === 'published' && existing!.status !== 'published') {
    await notifyCompanyFollowers(
      company.id,
      {
        type: 'upcoming_event',
        title: `${company.name}: ${fresh.title}`,
        body: `New event on ${new Date(fresh.start_at).toUTCString()}.`,
        link: `/events/${fresh.slug}`,
        entityType: 'event',
        entityId: id,
      },
      company.owner_user_id,
    );
  }
  res.json({ event: fresh });
});

companyRouter.delete('/:companyId/events/:id', async (req, res) => {
  const { company } = await ctxOf(req, 'events');
  const id = String(req.params.id);
  await query(`update events set status = 'archived', updated_at = $1 where id = $2 and company_id = $3`, [now().toISOString(), id, company.id]);
  await logReq(req, 'event.archive', 'event', id, { company_id: company.id });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ followers
companyRouter.get('/:companyId/followers', async (req, res) => {
  const { company } = await ctxOf(req, 'analytics');
  const { limit, offset, page } = pageParams(req, 20, 100);
  const rows = await query(
    `select f.created_at, f.target_type, f.target_id, pr.display_name, pr.handle, pr.avatar_media_id
       from follows f
       join profiles pr on pr.user_id = f.follower_user_id
      where (f.target_type = 'company' and f.target_id = $1)
         or (f.target_type = 'artist' and f.target_id in (select id from artists where company_id = $1))
         or (f.target_type = 'group' and f.target_id in (select id from "groups" where company_id = $1))
      order by f.created_at desc limit $2 offset $3`,
    [company.id, limit, offset],
  );
  const total = await one(
    `select count(*)::int as c from follows f
      where (f.target_type = 'company' and f.target_id = $1)
         or (f.target_type = 'artist' and f.target_id in (select id from artists where company_id = $1))
         or (f.target_type = 'group' and f.target_id in (select id from "groups" where company_id = $1))`,
    [company.id],
  );
  res.json({ followers: rows, total: total?.c ?? 0, page });
});

// ------------------------------------------------------------------ analytics
companyRouter.get('/:companyId/analytics', async (req, res) => {
  const { company } = await ctxOf(req, 'analytics');
  const cid = company.id as string;

  const viewsByDay = await query(
    `select view_day::text as day, count(*)::int as views from view_events
      where view_day >= current_date - interval '29 days'
        and ((entity_type = 'company' and entity_id = $1)
          or (entity_type = 'artist' and entity_id in (select id from artists where company_id = $1))
          or (entity_type = 'group' and entity_id in (select id from "groups" where company_id = $1))
          or (entity_type = 'release' and entity_id in (select id from releases where company_id = $1))
          or (entity_type = 'announcement' and entity_id in (select id from announcements where company_id = $1))
          or (entity_type = 'news' and entity_id in (select id from news where company_id = $1))
          or (entity_type = 'event' and entity_id in (select id from events where company_id = $1)))
      group by view_day order by view_day`,
    [cid],
  );
  const topContent = await query(
    `select 'release' as kind, id, title as name, slug, views from releases where company_id = $1 and status = 'published'
     union all
     select 'artist' as kind, id, stage_name as name, slug, views from artists where company_id = $1 and status = 'published'
     union all
     select 'announcement' as kind, id, title as name, slug, views from announcements where company_id = $1 and status = 'published'
     union all
     select 'event' as kind, id, title as name, slug, 0 as views from events where company_id = $1 and status = 'published'
     order by views desc limit 10`,
    [cid],
  );
  const engagement = await one(
    `select
       (select count(*)::int from community_posts where company_id = $1 and status = 'published') as posts,
       (select coalesce(sum(like_count), 0)::int from community_posts where company_id = $1 and status = 'published') as likes,
       (select coalesce(sum(comment_count), 0)::int from community_posts where company_id = $1 and status = 'published') as comments,
       (select count(*)::int from follows where target_type = 'company' and target_id = $1) as company_followers,
       (select count(*)::int from follows where target_type = 'artist' and target_id in (select id from artists where company_id = $1)) as artist_followers,
       (select count(*)::int from follows where target_type = 'group' and target_id in (select id from "groups" where company_id = $1)) as group_followers`,
    [cid],
  );
  const entityViews = await one(
    `select
       coalesce((select views from companies where id = $1), 0)::int as profile_views,
       coalesce((select sum(views) from artists where company_id = $1), 0)::int as artist_views,
       coalesce((select sum(views) from releases where company_id = $1), 0)::int as release_views,
       coalesce((select sum(views) from announcements where company_id = $1), 0)::int as announcement_views,
       coalesce((select sum(views) from news where company_id = $1), 0)::int as news_views`,
    [cid],
  );
  res.json({ viewsByDay, topContent, engagement, entityViews, range: 'last 30 days' });
});

// ------------------------------------------------------------------ staff
companyRouter.get('/:companyId/staff', async (req, res) => {
  const { company } = await ctxOf(req, 'staff');
  const members = await query(
    `select m.id, m.user_id, m.role, m.status, m.created_at, u.email, pr.display_name, pr.handle, pr.avatar_media_id,
            coalesce((select json_agg(json_build_object('permission', cp.permission, 'granted', cp.granted)) from company_permissions cp where cp.company_id = m.company_id and cp.user_id = m.user_id), '[]'::json) as permissions
       from company_members m
       join users u on u.id = m.user_id
       join profiles pr on pr.user_id = m.user_id
      where m.company_id = $1 and m.status <> 'revoked'
      order by m.created_at`,
    [company.id],
  );
  const invites = await query(
    `select id, email, role, expires_at, accepted_at, created_at from company_invites
      where company_id = $1 and accepted_at is null and expires_at > now() order by created_at desc`,
    [company.id],
  );
  res.json({ members, invites });
});

companyRouter.post('/:companyId/staff/invite', async (req, res) => {
  const ctx = await ctxOf(req, 'staff');
  requireOwnerLevel(req, ctx);
  const company = ctx.company;
  const email = strOrNull(req.body?.email, 200)?.toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, 'A valid email is required', { email: 'required' });
  const role = ['admin', 'staff'].includes(String(req.body?.role)) ? String(req.body!.role) : 'staff';
  const perms: unknown = req.body?.permissions;
  const existingUser = await one('select id from users where lower(email) = $1', [email]);
  if (existingUser) {
    if (existingUser.id === company.owner_user_id) fail(400, 'That user already owns this company');
    const member = await one('select * from company_members where company_id = $1 and user_id = $2', [company.id, existingUser.id]);
    if (member && member.status === 'active') fail(409, 'This person is already on your team');
  }
  const token = randomToken(24);
  const id = uuid();
  const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  await insertRow('company_invites', {
    id,
    company_id: company.id,
    email: email!,
    role,
    token_hash: sha256(token),
    invited_by: req.user!.id,
    expires_at: expires,
    created_at: now().toISOString(),
  });
  if (existingUser) {
    const member = await one('select * from company_members where company_id = $1 and user_id = $2', [company.id, existingUser.id]);
    if (member) {
      await query(`update company_members set role = $1, status = 'invited', invited_by = $2, updated_at = $3 where id = $4`, [role, req.user!.id, now().toISOString(), member.id]);
    } else {
      await insertRow('company_members', { id: uuid(), company_id: company.id, user_id: existingUser.id, role, status: 'invited', invited_by: req.user!.id, created_at: now().toISOString(), updated_at: now().toISOString() });
    }
  }
  if (Array.isArray(perms) && existingUser) {
    await query('delete from company_permissions where company_id = $1 and user_id = $2', [company.id, existingUser.id]);
    for (const p of perms.slice(0, 30)) {
      if ((COMPANY_PERMISSIONS as readonly string[]).includes(String(p))) {
        await insertRow('company_permissions', { id: uuid(), company_id: company.id, user_id: existingUser.id, permission: String(p), granted: true, created_at: now().toISOString() });
      }
    }
  }
  const acceptUrl = `${config.appUrl || ''}/dashboard/accept-invite?token=${token}`;
  const mail = await sendMail({
    to: email!,
    subject: `${company.name} invited you to their K-VERSE team`,
    text: `You have been invited to join ${company.name} on K-VERSE as ${role}.\n\nAccept the invitation: ${acceptUrl}\n\nThis invitation expires in 7 days.`,
  });
  await logReq(req, 'company.staff_invite', 'company', company.id, { email });
  res.status(201).json({ ok: true, email_sent: mail.delivered, accept_url: mail.delivered ? undefined : acceptUrl });
});

companyRouter.patch('/:companyId/staff/:userId', async (req, res) => {
  const ctx = await ctxOf(req, 'staff');
  requireOwnerLevel(req, ctx);
  const company = ctx.company;
  const userId = String(req.params.userId);
  const member = await one('select * from company_members where company_id = $1 and user_id = $2', [company.id, userId]);
  if (!member) fail(404, 'Team member not found');
  if (member!.role === 'owner' || userId === company.owner_user_id) fail(400, 'The company owner’s access cannot be changed');
  const b = req.body ?? {};
  if (b.role !== undefined) {
    if (!['admin', 'staff'].includes(String(b.role))) fail(400, 'Invalid role');
    await query('update company_members set role = $1, updated_at = $2 where id = $3', [String(b.role), now().toISOString(), member!.id]);
  }
  if (Array.isArray(b.permissions)) {
    await query('delete from company_permissions where company_id = $1 and user_id = $2', [company.id, userId]);
    for (const p of b.permissions.slice(0, 30)) {
      if ((COMPANY_PERMISSIONS as readonly string[]).includes(String(p))) {
        await insertRow('company_permissions', { id: uuid(), company_id: company.id, user_id: userId, permission: String(p), granted: true, created_at: now().toISOString() });
      }
    }
  }
  await logReq(req, 'company.staff_update', 'company', company.id, { user_id: userId });
  res.json({ ok: true });
});

companyRouter.delete('/:companyId/staff/:userId', async (req, res) => {
  const ctx = await ctxOf(req, 'staff');
  requireOwnerLevel(req, ctx);
  const company = ctx.company;
  const userId = String(req.params.userId);
  if (userId === company.owner_user_id) fail(400, 'The company owner cannot be removed');
  await query(`update company_members set status = 'revoked', updated_at = $1 where company_id = $2 and user_id = $3`, [now().toISOString(), company.id, userId]);
  await query('delete from company_permissions where company_id = $1 and user_id = $2', [company.id, userId]);
  const hasRole = await one(`select 1 from user_roles where user_id = $1 and role = 'company_staff'`, [userId]);
  if (hasRole) await revokeRole(userId, 'company_staff');
  await logReq(req, 'company.staff_remove', 'company', company.id, { user_id: userId });
  res.json({ ok: true });
});

// ------------------------------------------------------------------ accept invite (no :companyId)
companyRouter.post('/invites/:token/accept', async (req, res) => {
  const user = requireUser(req);
  const token = String(req.params.token ?? '');
  if (!token) fail(400, 'Invitation token missing');
  const invite = await one('select * from company_invites where token_hash = $1', [sha256(token)]);
  if (!invite) fail(404, 'Invitation not found or already used');
  if (invite!.accepted_at) fail(409, 'This invitation was already accepted');
  if (new Date(invite!.expires_at).getTime() < Date.now()) fail(410, 'This invitation has expired');
  if (String(user.email).toLowerCase() !== String(invite!.email).toLowerCase()) fail(403, 'Sign in with the invited email address to accept');
  const company = await one('select * from companies where id = $1', [invite!.company_id]);
  if (!company) fail(404, 'Company not found');
  const member = await one('select * from company_members where company_id = $1 and user_id = $2', [company!.id, user.id]);
  if (member) {
    await query(`update company_members set role = $1, status = 'active', updated_at = $2 where id = $3`, [invite!.role, now().toISOString(), member.id]);
  } else {
    await insertRow('company_members', { id: uuid(), company_id: company!.id, user_id: user.id, role: invite!.role, status: 'active', invited_by: invite!.invited_by, created_at: now().toISOString(), updated_at: now().toISOString() });
  }
  await query('update company_invites set accepted_at = $1 where id = $2', [now().toISOString(), invite!.id]);
  await grantRole(user.id, 'company_staff', company!.id);
  await logReq(req, 'company.invite_accept', 'company', company!.id, { user_id: user.id });
  res.json({ ok: true, company: { id: company!.id, name: company!.name, slug: company!.slug } });
});

// ------------------------------------------------------------------ resolve company id helper for other routers
export async function companyIdFromParam(req: express.Request): Promise<string> {
  const raw = String(req.params.companyId ?? '');
  if (/^[0-9a-f-]{36}$/i.test(raw)) return raw;
  const c = await one('select id from companies where slug = $1', [raw]);
  if (!c) fail(404, 'Company not found');
  return c!.id as string;
}

export const _internal = { strOrNull, strOr, boolOf, intOf, tsOrNull, dateOrNull, jsonOf, httpUrl, optionalMedia, slugify };
