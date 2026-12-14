import express from 'express';
import { one, query, insertRow } from '../db.js';
import { logActivity, requireUser } from '../auth.js';
import { notifyAdmins, notifyUser } from '../notify.js';
import { collectFields, fail, now, pageParams, safeJson, uuid } from '../util.js';
import { mediaUrl } from './helpers.js';

export const applicationsRouter = express.Router();

function appDto(a: Record<string, any>) {
  return {
    id: a.id,
    company_name: a.company_name,
    description: a.description ?? '',
    company_type: a.company_type ?? '',
    country: a.country ?? '',
    website: a.website ?? '',
    contact_email: a.contact_email ?? '',
    socials: safeJson(a.socials, {}),
    representative_name: a.representative_name ?? '',
    additional_info: a.additional_info ?? '',
    logo_url: mediaUrl(a.logo_media_id),
    banner_url: mediaUrl(a.banner_media_id),
    status: a.status,
    review_notes: a.review_notes ?? null,
    reviewed_at: a.reviewed_at ?? null,
    approved_company_id: a.approved_company_id ?? null,
    created_at: a.created_at,
    updated_at: a.updated_at,
    applicant_name: a.applicant_name ?? undefined,
    applicant_email: a.applicant_email ?? undefined,
  };
}

applicationsRouter.get('/applications/mine', async (req, res) => {
  const user = requireUser(req);
  const rows = await query('select * from company_applications where applicant_user_id = $1 order by created_at desc', [user.id]);
  res.json({ items: rows.map(appDto) });
});

applicationsRouter.post('/applications', async (req, res) => {
  const user = requireUser(req);
  const fields = collectFields(req.body, {
    company_name: { type: 'string', required: true, min: 2, max: 120 },
    description: { type: 'text', required: true, min: 20, max: 3000 },
    company_type: { type: 'string', required: true, max: 60 },
    country: { type: 'string', required: true, max: 60 },
    website: { type: 'url', nullable: true },
    contact_email: { type: 'email', required: true },
    representative_name: { type: 'string', required: true, min: 2, max: 120 },
    additional_info: { type: 'text', max: 3000, nullable: true },
    logo_media_id: { type: 'uuid', nullable: true },
    banner_media_id: { type: 'uuid', nullable: true },
  });

  const open = await one(
    `select id, company_name, status from company_applications where applicant_user_id = $1 and status in ('pending','under_review') limit 1`,
    [user.id],
  );
  if (open) fail(409, 'You already have an application in review. You can submit a new application once it has been decided.', { application_id: open.id });

  const duplicate = await one(
    `select id from company_applications where lower(company_name) = lower($1) and status in ('pending','under_review') limit 1`,
    [fields.company_name],
  );
  if (duplicate) fail(409, 'A company with this name already has an application in review.', { company_name: 'duplicate' });

  const existingCompany = await one('select id from companies where lower(name) = lower($1)', [fields.company_name]);
  if (existingCompany) fail(409, 'A company with this name is already on K-VERSE.', { company_name: 'duplicate' });

  let socials = '{}';
  if (req.body?.socials && typeof req.body.socials === 'object') {
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.body.socials as Record<string, unknown>)) {
      if (typeof v !== 'string' || !v.trim()) continue;
      if (!/^https?:\/\/[^\s]+$/i.test(v.trim())) fail(400, `The ${k} link must start with http:// or https://`, { socials: 'invalid' });
      cleaned[k.trim().slice(0, 30)] = v.trim().slice(0, 300);
    }
    socials = JSON.stringify(cleaned);
  }

  const ts = now().toISOString();
  const id = uuid();
  const row = await insertRow('company_applications', {
    id,
    applicant_user_id: user.id,
    company_name: fields.company_name,
    description: fields.description,
    company_type: fields.company_type,
    country: fields.country,
    website: fields.website ?? null,
    contact_email: fields.contact_email,
    socials,
    representative_name: fields.representative_name,
    additional_info: fields.additional_info ?? null,
    logo_media_id: fields.logo_media_id ?? null,
    banner_media_id: fields.banner_media_id ?? null,
    status: 'pending',
    created_at: ts,
    updated_at: ts,
  });
  await logActivity(user.id, 'application.submit', 'company_application', id, { company_name: fields.company_name }, req.ip);
  await notifyAdmins({
    type: 'application_received',
    title: 'New company application received',
    body: `${fields.company_name} (${fields.country}) applied to join K-VERSE.`,
    link: '/admin/applications',
    actorId: user.id,
    entityType: 'company_application',
    entityId: id,
  });
  await notifyUser(user.id, {
    type: 'application_status',
    title: 'Application submitted',
    body: `We received the application for ${fields.company_name}. Our team will review it shortly.`,
    link: '/apply',
    entityType: 'company_application',
    entityId: id,
  });
  res.status(201).json({ application: appDto(row) });
});

