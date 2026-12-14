import express from 'express';
import { insertRow, one, query } from '../db.js';
import { requireUser } from '../auth.js';
import { notifyUser } from '../notify.js';
import { escapeLike, fail, now, pageParams, queryString, safeJson, uuid } from '../util.js';
import { logReq, mediaUrl, requireUuidParam } from './helpers.js';

export const communityRouter = express.Router();

const POST_SELECT = `
  select p.*, pr.display_name as author_name, pr.handle as author_handle, pr.avatar_media_id as author_avatar_media_id,
         c.name as company_name, c.slug as company_slug, c.logo_media_id as company_logo_media_id
    from community_posts p
    join profiles pr on pr.user_id = p.author_user_id
    left join companies c on c.id = p.company_id`;

function postDto(p: Record<string, any>, media: Record<string, any>[], liked?: boolean, author = false) {
  return {
    id: p.id,
    content: p.content,
    status: p.status,
    company_id: p.company_id ?? null,
    company_name: p.company_name ?? null,
    company_slug: p.company_slug ?? null,
    company_logo_url: mediaUrl(p.company_logo_media_id),
    created_at: p.created_at,
    updated_at: p.updated_at,
    like_count: Number(p.like_count),
    comment_count: Number(p.comment_count),
    share_count: Number(p.share_count),
    liked: liked ?? undefined,
    is_author: author ? true : undefined,
    author: {
      id: p.author_user_id,
      display_name: p.author_name,
      handle: p.author_handle,
      avatar_url: mediaUrl(p.author_avatar_media_id),
      is_official: Boolean(p.company_id),
    },
    media: media.map((m) => ({
      id: m.media_id,
      kind: m.kind,
      url: mediaUrl(m.media_id),
      external_url: m.storage === 'link' ? m.url : null,
      title: m.title ?? '',
    })),
  };
}

async function mediaForPosts(ids: string[]) {
  if (ids.length === 0) return new Map<string, Record<string, any>[]>();
  const rows = await query(
    `select pm.post_id, pm.media_id, m.kind, m.url, m.storage, m.title, pm.sort_order
       from post_media pm join media m on m.id = pm.media_id
      where pm.post_id = any($1::uuid[]) order by pm.sort_order asc`,
    [ids],
  );
  const map = new Map<string, Record<string, any>[]>();
  for (const r of rows) {
    const list = map.get(r.post_id) ?? [];
    list.push(r);
    map.set(r.post_id, list);
  }
  return map;
}

async function likeSet(req: express.Request, ids: string[]) {
  if (!req.user || ids.length === 0) return new Set<string>();
  const rows = await query<{ post_id: string }>('select post_id from post_likes where user_id = $1 and post_id = any($2::uuid[])', [req.user.id, ids]);
  return new Set(rows.map((r) => r.post_id));
}

async function recomputePostCounters(postId: string) {
  await query(
    `update community_posts set
        like_count = (select count(*)::int from post_likes where post_id = $1),
        comment_count = (select count(*)::int from post_comments where post_id = $1 and status = 'published'),
        share_count = (select count(*)::int from post_shares where post_id = $1),
        updated_at = updated_at
      where id = $1`,
    [postId],
  );
  return one('select like_count, comment_count, share_count from community_posts where id = $1', [postId]);
}

