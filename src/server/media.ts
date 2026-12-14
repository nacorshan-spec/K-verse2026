import crypto from 'node:crypto';
import { insertRow, one, query } from './db.js';
import { config } from './config.js';
import { fail, now, slugify, uuid } from './util.js';

export interface UploadFile {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  size: number;
}

const IMAGE_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};
const VIDEO_TYPES: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};
const IMAGE_LIMIT = 8 * 1024 * 1024;
const VIDEO_LIMIT = 25 * 1024 * 1024;

export const storageMode = (): 'supabase' | 'db' => (config.supabaseStorage ? 'supabase' : 'db');

function sniffAllowed(file: UploadFile): { kind: 'image' | 'video'; ext: string } {
  const declared = (file.mimetype || '').toLowerCase().split(';')[0].trim();
  if (IMAGE_TYPES[declared]) {
    if (file.size > IMAGE_LIMIT) fail(413, 'Image is larger than 8 MB');
    if (!looksLikeImage(file.buffer, declared)) fail(400, 'File content does not match an image format');
    return { kind: 'image', ext: IMAGE_TYPES[declared] };
  }
  if (VIDEO_TYPES[declared]) {
    if (file.size > VIDEO_LIMIT) fail(413, 'Video is larger than 25 MB');
    return { kind: 'video', ext: VIDEO_TYPES[declared] };
  }
  fail(415, 'Unsupported file type. Allowed: JPG, PNG, WebP, GIF, AVIF images and MP4, WebM, MOV videos.');
  return { kind: 'image', ext: 'bin' };
}

function looksLikeImage(buffer: Buffer, mime: string): boolean {
  if (buffer.length < 12) return false;
  if (mime === 'image/jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8;
  if (mime === 'image/png') return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  if (mime === 'image/gif') return buffer.subarray(0, 4).toString('ascii') === 'GIF8';
  if (mime === 'image/webp') return buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
  if (mime === 'image/avif') return buffer.subarray(4, 8).toString('ascii') === 'ftyp';
  return false;
}

async function supabaseUpload(path: string, buffer: Buffer, contentType: string): Promise<void> {
  const url = `${config.supabaseUrl}/storage/v1/object/${config.supabaseBucket}/${path}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.supabaseServiceKey}`,
      'Content-Type': contentType,
      'x-upsert': 'true',
      'cache-control': '3600',
    },
    body: new Uint8Array(buffer),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    fail(502, `Media storage upload failed (${response.status}). ${detail.slice(0, 120)}`);
  }
}

export async function supabaseDownload(path: string): Promise<{ buffer: Buffer; contentType: string } | null> {
  const url = `${config.supabaseUrl}/storage/v1/object/${config.supabaseBucket}/${path}`;
  const response = await fetch(url, { headers: { Authorization: `Bearer ${config.supabaseServiceKey}` } });
  if (!response.ok) return null;
  const arrayBuffer = await response.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    contentType: response.headers.get('content-type') ?? 'application/octet-stream',
  };
}

export interface SaveMediaOptions {
  companyId?: string | null;
  uploaderId?: string | null;
  folder?: string;
  title?: string | null;
}

/** Validates and persists an uploaded image or video. */
export async function saveUploadMedia(file: UploadFile, options: SaveMediaOptions): Promise<Record<string, any>> {
  if (!file || !Buffer.isBuffer(file.buffer) || file.size === 0) fail(400, 'No file received');
  const { kind, ext } = sniffAllowed(file);
  const id = uuid();
  const safeName = `${slugify(file.originalname.replace(/\.[^.]+$/, '')) || 'file'}.${ext}`;
  const folder = slugify(options.folder ?? 'uploads');
  const ownerSegment = options.companyId ? `companies/${options.companyId}` : options.uploaderId ? `users/${options.uploaderId}` : 'platform';
  const path = `${ownerSegment}/${folder}/${id}-${safeName}`;
  const contentType = file.mimetype.split(';')[0].trim().toLowerCase();

  if (storageMode() === 'supabase') {
    await supabaseUpload(path, file.buffer, contentType);
    return insertRow('media', {
      id,
      company_id: options.companyId ?? null,
      uploaded_by: options.uploaderId ?? null,
      kind,
      title: options.title ?? file.originalname.slice(0, 200),
      url: null,
      storage: 'supabase',
      storage_path: path,
      file_name: file.originalname.slice(0, 250),
      mime_type: contentType,
      size_bytes: file.buffer.length,
      folder,
      created_at: now().toISOString(),
    });
  }

  const media = await insertRow('media', {
    id,
    company_id: options.companyId ?? null,
    uploaded_by: options.uploaderId ?? null,
    kind,
    title: options.title ?? file.originalname.slice(0, 200),
    url: null,
    storage: 'db',
    storage_path: null,
    file_name: file.originalname.slice(0, 250),
    mime_type: contentType,
    size_bytes: file.buffer.length,
    folder,
    created_at: now().toISOString(),
  });
  await insertRow('media_blobs', { media_id: id, data: file.buffer });
  return media;
}

