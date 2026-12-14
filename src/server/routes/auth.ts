import express from 'express';
import { one, query, insertRow, updateRow } from '../db.js';
import {
  clearSessionCookie,
  createSession,
  hashPassword,
  logActivity,
  requireUser,
  revokeSession,
  SESSION_COOKIE,
  validatePassword,
  verifyPassword,
} from '../auth.js';
import { config } from '../config.js';
import { sendMail } from '../mail.js';
import { saveUploadMedia } from '../media.js';
import {
  clientIp,
  collectFields,
  fail,
  isEmail,
  now,
  parseCookies,
  randomToken,
  rateLimit,
  sha256,
  slugify,
  uniqueSlug,
  uuid,
} from '../util.js';
import { mePayload, mediaUrl, originOf, upload } from './helpers.js';

export const authRouter = express.Router();

const TOKEN_TTL: Record<string, number> = {
  email_verify: 24 * 60 * 60 * 1000,
  password_reset: 60 * 60 * 1000,
};

async function createAuthToken(userId: string, kind: 'email_verify' | 'password_reset'): Promise<string> {
  await query('update auth_tokens set used_at = now() where user_id = $1 and kind = $2 and used_at is null', [userId, kind]);
  const token = randomToken(32);
  await insertRow('auth_tokens', {
    id: uuid(),
    user_id: userId,
    kind,
    token_hash: sha256(token),
    expires_at: new Date(Date.now() + TOKEN_TTL[kind]).toISOString(),
  });
  return token;
}

async function sendVerification(userId: string, email: string, displayName: string, origin: string): Promise<{ preview: boolean; url: string }> {
  const token = await createAuthToken(userId, 'email_verify');
  const url = `${origin}/verify-email?token=${encodeURIComponent(token)}`;
  const mail = await sendMail({
    to: email,
    subject: 'Verify your K-VERSE email address',
    text: `Hi ${displayName},\n\nWelcome to K-VERSE. Confirm your email address to finish setting up your account:\n\n${url}\n\nThis link expires in 24 hours. If you did not create this account you can ignore this email.\n\n— K-ENTERTAINMENT`,
    kind: 'email_verify',
  });
  return { preview: mail.preview, url };
}

authRouter.post('/auth/register', async (req, res) => {
  rateLimit(`register:${clientIp(req)}`, 12, 10 * 60 * 1000);
  const fields = collectFields(req.body, {
    email: { type: 'email', required: true },
    password: { type: 'string', required: true, max: 200 },
    display_name: { type: 'string', required: true, min: 2, max: 60 },
  });
  const password = validatePassword(fields.password);
  const email = String(fields.email).toLowerCase();
  const existing = await one('select id from users where lower(email) = $1', [email]);
  if (existing) fail(409, 'An account with this email already exists. Try signing in instead.', { email: 'taken' });

  const userId = uuid();
  const ts = now().toISOString();
  await insertRow('users', {
    id: userId,
    email,
    password_hash: hashPassword(password),
    status: 'active',
    created_at: ts,
    updated_at: ts,
  });
  const displayName = String(fields.display_name).trim();
  const handle = await uniqueSlug('profiles', 'handle', slugify(displayName).replace(/-/g, '') || email.split('@')[0]);
  await insertRow('profiles', { user_id: userId, display_name: displayName, handle, socials: '{}', created_at: ts, updated_at: ts });
  await insertRow('user_roles', { id: uuid(), user_id: userId, role: 'user', company_id: null, created_at: ts });
  await createSession(userId, req, res);
  const verification = await sendVerification(userId, email, displayName, originOf(req));
  await logActivity(userId, 'auth.register', 'user', userId, {}, clientIp(req));
  res.status(201).json({
    ok: true,
    user: await mePayload(userId),
    verification,
  });
});

authRouter.post('/auth/login', async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  rateLimit(`login:${clientIp(req)}:${email}`, 15, 5 * 60 * 1000);
  if (!email || !password) fail(400, 'Email and password are required');
  const user = await one('select id, email, password_hash, status from users where lower(email) = $1', [email]);
  if (!user || !verifyPassword(password, user.password_hash)) fail(401, 'Incorrect email or password');
  if (user!.status !== 'active') fail(403, 'This account has been suspended. Contact K-ENTERTAINMENT support.');
  await query('update users set last_login_at = now(), updated_at = now() where id = $1', [user!.id]);
  await createSession(user!.id, req, res);
  await logActivity(user!.id, 'auth.login', 'user', user!.id, {}, clientIp(req));
  res.json({ ok: true, user: await mePayload(user!.id) });
});