applicationsRouter.get('/applications/:id', async (req, res) => {
  const user = requireUser(req);
  const row = await one('select * from company_applications where id = $1', [req.params.id]);
  if (!row) fail(404, 'Application not found');
  if (!user.isAdmin && row!.applicant_user_id !== user.id) fail(403, 'You do not have access to this application');
  res.json({ application: appDto(row!) });
});

applicationsRouter.patch('/applications/:id', async (req, res) => {
  const user = requireUser(req);
  const row = await one('select * from company_applications where id = $1', [req.params.id]);
  if (!row) fail(404, 'Application not found');
  if (row!.applicant_user_id !== user.id && !user.isAdmin) fail(403, 'You do not have access to this application');
  if (row!.status !== 'pending' && row!.status !== 'under_review') fail(400, 'Only applications that are still in review can be edited');
  const fields = collectFields(
    req.body,
    {
      company_name: { type: 'string', required: true, min: 2, max: 120 },
      description: { type: 'text', required: true, min: 20, max: 3000 },
      company_type: { type: 'string', required: true, max: 60 },
      country: { type: 'string', required: true, max: 60 },
      website: { type: 'url', nullable: true },
      contact_email: { type: 'email', required: true },
      representative_name: { type: 'string', required: true, min: 2, max: 120 },
      additional_info: { type: 'text', max: 3000, nullable: true },
      logo_media_id: { type: 'uuid', nullable: true },
      banner_media_id: { type: 'uuid', nullable: true },
    },
    'update',
  );
  const sets = Object.keys(fields).map((k, i) => `${k} = $${i + 1}`);
  const params: unknown[] = Object.values(fields);
  params.push(now().toISOString());
  sets.push(`updated_at = $${params.length}`);
  params.push(row!.id);
  await query(`update company_applications set ${sets.join(', ')} where id = $${params.length}`, params);
  await logActivity(user.id, 'application.update', 'company_application', row!.id, {}, req.ip);
  res.json({ ok: true, application: appDto((await one('select * from company_applications where id = $1', [row!.id]))!) });
});

// Admin queue
applicationsRouter.get('/applications', async (req, res) => {
  const user = requireUser(req);
  if (!user.isAdmin) fail(403, 'Administrator access required');
  const status = typeof req.query.status === 'string' ? req.query.status : '';
  const { limit, offset } = pageParams(req, 20, 60);
  const where = status ? 'where a.status = $1' : '';
  const params: unknown[] = status ? [status] : [];
  const rows = await query(
    `select a.*, p.display_name as applicant_name, u.email as applicant_email
       from company_applications a
       join profiles p on p.user_id = a.applicant_user_id
       join users u on u.id = a.applicant_user_id
       ${where}
      order by (case when a.status = 'pending' then 0 when a.status = 'under_review' then 1 else 2 end), a.created_at desc
      limit ${limit} offset ${offset}`,
    params,
  );
  const total = await one(`select count(*)::int as c from company_applications a ${where}`, params);
  res.json({ items: rows.map(appDto), total: total?.c ?? 0 });
});
