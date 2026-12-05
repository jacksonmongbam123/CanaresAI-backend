# My Smart Assistant AI — MERN Backend (JavaScript)

Modular monolith backend built with **Node.js (ES Modules), Express, MongoDB (Mongoose), Redis, BullMQ, Socket.IO, Zod, and Google Gemini AI**.

## Product Capabilities
1. **AI Call Assistant** — Telephony webhooks, call recording storage keys, transcripts, AI summaries, and real-time call lifecycle updates.
2. **Smart Call Assist** — Structured caller intent classification routed through a deterministic allowlist and permission check.
3. **Document Intelligence** — Validated file uploads, private storage, background text extraction, AI summarization, and classification.
4. **Interactive Document Chat (RAG)** — Semantic chunking, `gemini-embedding-2` embeddings, strict `userId` + `documentId` retrieval filtering, citation tracking, and prompt-injection safeguards.
5. **AI Image-to-Text (OCR)** — Receipt/note image uploads, vision OCR extraction with confidence tracking, structured field normalization, and review/correction workflow.
6. **Unified AI Calendar** — Internal + Google Calendar OAuth 2.0 integration (encrypted refresh tokens at rest), UTC + IANA timezone support, recurrence, and overlap conflict detection.
7. **Natural Language AI Reminders** — NLP date/time/intent parsing, IANA timezone resolution, BullMQ delayed scheduling, recurrence occurrences, and multi-channel notifications.

## Setup
```bash
npm install
cp .env.example .env     # then fill in the values; never commit .env
```
Without `MONGODB_URI` the backend keeps data in a local file store, and without `REDIS_URL`
background jobs run inside the API process. Both are fine for local development.

## Running
```bash
npm run dev       # API server with auto-reload
npm start         # API server
npm run worker    # dedicated background worker process (needs both REDIS_URL and MONGODB_URI)
npm test          # automated tests (no external services needed)

# Full Docker Compose stack (API + Worker + MongoDB + Redis), from the project root
docker compose up --build
```

## Optional integrations
- **Razorpay (subscriptions):** set `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` (use `rzp_test_` keys while
  testing). Flow: `POST /api/v1/subscriptions/checkout {planId}` returns `{keyId, orderId, amount, currency}` for
  Razorpay Checkout; after payment send the three `razorpay_*` fields to `POST /subscriptions/verify-payment`.
  For a server-side safety net, add a Razorpay webhook to `<APP_URL>/api/v1/webhooks/razorpay`
  (events `payment.captured`, `order.paid`, `payment.failed`) and set `RAZORPAY_WEBHOOK_SECRET`.
  Plan prices in INR live in `src/constants/plans.js` (`monthlyPriceInr`).
- **Email (SMTP):** set `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` and `SMTP_FROM` to send
  verification codes, password-reset emails and notification emails. Left blank, no email is sent
  and, outside production, the codes are returned in the API response instead.
- **Twilio:** point the phone number's voice webhook at `POST /api/v1/webhooks/telephony/incoming`
  and its status callback at `POST /api/v1/webhooks/telephony/status`. Recordings are downloaded,
  stored privately, transcribed and summarised automatically.
- **Google Calendar:** `GOOGLE_OAUTH_REDIRECT_URI` must be
  `<APP_URL>/api/v1/calendar/google/callback` and must also be registered in Google Cloud Console.

See `FIXES.md` for the list of fixes in this build and the known gaps.