authRouter.post('/auth/logout', async (req, res) => {
  await revokeSession(req);
  res.append('Set-Cookie', clearSessionCookie(req));
  res.json({ ok: true });
});

authRouter.get('/auth/me', async (req, res) => {
  if (!req.user) return res.json({ user: null, integrations: clientIntegrationsSafe() });
  res.json({ user: await mePayload(req.user.id), integrations: clientIntegrationsSafe() });
});

function clientIntegrationsSafe() {
  return {
    storage: config.supabaseStorage ? 'supabase' : 'database',
    email: Boolean(config.resendApiKey),
    google: Boolean(config.googleClientId && config.googleClientSecret),
    payments: Boolean(config.stripeSecretKey),
  };
}

authRouter.post('/auth/verify-email', async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  if (!token) fail(400, 'Verification token is required');
  const row = await one(
    `select id, user_id from auth_tokens where token_hash = $1 and kind = 'email_verify' and used_at is null and expires_at > now()`,
    [sha256(token)],
  );
  if (!row) fail(400, 'This verification link is invalid or has expired. Request a new one from your account.');
  await query('update auth_tokens set used_at = now() where id = $1', [row!.id]);
  await query('update users set email_verified_at = coalesce(email_verified_at, now()), updated_at = now() where id = $1', [row!.user_id]);
  await logActivity(row!.user_id, 'auth.email_verified', 'user', row!.user_id, {}, clientIp(req));
  res.json({ ok: true });
});

authRouter.post('/auth/resend-verification', async (req, res) => {
  const user = requireUser(req);
  rateLimit(`verify:${user.id}`, 5, 15 * 60 * 1000);
  const row = await one<{ email_verified_at: string | null }>('select email_verified_at from users where id = $1', [user.id]);
  if (row?.email_verified_at) return res.json({ ok: true, already_verified: true });
  const verification = await sendVerification(user.id, user.email, user.displayName, originOf(req));
  res.json({ ok: true, verification });
});

authRouter.post('/auth/forgot-password', async (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  rateLimit(`forgot:${clientIp(req)}`, 10, 15 * 60 * 1000);
  if (!isEmail(email)) fail(400, 'Enter a valid email address', { email: 'invalid' });
  const user = await one('select id, email from users where lower(email) = $1 and status = $active'.replace('$active', "'active'"), [email]);
  let resetUrl: string | null = null;
  if (user) {
    const token = await createAuthToken(user.id, 'password_reset');
    resetUrl = `${originOf(req)}/reset-password?token=${encodeURIComponent(token)}`;
    await sendMail({
      to: user.email,
      subject: 'Reset your K-VERSE password',
      text: `A password reset was requested for your K-VERSE account.\n\nChoose a new password here:\n\n${resetUrl}\n\nThis link expires in 1 hour. If you did not request this, you can ignore this email.`,
      kind: 'password_reset',
    });
  }
  // When no email provider is configured, surface the link directly so the flow stays usable.
  res.json({ ok: true, message: 'If that email is registered, a reset link has been sent.', reset_url: config.resendApiKey ? null : resetUrl });
});

