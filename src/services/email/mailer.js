import nodemailer from 'nodemailer';
import { env } from '../../../config/env.js';
import { logger } from '../../utils/logger.js';

let transporter = null;

export function isMailConfigured() {
  return env.HAS_SMTP;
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

/**
 * Sends one plain-text email. Returns { sent: false } instead of throwing when SMTP is
 * not configured or the server rejects the message, so callers never fail on email.
 */
export async function sendMail({ to, subject, text }) {
  if (!isMailConfigured()) {
    logger.info('Email not sent: SMTP is not configured', { subject });
    return { sent: false, reason: 'not_configured' };
  }
  try {
    await getTransporter().sendMail({ from: env.SMTP_FROM, to, subject, text });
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
 * never swallows the error, so a misconfigured host/port/credential shows
 * its real SMTP error (auth failure, ECONNREFUSED, etc.) instead of the
 * generic "send_failed" that callers like resendEmailVerification() get
 * back, by design, since they fire the email with `void` and must not fail
 * the request just because mail delivery did.
 */
export async function sendTestMail(to) {
  if (!isMailConfigured()) {
    return {
      ok: false,
      reason: 'SMTP is not configured: both SMTP_HOST and SMTP_FROM must be set.',
    };
  }
  try {
    const info = await getTransporter().sendMail({
      from: env.SMTP_FROM,
      to,
      subject: 'CanaresAI SMTP test',
      text: 'If you got this, outgoing email is working.',
    });
    return { ok: true, messageId: info.messageId, response: info.response };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}