/** Registers an external video link as a media record (no bytes stored). */
export async function saveMediaLink(
  url: string,
  options: { companyId?: string | null; uploaderId?: string | null; title?: string | null; kind?: string },
): Promise<Record<string, any>> {
  return insertRow('media', {
    id: uuid(),
    company_id: options.companyId ?? null,
    uploaded_by: options.uploaderId ?? null,
    kind: options.kind ?? 'video_link',
    title: (options.title ?? 'Video').slice(0, 200),
    url,
    storage: 'link',
    storage_path: null,
    file_name: null,
    mime_type: null,
    size_bytes: null,
    folder: 'links',
    created_at: now().toISOString(),
  });
}

/** Stores server-generated artwork bytes (SVG) — used for seeded editorial artwork only. */
export async function storeGeneratedMedia(options: {
  title: string;
  svg: string;
  companyId?: string | null;
  uploaderId?: string | null;
  folder?: string;
  kind?: string;
}): Promise<string> {
  const id = uuid();
  const buffer = Buffer.from(options.svg, 'utf8');
  await insertRow('media', {
    id,
    company_id: options.companyId ?? null,
    uploaded_by: options.uploaderId ?? null,
    kind: options.kind ?? 'image',
    title: options.title.slice(0, 200),
    url: null,
    storage: 'db',
    storage_path: null,
    file_name: `${slugify(options.title)}.svg`,
    mime_type: 'image/svg+xml',
    size_bytes: buffer.length,
    folder: options.folder ?? 'artwork',
    created_at: now().toISOString(),
  });
  await insertRow('media_blobs', { media_id: id, data: buffer });
  return id;
}

export async function loadMediaBytes(media: Record<string, any>): Promise<{ buffer: Buffer; contentType: string } | null> {
  if (media.storage === 'db') {
    const blob = await one<{ data: Uint8Array | Buffer | string }>('select data from media_blobs where media_id = $1', [media.id]);
    if (!blob) return null;
    let data = blob.data as any;
    if (typeof data === 'string') {
      // pg may return bytea as hex string "\x...."
      data = data.startsWith('\\x') ? Buffer.from(data.slice(2), 'hex') : Buffer.from(data, 'utf8');
    } else if (data instanceof Uint8Array && !Buffer.isBuffer(data)) {
      data = Buffer.from(data);
    }
    return { buffer: data as Buffer, contentType: media.mime_type ?? 'application/octet-stream' };
  }
  if (media.storage === 'supabase' && media.storage_path) {
    return supabaseDownload(media.storage_path);
  }
  return null;
}

const PUBLIC_MEDIA_SQL = `
  select 1
   where exists (select 1 from companies c where c.status = 'approved' and c.id is not null and (c.logo_media_id = $1 or c.banner_media_id = $1 or c.featured_media_id = $1))
      or exists (select 1 from artists a where a.status = 'published' and (a.profile_media_id = $1 or a.cover_media_id = $1))
      or exists (select 1 from groups g where g.status = 'published' and (g.logo_media_id = $1 or g.cover_media_id = $1))
      or exists (select 1 from releases r where r.status = 'published' and r.cover_media_id = $1)
      or exists (select 1 from announcements n where n.status = 'published' and n.cover_media_id = $1)
      or exists (select 1 from news n where n.status = 'published' and n.cover_media_id = $1)
      or exists (select 1 from events e where e.status = 'published' and e.cover_media_id = $1)
      or exists (select 1 from products p where p.status = 'active' and p.image_media_id = $1)
      or exists (select 1 from profiles p where p.avatar_media_id = $1 or p.cover_media_id = $1)
      or exists (
        select 1 from post_media pm join community_posts cp on cp.id = pm.post_id
         where pm.media_id = $1 and cp.status = 'published'
      )
      or exists (select 1 from media m where m.id = $1 and m.folder in ('public', 'artwork') and m.company_id is null)
`;

