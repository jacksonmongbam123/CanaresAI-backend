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
| `AGENT_MAX_CALLS_PER_SPECIALIST` | 6 | Task 5: per-run cap on tool calls attributed to any one specialist, independent of `AGENT_MAX_TOOL_CALLS`. |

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

Registered tools wrap existing services only; none of them is new business logic. Every
tool also now declares a `specialist` (Task 5, see below) — shown as its own column.

| Tool | Specialist | Risk | Wraps | Input | Output |
|---|---|---|---|---|---|
| `calendar.list` | calendar | read | `calendarService.listEvents` | `{fromIso?, toIso?}` (ISO datetimes) | `Event[]` (`id,title,description,startAt,endAt,timezone,status`) |
| `calendar.search` | calendar | read | `calendarService.listEvents` (filtered) | `{query, fromIso?, toIso?}` | `Event[]` (same shape as `calendar.list`) |
| `calendar.check_availability` | calendar | read | `calendarService.checkAvailability` | `{startAt, endAt, timezone}` | `{available, conflicts}` |
| `calendar.create` | calendar | write | `calendarService.createEvent` | `{title, description?, startAt, endAt, timezone}` | `{id, title, startAt, endAt}` |
| `calendar.update` | calendar | write | `calendarService.updateEvent` | `{eventId, title?, description?, startAt?, endAt?, timezone?, status?('confirmed'\|'cancelled')}` | `{id, title, startAt, endAt, status}` |
| `calendar.delete` | calendar | **sensitive** | `calendarService.deleteEvent` | `{eventId}` | `{deleted: true, eventId}` |
| `documents.search` | documents | read (taint source) | `retrieveChunks()` (extracted from document-chat) | `{documentIds[1-20], query}` | `{matches: [{documentId, documentName, pageNumber, excerpt, score}]}` or `{matches: [], note}` |
| `documents.get_info` | documents | read | `documentsService.getDocument` | `{documentId}` | `{id, name, status, mimeType, pageCount, classification, hasAnalysis}` |
| `documents.summarize` | documents | read (taint source) | `documentsService.getSummary` | `{documentId}` | `{status, summary, keyTopics, entities, actionItems, ...}` (service's own summary shape) |
| `documents.ask` | documents | read (taint source) | `retrieveChunks()` + extracted `answerFromChunks()` (same RAG prompt/model call as document chat) | `{documentIds[1-20], question}` | `{answer, sources: [{documentId, documentName, pageNumber, chunkId, excerpt, score}]}` |
| `notes.search` (taint source), `notes.create` | documents | read / write | `notesService` | — (unchanged from the first pass) | — |
| `reminders.list` | reminders | read | `remindersService.list` | `{}` | `Reminder[]` |
| `reminders.create` | reminders | write | `remindersService.create` | `{title, scheduledAtUtc, timezone}` | `{id, title, scheduledAtUtc, status}` |
| `reminders.update` | reminders | write | `remindersService.update` | `{reminderId, title?, scheduledAtUtc?, timezone?, recurrenceRule?, status?('scheduled'\|'completed'\|'cancelled')}` | `{id, title, scheduledAtUtc, status}` |

`reminders.create` (and `reminders.update` when it reschedules) also dispatch a one-time
`reminder_created` notification (best-effort, same as the Google Calendar mirror above — a
dispatch failure never blocks the reminder itself). Its `metadata` carries `{reminderId, title,
scheduledAtUtc, timezone, recurrenceRule}`; the frontend's push listener reads this to also open
the device's own Clock app and set a real native alarm, whether the reminder was created from the
app's UI or by this agent. This is a distinct notification type from `reminder` (which still means
only "this reminder is now due"), so it can never be miscounted as one by a title/body match.
Note: `reminders.create`'s own schema above has no `recurrenceRule` — an agent-created reminder
cannot start out recurring; use `reminders.update` right after to add one if needed.
| `reminders.complete` | reminders | write | `remindersService.complete` | `{reminderId}` | `{id, title, status:'completed'}` |
| `reminders.delete` | reminders | **sensitive** | `remindersService.delete` | `{reminderId}` | `{deleted: true, reminderId}` |
| `ocr.list` | documents | read | `ocrService.listJobs` | `{}` | `OcrJob[]` (`id, originalName, status, reviewStatus, hasResult`) |
| `ocr.get` | documents | read (taint source) | `ocrService.getJob` | `{ocrJobId}` | `{id, originalName, status, reviewStatus, errorMessage, extractedText, extractedFields}` (corrected values preferred over raw) |
| `ocr.extract` | documents | write | `ocrService.reprocess` | `{ocrJobId}` | service's own re-queue result; re-run status readable afterward via `ocr.get` |
| `calls.list` | communication | read | `callsService.listCalls` | `{}` | `Call[]` (`id, callerNumber, direction, status, startedAt, durationSeconds`) |
| `calls.get_summary` | communication | read (taint source) | `callsService.getSummary` | `{callId}` | `{callId, summary, callerIntent, actionItems, analysisVersion}` or `{callId, summary: null}` |
| `calls.get_transcript` | communication | read (taint source) | `callsService.getTranscript` | `{callId}` | `{callId, text, turns}` or `{callId, text: null, turns: []}` |
| `calls.get_intent` | communication | read | `callsService.getCallDetail` | `{callId}` | `{callId, callerIntent, status}` |
| `notify.send_to_self` | communication | **sensitive** | `notificationService.dispatch` | — (unchanged from the first pass) | — |
| `delegate.calendar` | calendar | read (not a taint source — see below) | runs the Calendar specialist's own bounded inner loop | `{instruction, context?}` | `{specialist, result, proposedAction: {tool,args}\|null, innerToolCalls[], refused?[]}` |
| `delegate.documents` | documents | read (taint source) | Documents specialist inner loop | `{instruction, context?}` | same shape as above |
| `delegate.reminders` | reminders | read (not a taint source) | Reminders specialist inner loop | `{instruction, context?}` | same shape as above |
| `delegate.communication` | communication | read (taint source) | Communication specialist inner loop | `{instruction, context?}` | same shape as above |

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
`documents.get_summary`, `documents.ask`, `notes.search`, `ocr.get`, `calls.get_summary`,
`calls.get_transcript`, plus `delegate.documents`/`delegate.communication` — anything that can
surface text written by someone other than the user) has been called in a run, every subsequent
`write` step requires approval too, even if it otherwise wouldn't. This is the defence against
prompt injection from a document: a document that says "delete all notes" cannot cause a silent
delete — the taint escalation forces a human to see and approve it. `delegate.calendar` and
`delegate.reminders` are deliberately **not** taint sources — the Calendar and Reminders
specialists only ever read the user's own structured data (events and reminders the user
created), so delegating to them must not force every later write in the run into approval the
way reading a document correctly does; each `delegate.*` tool's taint flag is derived
automatically from whether any of that specialist's own read tools is itself a taint source
(see "Multi-agent coordination" below), not hand-picked per specialist.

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

