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