/** Media attached to published content is public; anything else requires the owner/company/admin. */
export async function isMediaPublic(media: Record<string, any>): Promise<boolean> {
  if (media.storage === 'link') return true;
  if (media.folder === 'public') return true;
  if (!media.company_id && !media.uploader_id) return true;
  if (!media.company_id && media.mime_type === 'image/svg+xml') return true; // generated platform artwork
  const rows = await query(PUBLIC_MEDIA_SQL, [media.id]);
  return rows.length > 0;
}

export async function companyMediaUsage(companyId: string): Promise<{ count: number; bytes: number }> {
  const row = await one<{ n: string; bytes: string }>(
    'select count(*)::int as n, coalesce(sum(size_bytes), 0)::bigint as bytes from media where company_id = $1',
    [companyId],
  );
  return { count: Number(row?.n ?? 0), bytes: Number(row?.bytes ?? 0) };
}

export async function generateArtwork(options: {
  key: string;
  title: string;
  subtitle?: string;
  width?: number;
  height?: number;
  tone?: 'dark' | 'light';
}): Promise<string> {
  const { key, title, subtitle = 'K-VERSE', tone = 'dark' } = options;
  const width = options.width ?? 1200;
  const height = options.height ?? 1200;
  const hash = crypto.createHash('sha256').update(key).digest();
  const byte = (i: number) => hash[i % hash.length];
  const bg = tone === 'dark' ? '#0b0b0d' : '#ececec';
  const fg = tone === 'dark' ? '#e8e8ea' : '#111113';
  const mid = tone === 'dark' ? '#5a5a60' : '#8a8a90';
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // Abstract monochrome composition: concentric arcs + light bands driven by the hash.
  const cx = Math.round(width * (0.45 + (byte(0) / 255) * 0.35));
  const cy = Math.round(height * (0.35 + (byte(1) / 255) * 0.3));
  const rings: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const r = Math.round((Math.min(width, height) * (0.12 + i * 0.085)) + byte(i + 2));
    const opacity = (0.10 + (byte(i + 7) / 255) * 0.3).toFixed(2);
    const dash = byte(i + 12) % 3 === 0 ? `stroke-dasharray="${12 + (byte(i + 4) % 30)} 18"` : '';
    rings.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${fg}" stroke-width="${1 + (i % 2)}" opacity="${opacity}" ${dash}/>`);
  }
  const bands: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const y = Math.round(height * (0.12 + byte(i + 20) / 255 * 0.75));
    const h = 2 + (byte(i + 25) % 5);
    const x = Math.round(width * 0.06);
    bands.push(`<rect x="${x}" y="${y}" width="${Math.round(width * 0.88)}" height="${h}" fill="${mid}" opacity="0.35"/>`);
  }
  const fontSize = Math.max(24, Math.round(Math.min(width, height) * (title.length > 24 ? 0.045 : 0.07)));

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${esc(title)}">
  <defs>
    <linearGradient id="g${key.length}${byte(5)}" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${bg}"/>
      <stop offset="1" stop-color="${tone === 'dark' ? '#17171b' : '#d6d6d6'}"/>
    </linearGradient>
    <radialGradient id="r${byte(6)}" cx="${(2 + cx / width * 4) / 6}" cy="${(2 + cy / height * 4) / 6}" r="0.75">
      <stop offset="0" stop-color="${fg}" stop-opacity="0.16"/>
      <stop offset="1" stop-color="${fg}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="url(#g${key.length}${byte(5)})"/>
  <rect width="${width}" height="${height}" fill="url(#r${byte(6)})"/>
  ${bands.join('\n  ')}
  ${rings.join('\n  ')}
  <text x="${Math.round(width * 0.06)}" y="${height - Math.round(height * 0.16)}" font-family="'Helvetica Neue', Arial, sans-serif" font-size="${fontSize}" font-weight="700" letter-spacing="${Math.max(0.5, fontSize * 0.02)}" fill="${fg}">${esc(title.slice(0, 40))}</text>
  <text x="${Math.round(width * 0.06)}" y="${height - Math.round(height * 0.09)}" font-family="'Helvetica Neue', Arial, sans-serif" font-size="${Math.max(12, Math.round(fontSize * 0.30))}" letter-spacing="3" fill="${mid}" opacity="0.9">${esc(subtitle.slice(0, 60).toUpperCase())}</text>
</svg>`;
}
