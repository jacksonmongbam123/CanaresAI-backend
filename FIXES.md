# Fixes in this build

Based on commit `22863bd` of `jacksonmongbam123/CanaresAI-backend`.

How each item was established:

- **[R]** reproduced by running the original code, then confirmed fixed.
- **[C]** found by reading the code; the fix was verified by an automated test or a manual run.
- **[N]** found by reading the code; the fix was not exercised.

## Security

- **[C] Source-code routes removed.** `GET /api/v1/architecture/{files,file,bundle,download}` were
  public and built to return the backend source. In this repo layout they returned errors, but they
  should not exist. The API now has 78 endpoints.
- **[C] Production refuses to start without real secrets.** `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`
  and `CREDENTIALS_ENCRYPTION_KEY` must be at least 32 characters when `NODE_ENV=production`.
  Before, random values were generated on every start, which logged everyone out on restart and
  made the API and worker processes disagree.
- **[C] Localhost browser origins are only allowed outside production** (HTTP and Socket.IO). In
  production list the frontend URL in `CORS_ALLOWED_ORIGINS`.
- **[C] Paid plans cannot be self-activated in production.** There is no payment provider, so any
  user could switch to Enterprise for free. Now only an admin can activate a paid plan in production
  (`subscriptions.service.js`, one `if` block to remove once billing is integrated).
- **[R] An admin can no longer suspend or demote their own account** (lock-out).
- **[C] Recording downloads are restricted to Twilio hosts**, and text placed into TwiML is fully escaped.
- `.gitignore` and `.env.example` added. The repo is public: never commit `.env`.

## Bugs fixed

- **[R] Reminders failed with HTTP 500 whenever Redis was configured.** BullMQ rejects job ids
  containing `:`; reminder job ids contained an ISO timestamp.
- **[R] A rescheduled reminder fired twice**, once at the old time and once at the new time.
- **[C] Reminders more than 24.8 days away fired early** (JavaScript timer limit) when running without Redis.
- **[C] Monthly reminders drifted** (31 Jan -> 3 Mar). They now clamp to the month's last day.
- **[C] Recurring reminders replayed every missed occurrence** after downtime. They now skip to the next future date.
- **[C] An unknown timezone name stopped a reminder from firing.** Timezones are validated on input
  (IANA names) and formatting falls back to UTC.
- **[C] Real phone calls never got a transcript.** The TwiML did not tell Twilio where to report the
  recording, the recording was never downloaded, and a storage key was saved for a file that did
  not exist. Now the recording is downloaded, stored privately, transcribed and summarised.
  Tested with a stand-in for Twilio, not on a live call.
- **[C] Call settings were ignored on real calls.** `assistantEnabled`, `availabilityMode: disabled`,
  `fallbackNumber` and contact routing (`block`, `forward`) now apply.
- **[R] "Re-run summary" had no visible effect**: the API kept returning the first summary version.
- **[C] A second transcription callback created a duplicate transcript** (a unique-index error on MongoDB).
- **[C] Twilio status `canceled` left the call "in progress" forever.**
- **[R] Malformed JSON returned HTTP 500** instead of 400. Oversized bodies now return 413.
- **[R] An unusable date from the AI model crashed call handling** with HTTP 500.
- **[C] Word (.docx) uploads failed**: the Gemini API does not accept that file type as input. The
  text is now read locally. Empty documents fail with a clear message.
- **[C] `.md`, `.csv` and `.docx` uploads were rejected** when the client labelled them
  `application/octet-stream`. The type is now inferred from the extension (content is still checked).
- **[R] Deleting an account kept its email address reserved**, so the person could never sign up again.
- **[C] Google Calendar sync** read only the first page of events, never recovered from an expired
  sync token and never applied deletions. **[N]** On reconnect it could store an access token as the
  refresh token.
- **[N] The OCR "per month" allowance counted all jobs ever created.** It now counts the last 30 days.
- **[C] Emails were never sent.** Verification codes, password resets and notification emails now go
  out over SMTP when `SMTP_*` is configured. Without SMTP nothing is queued.
- **[N] Twilio webhooks were also throttled by the general 240/minute API limit.**
- **[N] `Dockerfile`, `docker-compose.yml` and the README pointed at a `backend/` folder that does
  not exist.** The Docker build was rewritten but not run.
- **[C] The AI-token quota was defined but never enforced.** `plans.js` declared
  `maxAiTokensPerMonth` for every plan, but `subscriptions.service.js`'s `assertQuota` had no
  branch that checked it — a user could exceed their plan's token allowance indefinitely. Added
  the missing check (`assertQuota('ai_tokens', ...)`), and wired it into the one new call path
  that generates agent turns (`aiGateway.generateWithTools`). Not retrofitted onto the other
  existing generation methods (`generateText`, `generateStructuredOutput`, `classifyIntent`), to
  avoid changing behavior for features this pass didn't touch.
- **[C] Usage summing was unbounded.** `getUsageSummary` loaded every `UsageLog` row a user had
  ever accumulated and summed them in memory on every quota check — a correctness risk (plan
  periods were never actually isolated) and a growing cost with no cap, made worse once an
  agent can multiply model calls within a single request. Scoped the query to the current
  billing period (`createdAt >= currentPeriodStart`, matching the pattern already used
  elsewhere for OCR's 30-day window) plus a hard `limit: 20000` safety cap.

## MongoDB mode (not run against a live database)

- **[R, offline] Every query using `$in` / `$gte` returned nothing**, because `sanitizeFilter`
  wrapped operators in `$eq`. Creating a document chat would always fail with 403 and questions
  would find no text. Verified through Mongoose's query casting without a server.
- **[C] Invalid ids and duplicate keys returned HTTP 500**; they now return 404 / 409.
- **[N] Records with empty required text** (call summary, transcript turn, chat answer, document
  page) are given fallbacks or a clear failure.
- The test suite checks every database write and query against the Mongoose schemas.

## Tests

`npm test` runs 130 automated tests (about 48 seconds, no external services). They start the
real server with local stand-ins for Gemini, Twilio recordings and SMTP. See `AGENT.md` for the
48 tests covering the agent execution engine, its tools, and (Task 5) its multi-agent
coordination layer.

## Known gaps, not changed

- No live two-way AI conversation on calls: the caller hears the greeting and leaves a message.
- No enforcement of the AI-token or call-minute limits. (A push-notification provider — Expo push,
  FCM-backed on Android — and quiet hours/per-category/sound/vibration preferences were added later;
  see below.)
- Account deletion frees the email and revokes sessions but keeps the user's documents and records.
- Notification quiet hours, the per-category (reminder/calendar/call) push toggles, and the in-app
  on/off preference are now applied in `notification.service.js`'s `dispatch()` — each narrows only
  the push channel, never in-app/email. Sound/vibration preferences are stored and applied to the
  foreground alert; Android fixes a channel's background sound/vibration at creation time, which no
  server-side preference can override.
- With `REDIS_URL` set but no `MONGODB_URI`, run only the API process: the file store is not shared
  with a separate worker process. More generally: `npm start` already runs the workers in-process
  (see `src/server.js`) — a separate `npm run worker` process is only needed to scale job processing
  onto its own machine, and if one is deployed it must be given the *same* `MONGODB_URI`, `REDIS_URL`
  and `CREDENTIALS_ENCRYPTION_KEY` as the API process (the last one especially: it decrypts what the
  API process encrypted, e.g. stored Google OAuth tokens — a mismatched key makes those undecryptable
  on whichever process didn't encrypt them).
- The first account registered on an empty database becomes admin. Register yours before going public.
