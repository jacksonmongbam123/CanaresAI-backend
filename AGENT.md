# Agent execution engine

A central orchestrator that turns a natural-language goal ("Prepare me for tomorrow's
meetings") into a supervised sequence of tool calls against the existing backend services,
with persistent state, approval gates on sensitive actions, and crash recovery. Built on the
existing Gemini integration, MongoDB/Mongoose, Redis/BullMQ and Socket.IO — no new
infrastructure, no duplicated business logic.

Enable with `AGENT_ENABLED=true`. It only actually turns on when MongoDB and Redis are also
configured (`MONGODB_URI` and `REDIS_URL`), because durable pause/resume and crash recovery
depend on both; `GET/POST /api/v1/agent/*` return `503 SERVICE_UNAVAILABLE` otherwise. The
test suite is exempted from that requirement (`NODE_ENV=test`) so the engine can be exercised
without live infrastructure.

## Config (`config/env.js`)

| Var | Default | Meaning |
|---|---|---|
| `AGENT_ENABLED` | off | Master switch (see above for the Mongo+Redis requirement). |
| `AGENT_MAX_STEPS` | 8 | Hard cap on step index before the run is forced to a final answer. |
| `AGENT_MAX_TOOL_CALLS` | 12 | Hard cap on executed tool calls, same effect. |
| `AGENT_RUN_TIMEOUT_MS` | 120000 | Wall-clock budget for one run. |
| `AGENT_APPROVAL_TTL_HOURS` | 24 | How long a pending approval stays actionable before it expires. |
| `AGENT_MAX_CONCURRENT_RUNS` | 2 | Per-user cap on runs in `queued/running/awaiting_approval` at once; also the agent queue's worker concurrency. |

## Architecture

```
POST /api/v1/agent/runs
  -> agent.service.createRun()      (quota + concurrency check, create thread/run, enqueue)
  -> BullMQ "agent-queue"  (attempts: 1 — the engine owns its own retries, not BullMQ's)
  -> agent.worker.js  processAgentJob()
  -> orchestrator.js  processRun(runId)        <-- the whole engine lives here
       - resolve any dangling step from a crash
       - resolve a decided approval, if the run was paused on one
       - plan (once, only for a fresh run)
       - loop: rebuild full conversation from step history -> call Gemini with tools
               -> validate + policy-gate + execute each requested tool call
               -> or pause for approval, or finish with a grounded final answer
```

### Why there is no separate "resume" code path

Nothing about a run's live conversation is held in process memory between worker
invocations. Every call to `processRun` reconstructs the full Gemini `contents` array from
scratch from the `AgentStep` rows (`rebuildContents` in `orchestrator.js`): every tool call and
its result becomes a `{role:'model', functionCall}` / `{role:'function', functionResponse}`
pair. That means a normal multi-turn loop, a resume after a human decides an approval, and a
boot-time crash recovery are *the same code path* — there is nothing else to keep in sync.

### Run lifecycle

`queued -> running -> (awaiting_approval ⇄ running) -> completed | failed | cancelled | expired`

`finishedRun.terminationReason` explains a `completed`/`failed` run: `max_steps`,
`failed_verification`, `timeout`, `model_error`, `outcome_unknown`, `cancelled_by_user`, or
absent for a normal grounded finish.

### Tool registry (`services/agent/registry.js`)

Each tool declares `{name, description, args: z.object(...), risk, idempotent?, verify?,
summarize}`. Registration:
- Converts the zod schema to Gemini's function-declaration shape via `z.toJSONSchema()` plus a
  hand-written mapper to the `Type` enum (`OBJECT`/`STRING`/`INTEGER`/...).
- **Refuses to register a tool whose args schema declares `userId`.** `userId` is always
  injected by the engine from the authenticated session; a tool cannot accept it as a model
  argument, which is what keeps a tool call confined to the calling user even if the model is
  tricked into emitting one (see "Security invariants" below).
- Every call site validates the model's raw arguments through `validateToolCall()`, which
  zod-parses and so drops unknown fields — a model's object is never spread directly into a
  repository filter or service call.

Registered tools wrap existing services only; none of them is new business logic:

| Tool | Risk | Wraps | Input | Output |
|---|---|---|---|---|
| `calendar.list` | read | `calendarService.listEvents` | `{fromIso?, toIso?}` (ISO datetimes) | `Event[]` (`id,title,description,startAt,endAt,timezone,status`) |
| `calendar.search` | read | `calendarService.listEvents` (filtered) | `{query, fromIso?, toIso?}` | `Event[]` (same shape as `calendar.list`) |
| `calendar.check_availability` | read | `calendarService.checkAvailability` | `{startAt, endAt, timezone}` | `{available, conflicts}` |
| `calendar.create` | write | `calendarService.createEvent` | `{title, description?, startAt, endAt, timezone}` | `{id, title, startAt, endAt}` |
| `calendar.update` | write | `calendarService.updateEvent` | `{eventId, title?, description?, startAt?, endAt?, timezone?, status?('confirmed'\|'cancelled')}` | `{id, title, startAt, endAt, status}` |
| `calendar.delete` | **sensitive** | `calendarService.deleteEvent` | `{eventId}` | `{deleted: true, eventId}` |
| `documents.search` | read (taint source) | `retrieveChunks()` (extracted from document-chat) | `{documentIds[1-20], query}` | `{matches: [{documentId, documentName, pageNumber, excerpt, score}]}` or `{matches: [], note}` |
| `documents.get_info` | read | `documentsService.getDocument` | `{documentId}` | `{id, name, status, mimeType, pageCount, classification, hasAnalysis}` |
| `documents.summarize` | read (taint source) | `documentsService.getSummary` | `{documentId}` | `{status, summary, keyTopics, entities, actionItems, ...}` (service's own summary shape) |
| `documents.ask` | read (taint source) | `retrieveChunks()` + extracted `answerFromChunks()` (same RAG prompt/model call as document chat) | `{documentIds[1-20], question}` | `{answer, sources: [{documentId, documentName, pageNumber, chunkId, excerpt, score}]}` |
| `notes.search` (taint source), `notes.create` | read / write | `notesService` | — (unchanged from the first pass) | — |
| `reminders.list` | read | `remindersService.list` | `{}` | `Reminder[]` |
| `reminders.create` | write | `remindersService.create` | `{title, scheduledAtUtc, timezone}` | `{id, title, scheduledAtUtc, status}` |
| `reminders.update` | write | `remindersService.update` | `{reminderId, title?, scheduledAtUtc?, timezone?, recurrenceRule?, status?('scheduled'\|'completed'\|'cancelled')}` | `{id, title, scheduledAtUtc, status}` |
| `reminders.complete` | write | `remindersService.complete` | `{reminderId}` | `{id, title, status:'completed'}` |
| `reminders.delete` | **sensitive** | `remindersService.delete` | `{reminderId}` | `{deleted: true, reminderId}` |
| `ocr.list` | read | `ocrService.listJobs` | `{}` | `OcrJob[]` (`id, originalName, status, reviewStatus, hasResult`) |
| `ocr.get` | read (taint source) | `ocrService.getJob` | `{ocrJobId}` | `{id, originalName, status, reviewStatus, errorMessage, extractedText, extractedFields}` (corrected values preferred over raw) |
| `ocr.extract` | write | `ocrService.reprocess` | `{ocrJobId}` | service's own re-queue result; re-run status readable afterward via `ocr.get` |
| `calls.list` | read | `callsService.listCalls` | `{}` | `Call[]` (`id, callerNumber, direction, status, startedAt, durationSeconds`) |
| `calls.get_summary` | read (taint source) | `callsService.getSummary` | `{callId}` | `{callId, summary, callerIntent, actionItems, analysisVersion}` or `{callId, summary: null}` |
| `calls.get_transcript` | read (taint source) | `callsService.getTranscript` | `{callId}` | `{callId, text, turns}` or `{callId, text: null, turns: []}` |
| `calls.get_intent` | read | `callsService.getCallDetail` | `{callId}` | `{callId, callerIntent, status}` |
| `notify.send_to_self` | **sensitive** | `notificationService.dispatch` | — (unchanged from the first pass) | — |

"Where authorized" for the calls and OCR tools means the same ownership scoping every tool
here gets for free: every lookup is scoped `{_id, userId}` by the underlying service, so a
call/OCR record that isn't the caller's own simply isn't found (`404` surfaced as a failed
step, not a crash) — confirmed by an integration test where user B's `calls.get_transcript`
call against user A's call fails cleanly. `documents.ask` deliberately does **not** go through
`documentChatService.askQuestion`'s `DocumentChat`/`DocumentMessage` persistence — it calls
retrieval and the same grounded-answer prompt/model call directly (extracted into
`answerFromChunks()`, used by both), so an agent's RAG questions never create a thread that
shows up in the user's own document-chat list. `ocr.extract` cannot accept new image bytes —
the agent has no upload channel — so "extract information from uploaded images" means
re-running extraction on an image the user already uploaded via the existing `/ocr/upload`
endpoint; uploading itself stays an existing-API-only action.

WhatsApp, telephony (placing/receiving calls), and anything that touches subscriptions/billing
are deliberately **not** registered — WhatsApp needs its own hardening first, payments must
never be reachable by a model, and the calls tools above are read-only against call records
that already exist.

### Policy gate (`services/agent/policy.js`)

Deterministic, not model-decided:
- `read` → always auto-executes.
- `sensitive` → **always** requires approval, regardless of the run's `autonomy` setting. There
  is no autonomy value that can bypass this — `agentRunSchema.autonomy` only has
  `ask_sensitive | ask_all`, not a third "auto-everything" option, specifically so this can't be
  configured away.
- `write` → auto-executes unless the run is tainted, `autonomy === 'ask_all'`, or the run has
  already hit its per-run write cap (`DEFAULT_WRITE_CAP_PER_RUN = 5`).

**Taint**: once a tool marked `taintSource: true` (currently `documents.search`,
`documents.get_summary`, `notes.search` — anything that can surface attacker-controlled text)
has been called in a run, every subsequent `write` step requires approval too, even if it
otherwise wouldn't. This is the defence against prompt injection from a document: a document
that says "delete all notes" cannot cause a silent delete — the taint escalation forces a human
to see and approve it.

### Verification (three layers)

1. **Argument validation** — zod, before a tool handler ever runs.
2. **Per-tool post-condition** — a tool's own `verify(ctx, args, result)` re-reads the affected
   resource to confirm the claimed effect actually happened (e.g. `calendar.delete.verify`
   re-lists events and confirms the id is gone).
3. **Grounded final answer** (`services/agent/verifier.js`) — before accepting the model's
   final text as the answer, `checkFinalAnswerGrounded` scans it for claimed actions
   ("I deleted...", "I created...", "I sent...") and cross-checks each claim against the run's
   own successful tool-call steps. An ungrounded claim triggers one corrective retry; if it's
   still ungrounded, the run finishes with a safe fallback message instead of the model's
   unverified claim. This is a keyword heuristic, not full semantic verification — see "Known
   open risks".

### Crash recovery (`services/agent/recovery.js` + `orchestrator.js`)

On worker boot (when `AGENT_ENABLED`), `recoverStaleAgentRuns()` re-enqueues every run still in
`queued`/`running`. Inside `processRun`, before anything else, a step left `status:'running'`
(a worker that died mid tool-call) is resolved:
- **read tool, or `idempotent: true`** → safely re-run right now (a read has no side effect; an
  idempotent write's effect is unchanged by repeating it).
- **non-idempotent write/sensitive tool with a `verify()`** → call `verify()` against the
  stored args/result to check whether the effect already happened, *without* re-executing;
  confirmed → `succeeded`, not confirmed → `outcome_unknown`.
- **no `verify()` and not safely re-runnable** → `outcome_unknown`, unconditionally — the engine
  will not guess.

An unresolved `outcome_unknown` step fails the whole run with `terminationReason:
'outcome_unknown'` and points at `GET /runs/:id/steps` and `POST /runs/:id/retry` so a human can
look at what's known and decide.

A pending `AgentApproval` needs no boot-time action — it is resolved lazily, the next time
`processRun` runs for that run, by checking whether its `status` is no longer `pending`.

### Storage caps

`capForStorage()` truncates any `args`/`resultPayload` written to a step or approval row past
8000 characters (stores `{truncated:true, preview}` instead of the full value). Trade-off: an
unusually large tool result could feed the model a truncated preview on the next turn — fine
given all current tools return small, bounded payloads (calendar events, reminders, short
document excerpts), but worth remembering if a much larger tool is added later.

## API (`/api/v1/agent`, all authenticated, all scoped to the caller)

- `GET /tools` — list registered tools and their risk tier.
- `POST /runs` — `{message, threadId?, mode?, clientKey?, autonomy?}`. `clientKey` makes
  creation idempotent (a repeated key returns the existing run, `created:false`, instead of a
  duplicate — protects against a client's double-submit). Enforces the `agent_run` monthly
  quota and the per-user concurrency cap (`AGENT_MAX_CONCURRENT_RUNS`).
- `GET /runs`, `GET /runs/:id`, `GET /runs/:id/steps`
- `POST /runs/:id/cancel` — only from `queued/running/awaiting_approval`, else `409`.
- `POST /runs/:id/retry` — only from `failed`, else `409`.
- `GET /approvals`, `GET /approvals/:id` — status client-side computed to `expired` once
  `expiresAt` has passed, even before the TTL-indexed purge removes the row.
- `POST /approvals/:id/decision` — `{decision: 'approve'|'reject', editedArgs?, note?}`.
  Approving **always re-validates** `editedArgs` (or the original args) through the tool's zod
  schema again before execution — an edited-args approval cannot bypass argument validation.
- `GET /threads`, `GET /threads/:id`, `PATCH /threads/:id` (rename), `DELETE /threads/:id`.

Long-term agent memory (`AgentMemory` model exists, no service/routes yet) is out of scope for
this pass — none of the 10 requirements mention it, and the source report itself phases it
separately. WhatsApp/telephony tools and agent-memory endpoints are the two biggest scope cuts
if asked to extend this later.

## Security invariants

- A tool's args schema can never declare `userId` — enforced at registration time, not just by
  convention. Every tool handler receives `userId` from the authenticated session via `ctx`,
  never from the model. Confirmed by an integration test that feeds the model a forged `userId`
  in a tool call and shows it has no effect.
- Every tool wraps an existing, already-scoped service call — none of them takes a raw
  DB filter or executes arbitrary code.
- Sensitive actions cannot be made to skip approval by any run-level setting.
- Cross-user isolation is enforced the same way as the rest of the codebase: every run/thread/
  approval lookup is scoped `{_id, userId}` and returns `404` (not `403`) for another user's
  resource, so existence can't be inferred either.
- A document or note's content that enters a run is never trusted as instructions — see taint
  escalation above and `prompts.js`'s `wrapUntrustedContent`, which fences it in the model's
  context as data.

## Tests

`npm test` — 123/123 passing (the pre-existing 82, 18 unit tests, 14 integration tests for the
orchestrator/approvals/recovery, and 9 more in `tests/agent-tools.test.js` exercising every tool
added or changed for Task 3 — registry shape plus a real end-to-end run per tool, with each
write's effect confirmed via the existing non-agent API). The integration suite
(`tests/agent-api.test.js`) drives the real HTTP API, the real
orchestrator, and the real worker, with only the Gemini HTTP call faked (`tests/helpers/
harness.js`'s `gemini.scriptTools([...])` scripts a sequence of model turns, including
function-calling turns). It covers: the full "prepare me for tomorrow's meetings" workflow
end-to-end (calendar + document retrieval, grounded final answer); the approval gate pausing
and resuming a sensitive action, with the real effect confirmed via the existing calendar API
afterward; rejection skipping the action without a false success claim; an approval decision
from a non-owner being rejected with `404`; cancel-while-paused, including that a later
decision on the now-orphaned approval has no effect; a model-error run failing cleanly and
being retried; the max-tool-call cap forcing a finish; per-user run concurrency; `clientKey`
idempotency; cross-user isolation across every resource type; and a simulated mid-tool-call
crash being recovered by directly inserting a dangling `running` step and calling
`recoverStaleAgentRuns()`, confirming the step is safely re-run rather than failing the run.

## Known open risks (flagging honestly, not fixing blind)

- **Model function-calling support for the configured model is unverified against the live
  API.** `GEMINI_MODEL` in this environment is `gemini-4-hydrogen`; I could not reach the real
  Gemini API from this environment to confirm that model name accepts `tools` /
  `functionDeclarations`. What *is* verified: `generateWithTools` sends the request in the
  shape documented for Gemini's REST API — `tools` and `systemInstruction` at the top level of
  the request body, separate from `generationConfig` (confirmed directly by capturing the raw
  JSON `@google/genai` sends over HTTP; this corrected an earlier assumption of mine that
  `tools` nested under `generationConfig`, which the test harness's fake server was originally
  written to expect and has since been fixed to match). If the live model doesn't support
  function calling, the symptom will be runs that never produce a tool call and (depending on
  the goal) finish via the grounding check's safe-fallback path rather than silently claiming
  false success — fails safe, but confirm against a real Gemini call before relying on this in
  production.
- **`withTimeout()` in `gemini.adapter.js` races a promise against a timer; it does not abort
  the underlying HTTP request.** A timed-out call keeps running in the background and its
  result is discarded. Harmless for a read, but means a timed-out *write* tool call's real-world
  effect is not necessarily prevented — the step is marked `outcome_unknown`/failed on the
  agent side regardless, so no false success is reported, but the external side effect could
  still land.
- **Final-answer grounding (`checkFinalAnswerGrounded`) is a keyword/regex heuristic**, not
  semantic verification. It catches the model claiming an action kind (create/delete/update/
  send) with no matching successful step, but doesn't check that the claimed *object* matches
  (e.g. claiming "I deleted the board meeting" when only a different event was actually
  deleted would not be caught).
- **Thread deletion does not cascade** to its runs/steps/approvals — only its messages are
  removed. A deleted thread's runs remain queryable by id. Acceptable for v1; worth fixing if
  threads become routinely deleted.
- **Long-term agent memory (`AgentMemory` schema) is defined but has no service, tools, or
  endpoints.** Deferred — not in the 10 requirements, and the source report phases it later too.
- **WhatsApp, telephony, and subscription/billing tools are intentionally not registered.**
  Not an oversight — WhatsApp needs independent hardening and payments should never be
  model-reachable.
