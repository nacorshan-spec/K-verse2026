import { countRows, insertRow, one, query } from './db.js';
import { config } from './config.js';
import { hashPassword } from './auth.js';
import { now, slugify, uuid } from './util.js';

function svgDataUri(title: string, subtitle: string, c1: string, c2: string, c3: string): Buffer {
  const t = title.replace(/[<>&]/g, '').slice(0, 28);
  const s = subtitle.replace(/[<>&]/g, '').slice(0, 40);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1200" viewBox="0 0 1200 1200">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c1}"/><stop offset="0.55" stop-color="${c2}"/><stop offset="1" stop-color="${c3}"/></linearGradient>
<radialGradient id="r" cx="0.75" cy="0.2" r="0.8"><stop offset="0" stop-color="#ffffff" stop-opacity="0.28"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/></radialGradient></defs>
<rect width="1200" height="1200" fill="url(#g)"/><rect width="1200" height="1200" fill="url(#r)"/>
<g opacity="0.16" stroke="#fff" stroke-width="2" fill="none"><circle cx="920" cy="260" r="220"/><circle cx="920" cy="260" r="340"/><circle cx="140" cy="1040" r="260"/></g>
<rect x="72" y="760" width="1056" height="2" fill="#ffffff" opacity="0.35"/>
<text x="72" y="900" font-family="Helvetica,Arial,sans-serif" font-size="96" font-weight="700" fill="#ffffff" letter-spacing="4">${t}</text>
<text x="74" y="962" font-family="Helvetica,Arial,sans-serif" font-size="34" font-weight="400" fill="#ffffff" opacity="0.78" letter-spacing="8">${s}</text>
<text x="72" y="140" font-family="Helvetica,Arial,sans-serif" font-size="30" font-weight="700" fill="#ffffff" opacity="0.9" letter-spacing="10">K-VERSE</text>
</svg>`;
  return Buffer.from(svg, 'utf8');
}

async function art(
  title: string,
  subtitle: string,
  palette: [string, string, string],
  opts: { companyId?: string | null; uploaderId?: string | null; folder?: string; alt?: string } = {},
): Promise<string> {
  const mediaId = uuid();
  const buffer = svgDataUri(title, subtitle, palette[0], palette[1], palette[2]);
  await insertRow('media', {
    id: mediaId,
    company_id: opts.companyId ?? null,
    uploaded_by: opts.uploaderId ?? null,
    kind: 'image',
    storage: 'db',
    url: null,
    storage_path: null,
    file_name: `${slugify(title)}.svg`,
    mime_type: 'image/svg+xml',
    size_bytes: buffer.length,
    width: 1200,
    height: 1200,
    title: title.slice(0, 200),
    alt_text: opts.alt ?? `${title} — K-VERSE artwork`,
    folder: opts.folder ?? 'artwork',
    created_at: now().toISOString(),
  });
  await insertRow('media_blobs', { media_id: mediaId, data: buffer });
  return mediaId;
}

async function createUser(
  email: string,
  password: string,
  displayName: string,
  handle: string,
  roles: Array<{ role: string; companyId?: string | null }>,
  opts: { avatarMediaId?: string | null; bio?: string; country?: string; verified?: boolean } = {},
): Promise<string> {
  const id = uuid();
  const ts = now().toISOString();
  await insertRow('users', {
    id,
    email: email.toLowerCase(),
    password_hash: hashPassword(password),
    status: 'active',
    email_verified_at: opts.verified === false ? null : ts,
    created_at: ts,
    updated_at: ts,
  });
  await insertRow('profiles', {
    user_id: id,
    display_name: displayName,
    handle,
    bio: opts.bio ?? null,
    avatar_media_id: opts.avatarMediaId ?? null,
    country: opts.country ?? null,
    socials: JSON.stringify({}),
    created_at: ts,
    updated_at: ts,
  });
  for (const r of roles) {
    await insertRow('user_roles', { id: uuid(), user_id: id, role: r.role, company_id: r.companyId ?? null, created_at: ts });
  }
  return id;
}

async function createCompany(
  ownerId: string,
  name: string,
  description: string,
  opts: { slug?: string; logo: string; banner: string; country: string; type: string; website?: string; socials?: Record<string, string>; featured?: boolean; verified?: boolean; isLuven?: boolean; about?: string; contactEmail?: string; representative?: string },
): Promise<string> {
  const id = uuid();
  const ts = now().toISOString();
  const slug = opts.slug ?? slugify(name);
  await insertRow('companies', {
    id,
    owner_user_id: ownerId,
    name,
    slug,
    logo_media_id: opts.logo,
    banner_media_id: opts.banner,
    description,
    about: opts.about ?? null,
    company_type: opts.type,
    country: opts.country,
    website: opts.website ?? null,
    contact_email: opts.contactEmail ?? null,
    socials: JSON.stringify(opts.socials ?? {}),
    representative_name: opts.representative ?? null,
    status: 'approved',
    featured: opts.featured ?? false,
    verified: opts.verified ?? false,
    is_luven: opts.isLuven ?? false,
    created_at: ts,
    updated_at: ts,
  });
  await insertRow('company_members', {
    id: uuid(),
    company_id: id,
    user_id: ownerId,
    role: 'owner',
    status: 'active',
    created_at: ts,
    updated_at: ts,
  });
  return id;
}

async function createArtist(companyId: string, data: { stageName: string; realName?: string; bio: string; position: string; profile: string; cover: string; debut: string; nationality?: string; featured?: boolean; socials?: Record<string, string> }): Promise<string> {
  const id = uuid();
  const ts = now().toISOString();
  await insertRow('artists', {
    id,
    company_id: companyId,
    stage_name: data.stageName,
    slug: slugify(data.stageName),
    real_name: data.realName ?? null,
    profile_media_id: data.profile,
    cover_media_id: data.cover,
    bio: data.bio,
    position: data.position,
    debut_date: data.debut,
    nationality: data.nationality ?? null,
    socials: JSON.stringify(data.socials ?? {}),
    status: 'published',
    featured: data.featured ?? false,
    created_at: ts,
    updated_at: ts,
  });
  return id;
}

async function createGroup(companyId: string, data: { name: string; description: string; logo: string; cover: string; debut: string; featured?: boolean; memberIds?: string[] }): Promise<string> {
  const id = uuid();
  const ts = now().toISOString();
  await insertRow('groups', {
    id,
    company_id: companyId,
    name: data.name,
    slug: slugify(data.name),
    logo_media_id: data.logo,
    cover_media_id: data.cover,
    description: data.description,
    debut_date: data.debut,
    status: 'published',
    featured: data.featured ?? false,
    created_at: ts,
    updated_at: ts,
  });
  const positions = ['Leader', 'Vocal', 'Dance', 'Rapper'];
  for (let i = 0; i < (data.memberIds ?? []).length; i += 1) {
    await insertRow('group_members', {
      id: uuid(),
      group_id: id,
      artist_id: data.memberIds![i],
      position: positions[i] ?? 'Member',
      created_at: ts,
    });
  }
  return id;
}

interface ReleaseSeed {
  title: string;
  type: string;
  description: string;
  date: string;
  cover: string;
  artistId?: string | null;
  groupId?: string | null;
  tracks: Array<[string, string]>;
  featured?: boolean;
  status?: string;
  scheduledFor?: string;
  mv?: string;
}

async function createRelease(companyId: string, r: ReleaseSeed): Promise<string> {
  const id = uuid();
  const ts = now().toISOString();
  const published = (r.status ?? 'published') === 'published';
  await insertRow('releases', {
    id,
    company_id: companyId,
    title: r.title,
    slug: slugify(r.title),
    cover_media_id: r.cover,
    release_type: r.type,
    description: r.description,
    release_date: r.date,
    music_video_url: r.mv ?? null,
    streaming_links: JSON.stringify({
      Spotify: `https://open.spotify.com/search/${encodeURIComponent(r.title)}`,
      'Apple Music': `https://music.apple.com/search?term=${encodeURIComponent(r.title)}`,
      YouTube: `https://www.youtube.com/results?search_query=${encodeURIComponent(r.title)}`,
    }),
    credits: 'Produced by the company production team. Mixed and mastered in-house.',
    artist_id: r.artistId ?? null,
    group_id: r.groupId ?? null,
    status: r.status ?? 'published',
    scheduled_for: r.scheduledFor ?? null,
    published_at: published ? new Date(`${r.date}T00:00:00Z`).toISOString() : null,
    featured: r.featured ?? false,
    created_at: ts,
    updated_at: ts,
  });
  let order = 1;
  for (const [title, duration] of r.tracks) {
    await insertRow('release_tracks', { id: uuid(), release_id: id, track_number: order, title, duration, credits: null, created_at: ts });
    order += 1;
  }
  return id;
}

