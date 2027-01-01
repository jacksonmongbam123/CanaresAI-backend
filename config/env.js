import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ quiet: true });

const runtimeFallbackSecrets = {
  jwtAccess: crypto.randomBytes(32).toString('hex'),
  jwtRefresh: crypto.randomBytes(32).toString('hex'),
  credentialsKey: crypto.randomBytes(32).toString('hex'),
};

const optionalString = z.string().trim().optional().default('');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  APP_URL: z.string().trim().optional().default('http://localhost:3000'),
  CORS_ALLOWED_ORIGINS: optionalString,
  MONGODB_URI: optionalString,
  REDIS_URL: optionalString,
  JWT_ACCESS_SECRET: optionalString,
  JWT_REFRESH_SECRET: optionalString,
  JWT_ACCESS_TTL: z.string().trim().default('15m'),
  JWT_REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  CREDENTIALS_ENCRYPTION_KEY: optionalString,
  GEMINI_API_KEY: optionalString,
  AI_DEFAULT_TEXT_MODEL: z.string().trim().default('gemini-4-hydrogen'),
  AI_EMBEDDING_MODEL: z.string().trim().default('gemini-embedding-2'),
  // Model used to transcribe call recordings; falls back to AI_DEFAULT_TEXT_MODEL when blank
  AI_TRANSCRIBE_MODEL: optionalString,
  // Which text/tool-calling provider the agent (and generateText/generateStructuredOutput)
  // run against. Switch by changing this one variable and restarting — no code change,
  // no redeploy needed. Embeddings, audio transcription and TTS stay on Gemini regardless
  // (Groq's free tier does not cover those in a directly swappable way).
  AI_PROVIDER: z.enum(['gemini', 'groq']).default('gemini'),
  GROQ_API_KEY: optionalString,
  GROQ_MODEL: z.string().trim().default('llama-3.3-70b-versatile'),
  // The Groq model used when a request carries an image (document/OCR extraction).
  // GROQ_MODEL above is text-only: sent an image it either errors or, worse, answers
  // as though no file had been attached. Groq renames its vision models from time to
  // time — see https://console.groq.com/docs/vision — hence a variable, not a constant.
  GROQ_VISION_MODEL: z.string().trim().default('qwen/qwen3.8-27b'),
  // OpenAI-compatible base URL; overridable so tests can point it at a local stand-in.
  GROQ_BASE_URL: z.string().trim().default('https://api.groq.com/openai/v1'),
  // Web search (web.search tool, 'web' specialist) — Tavily's free tier (1,000
  // credits/month, no card) is the one actually suited to an agent: it returns
  // clean, already-summarized results meant to be fed straight to a model, rather
  // than raw SERP HTML to parse. The tool is simply not registered without this key.
  TAVILY_API_KEY: optionalString,
  TAVILY_BASE_URL: z.string().trim().default('https://api.tavily.com'),
  STORAGE_PROVIDER: z.enum(['local', 's3']).default('local'),
  S3_BUCKET: optionalString,
  S3_REGION: z.string().trim().default('auto'),
  S3_ENDPOINT: optionalString,
  S3_ACCESS_KEY_ID: optionalString,
  S3_SECRET_ACCESS_KEY: optionalString,
  WHATSAPP_ACCESS_TOKEN: optionalString,
  WHATSAPP_PHONE_NUMBER_ID: optionalString,
  WHATSAPP_BUSINESS_ACCOUNT_ID: optionalString,
  // Chosen by us and echoed back to Meta during webhook verification.
  WHATSAPP_VERIFY_TOKEN: optionalString,
  // App Secret, used to verify the X-Hub-Signature-256 on every webhook.
  WHATSAPP_APP_SECRET: optionalString,
  WHATSAPP_GRAPH_VERSION: optionalString,
  // Lets tests point the adapter at a local stand-in instead of Meta's real API,
  // the same way RAZORPAY_API_BASE_URL does for Razorpay. Defaults to the real one.
  WHATSAPP_GRAPH_BASE_URL: z.string().trim().default('https://graph.facebook.com'),
  // Same idea for push notifications: tests point this at a local stand-in
  // instead of Expo's real endpoint. Defaults to the real one.
  EXPO_PUSH_API_URL: z.string().trim().default('https://exp.host/--/api/v2/push/send'),
  WHATSAPP_AUTO_REPLY: optionalString,
  // Which account owns the shared WhatsApp inbox; see whatsapp.service.js.
  WHATSAPP_OWNER_EMAIL: optionalString,
  // Outside the 24-hour customer-service window, Meta requires an approved
  // message template rather than a free-form message. Set this to the name
  // of a template approved for agent task notifications (plain text, no
  // variables) to let the agent bridge keep delivering outside the window;
  // left unset, the bridge logs and skips the WhatsApp delivery rather than
  // risk sending free-form text Meta would reject (see deliverRunOutcome in
  // whatsapp-bridge.service.js) — the run itself is still visible in-app.
  WHATSAPP_AGENT_TEMPLATE_NAME: optionalString,
  WHATSAPP_AGENT_TEMPLATE_LANG: z.string().trim().default('en_US'),
  // Twilio as a second WhatsApp provider alongside Meta's Cloud API above (kept,
  // unchanged) — see src/services/whatsapp/twilio-whatsapp.adapter.js. Reuses
  // TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN already configured for Calls/SMS; this
  // is just which of the account's numbers is WhatsApp-enabled, e.g. "+12172927435"
  // (digits or E.164 with '+', either is accepted).
  TWILIO_WHATSAPP_NUMBER: optionalString,
  // Where Twilio POSTs delivery status for a WhatsApp message sent via Twilio.
  // Derived from APP_URL when left blank (see env export below), same idea as
  // TWILIO_RELAY_WS_URL.
  TWILIO_WHATSAPP_STATUS_CALLBACK_URL: optionalString,
  // Twilio Content API ContentSid for a plain, variable-free template, sent
  // instead of free text when a reminder-to-a-contact (deliveryChannel
  // 'whatsapp', e.g. "remind Jackson to call me at 5am" — always delivered via
  // Twilio, not Meta, see reminder.worker.js) fires outside the 24-hour window.
  // Twilio addresses templates by ContentSid, not Meta's name+language pair.
  TWILIO_WHATSAPP_REMINDER_CONTENT_SID: optionalString,
  // Replace the built-in template ids for the other kinds of message.
  TWILIO_WHATSAPP_EVENT_CONTENT_SID: optionalString,
  TWILIO_WHATSAPP_TASK_CONTENT_SID: optionalString,
  TWILIO_WHATSAPP_INVITATION_CONTENT_SID: optionalString,
  TWILIO_WHATSAPP_FRIEND_CONTENT_SID: optionalString,
  TWILIO_WHATSAPP_NOTE_CONTENT_SID: optionalString,
  // Same idea, for the agent's own task/approval notifications back to its
  // linked owner number (whatsapp-bridge.service.js) — the Twilio-provider
  // equivalent of WHATSAPP_AGENT_TEMPLATE_NAME.
  TWILIO_WHATSAPP_AGENT_CONTENT_SID: optionalString,
  // Meta Embedded Signup — lets a customer business connect their own WABA
  // through our app instead of us hand-configuring one number per customer
  // (see whatsapp-embedded-signup.service.js). APP_ID is public (shipped to
  // the frontend to init the Facebook JS SDK); APP_SECRET above is reused to
  // exchange the signup `code` for a token. CONFIG_ID is the Embedded Signup
  // configuration created in Meta Business Settings > Accounts > WhatsApp
  // Accounts, which decides what the signup flow itself lets the customer do
  // (share an existing WABA vs create a new one, which fields are collected).
  WHATSAPP_APP_ID: optionalString,
  WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID: optionalString,
  TWILIO_ACCOUNT_SID: optionalString,
  // Record calls (the callee is told). Set to 'false' to switch off.
  CALL_RECORDING: z.string().trim().default('true'),
  TWILIO_AUTH_TOKEN: optionalString,
  TWILIO_WEBHOOK_SECRET: optionalString,
  // The Twilio number outbound calls/SMS are placed from, when a per-user
  // assignedPhoneNumber (CallSettings) is not set.
  TWILIO_PHONE_NUMBER: optionalString,
  // Verify v2 Service SID (console.twilio.com > Verify > Services). OTP send/check
  // is disabled with a clear 503 until this is set.
  TWILIO_VERIFY_SERVICE_SID: optionalString,
  // wss:// URL Conversation Relay should connect to for the voice-AI WebSocket
  // bridge. Falls back to deriving it from APP_URL when blank.
  TWILIO_RELAY_WS_URL: optionalString,
  // Twilio retired the free "alice" voice in 2023 and silently remaps it; en-IN lands on a
  // paid Polly voice. Naming the voice keeps that choice (and its cost) explicit.
  TELEPHONY_VOICE: z.string().trim().default('Polly.Aditi'),
  // Indian number for forwarded calls. Calls out and WhatsApp stay on Twilio.
  PLIVO_AUTH_ID: optionalString,
  PLIVO_AUTH_TOKEN: optionalString,
  // Stored with the + whichever way it was pasted: incoming calls are matched against it.
  PLIVO_PHONE_NUMBER: z
    .string()
    .optional()
    .transform((v) => {
      const digits = (v ?? '').replace(/[^0-9]/g, '');
      return digits ? `+${digits}` : undefined;
    }),
  PLIVO_VOICE: z.string().trim().default('Polly.Aditi'),
  TELEPHONY_LANGUAGE: z.string().trim().default('en-IN'),
  GOOGLE_OAUTH_CLIENT_ID: optionalString,
  GOOGLE_OAUTH_CLIENT_SECRET: optionalString,
  GOOGLE_OAUTH_REDIRECT_URI: optionalString,
  // Where the web build of the frontend is hosted — the browser-redirect
  // Calendar OAuth callback below lands here (not the backend) once it's
  // done, since the person is looking at this app, not this API.
  FRONTEND_WEB_URL: z.string().trim().default('https://canares-ai-assistant.onrender.com'),
  // "Sign in with Google" on the app's own login/register screens (separate
  // feature from the Calendar OAuth client above). These are the allowed
  // `aud` values for the ID tokens the frontend's implicit/id_token flow
  // hands back — a Web application OAuth client (for the Expo web build)
  // and/or an Android OAuth client (package com.canares.aiassistant, with
  // the app's signing SHA-1 registered). At least one must be set for the
  // feature to work; POST /auth/google 503s while both are blank.
  GOOGLE_SIGNIN_WEB_CLIENT_ID: optionalString,
  GOOGLE_SIGNIN_ANDROID_CLIENT_ID: optionalString,
  // Lets the native app connect Google Calendar via the device's own native
  // Google Sign-In (no browser, no "Google hasn't verified this app" detour
  // through the separate GOOGLE_OAUTH_* client above) instead of the
  // server-redirect flow: the app requests the calendar scope and offline
  // access from GoogleSignin, gets back a one-time serverAuthCode, and POSTs
  // it to POST /calendar/google/connect-native, which exchanges it here for
  // tokens — same Web OAuth client as GOOGLE_SIGNIN_WEB_CLIENT_ID above, so
  // this is that client's secret (from its details page in Google Cloud
  // Console), not a new client. /calendar/google/connect-native 503s while
  // this or GOOGLE_SIGNIN_WEB_CLIENT_ID is blank.
  GOOGLE_SIGNIN_WEB_CLIENT_SECRET: optionalString,
  // Outgoing email (verification codes, password resets, notification emails). Optional.
  SMTP_HOST: optionalString,
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: optionalString,
  SMTP_PASS: optionalString,
  SMTP_FROM: optionalString,
  // Query-param key gating the GET /auth/debug-smtp diagnostic route below.
  // Unset (the default) disables the route entirely.
  SMTP_DEBUG_KEY: optionalString,
  // Resend (https://resend.com) sends mail over its HTTPS API instead of a raw
  // SMTP socket, so it isn't affected by Render blocking outbound SMTP ports
  // on free web services. Preferred over SMTP_HOST above when both are set —
  // reuses SMTP_FROM as the "from" address either way.
  RESEND_API_KEY: optionalString,
  // Razorpay payments (subscriptions). Test keys start with rzp_test_, live keys with rzp_live_.
  RAZORPAY_KEY_ID: optionalString,
  RAZORPAY_KEY_SECRET: optionalString,
  RAZORPAY_WEBHOOK_SECRET: optionalString,
  RAZORPAY_API_BASE_URL: z.string().trim().default('https://api.razorpay.com/v1'),
  ADMIN_BOOTSTRAP_PASSCODE: optionalString,
  // Agent engine (src/services/agent). Disabled by default; each phase ships behind this flag.
  AGENT_ENABLED: optionalString,
  AGENT_MAX_STEPS: z.coerce.number().int().positive().default(8),
  AGENT_MAX_TOOL_CALLS: z.coerce.number().int().positive().default(12),
  AGENT_RUN_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  AGENT_APPROVAL_TTL_HOURS: z.coerce.number().int().positive().default(24),
  AGENT_MAX_CONCURRENT_RUNS: z.coerce.number().int().positive().default(2),
  // Task 5 (multi-agent coordination): caps how many tool calls any single specialist
  // can make within one run, independent of the global AGENT_MAX_TOOL_CALLS — so one
  // chatty specialist can't quietly consume the whole run's budget.
  AGENT_MAX_CALLS_PER_SPECIALIST: z.coerce.number().int().positive().default(6),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid environment configuration:', parsed.error.issues);
  throw new Error('Environment validation failed');
}