// ------------------------------------------------------------------ feed
communityRouter.get('/community/posts', async (req, res) => {
  const scope = queryString(req, 'scope', 20) || 'all';
  const companyId = queryString(req, 'company_id', 60);
  const companySlug = queryString(req, 'company', 80);
  const handle = queryString(req, 'author', 60);
  const q = queryString(req, 'q', 100);
  const sort = queryString(req, 'sort', 20);
  const { limit, offset } = pageParams(req, 10, 30);
  const where = [`p.status = 'published'`, `(p.company_id is null or c.status = 'approved')`];
  const params: unknown[] = [];
  if (scope === 'following') {
    if (!req.user) fail(401, 'Sign in to view your following feed');
    params.push(req.user!.id);
    where.push(`exists (
      select 1 from follows f where f.follower_user_id = $${params.length}
        and ((f.target_type = 'company' and f.target_id = p.company_id)
          or (f.target_type = 'artist' and exists (select 1 from artists a where a.id = f.target_id and a.company_id = p.company_id))
          or (f.target_type = 'group' and exists (select 1 from "groups" g where g.id = f.target_id and g.company_id = p.company_id)))
    )`);
  }
  if (companyId) {
    params.push(companyId);
    where.push(`p.company_id = $${params.length}::uuid`);
  }
  if (companySlug) {
    params.push(companySlug);
    where.push(`c.slug = $${params.length}`);
  }
  if (handle) {
    params.push(handle.toLowerCase());
    where.push(`lower(pr.handle) = $${params.length}`);
  }
  if (q) {
    params.push(`%${escapeLike(q)}%`);
    where.push(`p.content ilike $${params.length}`);
  }
  const order =
    sort === 'trending'
      ? '(p.like_count * 2 + p.comment_count * 3 + p.share_count * 2) desc, p.created_at desc'
      : 'p.created_at desc';
  const rows = await query(`${POST_SELECT} where ${where.join(' and ')} order by ${order} limit ${limit} offset ${offset}`, params);
  const totalRow = await one(
    `select count(*)::int as c from community_posts p join profiles pr on pr.user_id = p.author_user_id left join companies c on c.id = p.company_id where ${where.join(' and ')}`,
    params,
  );
  const ids = rows.map((r) => r.id);
  const [mediaMap, likes] = await Promise.all([mediaForPosts(ids), likeSet(req, ids)]);
  res.json({
    items: rows.map((r) => postDto(r, mediaMap.get(r.id) ?? [], likes.has(r.id), req.user?.id === r.author_user_id)),
    total: totalRow?.c ?? 0,
    page: Math.floor(offset / limit) + 1,
    has_more: offset + rows.length < (totalRow?.c ?? 0),
  });
});

communityRouter.get('/community/posts/:id', async (req, res) => {
  const id = requireUuidParam(req.params.id);
  const row = await one(`${POST_SELECT} where p.id = $1`, [id]);
  if (!row) fail(404, 'Post not found');
  if (row!.status !== 'published' && req.user?.id !== row!.author_user_id && !req.user?.isAdmin) fail(404, 'Post not found');
  const [mediaMap, likes] = await Promise.all([mediaForPosts([id]), likeSet(req, [id])]);
  res.json({ post: postDto(row!, mediaMap.get(id) ?? [], likes.has(id), req.user?.id === row!.author_user_id) });
});

function parseMediaIds(body: Record<string, any>): string[] {
  const raw = body.media_ids;
  if (!Array.isArray(raw)) return [];
  const ids = raw.filter((v) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v)).slice(0, 6);
  return Array.from(new Set(ids));
}

async function setPostMedia(postId: string, mediaIds: string[], userId: string) {
  await query('delete from post_media where post_id = $1', [postId]);
  let i = 0;
  for (const mediaId of mediaIds) {
    const m = await one('select id, uploaded_by from media where id = $1', [mediaId]);
    if (!m || m.uploaded_by !== userId) fail(400, 'Media attachment not available');
    await query(
      'insert into post_media (id, post_id, media_id, sort_order) values ($1, $2, $3, $4) on conflict (post_id, media_id) do nothing',
      [uuid(), postId, mediaId, i++],
    );
  }
}

