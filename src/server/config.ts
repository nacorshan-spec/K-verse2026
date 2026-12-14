const env = (k: string, d = '') => (process.env[k] ?? d).trim();

export const config = {
  port: Number(env('PORT', '3000')) || 3000,
  appUrl: env('APP_URL').replace(/\/$/, ''),
  databaseUrl: env('DATABASE_URL') || env('SUPABASE_DB_URL'),
  pgliteDir: env('PGLITE_DIR', 'data/pglite'),
  supabaseUrl: env('SUPABASE_URL').replace(/\/$/, ''),
  supabaseServiceKey: env('SUPABASE_SERVICE_ROLE_KEY'),
  supabaseBucket: env('SUPABASE_STORAGE_BUCKET', 'kverse-media'),
  supabaseStorage: Boolean(env('SUPABASE_URL') && env('SUPABASE_SERVICE_ROLE_KEY')),
  cronSecret: env('CRON_SECRET'),
  resendApiKey: env('RESEND_API_KEY'),
  emailFrom: env('EMAIL_FROM', 'K-VERSE <onboarding@resend.dev>'),
  googleClientId: env('GOOGLE_CLIENT_ID'),
  googleClientSecret: env('GOOGLE_CLIENT_SECRET'),
  stripeSecretKey: env('STRIPE_SECRET_KEY'),
  stripeWebhookSecret: env('STRIPE_WEBHOOK_SECRET'),
  adminEmail: env('ADMIN_EMAIL', 'admin@k-verse.example').toLowerCase(),
  adminPassword: env('ADMIN_PASSWORD'),
  seedDemo: env('SEED_DEMO', 'true') !== 'false',
  maxUploadBytes: 8 * 1024 * 1024,
  schedulerEnabled: env('SCHEDULER_ENABLED', 'true') !== 'false',
};

export const integrations = {
  database: config.databaseUrl ? 'supabase-postgres' : 'embedded-postgres',
  storage: config.supabaseUrl && config.supabaseServiceKey ? 'supabase-storage' : 'database',
  email: Boolean(config.resendApiKey),
  google: Boolean(config.googleClientId && config.googleClientSecret),
  payments: Boolean(config.stripeSecretKey),
  externalCron: Boolean(config.cronSecret),
};

export const ROLE_NAMES = ['super_admin', 'platform_admin', 'company_owner', 'company_staff', 'artist', 'user'] as const;
export const COMPANY_PERMISSIONS = [
  'profile',
  'artists',
  'groups',
  'releases',
  'announcements',
  'news',
  'events',
  'media',
  'community',
  'shop',
  'staff',
  'settings',
  'analytics',
] as const;
export type CompanyPermission = (typeof COMPANY_PERMISSIONS)[number];