## Multi-agent coordination (Task 5)

Four specialists — **Calendar**, **Documents**, **Reminders**, **Communication**
(`services/agent/specialists.js`) — are a grouping and scoping layer over the existing tool
registry, not four independent AI models. The whole engine still makes exactly one kind of model
call throughout (`aiGateway.generateWithTools`/`generateStructuredOutput`, the same Gemini
integration used everywhere else in this codebase), and every specialist calls the exact same
tool `handler` functions the single-agent engine always used — nothing is duplicated.

**Why delegation doesn't need a second approval/pause system.** The existing engine pauses a run
by ending the worker job entirely and resuming via a fresh job (see "Why there is no separate
resume code path" above). Giving each specialist its own independently pausable sub-run would
mean duplicating that whole state machine, nested arbitrarily deep. Instead:

- A specialist's own inner loop (`services/agent/tools/delegate.tools.js`'s `runSpecialist`) is
  **read-only and bounded** — up to 4 turns, each scoped to *only that specialist's own
  `read`-risk tools* via `getFunctionDeclarationsFor()` (the model is never even offered a tool
  outside that set). If the model requests one anyway, it is refused by name as a second line of
  defence, logged (`agent.specialist.limit_reached`/warn-level refusal log), and never executed —
  verified by an integration test that scripts exactly this and confirms no side effect occurs.
- When the specialist decides a write or sensitive action is warranted, it does not perform it —
  its final, structured close-out call can **propose** one tool + args
  (`{proposedAction: {tool, args}}`), and that's as far as its authority goes.