communityRouter.post('/community/posts', async (req, res) => {
  const user = requireUser(req);
  const content = String(req.body?.content ?? '').trim();
  const mediaIds = parseMediaIds(req.body ?? {});
  if (content.length > 2000) fail(400, 'Post is limited to 2000 characters');
  if (!content && mediaIds.length === 0) fail(400, 'Write something or attach media');
  let companyId: string | null = null;
  if (req.body?.company_id) {
    const cid = requireUuidParam(req.body.company_id, 'company_id');
    const access = user.companies.find((c) => c.companyId === cid);
    if (!access) fail(403, 'You cannot post as that company');
    const canPost = user.isAdmin || access!.memberRole === 'owner' || access!.permissions.has('community');
    if (!canPost) fail(403, 'Your company role cannot post on behalf of the company');
    companyId = cid;
  }
  const id = uuid();
  const ts = now();
  await insertRow('community_posts', {
    id,
    author_user_id: user.id,
    company_id: companyId,
    content,
    status: 'published',
    is_automated: false,
    created_at: ts,
    updated_at: ts,
  });
  if (mediaIds.length) await setPostMedia(id, mediaIds, user.id);
  await logReq(req, 'post.create', 'post', id, { company_id: companyId });
  const row = await one(`${POST_SELECT} where p.id = $1`, [id]);
  const mediaMap = await mediaForPosts([id]);
  res.status(201).json({ post: postDto(row!, mediaMap.get(id) ?? [], false, true) });
});

communityRouter.patch('/community/posts/:id', async (req, res) => {
  const user = requireUser(req);
  const id = requireUuidParam(req.params.id);
  const post = await one('select * from community_posts where id = $1 and status = $2', [id, 'published']);
  if (!post) fail(404, 'Post not found');
  if (post!.author_user_id !== user.id) fail(403, 'You can only edit your own posts');
  const content = String(req.body?.content ?? '').trim();
  if (content.length > 2000) fail(400, 'Post is limited to 2000 characters');
  const mediaIds = parseMediaIds(req.body ?? {});
  if (!content && mediaIds.length === 0) fail(400, 'Write something or attach media');
  await query('update community_posts set content = $1, updated_at = $2 where id = $3', [content, now(), id]);
  await setPostMedia(id, mediaIds, user.id);
  await logReq(req, 'post.edit', 'post', id);
  const row = await one(`${POST_SELECT} where p.id = $1`, [id]);
  const mediaMap = await mediaForPosts([id]);
  res.json({ post: postDto(row!, mediaMap.get(id) ?? [], false, true) });
});

communityRouter.delete('/community/posts/:id', async (req, res) => {
  const user = requireUser(req);
  const id = requireUuidParam(req.params.id);
  const post = await one('select * from community_posts where id = $1', [id]);
  if (!post) fail(404, 'Post not found');
  if (post!.author_user_id !== user.id && !user.isAdmin && !user.companies.some((c) => c.memberRole === 'owner' && c.companyId === post!.company_id)) {
    fail(403, 'You cannot delete this post');
  }
  await query(`update community_posts set status = 'removed', updated_at = $1 where id = $2`, [now(), id]);
  await logReq(req, 'post.delete', 'post', id);
  res.json({ ok: true });
});

// ------------------------------------------------------------------ likes
communityRouter.post('/community/posts/:id/like', async (req, res) => {
  const user = requireUser(req);
  const id = requireUuidParam(req.params.id);
  const post = await one('select * from community_posts where id = $1 and status = $2', [id, 'published']);
  if (!post) fail(404, 'Post not found');
  const inserted = await query(
    `insert into post_likes (id, post_id, user_id, is_automated) values ($1, $2, $3, false)
     on conflict (post_id, user_id) do nothing returning id`,
    [uuid(), id, user.id],
  );
  if (inserted.length > 0 && post!.author_user_id !== user.id) {
    await notifyUser(post!.author_user_id, {
      type: 'post_like',
      title: 'New like on your post',
      body: `${user.displayName} liked your post.`,
      link: `/community/${id}`,
      actorId: user.id,
    });
    const access = user.companies.find((c) => c.companyId === post!.company_id);
    if (post!.company_id && access) {
      await logReq(req, 'post.like', 'post', id, { as_company: access.companyId });
    } else {
      await logReq(req, 'post.like', 'post', id);
    }
  }
  const counts = await recomputePostCounters(id);
  res.json({ liked: true, ...counts });
});

