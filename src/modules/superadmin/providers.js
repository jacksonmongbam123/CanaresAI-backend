/** Read-only and number-setup calls to the providers the platform pays for. */
import { env } from '../../../config/env.js';
import { AppError, ERROR_CODES } from '../../constants/errors.js';

const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

async function call(url, { auth, method = 'GET', form, json } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: auth,
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(json ? { 'Content-Type': 'application/json' } : {}),
    },
    body: form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    throw new AppError(
      502,
      ERROR_CODES.MESSAGING_PROVIDER_ERROR,
      payload?.message || payload?.error || `The provider answered HTTP ${res.status}`
    );
  }
  return payload ?? {};
}

export const hasTwilio = () => Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN);
export const hasPlivo = () => Boolean(env.PLIVO_AUTH_ID && env.PLIVO_AUTH_TOKEN);

const twilio = (path, options) =>
  call(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}${path}`, {
    ...options,
    auth: basic(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN),
  });
const plivo = (path, options) =>
  call(`https://api.plivo.com/v1/Account/${env.PLIVO_AUTH_ID}${path}`, {
    ...options,
    auth: basic(env.PLIVO_AUTH_ID, env.PLIVO_AUTH_TOKEN),
  });

const e164 = (n) => `+${String(n).replace(/\D/g, '')}`;

export async function listTwilioNumbers() {
  const res = await twilio('/IncomingPhoneNumbers.json?PageSize=200');
  return (res.incoming_phone_numbers ?? []).map((n) => ({
    number: n.phone_number,
    providerSid: n.sid,
    label: n.friendly_name ?? '',
    capabilities: ['voice', 'sms'].filter((c) => n.capabilities?.[c]),
  }));
}

export async function listPlivoNumbers() {
  const res = await plivo('/Number/?limit=20');
  return (res.objects ?? []).map((n) => ({
    number: e164(n.number),
    providerSid: null,
    label: n.alias ?? '',
    capabilities: [n.voice_enabled && 'voice', n.sms_enabled && 'sms'].filter(Boolean),
  }));
}

/** Points a number's calls and texts at this server. */
export async function connectNumber(row) {
  const base = env.APP_URL.replace(/\/$/, '');
  if (row.provider === 'twilio') {
    if (!row.providerSid) return false;
    const form = {};
    if (row.uses.includes('voice')) {
      Object.assign(form, {
        VoiceUrl: `${base}/api/v1/webhooks/telephony/incoming`,
        VoiceMethod: 'POST',
        StatusCallback: `${base}/api/v1/webhooks/telephony/status`,
        StatusCallbackMethod: 'POST',
      });
    }
    if (row.uses.includes('sms')) Object.assign(form, { SmsUrl: `${base}/api/v1/webhooks/sms/inbound`, SmsMethod: 'POST' });
    if (!Object.keys(form).length) return false;
    await twilio(`/IncomingPhoneNumbers/${row.providerSid}.json`, { method: 'POST', form });
    return true;
  }
  // Plivo: give the number the same application as the number already working.
  const working = String(env.PLIVO_PHONE_NUMBER || '').replace(/\D/g, '');
  const number = row.number.replace(/\D/g, '');
  if (!working || working === number) return false;
  const current = await plivo(`/Number/${working}/`);
  const appId = String(current.application || '').match(/Application\/(\d+)/)?.[1];
  if (!appId) return false;
  await plivo(`/Number/${number}/`, { method: 'POST', json: { app_id: appId } });
  return true;
}

export async function twilioBilling(lastMonth) {
  const [balance, usage] = await Promise.all([
    twilio('/Balance.json'),
    twilio(`/Usage/Records/${lastMonth ? 'LastMonth' : 'ThisMonth'}.json?PageSize=1000`),
  ]);
  const records = usage.usage_records ?? [];
  const total = records.find((r) => r.category === 'totalprice');
  return {
    balance: Number(balance.balance),
    currency: balance.currency,
    total: total ? Math.abs(Number(total.price)) : 0,
    items: records
      .filter((r) => r.category !== 'totalprice' && Math.abs(Number(r.price)) > 0)
      .map((r) => ({ name: r.description || r.category, amount: Math.abs(Number(r.price)), usage: `${r.usage} ${r.usage_unit ?? ''}`.trim() }))
      .sort((a, b) => b.amount - a.amount),
  };
}

/** Plivo has no monthly total, so the month's call and message records are added up. */
async function plivoRecords(kind, from, to) {
  const field = kind === 'Call' ? 'end_time' : 'message_time';
  let total = 0;
  let count = 0;
  for (let offset = 0; offset < 600; offset += 20) {
    const res = await plivo(
      `/${kind}/?limit=20&offset=${offset}&${field}__gte=${encodeURIComponent(from)}&${field}__lt=${encodeURIComponent(to)}`
    );
    const rows = res.objects ?? [];
    count += rows.length;
    total += rows.reduce((sum, r) => sum + Number(r.total_amount || 0), 0);
    if (rows.length < 20) return { total, count, partial: false };
  }
  return { total, count, partial: true };
}

export async function plivoBilling(start, end) {
  const stamp = (d) => d.toISOString().slice(0, 19).replace('T', ' ');
  const [account, calls, messages] = await Promise.all([
    plivo('/'),
    plivoRecords('Call', stamp(start), stamp(end)),
    plivoRecords('Message', stamp(start), stamp(end)),
  ]);
  return {
    balance: Number(account.cash_credits),
    currency: 'USD',
    total: calls.total + messages.total,
    partial: calls.partial || messages.partial,
    items: [
      { name: 'Calls', amount: calls.total, usage: `${calls.count} calls` },
      { name: 'Messages', amount: messages.total, usage: `${messages.count} messages` },
    ],
  };
}

/** Upstash's account API, when its email and key are set. */
export async function upstashBilling() {
  const { UPSTASH_EMAIL: email, UPSTASH_API_KEY: key } = process.env;
  if (!email || !key) return null;
  const auth = basic(email, key);
  const databases = await call('https://api.upstash.com/v2/redis/databases', { auth });
  const items = [];
  for (const db of databases.slice(0, 10)) {
    const stats = await call(`https://api.upstash.com/v2/redis/stats/${db.database_id}`, { auth });
    items.push({
      name: db.database_name,
      amount: Number(stats.total_monthly_billing || 0),
      usage: `${stats.total_monthly_requests ?? 0} commands`,
    });
  }
  return { currency: 'USD', total: items.reduce((s, i) => s + i.amount, 0), items };
}