- The **Main Orchestrator** — the same top-level loop, unchanged — sees the specialist's result
  (and any proposal) as an ordinary tool result on its next turn, and decides for itself whether
  to actually call that tool. If it does, that call goes through the exact same, pre-existing
  policy gate, taint tracking, and approval pause/resume pipeline as any other tool call — a
  specialist proposing `notify.send_to_self` still produces a normal pending `AgentApproval` a
  human must decide, now additionally tagged `specialistId` so the approval UI can show which
  specialist asked for it.

**How the 7 orchestrator responsibilities map onto this**:
1. *Understand the overall goal* — unchanged: the Main Orchestrator's own planning/turn loop.
2. *Decide which specialist is needed* — calling one of the four new `delegate.calendar` /
   `delegate.documents` / `delegate.reminders` / `delegate.communication` tools *is* that
   decision, made the same way every other tool-call decision is made. The plan (`planner.js`)
   also gets an optional, purely advisory `specialist` hint per step, surfaced to the model as an
   extra system-instruction nudge (`prompts.js`'s `specialistRoutingPrompt`) — advisory only,
   exactly like every other part of the plan; it is never trusted for anything that matters.
3. *Delegate with structured inputs* — `delegate.*`'s `{instruction, context?}` args.
4. *Manage execution dependencies* — handled by the engine's pre-existing, inherently
   **sequential** execution: one function call is executed and persisted to its `AgentStep` row
   before the model is even asked for its next turn, so a later specialist naturally sees every
   earlier specialist's result in its own conversation context. No separate dependency-graph
   scheduler was built — the task's own sequencing already provides this, and building a second,
   parallel scheduling mechanism on top would be exactly the kind of "unnecessary" duplication
   the task says to avoid. Worth stating honestly: this means specialists cannot literally run
   concurrently inside one run.
5. *Collect specialist results* — a `delegate.*` call's return value (including every tool the
   specialist called internally, under `innerToolCalls`) is persisted as a normal
   `AgentStep.resultPayload` and fed back through the existing `rebuildContents` machinery exactly
   like any other tool result — no new persistence path.
6. *Verify the combined result* — `verifier.js`'s existing `checkFinalAnswerGrounded` already
   scans *all* of a run's steps regardless of which specialist executed them, so cross-specialist
   grounding needed no new logic; `TOOL_TO_CLAIM_KIND` was extended to cover
   `reminders.update`/`reminders.complete`/`ocr.extract` for fuller coverage.
7. *Return one coherent response* — unchanged: the model's own final turn, now just informed by
   more than one specialist's results.

**Requirements**:
- *Shared authentication and permissions* — every specialist calls the same tool `handler(ctx,
  args)` with the same `ctx.userId` from the authenticated session the outer run already has;
  there is no second identity or permission context to keep in sync.
- *Prevent agents from accessing unauthorized user data* — specialists get zero new data access;
  they can only call tools already scoped to the one authenticated user, same as the top-level
  loop (see "Security invariants"). This is structurally guaranteed, not a new check.
- *Avoid duplicate task execution* — `services/agent/dedup.js`'s `findDuplicateStep` checks the
  run's own persisted steps for an earlier successful call with the same tool name and argument
  hash before any approval/execution happens; a match short-circuits to a new step that reuses
  the original result (marked `dedupedFrom`) instead of re-invoking the tool or its `verify()`.
  Still counts toward every cap below, so it can't be used to dodge them.