authRouter.post('/auth/reset-password', async (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const password = validatePassword(req.body?.password);
  if (!token) fail(400, 'Reset token is required');
  const row = await one(
    `select id, user_id from auth_tokens where token_hash = $1 and kind = 'password_reset' and used_at is null and expires_at > now()`,
    [sha256(token)],
  );
  if (!row) fail(400, 'This reset link is invalid or has expired. Request a new one.');
  await query('update users set password_hash = $1, updated_at = now() where id = $2', [hashPassword(password), row!.user_id]);
  await query('update auth_tokens set used_at = now() where id = $1', [row!.id]);
  await query('update user_sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [row!.user_id]);
  await logActivity(row!.user_id, 'auth.password_reset', 'user', row!.user_id, {}, clientIp(req));
  res.json({ ok: true });
});

// ------------------------------------------------------------------ Google OAuth (enabled when credentials are configured)
const GOOGLE_STATE_COOKIE = 'kv_oauth_state';

authRouter.get('/auth/google', (req, res) => {
  if (!config.googleClientId || !config.googleClientSecret) {
    return res.status(503).json({ error: 'Google sign-in is not configured on this deployment.' });
  }
  const state = randomToken(24);
  const redirectUri = `${originOf(req)}/api/auth/google/callback`;
  res.append('Set-Cookie', `${GOOGLE_STATE_COOKIE}=${state}; Path=/api/auth/google; HttpOnly; SameSite=Lax; Max-Age=600${originOf(req).startsWith('https://') ? '; Secure' : ''}`);
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', config.googleClientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('prompt', 'select_account');
  res.redirect(url.toString());
});

authRouter.get('/auth/google/callback', async (req, res) => {
  if (!config.googleClientId || !config.googleClientSecret) {
    return res.redirect('/login?error=google_not_configured');
  }
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const cookieState = parseCookies(req)[GOOGLE_STATE_COOKIE];
  if (!code || !state || !cookieState || state !== cookieState) {
    return res.redirect('/login?error=invalid_state');
  }
  try {
    const redirectUri = `${originOf(req)}/api/auth/google/callback`;
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: config.googleClientId,
        client_secret: config.googleClientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    if (!tokenResponse.ok) return res.redirect('/login?error=google_token_failed');
    const tokens = (await tokenResponse.json()) as { access_token?: string };
    if (!tokens.access_token) return res.redirect('/login?error=google_token_failed');
    const infoResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (!infoResponse.ok) return res.redirect('/login?error=google_profile_failed');
    const info = (await infoResponse.json()) as { sub?: string; email?: string; email_verified?: boolean; name?: string };
    if (!info.email || !info.email_verified) return res.redirect('/login?error=google_email_unverified');
    const email = info.email.toLowerCase();
    let user = await one('select id, status from users where lower(email) = $1', [email]);
    if (user && typeof user.status === 'string' && user.status !== 'active') return res.redirect('/login?error=account_suspended');
    let userId: string;
    if (!user) {
      userId = uuid();
      const ts = now().toISOString();
      await insertRow('users', {
        id: userId,
        email,
        password_hash: null,
        google_id: info.sub ?? null,
        status: 'active',
        email_verified_at: ts,
        created_at: ts,
        updated_at: ts,
      });
      const displayName = (info.name ?? email.split('@')[0]).slice(0, 60);
      const handle = await uniqueSlug('profiles', 'handle', slugify(displayName).replace(/-/g, '') || 'member');
      await insertRow('profiles', { user_id: userId, display_name: displayName, handle, socials: '{}', created_at: ts, updated_at: ts });
      await insertRow('user_roles', { id: uuid(), user_id: userId, role: 'user', company_id: null, created_at: ts });
      await logActivity(userId, 'auth.register_google', 'user', userId, {}, clientIp(req));
    } else {
      userId = user!.id;
      await query('update users set google_id = coalesce(google_id, $1), email_verified_at = coalesce(email_verified_at, now()), last_login_at = now() where id = $2', [info.sub ?? null, userId]);
      await logActivity(userId, 'auth.login_google', 'user', userId, {}, clientIp(req));
    }
    await createSession(userId, req, res);
    res.append('Set-Cookie', `${GOOGLE_STATE_COOKIE}=; Path=/api/auth/google; HttpOnly; Max-Age=0`);
    return res.redirect('/');
  } catch {
    return res.redirect('/login?error=google_failed');
  }
});

// ------------------------------------------------------------------ account
function cleanSocials(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '{}';
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') continue;
    const k = key.trim().slice(0, 30);
    const v = value.trim().slice(0, 300);
    if (!k || !v) continue;
    if (!/^https?:\/\/[^\s]+$/i.test(v)) fail(400, `${k} link must start with http:// or https://`, { socials: 'invalid' });
    out[k] = v;
  }
  return JSON.stringify(out);
}