const raw = parsed.data;

// Random fallback secrets change on every restart and differ between the API and worker
// processes, so they are acceptable for local development only.
const missingSecrets = ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'CREDENTIALS_ENCRYPTION_KEY'].filter(
  (key) => raw[key].length < 32
);
if (missingSecrets.length > 0) {
  if (raw.NODE_ENV === 'production') {
    throw new Error(
      `Refusing to start in production: ${missingSecrets.join(', ')} must each be set to at least 32 characters`
    );
  }
  const unset = missingSecrets.filter((key) => raw[key].length === 0);
  if (unset.length > 0) {
    console.warn(
      `[env] ${unset.join(', ')} not set; using temporary values. Logins and stored Google tokens will not survive a restart.`
    );
  }
}

export const env = {
  ...raw,
  JWT_ACCESS_SECRET: raw.JWT_ACCESS_SECRET || runtimeFallbackSecrets.jwtAccess,
  JWT_REFRESH_SECRET: raw.JWT_REFRESH_SECRET || runtimeFallbackSecrets.jwtRefresh,
  CREDENTIALS_ENCRYPTION_KEY: raw.CREDENTIALS_ENCRYPTION_KEY || runtimeFallbackSecrets.credentialsKey,
  HAS_MONGODB: raw.MONGODB_URI.length > 0,
  HAS_REDIS: raw.REDIS_URL.length > 0,
  HAS_S3: Boolean(
    raw.STORAGE_PROVIDER === 's3' && raw.S3_BUCKET && raw.S3_ACCESS_KEY_ID && raw.S3_SECRET_ACCESS_KEY
  ),
  HAS_SMTP: Boolean(raw.SMTP_HOST && raw.SMTP_FROM),
  HAS_RESEND: Boolean(raw.RESEND_API_KEY && raw.SMTP_FROM),
  HAS_RAZORPAY: Boolean(raw.RAZORPAY_KEY_ID && raw.RAZORPAY_KEY_SECRET),
  HAS_WHATSAPP: Boolean(raw.WHATSAPP_ACCESS_TOKEN && raw.WHATSAPP_PHONE_NUMBER_ID),
  // The System User token (WHATSAPP_ACCESS_TOKEN) is reused across every
  // customer WABA connected via Embedded Signup — Meta grants it access to
  // each one as part of the signup flow, so no per-customer token is stored.
  HAS_WHATSAPP_EMBEDDED_SIGNUP: Boolean(
    raw.WHATSAPP_ACCESS_TOKEN &&
      raw.WHATSAPP_APP_ID &&
      raw.WHATSAPP_APP_SECRET &&
      raw.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID
  ),
  HAS_TWILIO: Boolean(raw.TWILIO_ACCOUNT_SID && raw.TWILIO_AUTH_TOKEN),
  HAS_TWILIO_VERIFY: Boolean(raw.TWILIO_ACCOUNT_SID && raw.TWILIO_AUTH_TOKEN && raw.TWILIO_VERIFY_SERVICE_SID),
  HAS_TWILIO_WHATSAPP: Boolean(raw.TWILIO_ACCOUNT_SID && raw.TWILIO_AUTH_TOKEN && raw.TWILIO_WHATSAPP_NUMBER),
  // wss:// derived from APP_URL (http->ws, https->wss) when not explicitly set.
  TWILIO_RELAY_WS_URL:
    raw.TWILIO_RELAY_WS_URL ||
    `${raw.APP_URL.replace(/^https/, 'wss').replace(/^http/, 'ws')}/ws/telephony/relay`,
  TWILIO_WHATSAPP_STATUS_CALLBACK_URL:
    raw.TWILIO_WHATSAPP_STATUS_CALLBACK_URL || `${raw.APP_URL}/api/v1/webhooks/whatsapp/twilio/status`,
  HAS_GROQ: Boolean(raw.GROQ_API_KEY),
  HAS_TAVILY: Boolean(raw.TAVILY_API_KEY),
  WHATSAPP_GRAPH_VERSION: raw.WHATSAPP_GRAPH_VERSION || 'v21.0',
  // Inbound messages are answered by the assistant unless this is 'false'.
  WHATSAPP_AUTO_REPLY: raw.WHATSAPP_AUTO_REPLY !== 'false',
  // Durable pause/resume and crash recovery need a real database and queue; off by
  // default even when the flag is set, unless both are configured (or this is a test run).
  AGENT_ENABLED:
    raw.AGENT_ENABLED === 'true' &&
    (raw.NODE_ENV === 'test' || (raw.MONGODB_URI.length > 0 && raw.REDIS_URL.length > 0)),
};