communityRouter.delete('/community/posts/:id/like', async (req, res) => {
  const user = requireUser(req);
  const id = requireUuidParam(req.params.id);
  await query('delete from post_likes where post_id = $1 and user_id = $2', [id, user.id]);
  const counts = await recomputePostCounters(id);
  res.json({ liked: false, ...counts });
});

// ------------------------------------------------------------------ comments
communityRouter.get('/community/posts/:id/comments', async (req, res) => {
  const id = requireUuidParam(req.params.id);
  const { limit, offset } = pageParams(req, 30, 100);
  const rows = await query(
    `select cc.*, pr.display_name as author_name, pr.handle as author_handle, pr.avatar_media_id as author_avatar_media_id,
            (select jsonb_build_object('display_name', pp.display_name, 'handle', pp.handle) from post_comments pc
               left join profiles pp on pp.user_id = pc.user_id where pc.id = cc.parent_id) as reply_to,
            (select count(*)::int from post_comments rc where rc.parent_id = cc.id and rc.status = 'published') as reply_count
       from post_comments cc
       join profiles pr on pr.user_id = cc.user_id
      where cc.post_id = $1 and cc.status = 'published' and cc.parent_id is null
      order by cc.created_at asc limit ${limit} offset ${offset}`,
    [id],
  );
  const ids = rows.map((r) => r.id);
  const replies = ids.length
    ? await query(
        `select rc.*, pr.display_name as author_name, pr.handle as author_handle, pr.avatar_media_id as author_avatar_media_id
           from post_comments rc join profiles pr on pr.user_id = rc.user_id
          where rc.parent_id = any($1::uuid[]) and rc.status = 'published' order by rc.created_at asc`,
        [ids],
      )
    : [];
  const map = (c: Record<string, any>) => ({
    id: c.id,
    post_id: c.post_id,
    parent_id: c.parent_id ?? null,
    content: c.content,
    created_at: c.created_at,
    is_automated: Boolean(c.is_automated),
    is_mine: undefined,
    author_name: c.author_name,
    author_handle: c.author_handle,
    author_avatar_url: mediaUrl(c.author_avatar_media_id),
    reply_to: c.reply_to ?? undefined,
    reply_count: c.reply_count !== undefined ? Number(c.reply_count) : undefined,
  });
  res.json({
    items: rows.map((c) => ({ ...map(c), replies: replies.filter((r) => r.parent_id === c.id).map(map), is_mine: undefined })),
  });
});