export async function ensureAdmin(): Promise<void> {
  const email = config.adminEmail;
  const existingRole = await one(
    `select u.id from users u join user_roles ur on ur.user_id = u.id where u.email = $1 and ur.role in ('super_admin','platform_admin') limit 1`,
    [email],
  );
  if (existingRole) {
    // keep the configured password in sync when ADMIN_PASSWORD is explicitly provided
    if (config.adminPassword) {
      await query('update users set password_hash = $1, updated_at = now() where id = $2', [hashPassword(config.adminPassword), existingRole.id]);
      await query('update users set email_verified_at = coalesce(email_verified_at, now()) where id = $1', [existingRole.id]);
    }
    return;
  }
  const existingUser = await one('select id from users where email = $1', [email]);
  const password = config.adminPassword || 'Kverse!Admin2026';
  if (existingUser) {
    await insertRow('user_roles', { id: uuid(), user_id: existingUser.id, role: 'super_admin', company_id: null, created_at: now().toISOString() });
    if (config.adminPassword) await query('update users set password_hash = $1 where id = $2', [hashPassword(password), existingUser.id]);
    return;
  }
  const avatar = await art('K-ENTERTAINMENT', 'Platform Administration', ['#0b0b0f', '#1f2430', '#3c4a66'], { folder: 'profiles' });
  await createUser(email, password, 'K-ENTERTAINMENT Admin', 'k-admin', [{ role: 'super_admin' }], {
    avatarMediaId: avatar,
    bio: 'Platform administrator of K-VERSE.',
    country: 'KR',
  });
}

