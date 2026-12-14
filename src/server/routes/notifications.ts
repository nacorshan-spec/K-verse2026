import express from 'express';
import { one, query, insertRow } from '../db.js';
import { requireUser } from '../auth.js';
import { now, pageParams, safeJson } from '../util.js';

export const notificationsRouter = express.Router();

const DEFAULT_PREFS = {
  follows: true,
  likes: true,
  comments: true,
  announcements: true,
  artists: true,
  releases: true,
  events: true,
};

notificationsRouter.get('/notifications', async (req, res) => {
  const user = requireUser(req);
  const unreadOnly = req.query.unread === '1';
  const { limit, offset } = pageParams(req, 20, 60);
  const where = unreadOnly ? 'user_id = $1 and read_at is null' : 'user_id = $1';
  const items = await query(
    `select id, type, title, body, link, meta, read_at, created_at from notifications
      where ${where} order by created_at desc limit ${limit} offset ${offset}`,
    [user.id],
  );
  const unread = await one('select count(*)::int as c from notifications where user_id = $1 and read_at is null', [user.id]);
  const total = await one(`select count(*)::int as c from notifications where ${where}`, [user.id]);
  res.json({
    items: items.map((n) => ({ ...n, meta: safeJson(n.meta, {}), read: Boolean(n.read_at) })),
    unread: unread?.c ?? 0,
    total: total?.c ?? 0,
  });
});

notificationsRouter.get('/notifications/unread-count', async (req, res) => {
  const user = requireUser(req);
  const unread = await one('select count(*)::int as c from notifications where user_id = $1 and read_at is null', [user.id]);
  res.json({ unread: unread?.c ?? 0 });
});

notificationsRouter.post('/notifications/:id/read', async (req, res) => {
  const user = requireUser(req);
  await query('update notifications set read_at = coalesce(read_at, $1) where id = $2 and user_id = $3', [now().toISOString(), req.params.id, user.id]);
  res.json({ ok: true });
});

notificationsRouter.post('/notifications/read-all', async (req, res) => {
  const user = requireUser(req);
  await query('update notifications set read_at = $1 where user_id = $2 and read_at is null', [now().toISOString(), user.id]);
  res.json({ ok: true });
});

notificationsRouter.delete('/notifications/:id', async (req, res) => {
  const user = requireUser(req);
  await query('delete from notifications where id = $1 and user_id = $2', [req.params.id, user.id]);
  res.json({ ok: true });
});

notificationsRouter.get('/notifications/preferences', async (req, res) => {
  const user = requireUser(req);
  const row = await one('select prefs from notification_preferences where user_id = $1', [user.id]);
  res.json({ preferences: { ...DEFAULT_PREFS, ...safeJson<Record<string, boolean>>(row?.prefs, {}) } });
});

notificationsRouter.put('/notifications/preferences', async (req, res) => {
  const user = requireUser(req);
  const prefs: Record<string, boolean> = { ...DEFAULT_PREFS };
  for (const key of Object.keys(DEFAULT_PREFS)) {
    if (typeof req.body?.[key] === 'boolean') prefs[key] = req.body[key];
  }
  const existing = await one('select user_id from notification_preferences where user_id = $1', [user.id]);
  if (existing) {
    await query('update notification_preferences set prefs = $1, updated_at = $2 where user_id = $3', [JSON.stringify(prefs), now().toISOString(), user.id]);
  } else {
    await insertRow('notification_preferences', { user_id: user.id, prefs: JSON.stringify(prefs), updated_at: now().toISOString() });
  }
  res.json({ ok: true, preferences: prefs });
});
