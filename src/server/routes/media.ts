import express from 'express';
import { one, query, insertRow } from '../db.js';
import { logActivity, requireCompanyAccess, requireUser } from '../auth.js';
import { loadMediaBytes, saveMediaLink, saveUploadMedia, supabaseDownload } from '../media.js';
import { collectFields, fail, pageParams, queryString, slugify } from '../util.js';
import { canAccessMedia, mediaUrl, requireUuidParam, upload } from './helpers.js';

export const mediaRouter = express.Router();

const PERSONAL_FOLDERS = ['profiles', 'applications', 'community', 'public'];
const COMPANY_FOLDERS = ['logos', 'banners', 'artists', 'covers', 'releases', 'announcements', 'news', 'events', 'photos', 'media', 'shop', 'community', 'profiles'];

export function mediaDto(m: Record<string, any>) {
  return {
    id: m.id,
    company_id: m.company_id ?? null,
    kind: m.kind,
    storage: m.storage,
    folder: m.folder,
    title: m.title ?? m.file_name ?? 'Media',
    file_name: m.file_name ?? null,
    mime_type: m.mime_type ?? null,
    size_bytes: m.size_bytes ?? null,
    external_url: m.storage === 'link' ? m.url : null,
    url: mediaUrl(m.id),
    uploaded_by: m.uploaded_by ?? null,
    created_at: m.created_at,
  };
}

mediaRouter.post('/media/upload', upload.single('file'), async (req, res) => {
  const user = requireUser(req);
  if (!req.file) fail(400, 'Choose a file to upload');
  const file = req.file!;
  const companyId = typeof req.body?.company_id === 'string' && req.body.company_id ? req.body.company_id : null;
  const folder = slugify(String(req.body?.folder ?? (companyId ? 'media' : 'profiles'))) || 'media';
  if (companyId) {
    requireUuidParam(companyId);
    await requireCompanyAccess(req, companyId, 'media');
    if (!COMPANY_FOLDERS.includes(folder)) fail(400, `Folder "${folder}" is not available for company media`);
  } else if (!PERSONAL_FOLDERS.includes(folder)) {
    fail(400, `Folder "${folder}" requires a company context`);
  }
  const media = await saveUploadMedia(
    { buffer: file.buffer, originalname: file.originalname, mimetype: file.mimetype, size: file.size },
    { companyId, uploaderId: user.id, folder, title: typeof req.body?.title === 'string' ? req.body.title.slice(0, 200) : null },
  );
  await logActivity(user.id, 'media.upload', 'media', media.id, { folder, company_id: companyId }, req.ip);
  res.status(201).json({ media: mediaDto(media) });
});

mediaRouter.post('/media/link', async (req, res) => {
  const user = requireUser(req);
  const fields = collectFields(req.body, {
    url: { type: 'url', required: true },
    title: { type: 'string', max: 200, nullable: true },
    company_id: { type: 'uuid', nullable: true },
  });
  if (fields.company_id) await requireCompanyAccess(req, String(fields.company_id), 'media');
  const media = await saveMediaLink(String(fields.url), {
    companyId: fields.company_id ? String(fields.company_id) : null,
    uploaderId: user.id,
    title: fields.title ? String(fields.title) : null,
    kind: /\.(mp4|webm|mov)(\?|$)/i.test(String(fields.url)) ? 'video_link' : 'video_link',
  });
  await logActivity(user.id, 'media.link', 'media', media.id, {}, req.ip);
  res.status(201).json({ media: mediaDto(media) });
});

mediaRouter.get('/media', async (req, res) => {
  const user = requireUser(req);
  const companyId = queryString(req, 'company_id', 40);
  const folder = queryString(req, 'folder', 40);
  const q = queryString(req, 'q', 80);
  const { limit, offset } = pageParams(req, 24, 60);
  const where: string[] = [];
  const params: unknown[] = [];
  if (companyId) {
    await requireCompanyAccess(req, companyId, 'media');
    params.push(companyId);
    where.push(`company_id = $${params.length}`);
  } else {
    params.push(user.id);
    where.push(`uploaded_by = $${params.length} and company_id is null`);
  }
  if (folder) {
    params.push(folder);
    where.push(`folder = $${params.length}`);
  }
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
    where.push(`coalesce(title, file_name, '') ilike $${params.length}`);
  }
  const rows = await query(`select * from media where ${where.join(' and ')} order by created_at desc limit ${limit} offset ${offset}`, params);
  const total = await one(`select count(*)::int as c from media where ${where.join(' and ')}`, params);
  res.json({ items: rows.map(mediaDto), total: total?.c ?? 0, page: Math.floor(offset / limit) + 1 });
});

