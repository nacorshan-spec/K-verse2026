import { insertRow } from './db.js';
import { config } from './config.js';
import { now, uuid } from './util.js';

export interface MailInput {
  to: string;
  subject: string;
  text: string;
  html?: string;
  kind?: string;
  meta?: Record<string, unknown>;
}

export interface MailResult {
  delivered: boolean;
  preview: boolean;
  outboxId: string;
  error?: string;
}

/**
 * Sends transactional email through Resend when RESEND_API_KEY is configured.
 * Without a provider, the message is stored in the email_outbox table with status
 * "preview" so the in-app flows can still surface the verification/reset link.
 */
export async function sendMail(input: MailInput): Promise<MailResult> {
  const outboxId = uuid();
  await insertRow('email_outbox', {
    id: outboxId,
    to_email: input.to,
    subject: input.subject,
    body_text: input.text,
    body_html: input.html ?? null,
    kind: input.kind ?? 'transactional',
    status: 'queued',
    meta: JSON.stringify(input.meta ?? {}),
    created_at: now().toISOString(),
  });

  if (!config.resendApiKey || !config.emailFrom) {
    await insertRow('email_outbox', { id: uuid() }).catch(() => undefined);
    return { delivered: false, preview: true, outboxId };
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: config.emailFrom,
        to: [input.to],
        subject: input.subject,
        text: input.text,
        html: input.html ?? undefined,
      }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      await updateOutbox(outboxId, 'failed', detail.slice(0, 500));
      return { delivered: false, preview: false, outboxId, error: 'Email provider rejected the message' };
    }
    await updateOutbox(outboxId, 'sent', null);
    return { delivered: true, preview: false, outboxId };
  } catch (error) {
    await updateOutbox(outboxId, 'failed', String(error).slice(0, 500));
    return { delivered: false, preview: false, outboxId, error: 'Email provider unreachable' };
  }
}

async function updateOutbox(id: string, status: string, error: string | null): Promise<void> {
  const { query } = await import('./db.js');
  await query('update email_outbox set status = $1, error = $2 where id = $3', [status, error, id]);
}
