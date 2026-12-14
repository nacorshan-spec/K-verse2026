import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { attachUser } from './auth.js';
import { config, integrations } from './config.js';
import { driver, one, query } from './db.js';
import { runAllDueJobs } from './jobs.js';
import { adminRouter } from './routes/admin.js';
import { applicationsRouter } from './routes/applications.js';
import { authRouter } from './routes/auth.js';
import { communityRouter } from './routes/community.js';
import { companyRouter } from './routes/company.js';
import { mediaRouter, mediaContentRouter } from './routes/media.js';
import { notificationsRouter } from './routes/notifications.js';
import { publicRouter } from './routes/public.js';
import { shopRouter } from './routes/shop.js';
import { HttpError, fail, now, safeJson } from './util.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// ------------------------------------------------------------------ security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob: https:",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  );
  next();
});

// ------------------------------------------------------------------ body parsing
app.use(
  express.json({
    limit: '2mb',
    verify: (req, _res, buf) => {
      const raw = buf.toString('utf8');
      (req as unknown as { rawBody?: string }).rawBody = raw;
    },
  }),
);
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

// ------------------------------------------------------------------ health
app.get('/api/health', async (_req, res) => {
  try {
    await one('select 1 as ok');
    res.json({
      ok: true,
      service: 'K-VERSE',
      operator: 'K-ENTERTAINMENT',
      database: driver(),
      time: now().toISOString(),
      integrations: {
        database: integrations.database,
        storage: integrations.storage,
        email: integrations.email,
        stripe: Boolean(config.stripeSecretKey),
        scheduler: Boolean(process.env.CRON_SECRET),
      },
    });
  } catch {
    res.status(503).json({ ok: false, service: 'K-VERSE', database: driver() });
  }
});

// ------------------------------------------------------------------ cron endpoint (secret protected)
const cronHandler = async (req: express.Request, res: express.Response, next: express.NextFunction) => {
  try {
    const secret = config.cronSecret;
    if (!secret) fail(503, 'CRON_SECRET is not configured on this deployment');
    const provided =
      String(req.headers['x-cron-secret'] ?? '').trim() ||
      String(req.headers.authorization ?? '')
        .replace(/^Bearer\s+/i, '')
        .trim();
    const a = Buffer.from(provided);
    const b = Buffer.from(secret);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) fail(401, 'Invalid cron secret');
    const result = await runAllDueJobs('cron', true);
    res.json({ ok: true, ran: result.ran, results: result.results });
  } catch (err) {
    next(err);
  }
};
app.post('/api/cron', cronHandler);
app.get('/api/cron', cronHandler);

// ------------------------------------------------------------------ routes
app.use('/api', attachUser);
app.use('/api', authRouter);
app.use('/api', notificationsRouter);
app.use('/api', applicationsRouter);
app.use('/api', companyRouter);
app.use('/api', communityRouter);
app.use('/api', shopRouter);
app.use('/api', adminRouter);
app.use('/api', publicRouter);
app.use('/api', mediaRouter);
if (mediaContentRouter) app.use('/api', mediaContentRouter);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// ------------------------------------------------------------------ client (Vite build)
const clientDir = path.resolve(__dirname, '../client');
const indexFile = path.join(clientDir, 'index.html');
const hasClient = fs.existsSync(indexFile);
if (hasClient) {
  app.use(
    express.static(clientDir, {
      index: false,
      etag: true,
      setHeaders: (res, filePath) => {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          res.setHeader('Cache-Control', 'public, max-age=300');
        }
      },
    }),
  );
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api')) return next();
    if (/\.[a-z0-9]+$/i.test(req.path)) return next();
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(indexFile);
  });
}

// ------------------------------------------------------------------ 404 + errors
app.use((_req, res) => {
  if (hasClient) {
    res.status(404).type('text/plain').send('Not found');
    return;
  }
  res.status(404).json({ error: 'Not found' });
});

app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) return next(err);
  if (err instanceof HttpError) {
    const details = (err as unknown as { details?: Record<string, string> }).details;
    res.status(err.status).json({ error: err.message, details });
    return;
  }
  const anyErr = err as { status?: number; statusCode?: number; message?: string; type?: string };
  const status = typeof anyErr?.status === 'number' ? anyErr.status : typeof anyErr?.statusCode === 'number' ? anyErr.statusCode : 500;
  if (status >= 400 && status < 500) {
    res.status(status).json({ error: anyErr.message || 'Bad request' });
    return;
  }
  console.error('[k-verse] unhandled error', err);
  res.status(500).json({ error: 'Internal server error' });
});

export { safeJson, query };
export default app;