mediaRouter.get('/media/:id', async (req, res) => {
  requireUuidParam(req.params.id);
  const media = await one('select * from media where id = $1', [req.params.id]);
  if (!media) fail(404, 'Media not found');
  if (!(await canAccessMedia(req, media!))) fail(403, 'You do not have access to this media');
  res.json({ media: mediaDto(media!) });
});

mediaRouter.get('/media/:id/content', async (req, res) => {
  requireUuidParam(req.params.id);
  const media = await one('select * from media where id = $1', [req.params.id]);
  if (!media) fail(404, 'Media not found');
  if (!(await canAccessMedia(req, media!))) fail(403, 'You do not have access to this media');
  if (media!.storage === 'link') {
    if (!/^https?:\/\//i.test(String(media!.url ?? ''))) fail(404, 'No media content');
    return res.redirect(302, String(media!.url));
  }
  const etag = `"${media!.id}-${media!.size_bytes ?? 0}"`;
  if (req.headers['if-none-match'] === etag) return res.status(304).end();
  let bytes: { buffer: Buffer; contentType: string } | null = null;
  if (media!.storage === 'supabase' && media!.storage_path) {
    bytes = await supabaseDownload(media!.storage_path);
  } else {
    bytes = await loadMediaBytes(media!);
  }
  if (!bytes) fail(404, 'Media content is not available');
  const contentType = bytes!.contentType || 'application/octet-stream';
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', String(bytes!.buffer.length));
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('ETag', etag);
  if (req.query.download === '1') {
    const name = (media!.file_name ?? 'download').replace(/[^a-zA-Z0-9._-]/g, '_');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  }
  res.end(bytes!.buffer);
});

mediaRouter.patch('/media/:id', async (req, res) => {
  const user = requireUser(req);
  requireUuidParam(req.params.id);
  const media = await one('select * from media where id = $1', [req.params.id]);
  if (!media) fail(404, 'Media not found');
  if (!(await canAccessMedia(req, media!))) fail(403, 'You do not have access to this media');
  if (!user.isAdmin && media!.uploaded_by !== user.id && media!.company_id) {
    await requireCompanyAccess(req, media!.company_id, 'media');
  }
  const fields = collectFields(req.body, { title: { type: 'string', max: 200, nullable: true }, alt_text: { type: 'text', max: 300, nullable: true } }, 'update');
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const [k, v] of Object.entries(fields)) {
    params.push(v);
    sets.push(`${k} = $${params.length}`);
  }
  if (sets.length) {
    params.push(media!.id);
    await query(`update media set ${sets.join(', ')} where id = $${params.length}`, params);
  }
  res.json({ ok: true });
});

mediaRouter.delete('/media/:id', async (req, res) => {
  const user = requireUser(req);
  requireUuidParam(req.params.id);
  const media = await one('select * from media where id = $1', [req.params.id]);
  if (!media) fail(404, 'Media not found');
  if (!user.isAdmin && media!.uploaded_by !== user.id) {
    if (!media!.company_id) fail(403, 'You do not have permission to delete this media');
    await requireCompanyAccess(req, media!.company_id, 'media');
  }
  await query('delete from media where id = $1', [media!.id]);
  await logActivity(user.id, 'media.delete', 'media', media!.id, {}, req.ip);
  res.json({ ok: true });
});

// Reusable record to attach a freshly uploaded file (avatar etc.) in one request
mediaRouter.post('/media/upload-personal', upload.single('file'), async (req, res) => {
  const user = requireUser(req);
  if (!req.file) fail(400, 'Choose a file to upload');
  const file = req.file!;
  const media = await saveUploadMedia(
    { buffer: file.buffer, originalname: file.originalname, mimetype: file.mimetype, size: file.size },
    { uploaderId: user.id, folder: 'profiles', title: 'Uploaded file' },
  );
  res.status(201).json({ media: mediaDto(media) });
});

void insertRow;