authRouter.patch('/account', async (req, res) => {
  const user = requireUser(req);
  const fields = collectFields(
    req.body,
    {
      display_name: { type: 'string', required: true, min: 2, max: 60 },
      handle: { type: 'string', max: 30 },
      bio: { type: 'text', max: 600, nullable: true },
      country: { type: 'string', max: 60, nullable: true },
      website: { type: 'url', nullable: true },
    },
    'update',
  );
  const sets: string[] = [];
  const params: unknown[] = [];
  const push = (col: string, value: unknown) => {
    params.push(value);
    sets.push(`${col} = $${params.length}`);
  };
  for (const [col, value] of Object.entries(fields)) {
    if (col === 'handle') {
      if (value === null || value === '') {
        push('handle', null);
      } else {
        const handle = String(value).toLowerCase().replace(/[^a-z0-9_]/g, '');
        if (handle.length < 2) fail(400, 'Handle must be at least 2 characters (letters, numbers, underscore)', { handle: 'invalid' });
        const taken = await one('select 1 from profiles where lower(handle) = $1 and user_id <> $2', [handle, user.id]);
        if (taken) fail(409, 'That handle is already taken', { handle: 'taken' });
        push('handle', handle);
      }
    } else if (col === 'website') {
      push('website', value);
    } else {
      push(col, value);
    }
  }
  if (req.body?.socials !== undefined) push('socials', cleanSocials(req.body.socials));
  push('updated_at', now().toISOString());
  params.push(user.id);
  await query(`update profiles set ${sets.join(', ')} where user_id = $${params.length}`, params);
  await logActivity(user.id, 'account.update', 'user', user.id, {}, clientIp(req));
  res.json({ ok: true, user: await mePayload(user.id) });
});

authRouter.post('/account/password', async (req, res) => {
  const user = requireUser(req);
  rateLimit(`chpw:${user.id}`, 8, 15 * 60 * 1000);
  const current = typeof req.body?.current_password === 'string' ? req.body.current_password : '';
  const next = validatePassword(req.body?.new_password);
  const row = await one('select password_hash from users where id = $1', [user.id]);
  if (!row?.password_hash) fail(400, 'This account signs in with Google. Use "Forgot password" to set a password.');
  if (!verifyPassword(current, row?.password_hash)) fail(400, 'Your current password is not correct', { current_password: 'invalid' });
  await query('update users set password_hash = $1, updated_at = now() where id = $2', [hashPassword(next), user.id]);
  await query('update user_sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [user.id]);
  await createSession(user.id, req, res);
  await logActivity(user.id, 'account.password_change', 'user', user.id, {}, clientIp(req));
  res.json({ ok: true });
});

authRouter.post('/account/avatar', upload.single('file'), async (req, res) => {
  const user = requireUser(req);
  if (!req.file) fail(400, 'Choose an image to upload');
  const media = await saveUploadMedia(
    { buffer: req.file!.buffer, originalname: req.file!.originalname, mimetype: req.file!.mimetype, size: req.file!.size },
    { uploaderId: user.id, folder: 'profiles', title: 'Profile photo' },
  );
  if (media.kind !== 'image') fail(415, 'Profile photos must be images');
  await query('update profiles set avatar_media_id = $1, updated_at = now() where user_id = $2', [media.id, user.id]);
  res.json({ ok: true, avatar_url: mediaUrl(media.id), media_id: media.id, user: await mePayload(user.id) });
});

authRouter.get('/account/sessions', async (req, res) => {
  const user = requireUser(req);
  const currentToken = parseCookies(req)[SESSION_COOKIE];
  const rows = await query(
    `select id, user_agent, ip, created_at, expires_at from user_sessions
      where user_id = $1 and revoked_at is null and expires_at > now() order by created_at desc`,
    [user.id],
  );
  res.json({
    sessions: rows.map((s) => ({
      id: s.id,
      user_agent: s.user_agent,
      ip: s.ip,
      created_at: s.created_at,
      expires_at: s.expires_at,
      current: Boolean(currentToken) && s.token_hash === sha256(currentToken as string),
    })),
  });
});

authRouter.delete('/account/sessions/:id', async (req, res) => {
  const user = requireUser(req);
  const id = req.params.id;
  const row = await one('select id from user_sessions where id = $1 and user_id = $2 and revoked_at is null', [id, user.id]);
  if (!row) fail(404, 'Session not found');
  await query('update user_sessions set revoked_at = now() where id = $1', [id]);
  res.json({ ok: true });
});

authRouter.get('/account/export', async (req, res) => {
  const user = requireUser(req);
  const profile = await mePayload(user.id);
  const posts = await query('select id, content, created_at from community_posts where author_user_id = $1 order by created_at desc limit 200', [user.id]);
  res.json({ exported_at: now().toISOString(), account: profile, posts });
});

void updateRow;
