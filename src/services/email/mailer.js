import nodemailer from 'nodemailer';
import { env } from '../../../config/env.js';
import { logger } from '../../utils/logger.js';

const RESEND_API_URL = 'https://api.resend.com/emails';

let transporter = null;

/**
 * Two ways to send mail, tried in this order:
 *  1. Resend's HTTPS API (RESEND_API_KEY set) — preferred, since it works
 *     from Render's free tier, which blocks outbound SMTP ports 25/465/587
 *     entirely (see https://render.com/docs/outbound-connections).
 *  2. Plain SMTP via nodemailer (SMTP_HOST set) — kept for anyone on a paid
 *     Render plan (or any host that doesn't block SMTP), and because the
 *     test suite's fake-SMTP harness (tests/helpers/harness.js) exercises
 *     this path directly.
 * Both read SMTP_FROM as the "from" address so switching between them is
 * just adding/removing RESEND_API_KEY — nothing else to reconfigure.
 */
export function isMailConfigured() {
  return env.HAS_RESEND || env.HAS_SMTP;
}

function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      ...(env.SMTP_USER ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASS } } : {}),
      // Nodemailer has no timeout by default, so a blocked port or a wrong
      // host hangs the TCP connect for minutes instead of failing fast —
      // these cap each phase at 15s so a bad SMTP config errors out quickly
      // (and debug-smtp returns a real reason) instead of spinning forever.
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 15_000,
    });
  }
  return transporter;
}

async function sendViaResend({ to, subject, text }) {
  const res = await fetch(RESEND_API_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: env.SMTP_FROM, to, subject, text }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = body?.message || body?.name || `Resend API returned ${res.status}`;
    throw new Error(message);
  }
  return body; // { id: '...' }
}

async function sendViaSmtp({ to, subject, text }) {
  return getTransporter().sendMail({ from: env.SMTP_FROM, to, subject, text });
}

/**
 * Sends one plain-text email. Returns { sent: false } instead of throwing when mail
 * isn't configured or the provider rejects the message, so callers never fail on email.
 */
export async function sendMail({ to, subject, text }) {
  if (!isMailConfigured()) {
    logger.info('Email not sent: no mail provider is configured', { subject });
    return { sent: false, reason: 'not_configured' };
  }
  try {
    if (env.HAS_RESEND) {
      await sendViaResend({ to, subject, text });
    } else {
      await sendViaSmtp({ to, subject, text });
    }
    return { sent: true };
  } catch (err) {
    logger.error('Email delivery failed', {
      subject,
      error: err instanceof Error ? err.message : String(err),
    });
    return { sent: false, reason: 'send_failed' };
  }
}

/**
 * Same as sendMail, but for the GET /auth/debug-smtp diagnostic route: it
 * never swallows the error, so a misconfigured provider shows its real error
 * (Resend auth failure, SMTP ECONNREFUSED/timeout, etc.) instead of the
 * generic "send_failed" that callers like resendEmailVerification() get
 * back, by design, since they fire the email with `void` and must not fail
 * the request just because mail delivery did.
 */
export async function sendTestMail(to) {
  if (!isMailConfigured()) {
    return {
      ok: false,
      reason: 'No mail provider is configured: set RESEND_API_KEY, or SMTP_HOST, plus SMTP_FROM.',
    };
  }
  try {
    if (env.HAS_RESEND) {
      const result = await sendViaResend({
        to,
        subject: 'CanaresAI mail test',
        text: 'If you got this, outgoing email (via Resend) is working.',
      });
      return { ok: true, provider: 'resend', id: result.id };
    }
    const info = await sendViaSmtp({
      to,
      subject: 'CanaresAI SMTP test',
      text: 'If you got this, outgoing email (via SMTP) is working.',
    });
    return { ok: true, provider: 'smtp', messageId: info.messageId, response: info.response };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