export async function seedIfEmpty(): Promise<boolean> {
  await ensureAdmin();
  if (!config.seedDemo) return false;
  const users = await countRows('select count(*)::int as n from users');
  if (users > 1) return false;

  const ts = now().toISOString();
  const silver: [string, string, string] = ['#0a0a0d', '#2b2f3a', '#8b93a6'];
  const midnight: [string, string, string] = ['#05070d', '#152238', '#4d6a95'];
  const pearl: [string, string, string] = ['#111013', '#4a4550', '#c9c2d4'];
  const ember: [string, string, string] = ['#0d0806', '#3a1f16', '#a86a4f'];
  const ivory: [string, string, string] = ['#161616', '#5a5a5a', '#e6e6e6'];

  // ---------------------------------------------------------------- platform settings
  const defaults: Record<string, unknown> = {
    platform: {
      name: 'K-VERSE',
      operator: 'K-ENTERTAINMENT',
      tagline: 'Your company. Your artists. Your community. One K-VERSE.',
      description: 'A global entertainment company and artist platform. Companies create their own free websites, manage artists, publish releases and build communities.',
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
      comment_templates: [
        'This is incredible — the visuals are next level.',
        'Been waiting for this update all week.',
        'The styling here is so clean.',
        'Adding this straight to my playlist.',
        'Congratulations to the whole team.',
        'The details in this are unreal.',
        'K-VERSE keeps getting better.',
        'So proud of how far everyone has come.',
      ],
    },
    shop: {
      currency: 'USD',
      checkout_enabled: false,
      note: 'Checkout will be enabled once the payment provider is connected.',
    },
    invite: {
      title: "YOU'RE INVITED TO JOIN K-VERSE!",
      body: 'K-ENTERTAINMENT invites entertainment companies, agencies, and independent labels to become part of K-VERSE. Get your own free company website, manage your artists, publish releases and announcements, and grow your community—all in one platform. You can continue using Discord while building your company\'s presence on K-VERSE. Interested? Submit your Company Application today! We look forward to welcoming you to K-VERSE.',
    },
  };
  for (const [key, value] of Object.entries(defaults)) {
    await insertRow('platform_settings', { key, value: JSON.stringify(value), updated_at: ts });
  }

  const pages: Array<[string, string, string]> = [
    ['about', 'About K-VERSE', 'K-VERSE is a global entertainment platform operated by K-ENTERTAINMENT.\n\nIt gives entertainment companies, talent agencies and independent labels a free company website, a management dashboard for artists, groups, releases, announcements and events, and a community space for fans.\n\nCompanies can keep using Discord for their day-to-day chat while building their official presence on K-VERSE.'],
    ['terms', 'Terms of Service', 'By using K-VERSE you agree to use the platform lawfully and respectfully.\n\nCompanies are responsible for the content they publish. K-ENTERTAINMENT may moderate content that violates these terms or applicable law.\n\nAccounts may be suspended for abuse, spam or impersonation.'],
    ['privacy', 'Privacy Policy', 'K-VERSE collects only the information needed to operate accounts, company applications, content publishing and community features.\n\nPasswords are stored as salted scrypt hashes. Session cookies are HTTP-only. Analytics are calculated from stored platform records.\n\nContact K-ENTERTAINMENT through your account settings for data requests.'],
    ['guidelines', 'Community Guidelines', 'Be respectful. No harassment, hate speech, doxxing or impersonation.\n\nDo not post spam or misleading content. Fan communities should support artists and each other.\n\nReport content that breaks these guidelines; moderators review every report.'],
  ];
  for (const [key, title, body] of pages) {
    await insertRow('pages', { id: uuid(), key, title, body, updated_at: ts });
  }

  // ---------------------------------------------------------------- fans
  const fanAvatar1 = await art('MINA', 'Fan Member', pearl, { folder: 'profiles' });
  const fanAvatar2 = await art('JUN', 'Fan Member', midnight, { folder: 'profiles' });
  const fanAvatar3 = await art('SORA', 'Fan Member', silver, { folder: 'profiles' });
  const fan1 = await createUser('mina@k-verse.example', 'KverseFan!2026', 'Mina Park', 'mina', [{ role: 'user' }], { avatarMediaId: fanAvatar1, bio: 'Streaming everything new in K-VERSE.', country: 'KR' });
  const fan2 = await createUser('jun@k-verse.example', 'KverseFan!2026', 'Jun Seo', 'jun', [{ role: 'user' }], { avatarMediaId: fanAvatar2, bio: 'Fan of clean production and great visuals.', country: 'JP' });
  const fan3 = await createUser('sora@k-verse.example', 'KverseFan!2026', 'Sora Han', 'sora', [{ role: 'user' }], { avatarMediaId: fanAvatar3, bio: 'Following every showcase on K-VERSE.', country: 'US' });

  // ---------------------------------------------------------------- LUVEN
  const luvenOwnerAvatar = await art('LUVEN', 'Official Owner', ember, { folder: 'profiles' });
  const luvenOwner = await createUser('luven@k-verse.example', 'KverseOwner!2026', 'LUVEN Team', 'luven-official', [], { avatarMediaId: luvenOwnerAvatar, bio: 'Official LUVEN account on K-VERSE.', country: 'KR' });
  const luvenLogo = await art('LUVEN', 'OFFICIAL', ember, { folder: 'logos' });
  const luvenBanner = await art('LUVEN', 'FEATURED ARTIST ON K-VERSE', ['#0a0605', '#2c1913', '#8a5238'], { folder: 'banners' });
  const luvenCompany = await createCompany(luvenOwner, 'LUVEN', 'LUVEN — featured artist and creative house on K-VERSE.', {
    slug: 'luven',
    logo: luvenLogo,
    banner: luvenBanner,
    country: 'South Korea',
    type: 'Artist & Creative House',
    website: 'https://k-verse.example/luven',
    socials: { Instagram: 'https://instagram.com/', YouTube: 'https://youtube.com/', X: 'https://x.com/', Discord: 'https://discord.com/' },
    featured: true,
    verified: true,
    isLuven: true,
    representative: 'LUVEN',
    contactEmail: 'luven@k-verse.example',
    about: 'LUVEN is the featured artist of K-VERSE — a sound-first creative house blending nocturnal pop, cinematic visuals and intimate fan storytelling.',
  });
  await insertRow('user_roles', { id: uuid(), user_id: luvenOwner, role: 'company_owner', company_id: luvenCompany, created_at: ts });

  const luvenProfile = await art('LUVEN', 'FEATURED ARTIST', ember, { companyId: luvenCompany, uploaderId: luvenOwner, folder: 'artists' });
  const luvenCover = await art('LUVEN', 'NIGHT EDITION', ['#080506', '#33150f', '#b05a3a'], { companyId: luvenCompany, uploaderId: luvenOwner, folder: 'covers' });
  const luvenArtist = await createArtist(luvenCompany, {
    stageName: 'LUVEN',
    realName: undefined,
    bio: 'LUVEN is the featured artist of K-VERSE. Debuting with the single "Night Bloom", LUVEN has built a signature world of midnight pop, cinematic visuals and direct fan connection. Every release is accompanied by hand-picked photography and community updates inside K-VERSE.',
    position: 'Solo Artist',
    profile: luvenProfile,
    cover: luvenCover,
    debut: '2024-06-14',
    nationality: 'South Korea',
    featured: true,
    socials: { Instagram: 'https://instagram.com/', YouTube: 'https://youtube.com/' },
  });
  await insertRow('user_roles', { id: uuid(), user_id: luvenOwner, role: 'artist', company_id: luvenCompany, created_at: ts });
  await insertRow('user_roles', { id: uuid(), user_id: luvenOwner, role: 'company_owner', company_id: luvenCompany, created_at: ts });

  const lp1 = await art('NIGHT BLOOM', 'LUVEN', ember, { companyId: luvenCompany, uploaderId: luvenOwner, folder: 'releases' });
  const lp2 = await art('AFTERGLOW', 'LUVEN', ['#0b0a12', '#2a2545', '#7a6bbf'], { companyId: luvenCompany, uploaderId: luvenOwner, folder: 'releases' });
  const lp3 = await art('FIRST LIGHT', 'LUVEN', ['#0c0b0a', '#4a4238', '#d9b98f'], { companyId: luvenCompany, uploaderId: luvenOwner, folder: 'releases' });
  await createRelease(luvenCompany, {
    title: 'Night Bloom',
    type: 'Single',
    description: 'The debut single — a slow-burning nocturnal pop record about starting over at midnight.',
    date: '2024-06-14',
    cover: lp1,
    artistId: luvenArtist,
    tracks: [['Night Bloom', '3:42']],
    featured: true,
  });
  await createRelease(luvenCompany, {
    title: 'Afterglow',
    type: 'EP',
    description: 'A four-track EP built around glassy synths, late-night drives and the quiet after a show.',
    date: '2025-03-21',
    cover: lp2,
    artistId: luvenArtist,
    tracks: [['Afterglow', '3:18'], ['Halo Grey', '3:05'], ['Silent Film', '3:44'], ['Closing Credits', '4:02']],
    featured: true,
  });
  await createRelease(luvenCompany, {
    title: 'First Light',
    type: 'Special Release',
    description: 'An anniversary special release with a live studio version and cinematic visuals.',
    date: '2026-12-30',
    cover: lp3,
    artistId: luvenArtist,
    tracks: [['First Light', '3:51'], ['First Light (Live Studio)', '4:10']],
    status: 'scheduled',
    scheduledFor: new Date(Date.now() + 1000 * 60 * 60 * 36).toISOString(),
  });

  entries: {
    const lAnn = await art('LUVEN WORLD TOUR', 'OFFICIAL NOTICE', ember, { companyId: luvenCompany, uploaderId: luvenOwner, folder: 'announcements' });
    await insertRow('announcements', {
      id: uuid(),
      company_id: luvenCompany,
      title: 'LUVEN announces "First Light" release schedule',
      slug: 'luven-first-light-release-schedule',
      content: 'The anniversary special release "First Light" arrives at the end of the month.\n\nMark the release date and stay tuned for the visual teaser, behind-the-scenes photography and a special listening party announced here first.',
      excerpt: 'The anniversary special release "First Light" arrives at the end of the month.',
      cover_media_id: lAnn,
      category: 'Release Announcement',
      author_user_id: luvenOwner,
      status: 'published',
      published_at: ts,
      featured: true,
      created_at: ts,
      updated_at: ts,
    });
  }

  const luvenNewsImg = await art('LUVEN', 'FEATURED ON K-VERSE', ['#0d0b0b', '#38312e', '#b9aca3'], { companyId: luvenCompany, uploaderId: luvenOwner, folder: 'news' });
  await insertRow('news', {
    id: uuid(),
    company_id: luvenCompany,
    title: 'LUVEN named K-VERSE featured artist',
    slug: 'luven-named-k-verse-featured-artist',
    content: 'K-ENTERTAINMENT has named LUVEN as the featured artist of K-VERSE.\n\nThe featured section on the homepage spotlights LUVEN\'s releases, photos, videos and community updates, and the LUVEN page is maintained directly from the LUVEN team dashboard.',
    excerpt: 'LUVEN is the featured artist of K-VERSE.',
    cover_media_id: luvenNewsImg,
    category: 'Company News',
    author_user_id: luvenOwner,
    status: 'published',
    published_at: ts,
    featured: true,
    created_at: ts,
    updated_at: ts,
  });

  const luvenEventImg = await art('LUVEN LIVE', 'TICKETS SOON', ['#080505', '#2b1611', '#8c4d37'], { companyId: luvenCompany, uploaderId: luvenOwner, folder: 'events' });
  await insertRow('events', {
    id: uuid(),
    company_id: luvenCompany,
    title: 'LUVEN — First Light Listening Party',
    slug: 'luven-first-light-listening-party',
    description: 'An intimate online listening party for "First Light" with a live Q&A from LUVEN. Streaming link available to everyone on K-VERSE.',
    cover_media_id: luvenEventImg,
    artist_id: luvenArtist,
    start_at: new Date(Date.now() + 1000 * 60 * 60 * 24 * 9).toISOString(),
    end_at: new Date(Date.now() + 1000 * 60 * 60 * 24 * 9 + 1000 * 60 * 90).toISOString(),
    venue: 'Online streaming',
    online_url: 'https://k-verse.example/luven',
    ticket_url: null,
    status: 'published',
    published_at: ts,
    featured: true,
    created_at: ts,
    updated_at: ts,
  });

  // ---------------------------------------------------------------- NOVA ENTERTAINMENT
  const novaOwnerAvatar = await art('NOVA', 'Company Owner', midnight, { folder: 'profiles' });
  const novaOwner = await createUser('nova@k-verse.example', 'KverseOwner!2026', 'NOVA Entertainment', 'nova-official', [], { avatarMediaId: novaOwnerAvatar, bio: 'Official NOVA Entertainment account.', country: 'KR' });
  const novaLogo = await art('NOVA', 'ENTERTAINMENT', midnight, { folder: 'logos' });
  const novaBanner = await art('NOVA', 'ENTERTAINMENT', ['#060911', '#182b45', '#597aab'], { folder: 'banners' });
  const novaCompany = await createCompany(novaOwner, 'NOVA Entertainment', 'NOVA Entertainment — a label for bold pop and performance-driven groups.', {
    slug: 'nova-entertainment',
    logo: novaLogo,
    banner: novaBanner,
    country: 'South Korea',
    type: 'Entertainment Company',
    website: 'https://k-verse.example/company/nova-entertainment',
    socials: { Instagram: 'https://instagram.com/', YouTube: 'https://youtube.com/', Discord: 'https://discord.com/' },
    featured: true,
    verified: true,
    representative: 'Kim Tae-ri',
    contactEmail: 'nova@k-verse.example',
    about: 'NOVA Entertainment develops vocal-driven groups and solo artists, producing each project from songwriting to visual direction in-house.',
  });
  await insertRow('user_roles', { id: uuid(), user_id: novaOwner, role: 'company_owner', company_id: novaCompany, created_at: ts });

  const aetherMembers: string[] = [];
  const aetherData: Array<[string, string, string, string]> = [
    ['RYEON', 'Leader / Vocal', midnight, '2025-04-02'],
    ['SEHIN', 'Dance / Vocal', silver, '2025-04-02'],
    ['YUKI', 'Rap', pearl, '2025-04-02'],
  ];
  for (const [name, position, pal, debut] of aetherData) {
    const prof = await art(name, 'AETHER', pal, { companyId: novaCompany, uploaderId: novaOwner, folder: 'artists' });
    const cov = await art(name, 'NOVA ENTERTAINMENT', pal, { companyId: novaCompany, uploaderId: novaOwner, folder: 'covers' });
    const id = await createArtist(novaCompany, {
      stageName: name,
      bio: `${name} of AETHER — ${position}. Part of NOVA Entertainment's flagship performance group.`,
      position,
      profile: prof,
      cover: cov,
      debut,
      nationality: 'South Korea',
      featured: name === 'RYEON',
    });
    aetherMembers.push(id);
  }
  const aetherLogo = await art('AETHER', 'NOVA ENTERTAINMENT', ['#070a12', '#1c2c4a', '#6c8fc4'], { companyId: novaCompany, uploaderId: novaOwner, folder: 'logos' });
  const aetherCover = await art('AETHER', 'COMING HOME', ['#060810', '#223252', '#7d9fd2'], { companyId: novaCompany, uploaderId: novaOwner, folder: 'covers' });
  const aetherGroup = await createGroup(novaCompany, {
    name: 'AETHER',
    description: 'AETHER is NOVA Entertainment\'s flagship group — three members, sharp choreography and a cinematic pop sound. Their debut EP "Coming Home" launched the group across Asia.',
    logo: aetherLogo,
    cover: aetherCover,
    debut: '2025-04-02',
    featured: true,
    memberIds: aetherMembers,
  });

  const aetherSingle = await art('COMING HOME', 'AETHER', midnight, { companyId: novaCompany, uploaderId: novaOwner, folder: 'releases' });
  const aetherEP = await art('SIGNAL', 'AETHER EP', ['#07080d', '#263048', '#8ea4c9'], { companyId: novaCompany, uploaderId: novaOwner, folder: 'releases' });
  const soloRyeon = await art('CITY OF STARS', 'RYEON', pearl, { companyId: novaCompany, uploaderId: novaOwner, folder: 'releases' });
  await createRelease(novaCompany, {
    title: 'Coming Home',
    type: 'Single',
    description: 'AETHER\'s debut single — a driving pop anthem about finding your people.',
    date: '2025-04-02',
    cover: aetherSingle,
    groupId: aetherGroup,
    tracks: [['Coming Home', '3:26'], ['Coming Home (Instrumental)', '3:26']],
    featured: true,
  });
  await createRelease(novaCompany, {
    title: 'Signal',
    type: 'Mini Album',
    description: 'The second chapter of AETHER — tighter, darker and built for the stage.',
    date: '2025-11-14',
    cover: aetherEP,
    groupId: aetherGroup,
    tracks: [['Signal', '3:09'], ['Polaroid', '3:22'], ['Overtime', '3:15'], ['Echoes', '3:48'], ['Signal (English Ver.)', '3:09']],
    featured: false,
  });
  await createRelease(novaCompany, {
    title: 'City of Stars',
    type: 'Digital Single',
    description: 'RYEON\'s first solo single — a warm, glowing ballad for late walks.',
    date: '2026-01-18',
    cover: soloRyeon,
    artistId: aetherMembers[0],
    tracks: [['City of Stars', '4:05']],
  });

  const novaAnnImg = await art('AETHER', 'SIGNAL PROMOTIONS', midnight, { companyId: novaCompany, uploaderId: novaOwner, folder: 'announcements' });
  await insertRow('announcements', {
    id: uuid(),
    company_id: novaCompany,
    title: 'AETHER "Signal" promotions begin this week',
    slug: 'aether-signal-promotions-begin',
    content: 'AETHER\'s second mini album "Signal" is out now.\n\nPromotion schedules, fan call events and behind-the-scenes features will be posted here on K-VERSE and in the NOVA community. NOVA\'s Discord server continues for day-to-day chat.',
    excerpt: 'AETHER\'s "Signal" promotions begin this week — schedules here first.',
    cover_media_id: novaAnnImg,
    category: 'Artist Update',
    author_user_id: novaOwner,
    status: 'published',
    published_at: ts,
    featured: true,
    created_at: ts,
    updated_at: ts,
  });

  const novaEventImg = await art('AETHER LIVE', 'NOVA SHOWCASE', ['#06080f', '#1b2842', '#6a8ec4'], { companyId: novaCompany, uploaderId: novaOwner, folder: 'events' });
  await insertRow('events', {
    id: uuid(),
    company_id: novaCompany,
    title: 'NOVA Entertainment Showcase — AETHER Live',
    slug: 'nova-showcase-aether-live',
    description: 'NOVA Entertainment\'s first showcase of the year featuring AETHER and special solo stages.',
    cover_media_id: novaEventImg,
    group_id: aetherGroup,
    start_at: new Date(Date.now() + 1000 * 60 * 60 * 24 * 21).toISOString(),
    end_at: new Date(Date.now() + 1000 * 60 * 60 * 24 * 21 + 1000 * 60 * 120).toISOString(),
    venue: 'Seoul Arts Center — Main Hall',
    online_url: null,
    ticket_url: 'https://k-verse.example/company/nova-entertainment',
    status: 'published',
    published_at: ts,
    featured: false,
    created_at: ts,
    updated_at: ts,
  });

  const novaNewsImg = await art('NOVA', 'ROOKIE SEASON', ['#08090e', '#212b47', '#7388b4'], { companyId: novaCompany, uploaderId: novaOwner, folder: 'news' });
  await insertRow('news', {
    id: uuid(),
    company_id: novaCompany,
    title: 'NOVA Entertainment opens its official K-VERSE website',
    slug: 'nova-entertainment-opens-k-verse-website',
    content: 'NOVA Entertainment now has its official company website inside K-VERSE, with artist profiles, discography, event listings and a community space managed directly by the NOVA team.',
    excerpt: 'NOVA Entertainment launches its official K-VERSE presence.',
    cover_media_id: novaNewsImg,
    category: 'Company News',
    author_user_id: novaOwner,
    status: 'published',
    published_at: ts,
    featured: false,
    created_at: ts,
    updated_at: ts,
  });

  const aetherPhoto1 = await art('AETHER', 'STUDIO SESSION', ['#07090f', '#1f2a44', '#6987c0'], { companyId: novaCompany, uploaderId: novaOwner, folder: 'photos' });
  const aetherPhoto2 = await art('AETHER', 'STAGE', ['#090a10', '#262e46', '#8d97b8'], { companyId: novaCompany, uploaderId: novaOwner, folder: 'photos' });
  const luvenPhoto1 = await art('LUVEN', 'STUDIO PORTRAIT', ember, { companyId: luvenCompany, uploaderId: luvenOwner, folder: 'photos' });
  const luvenPhoto2 = await art('LUVEN', 'NIGHT EDITION', ['#0a0607', '#321712', '#9c563c'], { companyId: luvenCompany, uploaderId: luvenOwner, folder: 'photos' });
  void aetherPhoto1; void aetherPhoto2; void luvenPhoto1; void luvenPhoto2;

  // ---------------------------------------------------------------- HALO MUSIC
  const haloOwnerAvatar = await art('HALO', 'Company Owner', silver, { folder: 'profiles' });
  const haloOwner = await createUser('halo@k-verse.example', 'KverseOwner!2026', 'HALO MUSIC', 'halo-official', [], { avatarMediaId: haloOwnerAvatar, bio: 'Official HALO MUSIC account.', country: 'Japan' });
  const haloLogo = await art('HALO', 'MUSIC', silver, { folder: 'logos' });
  const haloBanner = await art('HALO', 'INDEPENDENT LABEL', silver, { folder: 'banners' });
  const haloCompany = await createCompany(haloOwner, 'HALO MUSIC', 'Independent label championing quiet, atmospheric songwriters.', {
    slug: 'halo-music',
    logo: haloLogo,
    banner: haloBanner,
    country: 'Japan',
    type: 'Independent Label',
    website: 'https://k-verse.example/company/halo-music',
    socials: { Instagram: 'https://instagram.com/', YouTube: 'https://youtube.com/' },
    featured: true,
    representative: 'Hana Mori',
    contactEmail: 'halo@k-verse.example',
    about: 'HALO MUSIC is an independent label focusing on atmospheric pop, piano-led ballads and artists who write their own stories.',
  });
  await insertRow('user_roles', { id: uuid(), user_id: haloOwner, role: 'company_owner', company_id: haloCompany, created_at: ts });

  const haloArtistProf = await art('AOI', 'HALO MUSIC', ivory, { companyId: haloCompany, uploaderId: haloOwner, folder: 'artists' });
  const haloArtistCov = await art('AOI', 'SLOW LIGHT', ivory, { companyId: haloCompany, uploaderId: haloOwner, folder: 'covers' });
  const aoiArtist = await createArtist(haloCompany, {
    stageName: 'AOI',
    bio: 'AOI is a singer-songwriter whose piano-led songs drift between quiet rooms and wide open skies.',
    position: 'Singer-Songwriter',
    profile: haloArtistProf,
    cover: haloArtistCov,
    debut: '2023-09-08',
    nationality: 'Japan',
    featured: true,
  });
  const haloRelease = await art('SLOW LIGHT', 'AOI', ivory, { companyId: haloCompany, uploaderId: haloOwner, folder: 'releases' });
  await createRelease(haloCompany, {
    title: 'Slow Light',
    type: 'EP',
    description: 'A six-song EP recorded mostly live with a small studio ensemble.',
    date: '2025-05-09',
    cover: haloRelease,
    artistId: aoiArtist,
    tracks: [['Slow Light', '3:33'], ['Paper Moon', '3:16'], ['Window Seat', '2:58'], ['North', '3:40'], ['Tides', '3:12'], ['Slow Light (Reprise)', '2:04']],
    featured: true,
  });

  // ---------------------------------------------------------------- follows
  for (const [follower, type, target] of [
    [fan1, 'company', luvenCompany],
    [fan2, 'company', luvenCompany],
    [fan3, 'company', luvenCompany],
    [fan1, 'company', novaCompany],
    [fan2, 'company', novaCompany],
    [fan2, 'company', haloCompany],
    [fan3, 'company', haloCompany],
    [fan1, 'artist', luvenArtist],
    [fan2, 'artist', luvenArtist],
    [fan3, 'artist', luvenArtist],
    [fan1, 'group', aetherGroup],
    [fan3, 'group', aetherGroup],
    [fan2, 'artist', aoiArtist],
    [fan1, 'artist', aetherMembers[0]],
  ] as Array<[string, string, string]>) {
    await insertRow('follows', { id: uuid(), follower_user_id: follower, target_type: type, target_id: target, created_at: ts });
  }

  // ---------------------------------------------------------------- community
  const postContent = [
    [fan1, 'The "Signal" mini album is on repeat all week. The bridge on Echoes is unreal.', 'published'],
    [fan2, 'Just listened to "Afterglow" again and it still feels like midnight.', 'published'],
    [fan3, 'The AETHER stage photos on NOVA Entertainment\'s page came out so clean.', 'published'],
    [fan1, 'Welcome to HALO MUSIC on K-VERSE! "Slow Light" is such a calm EP.', 'published'],
    [fan2, 'Started a playlist of every release on K-VERSE so far — the library is growing fast.', 'published'],
  ] as Array<[string, string, string]>;
  const postIds: string[] = [];
  for (let i = 0; i < postContent.length; i += 1) {
    const [author, content] = postContent[i];
    const pid = uuid();
    await insertRow('community_posts', {
      id: pid,
      author_user_id: author,
      company_id: null,
      content,
      status: 'published',
      is_automated: false,
      like_count: 0,
      comment_count: 0,
      share_count: 0,
      created_at: new Date(Date.now() - (i + 1) * 1000 * 60 * 47).toISOString(),
      updated_at: ts,
    });
    postIds.push(pid);
  }
  // likes
  const likePairs: Array<[string, string]> = [];
  for (let p = 0; p < postIds.length; p += 1) {
    const likers = [fan1, fan2, fan3].filter((u) => u !== postContent[p][0]).slice(0, (p % 3) + 1);
    for (const u of likers) likePairs.push([postIds[p], u]);
  }
  for (const [postId, userId] of likePairs) {
    await insertRow('post_likes', { id: uuid(), post_id: postId, user_id: userId, is_automated: false, created_at: ts });
  }
  for (let p = 0; p < postIds.length; p += 1) {
    await query('update community_posts set like_count = $1 where id = $2', [likePairs.filter((l) => l[0] === postIds[p]).length, postIds[p]]);
  }
  // comments + a reply
  const commentPairs: Array<[string, string, string, string | null]> = [
    [postIds[0], fan2, 'Same — Echoes is my track of the year.', null],
    [postIds[0], fan3, 'The choreography in Signal is so sharp.', null],
    [postIds[1], fan1, 'Afterglow at midnight hits differently, agreed.', null],
    [postIds[2], fan1, 'NOVA has such a clear visual identity.', null],
    [postIds[1], fan3, 'Which track of Afterglow is your favourite?', null],
  ];
  let replyTarget: string | null = null;
  for (const [postId, userId, content, parent] of commentPairs) {
    const cid = uuid();
    await insertRow('post_comments', { id: cid, post_id: postId, user_id: userId, parent_id: parent, content, is_automated: false, status: 'published', created_at: ts, updated_at: ts });
    if (!replyTarget && postId === postIds[0]) replyTarget = cid;
  }
  if (replyTarget) {
    await insertRow('post_comments', { id: uuid(), post_id: postIds[0], user_id: fan2, parent_id: replyTarget, content: 'For me it has to be Closing Credits — such a perfect ending.', is_automated: false, status: 'published', created_at: ts, updated_at: ts });
  }
  for (let p = 0; p < postIds.length; p += 1) {
    const n = await countRows('select count(*)::int as n from post_comments where post_id = $1', [postIds[p]]);
    await query('update community_posts set comment_count = $1 where id = $2', [n, postIds[p]]);
  }
  // shares
  const sharePairs: Array<[string, string]> = [[postIds[0], fan2], [postIds[2], fan3]];
  for (const [postId, userId] of sharePairs) {
    await insertRow('post_shares', { id: uuid(), post_id: postId, user_id: userId, channel: 'copy_link', created_at: ts });
  }
  for (let p = 0; p < postIds.length; p += 1) {
    const n = sharePairs.filter((s) => s[0] === postIds[p]).length;
    await query('update community_posts set share_count = $1 where id = $2', [n, postIds[p]]);
  }

  // ---------------------------------------------------------------- shop
  const shirtImg = await art('AETHER', 'TOUR T-SHIRT', midnight, { companyId: novaCompany, uploaderId: novaOwner, folder: 'shop' });
  const lightstickImg = await art('AETHER', 'OFFICIAL LIGHTSTICK', ['#080a10', '#1e2d4d', '#7ba1dc'], { companyId: novaCompany, uploaderId: novaOwner, folder: 'shop' });
  const photobookImg = await art('LUVEN', 'NIGHT BLOOM PHOTOBOOK', ember, { companyId: luvenCompany, uploaderId: luvenOwner, folder: 'shop' });
  await insertRow('products', {
    id: uuid(),
    company_id: novaCompany,
    name: 'AETHER — Signal Tour T-Shirt',
    slug: 'aether-signal-tour-t-shirt',
    description: 'Official AETHER tour t-shirt from the Signal era. Heavyweight cotton, front and back print.',
    price_cents: 3200,
    currency: 'USD',
    category: 'Apparel',
    cover_media_id: shirtImg,
    inventory: 120,
    status: 'published',
    created_at: ts,
    updated_at: ts,
  });
  await insertRow('products', {
    id: uuid(),
    company_id: novaCompany,
    name: 'AETHER Official Lightstick',
    slug: 'aether-official-lightstick',
    description: 'Official AETHER lightstick with three lighting modes and Bluetooth pairing.',
    price_cents: 4900,
    currency: 'USD',
    category: 'Lightstick',
    cover_media_id: lightstickImg,
    inventory: 60,
    status: 'published',
    created_at: ts,
    updated_at: ts,
  });
  await insertRow('products', {
    id: uuid(),
    company_id: luvenCompany,
    name: 'LUVEN — Night Bloom Photobook',
    slug: 'luven-night-bloom-photobook',
    description: 'An 88-page photobook documenting the Night Bloom era, plus a fold-out poster.',
    price_cents: 3800,
    currency: 'USD',
    category: 'Photobook',
    cover_media_id: photobookImg,
    inventory: 80,
    status: 'published',
    created_at: ts,
    updated_at: ts,
  });

  // ---------------------------------------------------------------- pending application sample (for admin review demo)
  const applicantAvatar = await art('APPLICANT', 'Pending Review', ['#0d0d10', '#2b2f3a', '#7f889c'], { folder: 'profiles' });
  const applicant = await createUser('applicant@k-verse.example', 'KverseApply!2026', 'Jihoon Lee', 'jihoon', [{ role: 'user' }], { avatarMediaId: applicantAvatar, bio: 'Submitting an application for a new label.', country: 'KR' });
  const appLogo = await art('ARC LABEL', 'APPLICATION', ['#0b0c0a', '#2e3a2b', '#7f9a74'], { folder: 'applications' });
  await insertRow('company_applications', {
    id: uuid(),
    applicant_user_id: applicant,
    company_name: 'ARC LABEL',
    description: 'An independent label focused on indie pop duos and producer-artists.',
    company_type: 'Independent Label',
    country: 'South Korea',
    website: 'https://arc-label.example',
    contact_email: 'applicant@k-verse.example',
    socials: JSON.stringify({ Instagram: 'https://instagram.com/', Discord: 'https://discord.com/' }),
    representative_name: 'Jihoon Lee',
    additional_info: 'We currently manage two duos and plan four releases this year.',
    logo_media_id: appLogo,
    banner_media_id: null,
    status: 'pending',
    created_at: ts,
    updated_at: ts,
  });

  await query('update companies set views = 0 where false');
  return true;
}