communityRouter.post('/community/posts/:id/comments', async (req, res) => {
  const user = requireUser(req);
  const id = requireUuidParam(req.params.id);
  const post = await one('select * from community_posts where id = $1 and status = $2', [id, 'published']);
  if (!post) fail(404, 'Post not found');
  const content = String(req.body?.content ?? '').trim();
  if (!content) fail(400, 'Comment cannot be empty');
  if (content.length > 1000) fail(400, 'Comment is limited to 1000 characters');
  let parentId: string | null = null;
  if (req.body?.parent_id) {
    parentId = requireUuidParam(req.body.parent_id, 'parent_id');
    const parent = await one('select * from post_comments where id = $1 and post_id = $2 and status = $3', [parentId, id, 'published']);
    if (!parent) fail(404, 'Comment being replied to was not found');
    if (parent!.parent_id) parentId = parent!.parent_id; // keep two-level threads
  }
  const cid = uuid();
  const ts = now();
  await insertRow('post_comments', { id: cid, post_id: id, user_id: user.id, parent_id: parentId, content, is_automated: false, status: 'published', created_at: ts, updated_at: ts });
  if (post!.author_user_id !== user.id) {
    await notifyUser(post!.author_user_id, { type: 'new_comment', title: 'New comment on your post', body: `${user.displayName}: ${content.slice(0, 120)}`, link: `/community/${id}`, actorId: user.id });
  }
  if (parentId) {
    const parent = await one('select user_id from post_comments where id = $1', [parentId]);
    if (parent && parent.user_id !== user.id && parent.user_id !== post!.author_user_id) {
      await notifyUser(parent.user_id, { type: 'comment_reply', title: 'New reply to your comment', body: `${user.displayName}: ${content.slice(0, 120)}`, link: `/community/${id}`, actorId: user.id });
    }
  }
  const counts = await recomputePostCounters(id);
  await logReq(req, 'comment.create', 'post', id, { comment_id: cid });
  const row = await one(
    `select cc.*, pr.display_name as author_name, pr.handle as author_handle, pr.avatar_media_id as author_avatar_media_id
       from post_comments cc join profiles pr on pr.user_id = cc.user_id where cc.id = $1`,
    [cid],
  );
  res.status(201).json({
    comment: {
      id: row!.id,
      post_id: row!.post_id,
      parent_id: row!.parent_id ?? null,
      content: row!.content,
      created_at: row!.created_at,
      is_mine: true,
      author_name: row!.author_name,
      author_handle: row!.author_handle,
      author_avatar_url: mediaUrl(row!.author_avatar_media_id),
    },
    ...counts,
  });
});

communityRouter.delete('/community/comments/:id', async (req, res) => {
  const user = requireUser(req);
  const id = requireUuidParam(req.params.id);
  const comment = await one('select * from post_comments where id = $1', [id]);
  if (!comment) fail(404, 'Comment not found');
  const post = await one('select * from community_posts where id = $1', [comment!.post_id]);
  const ownsCompany = Boolean(post?.company_id && user.companies.some((c) => c.memberRole === 'owner' && c.companyId === post.company_id));
  if (comment!.user_id !== user.id && !user.isAdmin && !ownsCompany) fail(403, 'You cannot delete this comment');
  await query(`update post_comments set status = 'removed', updated_at = $1 where id = $2`, [now(), id]);
  const counts = await recomputePostCounters(comment!.post_id);
  await logReq(req, 'comment.delete', 'comment', id);
  res.json({ ok: true, ...counts });
});

// ------------------------------------------------------------------ shares
communityRouter.post('/community/posts/:id/share', async (req, res) => {
  const id = requireUuidParam(req.params.id);
  const post = await one('select id from community_posts where id = $1 and status = $2', [id, 'published']);
  if (!post) fail(404, 'Post not found');
  const channel = ['link', 'native', 'copy'].includes(String(req.body?.channel)) ? String(req.body.channel) : 'link';
  const userId = req.user?.id ?? null;
  let recorded = false;
  if (userId) {
    const recent = await one(
      `select id from post_shares where post_id = $1 and user_id = $2 and created_at > now() - interval '24 hours' limit 1`,
      [id, userId],
    );
    if (!recent) recorded = true;
  } else {
    recorded = true;
  }
  if (recorded) {
    await insertRow('post_shares', { id: uuid(), post_id: id, user_id: userId, channel });
  }
  const counts = await recomputePostCounters(id);
  res.status(201).json({ url: `/community/${id}`, deduplicated: !recorded, ...counts });
});

// ------------------------------------------------------------------ reporting
communityRouter.post('/community/posts/:id/report', async (req, res) => {
  const user = requireUser(req);
  const id = requireUuidParam(req.params.id);
  const post = await one('select id from community_posts where id = $1 and status = $2', [id, 'published']);
  if (!post) fail(404, 'Post not found');
  const reason = String(req.body?.reason ?? '').trim();
  if (!reason) fail(400, 'Choose a reason for the report');
  const notes = String(req.body?.notes ?? '').trim().slice(0, 500) || null;
  const inserted = await query(
    `insert into post_reports (id, post_id, reporter_user_id, reason, notes) values ($1, $2, $3, $4, $5)
     on conflict (post_id, reporter_user_id) where status = 'open' do nothing returning id`,
    [uuid(), id, user.id, reason.slice(0, 120), notes],
  );
  if (inserted.length === 0) fail(409, 'You already reported this post. Our moderators are reviewing it.');
  await logReq(req, 'post.report', 'post', id, { reason });
  res.status(201).json({ ok: true });
});