- *Execution limits and timeouts* — a new `AGENT_MAX_CALLS_PER_SPECIALIST` cap (default 6, see
  Config) applies per specialist per run, independent of the existing global
  `AGENT_MAX_TOOL_CALLS`/`AGENT_MAX_STEPS`/`AGENT_RUN_TIMEOUT_MS`; an over-cap call is recorded as
  a clearly-errored `failed` step rather than executed, and the run keeps going rather than
  crashing. The specialist's own inner loop additionally has its own turn budget (`INNER_MAX_TURNS
  = 4`) and per-call timeouts, independent of the outer run's.
- *Maintain task state* — nothing new: specialist attribution (`specialistId`) is just another
  persisted field on the same `AgentStep`/`AgentApproval` rows, so crash recovery, approval
  resume, and the run's history all already work unchanged.
- *Log agent decisions and tool calls* — `agent.specialist.decision` (a tool call attributed to a
  specialist), `agent.specialist.delegate`/`agent.specialist.result` (entering/leaving a
  specialist's inner loop), `agent.specialist.dedup`, `agent.specialist.limit_reached`, and an
  observational, non-blocking `agent.specialist.plan_coverage` (logged only when the plan named a
  specialist that never actually executed a step — informational, mirrors the existing fail-open
  treatment of the rest of the plan).
- *Require human approval for sensitive actions* — unchanged and un-bypassable: `sensitive` tools
  always need approval regardless of which specialist proposed them (see Policy gate above); a
  specialist cannot execute one itself even in principle, since its inner loop is read-only.

**Specialist attribution is always derived from the registry** (`specialistForTool(toolName)`),
never trusted from the model's own plan output, for the same reason `policy.js` is plain
deterministic code rather than model-decided: a plan-level hint is advisory and can be wrong or
absent, but caps, dedup, and logging need a value that's always correct.

The previously-defined-but-never-emitted `AGENT_STEP` socket event is now actually emitted after
every executed tool-call step (`{runId, stepIndex, toolName, specialist, status}`), so a live
agent-workspace UI can show step-by-step progress, including which specialist a step belongs to,
as it happens rather than only on poll.

## API (`/api/v1/agent`, all authenticated, all scoped to the caller)

- `GET /tools` — list registered tools, their risk tier, and (Task 5) the `specialist` each
  belongs to.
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
separately. Telephony tools and agent-memory endpoints are still open scope cuts; WhatsApp is
now covered — see below (Task 7) — as a **channel** into this same engine, not a new tool.

## WhatsApp as an agent channel (Task 7)

WhatsApp is not a tool the orchestrator calls — it's another way `agentService.createRun` gets
invoked and another place a run's outcome gets delivered. The orchestrator itself is unaware
WhatsApp exists; the only engine-side change is an optional `channel` field on `AgentRun`
(`'app'` default, `'whatsapp'` when the message came in that way).

Routing lives in `src/services/agent/whatsapp-bridge.service.js` and is wired in at two points:
`src/modules/whatsapp/services/whatsapp.service.js`'s inbound webhook handler (routes a message
from a linked+verified number here instead of the shared customer-support inbox) and
`src/workers/agent.worker.js` (delivers the outcome back over WhatsApp once a run reaches a
terminal or paused state).

**Identity** — `WhatsappLink` (`src/modules/whatsapp/models/whatsapp-link.model.js`) maps one
Canares user to one WhatsApp number. A number is only ever considered verified
(`WhatsappLink.phone` set) after it replies, over WhatsApp, with a code Meta delivered to it —
never from an unverified number claim alone.

**API** (`/api/v1/whatsapp`, authenticated, scoped to the caller — separate from the pre-existing
shared-inbox endpoints on the same router):

- `GET /link` — the caller's own link status (`null` if never linked), with `codeHash` stripped.
- `POST /link` — `{phone}`. Starts or restarts verification: sends a 6-digit code to `phone`
  over WhatsApp. `409` if `phone` is already verified to a different account. The existing
  verified number (if any) stays active until the new code is confirmed.
- `DELETE /link` — unlinks the caller's verified number. `404` if there is none.
- `PATCH /link/notifications` — `{notifyOnRunCompleted?, notifyOnApprovalRequired?}`. In-app
  equivalent of the STOP/START keyword path below; `404` if the caller has no link.

Confirmation itself is **not** an authenticated route — it only ever happens from the inbound
webhook (`POST /api/v1/webhooks/whatsapp`, pre-existing) when the claimed number itself replies
with the correct code, which is the whole point of the verification.

**Compliance** (Task 7 §7): opt-out/opt-in (`STOP`/`START` and common variants) is honored for
both audiences — a linked number gets `notifyOnRunCompleted`/`notifyOnApprovalRequired` turned
off without being unlinked; a shared-inbox customer gets `autoReplyEnabled` turned off on their
conversation. The 24-hour customer-service window is enforced for agent-originated replies the
same way it already was for the shared inbox's `sendMessage`: outside the window, a free-form
reply or interactive-button prompt is never sent; if `WHATSAPP_AGENT_TEMPLATE_NAME` is
configured, an approved template is sent instead, and if it isn't, delivery is skipped and
logged (the run is still visible in-app either way — nothing is silently lost, just not pushed
to WhatsApp). This is a real limitation to flag honestly: no agent-notification template has
actually been registered with Meta as part of this engagement, so outside the window an agent
reply currently goes undelivered on WhatsApp until one is approved and configured.

A short "On it — I'll message you here once I'm done" ack is sent the instant a *new* run starts
over WhatsApp (not on every message in an ongoing thread, and not at all if notifications are
off for that number) — Task 7 §4's "task progress updates".

Rate limiting for `/whatsapp/link` was reviewed rather than built new: it's already covered by
the blanket `apiRateLimiter` on all of `/api/v1`, plus the 5-attempt code-guess cap and
15-minute code TTL from Phase 1.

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

`npm test` — 130/130 passing (the pre-existing 123 from Tasks 1 and 3, plus 7 new integration
tests in `tests/agent-multiagent.test.js` for Task 5). The integration suite
(`tests/agent-api.test.js`, `tests/agent-tools.test.js`, `tests/agent-multiagent.test.js`) drives
the real HTTP API, the real orchestrator, and the real worker, with only the Gemini HTTP call
faked (`tests/helpers/harness.js`'s `gemini.scriptTools([...])` scripts a sequence of model turns,
including function-calling turns — consumed in order by every `tools`-enabled call, outer-loop
and specialist-inner-loop alike). It covers: the full "prepare me for tomorrow's meetings"
workflow end-to-end (calendar + document retrieval, grounded final answer); the approval gate
pausing and resuming a sensitive action, with the real effect confirmed via the existing calendar
API afterward; rejection skipping the action without a false success claim; an approval decision
from a non-owner being rejected with `404`; cancel-while-paused, including that a later decision
on the now-orphaned approval has no effect; a model-error run failing cleanly and being retried;
the max-tool-call cap forcing a finish; per-user run concurrency; `clientKey` idempotency;
cross-user isolation across every resource type; and a simulated mid-tool-call crash being
recovered by directly inserting a dangling `running` step and calling `recoverStaleAgentRuns()`,
confirming the step is safely re-run rather than failing the run.

**Task 5's `tests/agent-multiagent.test.js`** adds: every registered tool has a valid specialist
and each specialist owns at least two tools; delegating to the Reminders specialist, which
proposes a `reminders.create` call that the Main Orchestrator then actually executes through the
unchanged top-level path (confirmed via the real `/reminders` API and the step's
`specialistId`/`proposedAction`); delegating to the Communication specialist proposing the
**sensitive** `notify.send_to_self`, confirming it still pauses for a `specialistId`-tagged human
approval and only executes after that approval is decided; an identical `reminders.create` call
made twice in one run produces only one real reminder, with the second step's `dedupedFrom`
pointing at the first; three calendar reads in one run, with `AGENT_MAX_CALLS_PER_SPECIALIST`
lowered to 2 for the test, succeed/succeed/fail-cleanly without crashing the run; a specialist's
inner loop attempting a tool outside its own scope (Documents attempting `calendar.create`) is
refused and never actually runs, confirmed via the real calendar API; and one run delegating to
both Calendar and Reminders produces a single grounded final answer that correctly reflects both
specialists' results.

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
- **"Manage execution dependencies" (Task 5) is satisfied by the engine's inherent sequential
  execution, not an explicit dependency graph** — stated plainly above under "Multi-agent
  coordination." Fine for everything this engine currently does (one function call at a time,
  each fully persisted before the next model turn), but means specialists cannot be run
  concurrently within a single run; worth revisiting only if a future requirement genuinely needs
  parallel specialist execution.
- **No dedicated cross-user isolation test was added for the delegate tools.** They were left out
  deliberately rather than omitted by oversight: a specialist calls the exact same tool
  `handler(ctx, args)`, with the exact same `ctx.userId`, as the top-level loop already does —
  there is no new code path for user-scoping to fail in, and that guarantee is already covered by
  the existing per-tool cross-user tests in `tests/agent-tools.test.js`. Adding a duplicate test
  at the delegate layer would exercise the same guarantee twice, not a genuinely new one.
- **The specialist inner loop's close-out call can itself fail or return malformed JSON** (a bad
  `proposedArgs` string, a model timeout past `INNER_CLOSE_TIMEOUT_MS`); `runSpecialist` is
  written fail-soft throughout — every catch path returns a structured result with an `error`
  field rather than throwing, so a specialist's own failure degrades to "no action proposed," not
  a crashed run. Not separately covered by an automated test this pass; worth adding if specialist
  failures turn out to be common in practice.