// ------------------------------------------------------------------ follows
communityRouter.post('/follow', async (req, res) => {
  const user = requireUser(req);
  const targetType = String(req.body?.target_type ?? '');
  if (!['company', 'artist', 'group'].includes(targetType)) fail(400, 'Invalid follow target');
  const targetId = requireUuidParam(req.body?.target_id, 'target_id');
  const target = await resolveFollowTarget(targetType, targetId);
  if (!target || target.status !== 'published' && target.status !== 'approved') fail(404, 'Target not found');
  const inserted = await query(
    `insert into follows (id, follower_user_id, target_type, target_id) values ($1, $2, $3, $4)
     on conflict (follower_user_id, target_type, target_id) do nothing returning id`,
    [uuid(), user.id, targetType, targetId],
  );
  if (inserted.length > 0) {
    const ownerId = await ownerOfFollowTarget(target!);
    if (ownerId && ownerId !== user.id) {
      await notifyUser(ownerId, {
        type: 'new_follower',
        title: 'New follower',
        body: `${user.displayName} started following ${target!.name}.`,
        link: targetType === 'company' ? `/company/${target!.slug}` : `/${targetType === 'artist' ? 'artists' : 'groups'}/${target!.slug}`,
        actorId: user.id,
      });
    }
    await logReq(req, 'follow.create', targetType, targetId);
  }
  const followers = await one(`select count(*)::int as c from follows where target_type = $1 and target_id = $2`, [targetType, targetId]);
  res.json({ following: true, followers: followers?.c ?? 0 });
});

communityRouter.delete('/follow', async (req, res) => {
  const user = requireUser(req);
  const targetType = String(req.query.target_type ?? req.body?.target_type ?? '');
  const targetId = String(req.query.target_id ?? req.body?.target_id ?? '');
  if (!['company', 'artist', 'group'].includes(targetType) || !/^[0-9a-f-]{36}$/i.test(targetId)) fail(400, 'Invalid follow target');
  await query('delete from follows where follower_user_id = $1 and target_type = $2 and target_id = $3', [user.id, targetType, targetId]);
  const followers = await one(`select count(*)::int as c from follows where target_type = $1 and target_id = $2`, [targetType, targetId]);
  res.json({ following: false, followers: followers?.c ?? 0 });
});

communityRouter.get('/follows', async (req, res) => {
  const user = requireUser(req);
  const rows = await query('select target_type, target_id, created_at from follows where follower_user_id = $1 order by created_at desc', [user.id]);
  res.json({ items: rows });
});

async function resolveFollowTarget(type: string, id: string) {
  if (type === 'company') return one('select id, name, slug, status from companies where id = $1', [id]);
  if (type === 'artist') return one('select id, stage_name as name, slug, status from artists where id = $1', [id]);
  return one('select id, name, slug, status from "groups" where id = $1', [id]);
}

async function ownerOfFollowTarget(target: Record<string, any>): Promise<string | null> {
  if (target.slug === undefined) return null;
  if ('stage_name' in target) {
    const a = await one('select company_id from artists where id = $1', [target.id]);
    const c = a ? await one('select owner_user_id from companies where id = $1', [a.company_id]) : null;
    return c?.owner_user_id ?? null;
  }
  const row = await one('select owner_user_id from companies where id = (select company_id from "groups" where id = $1)', [target.id]);
  return row?.owner_user_id ?? null;
}

void safeJson;
