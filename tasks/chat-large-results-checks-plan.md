# Chat large results, follow-ups and Checks: implementation plan

Status (2026-12-06, docs close-out): A0 to A5, A7, A8, A9, B0 to B4, B6 to B9 and
the e2e fixes are implemented and committed on the branch; SPEC and CHANGELOG
record them. Not built: B5 and B5b (agent consumers, need a published build),
B8b (worker thread), A1 and A6 (hosted, deferred). See the Execution log at the end. Source of truth for the
decisions: `docs/research/chat-large-results-proposals.md` ("Owner decisions"
1-5, "D5 owner decisions" 1-4 and both review outcomes), plus the owner's
answers to this plan's questions (below). This plan does not reopen those
decisions. Background: `docs/research/chat-large-results-small-models.md`.
Names still open are marked `// TODO(ugur): <question>` in code and listed at
the end.

Two workstreams, independent except where noted:

- **A. Large results and follow-ups** (owner decisions 1, 2 and 4; decision 3 is
  deferred, see "Deferred").
- **B. Checks, first slice** (D5 owner decisions 1-4).

This round covers local models only. Hosted providers are out of scope: no
hosted model runs and no hosted in-app round. Code that suppresses rows for a
large result is provider-agnostic, and its hosted path is covered by mocked
tests only.

Owners by category: **Neumann** implementation, **Semmelweis** test design
and QA, **Arany** docs. Each item lists its write paths; an item touches only
those. Paths are relative to the repository root. App development is English
only: copy, trigger phrases and tests.

## Owner answers to this plan (2026-12-06, final)

1. Device-check agent consumer: `agents/compliance-overview`, with `osVersion`
   added to its select (B5b).
2. Local models on the maintainer's Mac: the rule is lifted. Local
   measurements and in-app local rounds run on this Mac with any runtime.
3. Thresholds: 10 failed sign-ins per user per 15 minutes; 8 distinct failing
   users per IP per 15 minutes; every OS and version group with at least 1
   non-compliant device, ranked.
4. Check ids: `signins.failures-per-user-15m`,
   `signins.failing-users-per-ip-15m`, `devices.noncompliant-by-os-version`;
   titles as in B2.
5. Explainer: a new graph-step time-window setting, 24 hours, built in B4
   (setting name `TODO(ugur)`).
6. Failed means `status.errorCode` ≠ 0, with the error-code split in the
   evidence.
7. Temporary store: table `chat_answer_rows`, 24-hour expiry and deletion with
   the conversation, 100,000 rows and 5 minutes per answer; all live rows go
   there.
8. Live collection starts by itself when the asked window passes the cache
   window, with progress and Stop; sign-ins only.
9. The size threshold lives in a new module under
   `apps/desktop/electron/intune-chat/` (name `TODO(ugur)`), as a fraction of
   the provider-reported context window per model size class; not in
   `model-fit.ts`; no hardcoded model settings.
10. Hosted is out of scope this round. A1, A6 and the hosted threshold
    question move to "Deferred" unchanged.
11. The explainer's model may not restate counts; it names findings by title
    and code shows the numbers.
12. English only. Chat trigger v1 is the closed, tested phrase list in B6, with
    no button. A "Run checks" button and broader phrasing are deferred.
13. Over the 500-row pin cap: keep the planner re-read path, and the answer
    always says so in one line (A7).

## Code facts this plan relies on (verified 2026-12-06)

- Local-only gates for "code writes the answer": `agentic-loop.ts` 508 (reply
  schema), 908 (`count_cached` gets `list: true` for "which" questions), 1079
  (count answer written by `count-answer.ts` after `questionCoverage`), 1626
  (system prompt variant), 1707-1708 (prompt notes); `service.ts` 2305 and 2946
  (`localCodeAnswer`, both send paths), 2539 (compact budget), 2580-2581
  (computed fallback after a failed loop). These stay as they are this round
  (A6 is deferred).
- `ChatResultContext` (`structured-question.ts` 62-76) is version 1,
  managedDevices only (`readChatResultContext` drops every other resource),
  keeps up to `CONTEXT_ID_LIMIT = 500` ids with no display order and no cache
  revision, and is stored only when the answer came from the computed result
  (`service.ts` 2698, 3782). Loop answers with a list or table store nothing.
  Over the cap, `followUpQuery` returns undefined (445-447) and the planner
  re-reads the current data (SPEC 5695-5696, `local-model-accuracy.test.ts`
  1096-1098), with no line saying so.
- Conversation memory sends each earlier message's `content` to the model
  (`state-helpers.ts` 1497-1501). Tables travel in `dataTables`, not in
  `content`.
- `graph_resources.snapshot_id` exists per row (`sqlite-store.ts` 3895) and can
  serve as the cache revision. `countGraphCache` already accepts `ids`.
- Log refresh: `service.ts` ~1997-2018 filters `createdDateTime ge now-7d`,
  newest first, `$top=1000`, at most `GRAPH_CACHE_LOG_ROW_LIMIT = 10_000`.
  There is no request pacer. `packages/runtime/src/graph-adapter.ts` retries a
  429 internally (726-729) with a plain `sleep` (947-949) that has no callback
  and ignores the abort signal, and a final failure throws a generic `Error`
  without `Retry-After` (774-776). A caller cannot see a 429 today. Chat reads
  Graph `/beta`.
- Sign-in licence is already classified: `licenceForEndpoint`
  (`packages/agent-sdk/src/graph-access.ts`) maps `/auditLogs/signIns` to P1.
  `RequiredEntraTier` and `DetectedEntraTier` exist in the SDK; `services.ts`
  maps `signIns` and `directoryAudits` to part `entra.signins`.
- Agent transforms are single-field (`packages/runtime/src/agent-template.ts`
  1174-1192). Graph steps page fully up to 100,000 items and fail above that
  (`requestGraphPages`, ~1066-1121). Templates have no date helper.
- `sign-in-failure-explainer` 1.2.0 fetches failures with no time filter
  (its detail says "last 24 hours"), sends 20 raw rows (`recent_sample`) to the
  model and asks it to write counts.
- `compliance-overview` is a template agent (read, Free) that reads
  managedDevices with `operatingSystem` and `complianceState` but not
  `osVersion`.
- "Failed" in Chat is `status.errorCode` not 0 (`cache-schema.ts` 162), the
  same predicate the explainer uses.
- The eval runner (`eval/run-chat-cache-eval.ts`) supports only an
  OpenAI-compatible local endpoint.
- Workspaces are npm workspaces (`apps/*`, `packages/*`); a new package must be
  added to root `typecheck`/`test`, `apps/desktop` `build:packages` and
  dependencies (electron-builder packs dependencies from `node_modules`), and
  `packages/runtime` dependencies and build script.
- `tasks/lessons.md` no longer contains a "Never load a local model" entry
  (checked 2026-12-06); A9 verifies this again.

## Order and parallelism

```
A0 SPEC ─ B0 SPEC (same file, one after the other)
A0 ─┬─ A2 size rule + metadata-only results ─┐
    ├─ A3 pacer ─┐                           │
    ├─ A4 store ─┴───────────────────────────┴─ A5 live sign-ins ─ A7 live part ─ A8 in-app ─ A9 docs
    └─ A7 cache part (follow-ups on cached resources) ──────────────┘

B0 ─┬─ B1 package + primitive ─ B2 three checks ─┬─ B4 run-checks ─┬─ B5 explainer ─────┐
    │                                            │                 └─ B5b compliance overview ─┤
    └─ B3 SQL projection ────────────────────────┴─ B6 Chat consumer ──────────────────────────┴─ B8 perf ─ B9 in-app + docs
B7 fixtures: designed with B1, extended at each B item.
```

- A0 and B0 both edit `docs/SPEC.md`: A0 first, B0 after it, never at the same
  time.
- After A0: A2, A3, A4 and the cache part of A7 can be prepared in parallel. B1
  and B3 can run in parallel after B0. Workstreams A and B can run in parallel
  except where they share a file.
- A5 depends on A2: A2 owns the metadata-only tool result and the code-written
  answer for large or incomplete results. A2 adds a provider-agnostic
  large-result branch next to `agentic-loop.ts` 1079, while the existing
  local-only gates (1079 and the others listed under code facts) stay as they
  are. A5 uses that branch for live results and does not build its own.
- B5 and B5b follow the manifest release rule (SPEC 793-799): the runtime
  (B4, `run-checks` and the time window) ships first in a published build; each
  manifest change follows with a version bump and `minAppVersion` set to the
  first published build that has the runtime. B5 and B5b both regenerate
  `agents/index.json` and the docs, so they run one after the other (B5, then
  B5b).
- A7 has two parts: the cache part (pinned ids on cached resources, cache
  revision, re-read line) and the live part (pins that reference
  `chat_answer_rows`), which follows A5.
- Shared files are serialized, one item at a time on each file:
  `docs/SPEC.md` (A0, B0, A9, B9), `service.ts` (A3, A5, A7, B6),
  `agentic-loop.ts` (A2), `tools.ts` (A2, A5, A7), `sqlite-store.ts` (A4, A7,
  B3), `graph-adapter.ts` (A3), `packages/agent-sdk/src/index.ts` (A3, A5, B4),
  `count-answer.ts` (A5, A7), `structured-question.ts` (A7, B6). Merge or rebase
  order: A0, B0, A4, B3, A3, A7 cache part, A2, A5, A7 live part, B4, B6; then,
  after a published build carries B4, B5 and then B5b. `agents/index.json` and
  the generated docs (B5, B5b) are serialized too.
- B6 on "these" for non-device resources needs the A7 cache part. B6 on live
  results needs A5 and the A7 live part (B6 step 4).

## Workstream A: large results and follow-ups

### A0. SPEC change first (Arany)

Write paths: `docs/SPEC.md` (log window paragraph ~946-963, Chat section
~5595-5760 "Code does the counting", "A local model never writes", "Follow-ups",
trust messaging ~3929), `tasks/todo.md` (one line pointing to this plan).

Content, each marked "decided 2026-12-06" with the owner decision number:
1. Large results: code writes the count, the covered window and the table; no
   tenant row value goes to the model. Analysis of the rows happens only when
   asked separately. "Large" is decided in this order: the call covers the
   question (existing coverage check), collection is complete, then a
   per-model size threshold measured on the accuracy suites (value filled in by
   A2).
2. 30-day sign-ins: paged live collection with the existing
   `AuditLog.Read.All`; no beta D30 summary, no new scope. Newest-first
   `createdDateTime` slices, contiguous covered window; record asked interval,
   known retention and why collection stopped. 100,000 rows and 5 minutes per
   answer, shared request pacer with cache refresh. All live rows go to
   `chat_answer_rows`, deleted with the conversation or after 24 hours; the
   cache is unchanged. Starts by itself when the asked window passes the cache
   window; sign-ins only. States: progress, Stop, 429, retention shorter than
   asked, licence, interactive sign-ins only, partial never shown as total.
3. Code writes counts, tables and the query description for every provider:
   decided, not built this round (see "Deferred"). The existing line "a hosted
   model writes from the authoritative pack" (~5724-5731) stays true for now
   and says so.
4. Follow-ups: a "these / of them" follow-up that no shape matches works on
   the pinned ids of the shown result and says if the cache changed since.
   Without pinned ids, including over the 500-row cap, the planner re-reads
   the current data and the answer says so in one line.
5. Hard-constraint check: no new telemetry, no new scope, hosted destinations
   unchanged.

Acceptance: SPEC states all five points with no contradiction to the existing
lines. `npm run docs:check` and `git diff --check` pass.
Commit: `docs: record the large-result and follow-up decisions in SPEC`.

### A2. "Large" rule and per-model size threshold (Neumann, Semmelweis eval design)

Write paths: new threshold module under `apps/desktop/electron/intune-chat/`
(file name `TODO(ugur)`, proposed `result-size.ts`) and its test;
`agentic-loop.ts`; `tools.ts` (`query_cache`, `count_cached` list results);
`eval/questions.ts`, `eval/fixtures.ts` (a list-size split). Not `model-fit.ts`.

A2 owns the metadata-only tool result and the code-written answer for a large
result; A5 reuses both.

Steps:
1. Rule in code, in order: (a) the call does not cover the question → model
   path as today; (b) the result is incomplete (log window capped, partial
   collection, cache partial) → large; (c) estimated tokens of the rows above
   the model's threshold → large; (d) otherwise unchanged (small results keep
   today's behaviour, rows included).
2. Large result (D1): no tenant row value reaches any model request, for any
   provider, in this turn or a later one. The tool result the model sees holds
   metadata only: `{rowCount, complete, coverage, fieldNames,
   queryDescription}`, with no preview rows. Code renders the count, the covered
   window and the table, and the answer says that analysis of the rows can be
   asked separately. The table lives in the message's `dataTables`, never in
   `content`, so conversation memory (`state-helpers.ts` 1497-1501) cannot
   carry row values into the next turn.
3. Token estimate reuses the existing prompt size estimator (no new
   dependency). Threshold = measured fraction of the provider-reported context
   window per model size class; no per-model-name constant and no hardcoded
   context size.
4. Providers: rules (a), (b) and the suppression in step 2 run for every
   provider. Rule (c) applies to local providers only; a hosted threshold is
   deferred (Deferred, hosted threshold).
5. Eval split "list-size": list questions over results of 10, 25, 50, 100 and
   200 rows. Per local model, the threshold is the largest size answered right
   (all names, no invented rows, count matches) in three of three runs. Run on
   this Mac with the local runtime in use.

Acceptance: unit tests for each branch of the rule, including a covered count
on a capped log window that is written with the window sentence and never as
"all". Sentinel test, for the local provider path and a mocked hosted provider
path: the first rows of a large result carry unique sentinel values (for
example `SENTINEL-A2-<n>@example.invalid`); after the answer, a follow-up turn
in the same conversation runs ("Summarize that answer"); no captured model
request in either turn (system prompt, conversation memory, tool observation,
repair turn) contains any sentinel; the rendered table and `dataTables` do; the
stored message `content` does not. A small result still reaches the model as
today (existing tests unchanged). Measured thresholds for each local model in
use (named with runtime and quantisation) recorded in SPEC. Existing suites
unchanged in result: `local-model-accuracy.test.ts`, `answer-accuracy.test.ts`,
`chat-steps.e2e.test.ts`.
QA: `cd apps/desktop && node --import tsx --test electron/intune-chat/result-size.test.ts electron/intune-chat/local-model-accuracy.test.ts electron/intune-chat/answer-accuracy.test.ts`
(expected: all pass); `node --import tsx electron/intune-chat/eval/run-chat-cache-eval.ts --split list-size --model <model> --out <scratchpad>/a2-<model>-<n>.json`
three runs per local model, never concurrently with an in-app round on the same
local server.
Commits: `chat: render large or incomplete results in code`,
`eval: add a list-size split for the result threshold`.

### A3. Shared reporting-API pacer (Neumann)

Write paths: `packages/runtime/src/graph-adapter.ts` and its test;
`packages/agent-sdk/src/index.ts` (only if the Graph request input gains a
field); new `apps/desktop/electron/intune-chat/report-pacer.ts` and test;
`apps/desktop/electron/state-helpers.ts` (`fetchGraphCachePages` takes the
pacer for `/auditLogs/*`); `apps/desktop/electron/intune-chat/service.ts`
(refresh passes it).

Steps:
1. Graph adapter: today a 429 never reaches the caller (internal retry at
   726-729, plain `sleep` at 947-949, generic error at 774-776). Add a throttle
   callback on the request input (or a typed 429 error carrying
   `Retry-After`), make the retry wait abortable by the request's signal, and
   let a caller turn the internal 429 retry off so the pacer owns it.
2. Pacer: one per tenant for `/auditLogs/*`, at most five requests per ten
   seconds, shared by cache refresh and live collection. Each request attempt,
   retries included, passes through the pacer (the attempt boundary sits
   inside it). A 429 `Retry-After` puts the whole pacer into cooldown for that
   time and is reported to the waiting callers (for the 429 state). Every wait
   honours the abort signal.

Acceptance: adapter test: a 429 with `Retry-After` reaches the callback or the
typed error with the value; abort during the retry wait rejects within 100 ms.
Pacer tests with a fake clock: ten queued requests from two callers take at
least ten seconds; refresh and live collection on one tenant, a 429 with
`Retry-After: 30` then success: neither caller sends a request during the
cooldown, both finish afterwards, one throttled event per caller; Stop during
a 429 wait aborts promptly (within 100 ms, no further request). Refresh tests
unchanged (`cache-log-window.test.ts`, `cache-preload.test.ts`); runtime suite
unchanged for callers that keep the internal retry.
QA: `npm run test -w @openadminos/runtime`;
`cd apps/desktop && node --import tsx --test electron/intune-chat/report-pacer.test.ts electron/intune-chat/cache-log-window.test.ts`.
Commits: `runtime: report Graph throttling to the caller and abort its wait`,
`chat: pace sign-in and audit log requests per tenant`.

### A4. Temporary per-answer store `chat_answer_rows` (Neumann)

Write paths: `apps/desktop/electron/intune-chat/sqlite-store.ts` (new table,
purge, local data summary count), `sqlite-store.test.ts`.

Steps:
1. Table `chat_answer_rows`: conversation id (FK `ON DELETE CASCADE`), message
   id, tenant id, resource, graph id, display order, projected row JSON,
   collection record (asked interval, covered interval, known retention, stop
   reason, interactive-only, row count), expires at (collection time plus 24
   hours).
2. Purge expired rows at store open and hourly; deleting the conversation,
   disconnecting an organization and Local reset remove them (cascade and DB
   removal; verify each).
3. Count and list over these rows with the same predicate SQL as
   `countGraphCache` (`buildGraphCachePredicateSql`), so filters mean the same.
4. The cache tables are never written by this path. Every live row goes here,
   at most 100,000 per answer.

Acceptance: tests show rows deleted with the conversation, after 24 hours and
on tenant disconnect, and purged at store open; a count over 12,000 stored rows
equals the count of the same rows in `graph_resources` under the same filters;
`graph_resources` row count unchanged after a store write; a write past
100,000 rows for one answer is refused.
QA: `cd apps/desktop && node --import tsx --test electron/intune-chat/sqlite-store.test.ts`.
Commit: `chat: keep live log results in a temporary store bound to the answer`.

### A5. Live sign-in collection beyond the cache window (Neumann; Semmelweis states QA)

Depends on A2 (metadata-only tool result and code-written large answer), A3
and A4. Write paths: new `apps/desktop/electron/intune-chat/log-collection.ts`
and test; `tools.ts` (`count_cached`, `query_cache` on `signIns`); `planner.ts`
(`logWindowCoverage` gains the live coverage text); `count-answer.ts`
(partial wording); `chat-steps.ts` (progress step); `service.ts` (Stop,
answer record); `packages/agent-sdk/src/index.ts` (coverage fields on the tool
result and `ChatDataTable` if needed); `apps/desktop/src/pages/IntuneChat.tsx`
only if the existing step and table partial marker cannot show the states.

Steps:
1. Trigger: a `count_cached` or `query_cache` call on `signIns` whose time
   filter or question window (`questionWindow`) reaches beyond the cached
   window. Collection starts by itself, with progress and Stop. The model's
   query shape is unchanged; the host collects the asked interval and runs the
   same SQL on `chat_answer_rows`. Sign-ins only.
2. Collection: one-day `createdDateTime` slices, newest first, `$top=1000`,
   `$orderby=createdDateTime desc`, no `$count`, through the A3 pacer. Stop on
   complete, 100,000 rows, 5 minutes (pacer waits count), Stop, retention
   boundary, licence refusal or error. The covered window is contiguous from
   the newest entry.
3. Known retention from the detected Entra tier (Free 7 days, P1/P2 30 days);
   unknown tier: collect and report where entries ended.
4. States, all code-written in English, no generic error: progress
   ("Collecting sign-ins: 12,400 entries back to 18 Nov"); Stop (the covered
   part is shown as partial); 429 ("Microsoft is limiting requests; waiting
   30 s"); retention ("This tenant keeps sign-in logs for 7 days; covered 7 of
   the 30 days asked"); licence (existing `GraphAccessDenial` missing-licence
   copy); interactive only (every count and table caption says "interactive
   sign-ins"); partial ("at least 100,000 failed interactive sign-ins from 12
   Nov to 6 Dec; collection stopped at the 100,000-entry budget; earlier
   entries were not collected"). A partial count never carries `exact: true`
   and is never worded as the asked period's total.
5. A live result is treated as large (A2 step 2) whatever its size: the answer
   is code-written through A2's path for every provider, and no row value goes
   to the model.

Constructibility checks before step 2: on the real tenant, the cached
`signIns` rows have `isInteractive` true only (confirms the `/beta` default is
interactive-only; if not, the coverage wording changes before shipping);
a `$filter` with both `ge` and `lt` on `createdDateTime` plus `$orderby` is
accepted on `/beta/auditLogs/signIns`.

Acceptance (tests with a fake Graph and fake clock): slices requested newest
first and contiguous; collection starts without a prompt and can be stopped;
budget stop → partial result with covered window and stop reason; 429 →
throttled state then resume; Stop → partial, no exception text; 403 licence →
licence state; retention 7 days on a 30-day ask → retention state; 15,000 rows →
store holds 15,000, count exact and complete; cache tables untouched; the A2
sentinel test (both turns), run on a live result for the local path and a
mocked hosted path, finds no row value in any model request.
QA: `cd apps/desktop && node --import tsx --test electron/intune-chat/log-collection.test.ts electron/intune-chat/tools.test.ts electron/intune-chat/count-answer.test.ts`;
in-app part in A8.
Commits: `chat: collect sign-ins beyond the cache window for one answer`,
`chat: show collection progress, limits and partial results`.

### A7. Follow-ups on pinned ids, `ChatResultContext` version 2 (Neumann; Semmelweis cases)

Write paths: `apps/desktop/electron/intune-chat/structured-question.ts`,
`service.ts` (store context for loop answers that showed a list or table; pass
pinned ids; re-read line), `tools.ts` (host-applied `ids` restriction on
`count_cached` and `query_cache` for the pinned resource), `count-answer.ts`
(cache-changed and re-read lines), `sqlite-store.ts` only if a revision read is
missing; tests in `local-model-accuracy.test.ts` and a new
`follow-up-pins.test.ts`. Cache part first; live part after A5.

Steps:
1. Version 2 context: any cached resource; ids in display order (cap stays
   500); cache revision (`snapshot_id` and `refreshedAt` of the resource at
   answer time); the filters or query the answer used. Live part: for a live
   result, a reference to the `chat_answer_rows` rows instead of cache ids.
   Version 1 rows read as version 2 without order or revision.
2. Store it for every answer that showed rows (computed, code-written
   `count_cached` list, attached table, and, in the live part, live results),
   not only computed ones.
3. The existing regex split stays (`structured-question.ts` 243-246,
   375-463). A follow-up with "these / those / them / of them / the first N"
   that no shape matches goes to the loop with the pinned ids applied by the
   host to every cache call on that resource; the model never sees the ids.
4. Revision differs: one code-written line names the change ("1 device was
   added since that list; it is not included", "2 of the 12 are no longer in
   the cache").
5. No pinned ids, so the planner re-reads the current data (today's path,
   kept). The answer always states it in one code-written line:
   - over the 500-row cap (`followUpQuery` 445-447): "The earlier list had more
     than 500 rows, so this re-read the current data.";
   - no context stored (for example after a model-only answer): "The earlier
     list was not kept, so this re-read the current data." (proposed copy).
   The line appears exactly when such a re-read ran, and in no other answer.

Acceptance (tests): the managedDevices example from the proposal (12 shown,
refresh adds 1, "which of these have encryption off?") answers on the 12 and
says 1 was added; "the first five" uses display order; a users list follow-up
works on pinned ids (non-device resource); over 500 rows → the planner re-reads
and the answer carries the over-cap line, checked by a service-level test in
`follow-up-pins.test.ts` that sends the follow-up through the Chat service (the
unit assertion at `local-model-accuracy.test.ts` 1096-1098 that
`structuredQueryForQuestion` returns undefined stays as it is); a
"these" follow-up without stored context carries the not-kept line; a follow-up
answered on pinned ids, a fresh question and a narrowing shape carry neither
line; a stopped turn still clears the context; v1 stored context still narrows.
Live part: a follow-up on a live result reads `chat_answer_rows`; after expiry it
re-reads and says so.
QA: `cd apps/desktop && node --import tsx --test electron/intune-chat/follow-up-pins.test.ts electron/intune-chat/local-model-accuracy.test.ts`.
Commits: `chat: pin shown rows for follow-ups on any resource`,
`chat: say when a follow-up re-read the data or the cache changed`,
`chat: pin live results for follow-ups`.

### A8. In-app verification on the real tenant (Semmelweis)

No repo writes except the A9 SPEC entry. Setup per project practice: Vite
running, `npx electron . --remote-debugging-port=9333` with
`OPENADMINOS_CHAT_DEBUG_LOG=<scratchpad>/a8.jsonl`, a copy of the profile,
"Always investigative" and "Auto" each, composer driven through CDP
(`Input.insertText` then Enter), each question three times, local models named
with runtime and quantisation. Local models run on this Mac (owner answer 2),
never at the same time as an eval on the same local server. The service
principal is read-only; no write prompts. No hosted round this round.

Questions and expected results:
1. "How many failed sign-ins in the last 30 days?" → collection starts by
   itself with a progress step, then a code-written count with the covered
   window and "interactive sign-ins"; if the tenant keeps fewer days, the
   retention line. The number equals a recount of the stored rows (read the
   debug log tool result).
2. Same question, Stop during collection → partial result with the covered
   window, no error text.
3. "Which users failed to sign in in the last 14 days?" → code-written table;
   then "Summarize that answer". The debug log shows no row value (no UPN, IP
   or id from the table) in any model request of either turn, only counts,
   coverage, field names and the query description.
4. "Which Windows devices are non-compliant?" → refresh the cache → "Which of
   these have encryption off?" → answer on the pinned rows with the changed-cache
   line when rows changed, or no line when not.
5. A users list, then "which of them are disabled?" → pinned ids used (debug
   log shows the `ids` restriction).
6. A list of more than 500 rows if the tenant has one (otherwise covered by
   tests only), then "which of these …" → the over-cap re-read line.

Not reproducible on the test tenant (small volume): row budget, >10,000 rows,
429 and licence refusal. These are covered by A4/A5 tests only and reported as
not verified live. Hosted paths are covered by mocked tests only.

### A9. SPEC and CHANGELOG close-out (Arany)

Status 2026-12-06: SPEC, CHANGELOG and `tasks/todo.md` written, uncommitted. `tasks/lessons.md` has no "Never load a local model" entry (checked 2026-12-06), so it was not edited.

Write paths: `docs/SPEC.md`, `CHANGELOG.md` (`[Unreleased]`), `tasks/todo.md`,
`tasks/lessons.md` (only to remove a remaining "Never load a local model on the
maintainer's Mac" entry).
Content: measured thresholds (A2), in-app results (A8), what was not verified
live, and that hosted paths have mocked tests only. CHANGELOG lines: live
30-day sign-ins with partial results; large results answered in code without
sending rows to the model; follow-ups on the shown rows and the re-read line.
Owner answer 2: check `tasks/lessons.md` for both "Never load a local model on
the maintainer's Mac" entries; if another worker already removed them (they
were absent on 2026-12-06), record that and do not edit; otherwise remove both.
Acceptance: `grep -n "Never load a local model" tasks/lessons.md` prints
nothing; `npm run docs:check`, `git diff --check`.
Commit: `docs: record large-result and follow-up measurements`.

## Workstream B: Checks, first slice

### B0. SPEC section "Checks" (Arany)

Write paths: `docs/SPEC.md` (new section next to the Chat section; agent
contract ~1454 notes `run-checks`; services ~3740 notes gating source;
registry ~4553+ notes no community checks in v1), `tasks/todo.md`.

Content: name "Checks", package `@openadminos/checks`, transform kind
`run-checks`, UI "Checks" (D5-4). One primitive (grouped aggregate). Three
built-in checks with their ids and thresholds (owner answers 3, 4). "Failed"
is `status.errorCode` ≠ 0 with the error-code split in the evidence. Three
result states with coverage. Factual titles with the threshold shown, no model
labels, no "spray" or "attack". Fixed documented thresholds (D5-3). Audit
checks limited to a per-actor burst later; no after-hours or habit checks
(D5-2). No persistence to finding records, no community checks in v1. Gating
from `services.ts` and the Entra tier. Consumers: Chat, Sign-in failure
explainer (24-hour window, model names findings by title and restates no
counts), Compliance overview (device check). Chat trigger: the closed English
phrase list in B6.
Acceptance: `npm run docs:check`. Commit: `docs: specify Checks and its first three checks`.

### B1. Package and the grouped-aggregate primitive (Neumann; Semmelweis fixtures with it)

Write paths: new `packages/checks/` (`package.json`, `tsconfig.json`,
`src/index.ts`, `src/aggregate.ts`, `src/aggregate.test.ts`); root
`package.json` (`typecheck`, `test`); `packages/runtime/package.json`
(dependency, build/typecheck order); `apps/desktop/package.json`
(dependency, `build:packages`); `package-lock.json`;
`scripts/prepare-release.mjs` (`PACKAGES_TO_BUMP`, 38-50) and
`scripts/check-release-compatibility.mjs` (package list, 10-14), so releases
bump and check the new package; `scripts/release-scripts.test.mjs` only if it
asserts that list (today it does not appear to). Scripts mirror
`packages/runtime` (`build`, `typecheck`, `test` with `node --import tsx
--test`); dev dependencies reuse the versions already in the workspace, so no
new external dependency.

Primitive: input rows (plain objects) plus field paths; key tuple; predicate
(eq, ne, in on a field); optional time bucket (field, minutes, UTC floor);
measures count and distinct count of one field; threshold on one measure.
Output per group: key, bucket start, measures, evidence row ids (capped, with
total). Rows missing a key, bucket or measured field are counted apart by
field and never grouped. Order: measure desc, then key, then bucket. Pure and
synchronous. Its only dependency is `@openadminos/agent-sdk`: types for the
primitive, and a value import of `SERVICES` (and the licence lookup) for
gating in B2, so it is a runtime dependency, not types only.

Acceptance: unit tests for each parameter, missing values, bucket edges
(14:59:59.999 and 15:00:00.000 fall in different buckets), stable order,
distinct count with repeated values. Packaged build includes the package
(constructibility check: `npm run build -w @openadminos/desktop` resolves
`@openadminos/checks` from `dist-electron`).
QA: `npm run typecheck`; `npm run test -w @openadminos/checks` (expected:
pass); `npm run test -w @openadminos/runtime`; `npm run test:scripts` and
`npm run release:check` (expected: the new package is listed and passes).
Commit: `checks: add the package and the grouped-aggregate primitive`.

### B2. Three built-in checks, result states, gating (Neumann)

Write paths: `packages/checks/src/checks/*.ts`, `src/run.ts`, `src/gating.ts`,
tests; `packages/agent-sdk/src/graph-access.ts` only to export the existing
licence lookup if needed.

Checks (owner answers 3, 4, 6):
1. `signins.failures-per-user-15m`: `signIns`, predicate `status.errorCode` ≠
   0, key `userPrincipalName`, bucket `createdDateTime` 15 min, count ≥ 10.
   Title: "37 failed sign-ins for one user in 15 minutes (threshold: 10)".
2. `signins.failing-users-per-ip-15m`: `signIns`, same predicate, key
   `ipAddress`, bucket 15 min, distinct `userPrincipalName` ≥ 8. Title:
   "Failed sign-ins for 9 users from one IP in 15 minutes (threshold: 8)".
3. `devices.noncompliant-by-os-version`: `managedDevices`, predicate
   `complianceState` eq `noncompliant`, keys `operatingSystem`, `osVersion`,
   count ≥ 1, ranked. Title: "14 non-compliant devices on Windows 10.0.19045
   (threshold: 1)".

Sign-in findings carry the error-code split of their rows in the evidence.
Each check is a versioned definition with its resource, required fields and
fixtures. Result: `findings`, `none` ("none in the covered window"), or
`not-evaluated` with reason and recovery (service part not granted, licence
below tier, required field not in the data, cap or expired result where
applicable). Every result carries coverage: organization, service, resource,
revision, window from/to, rows, capped, interactive-only. Gating: the
service part comes from `SERVICES[].parts[].cacheResources` in `services.ts`;
the tier from the resource's licence (signIns P1) compared with the detected
tier. No per-check scope lists.

Acceptance: tests per check on B7 fixtures with the thresholds above; a missing
`ipAddress` field gives not evaluated for check 2 with the field named; a tenant
without the `entra.signins` part gives not evaluated with the part named;
titles contain no model text and no "spray", "attack" or "suspicious".
QA: `npm run test -w @openadminos/checks`.
Commit: `checks: add three built-in checks with coverage and gating`.

### B3. SQL field projection (Neumann)

Write paths: `apps/desktop/electron/intune-chat/sqlite-store.ts`,
`sqlite-store.test.ts`.

A store method returns only the named fields (`json_extract`) plus the graph
id for a resource, with optional filters and ids, iterated rather than
materialized as raw JSON. Same method reads `chat_answer_rows` once A4 exists.

Acceptance: test shows the result holds only the named fields; 10,000 cached
rows read without parsing `raw_json` in JavaScript.
QA: `cd apps/desktop && node --import tsx --test electron/intune-chat/sqlite-store.test.ts`.
Commit: `chat: read named cache fields for Checks in SQL`.

### B4. `run-checks` transform and the Graph-step time window (Neumann)

Write paths: `packages/runtime/src/agent-template.ts`, its tests,
`schemas/agent-template.schema.json` (same commit, per `tasks/lessons.md`),
`packages/agent-sdk/src/index.ts` (settings and result types).

1. `run-checks` settings: `kind: run-checks`, `source` (rows from an earlier
   step), `checks` (list of built-in check ids), coverage inputs the step knows
   (window, revision = run id and fetch time). The transform never fetches.
   Manifest parse fails when a listed check's service is not in the agent's
   `services` or its tier is above `requiresEntraTier`.
2. Graph-step time window (owner answer 5; setting name `TODO(ugur)`): a
   window field and a length in hours, rendered by the runtime as a `$filter`
   `ge` on that field at run time and combined with an existing `$filter` by
   `and`; schema and SDK types gain it. Separate commit.

Acceptance: runtime tests: same rows give the same result object as
`@openadminos/checks` called directly; unknown check id and service mismatch
fail at parse with a named error; the window renders `createdDateTime ge
<run time minus 24 h>` next to `status/errorCode ne 0`; `npm run qa`
validates the schema.
QA: `npm run test -w @openadminos/runtime`; `npm run qa`.
Commits: `runtime: add the run-checks transform`,
`runtime: add a time window to Graph steps`.

### B5. `sign-in-failure-explainer` 1.3.0 as a Checks consumer (Neumann; Arany README)

Write paths: `agents/sign-in-failure-explainer/manifest.yaml`, `README.md`;
generated `agents/index.json`, `docs/gitbook/**`, `web/content/docs/**` via
`npm run docs:generate`; `stats/agents.json` if the qa gate asks.

Merge condition (manifest release rule, SPEC 793-799): B4 has shipped in a
published build; this change bumps `version` from 1.2.0 to 1.3.0 and raises
`minAppVersion` from 0.1.0 to that first published build (for example
`0.8.x-nightly.<stamp>`). Not merged before that build exists. After B4, before
B5b.

Steps: set the B4 time window on `load_failures` to 24 hours; add a
`run-checks` step with `signins.failures-per-user-15m` and
`signins.failing-users-per-ip-15m` over `load_failures.output`; remove
`recent_sample` from the LLM prompt (it may stay in `result.data`, which stays
local); the LLM step stays (agent contract) and gets only the aggregates and
the findings titles; its prompt says to name findings by title and not to
restate counts (owner answer 11); code shows the numbers in `result.data`.

Acceptance: runtime test runs the manifest on the B7 sign-in fixture with a
scripted model; the manifest has version 1.3.0 and the `minAppVersion` of the
first published build with B4; the Graph request carries the 24-hour window; the LLM prompt
contains no row-level fields (no `createdDateTime` values, no `id`) and the
instruction not to restate counts; `result.data` checks equal the direct
package result; `npm run qa` and `npm run docs:check` pass.
QA: `npm run test -w @openadminos/runtime`; `npm run qa`; `npm run docs:check`.
Commit: `agents: run Checks in the sign-in failure explainer`.

### B5b. `compliance-overview` as the device-check consumer (Neumann; Arany README)

Owner answer 1. Write paths: `agents/compliance-overview/manifest.yaml`,
`README.md`; generated `agents/index.json` and docs via `npm run
docs:generate`.

Merge condition (manifest release rule, SPEC 793-799): B4 has shipped in a
published build and B5 is merged (both regenerate `agents/index.json` and the
docs). This change bumps `version` from 1.1.1 to 1.2.0 and raises
`minAppVersion` from 0.6.3 to the first published build that has B4.

Steps: add `osVersion` to `load_devices` select; add a `run-checks` step with
`devices.noncompliant-by-os-version` over `load_devices.output`; findings go to
`result.data`; its LLM step, if it reads them, gets titles only and restates no
counts.

Acceptance: runtime test on the B7 device fixture: the `run-checks` result
equals the direct package result; the manifest has version 1.2.0 and the new
`minAppVersion`; `npm run qa` and `npm run docs:check` pass. The comparison
with Chat's result is part of the B6/B7 parity tests.
QA: `npm run test -w @openadminos/runtime`; `npm run qa`; `npm run docs:check`.
Commit: `agents: run the device Check in compliance overview`.

### B6. Chat consumer (Neumann; Semmelweis)

Write paths: new `apps/desktop/electron/intune-chat/checks-answer.ts` and test;
`service.ts` (route before the loop); `structured-question.ts` (trigger shape);
`apps/desktop/src/pages/IntuneChat.tsx` only if a findings table needs a
heading the existing `ChatDataTable` cannot carry.

Steps:
1. Trigger: the closed English phrase list "what stands out", "anything
   unusual", "anything suspicious", "run checks", each tested, on a resource
   that has checks, named in the question or from the current result context.
   No button.
2. Input: the pinned rows of the current result (A7) when the question says
   "these"; otherwise the cached window of the resource via B3. Gating per B2;
   hard constraint 3 holds (no service, no run).
3. Answer: code-written, every provider, no model call: one "Checks" table
   per check with title, key, bucket, measure, threshold and an evidence link
   to the rows; coverage line; not-evaluated reasons with recovery. Tables in
   `dataTables`, not in `content`.
4. After A5 and the A7 live part: on a live result, the checks run on the
   `chat_answer_rows` rows; an expired result gives not evaluated, "This result
   expired; ask again".

Acceptance: test runs checks through Chat on the B7 fixtures and gets the same
findings as B4 on the same rows, for the sign-in fixture and the device fixture
(the device leg is the Chat side of B5b's parity); each listed phrase triggers and
a near miss outside the list does not; the local provider and a mocked hosted
provider give the same answer text; the debug log shows no model call for a
Checks answer.
QA: `cd apps/desktop && node --import tsx --test electron/intune-chat/checks-answer.test.ts`.
Commit: `chat: answer "what stands out" with Checks`.

### B7. Fixtures and parity (Semmelweis)

Write paths: `packages/checks/src/fixtures/*`, tests in `packages/checks`,
`packages/runtime/src` (run-checks parity), `apps/desktop/electron/intune-chat/checks-answer.test.ts`.

Fixtures and expected results (thresholds from owner answer 3):
- Normal window: a known number of findings per check, exact counts.
- Shared-IP: many users failing from one office IP with MFA interrupt codes
  → check 2 reports it with the factual title and the error-code split in the
  evidence; no attack wording.
- Cap-truncated window: 10,000 newest rows of a longer period → coverage
  `capped`, "none" worded "none in the covered window (from … to …)".
- Missing keys: rows without `userPrincipalName`, `ipAddress` or `osVersion`
  → counted apart, never grouped as "(no value)" findings.
- More than 10,000 rows (12,000 generated) → same findings through the store
  projection and through `run-checks`.
- Bucket edges and time zones (UTC buckets, display in device time zone).
- Device fixture with several OS and version groups, ties ranked by key.

Acceptance: every fixture has a test in the package, and the parity fixtures
pass in all consumers (package, `run-checks` in both agents, Chat). The device
fixture gives the same result in the package, in `compliance-overview`'s
`run-checks` step and in Chat's B6 answer.

### B8. Runtime and memory at 10,000 and 100,000 rows (Semmelweis)

Write paths: `packages/checks/scripts/measure.ts` (not in the test glob); the
results go to SPEC in B9.

Measure each check over in-memory rows and over B3 projection from a seeded
store: wall time (median of 5) and peak heap/RSS delta, on the dev Mac
(hardware and Node version named). Flag for the owner if 100,000 rows exceed
2 s or 256 MB, or block the main process longer than 200 ms in one call (then
the call is chunked or moved off the main thread in a follow-up item).
QA: `node --import tsx packages/checks/scripts/measure.ts --rows 10000,100000`.

Measured 2026-12-06 (Neumann), uncommitted script, branch at c0e425f9.
Apple Silicon (64 GB), Node 26, `node:sqlite`.
Synthetic rows only: sign-ins of about 1.5 KB each over 7 days, N/20 users
(at least 2,000), N/5 IPs, about 20 % failed, 1 % without `ipAddress`,
planted bursts so findings exist; devices of about 0.8 KB on 4 OSes and
about 240 versions, 15 % non-compliant, 1 % without `osVersion`. Median of 5
runs, each in a fresh (cold) process; peak RSS is the largest rise over the
post-setup baseline, sampled every 1 ms from a worker thread; heap is in use
right after the call, before a forced GC. Store paths drain `projectRows`
synchronously into an array, then run the checks; "longest sync" is the
longest single synchronous call (projection, one check, or the whole
`run-checks` step). Projection and checks run back to back without
yielding, so the realistic uninterrupted main-thread block is the wall
figure (up to 797 ms at 100,000 rows), not the longest single call. The
in-memory and `run-checks` scenarios generate their rows before the
baseline, so heap pages already committed then are reused and their RSS
deltas are lower bounds.

| Rows | Scenario | Wall ms | Longest sync ms | Peak RSS MB | Heap MB |
| ---: | --- | ---: | ---: | ---: | ---: |
| 10,000 | in-memory, 2 sign-in checks | 25 | 13 | +25 | +4 |
| 10,000 | in-memory, device check | 3 | 3 | +0 | +5 |
| 10,000 | cache projection + 2 sign-in checks | 71 | 50 (projection) | +36 | +8 |
| 10,000 | cache projection + device check | 31 | 28 (projection) | +15 | +13 |
| 10,000 | `chat_answer_rows` projection + 2 sign-in checks | 74 | 50 (projection) | +36 | +8 |
| 10,000 | `run-checks` transform, 2 sign-in checks | 38 | 37 | +26 | +7 |
| 100,000 | in-memory, 2 sign-in checks | 415 | 217 (IP check) | +90 | +89 |
| 100,000 | in-memory, device check | 20 | 20 | +16 | +29 |
| 100,000 | cache projection + 2 sign-in checks | 797 | 564 (projection) | +173 | +67 |
| 100,000 | cache projection + device check | 291 | 276 (projection) | +73 | +47 |
| 100,000 | `chat_answer_rows` projection + 2 sign-in checks | 698 | 473 (projection) | +172 | +50 |
| 100,000 | `run-checks` transform, 2 sign-in checks | 386 | 384 | +114 | +97 |

Findings were equal across in-memory, cache, answer and transform paths
(10,000: 3 user and 2 IP findings, 249 device groups; 100,000: 25, 25, 250).
At 100,000 rows the sign-in checks take 104-217 ms each.

Result against the thresholds: 100,000 rows stay under 2 s (worst 797 ms)
and 256 MB (worst +173 MB). The 200 ms main-thread limit is exceeded at
100,000 rows by every sign-in path as a whole (386-797 ms wall), by the
cache device path (291 ms wall), and by single calls: `projectRows` drained in one go (473-564 ms for sign-ins,
276 ms for devices), the `run-checks` step (384 ms) and one in-memory
sign-in check (217 ms). Flagged for the owner: per the rule above, chunking
or moving projection and checks off the main thread is a follow-up item.
Chunking the projection needs a read snapshot first, because `projectRows`
reads the live table and must be drained with no await between rows. 10,000 rows
stay under every limit (longest call 50 ms).

**B8b (2026-12-06, Neumann, uncommitted on b32b3987; revised after the
Astra and Fable reviews): Chat's Checks run in a worker thread.**
`row-projection.ts` now holds `projectRows`, `chatAnswerCollection` and the
SQL helpers they share with the store (predicates, field paths, `readJson`,
`utcIso`); it imports nothing at run time beyond Node. The store's
`projectRows` and `getChatAnswerCollection` call it on the store's
connection, so there is one copy of the SQL. `checks-thread.ts` holds
`evaluateChecks` (a projection drained, then `runCheck` per id) and
`checksInWorker`, which starts `checks-worker.ts` per resource request. The
worker opens the database itself with node:sqlite `readOnly`, loads only
`row-projection.ts` and `@openadminos/checks` (not the store or
`@openadminos/runtime`), and posts only the `CheckResult` objects and the row
count. Main keeps gating, the coverage inputs, the evidence rows and the
answer text. One worker at a time per answer (requests run in turn). Stop
terminates the worker; the turn then ends as stopped. A worker failure says
"The checks on <label> could not run: <reason> Nothing was evaluated. Ask
again; …".

Because rows are read off the main thread, main stamps what it based the
coverage on and compares after the evaluation, before any other branch. For
the cache the stamp is the snapshot id plus the refresh record (refreshedAt,
row count, pageLimitReached, tenantTotal), so an empty refreshed cache and a
cleared one differ (Astra). For an answer's live rows it is the collection's
time and row count, and gone reads as a change, so an expiry during the run
says "<label> changed while the checks ran …" instead of a result (Astra).
The agent `run-checks` transform stays in process: its rows are already in
memory from the Graph step, and copying 100,000 rows to a worker costs about
what the checks cost. Worker parity on every B7 fixture (12,000 rows, capped
window, devices) and on answer rows, abort, tenant and conversation
isolation, error mapping and both stamp races:
`electron/intune-chat/checks-thread.test.ts`.

Re-measured after the revision (same machine and data as above; "longest
sync" for worker runs is the longest main-thread event-loop stall, sampled
by a 1 ms timer; RSS includes the worker). `--built` runs the shipped
`dist-electron` worker; tsx runs the source. Before the revision the worker
loaded the store and runtime: 100,000 sign-ins took 916-965 ms and +256 to
+264 MB.

| Rows | Scenario | Wall ms (tsx / built) | Main-thread stall ms | Peak RSS MB (tsx / built) |
| ---: | --- | ---: | ---: | ---: |
| 10,000 | worker: cache + 2 sign-in checks | 105 / 105 | 1 | +54 / +38 |
| 10,000 | worker: cache + device check | 63 / 61 | 1-2 | +32 / +30 |
| 10,000 | worker: answer rows + 2 sign-in checks | 103 / 97 | 1-2 | +39 / +43 |
| 100,000 | worker: cache + 2 sign-in checks | 844 / 723 | 1 | +192 / +188 |
| 100,000 | worker: cache + device check | 326 / 287 | 1-2 | +109 / +102 |
| 100,000 | worker: answer rows + 2 sign-in checks | 722 / 669 | 1-2 | +192 / +190 |

The in-process figures in the same run were 726 ms / +173 MB (cache
sign-ins), 283 ms / +72 MB (cache devices) and 689 ms / +173 MB (answer
rows) at 100,000 rows. The main-thread block is now 1-2 ms (was up to
797 ms). A worker start costs about 8 ms and +9 MB in plain Node (was
115 ms and +79 MB). Shipped total time is within 0-5 % of in process, and
peak memory is about 15-30 MB above it. Everything stays under 2 s and
256 MB.

Packaged path: an asar holding the built `dist-electron` ran under Electron
42.8.1 (main process). The worker and `row-projection.js` loaded from inside
the asar, opened the database with node:sqlite, and returned results equal
to the in-process ones on 12,000 rows in 86 ms. No electron-builder package
was built.

### B9. In-app verification and docs (Semmelweis, Arany)

Status 2026-12-06: in-app rounds done (see the Execution log); SPEC records the results and known limits. No result is logged for item 4 (sign-ins part not granted); parity with the Sign-in failure explainer (item 2) cannot run until B5 is built. Agent READMEs are not changed because B5 and B5b are not built.

In-app, same setup as A8 (local models only):
1. "What stands out in failed sign-ins?" → Checks tables or "none in the
   covered window" with coverage; numbers equal a recount of the cached rows.
2. Parity: refresh the cache, then run Sign-in failure explainer and ask Chat
   "What stands out in failed sign-ins in the last 24 hours?". Compare
   coverage first: window from/to, row count, capped and interactive-only must
   match. Only when coverage matches are the check counts compared, and they
   must be equal. Mismatched coverage is a finding to explain (for example
   entries newer than the refresh), not a pass.
3. "What stands out in non-compliant devices?" → OS and version groups, equal
   to Compliance overview's check on the same coverage.
4. With the sign-ins part not granted (a profile copy without it), check 1 says
   not evaluated with the part named.

The test tenant probably has no group above the sign-in thresholds; findings
are then proven by fixtures, and the live round proves the "none" state and
parity. Docs (Arany): SPEC measured results (B8, B9), CHANGELOG lines ("Chat
runs Checks..."; "Sign-in failure explainer sends counts, not rows, to the
model"; "Compliance overview groups non-compliant devices by OS version"),
agent READMEs. Commit: `docs: record Checks measurements and the first slice`.

## Deferred (not built this round)

Hosted providers are out of scope this round (owner answer 10). The content
below is kept unchanged for a later round; nothing here runs now.

### A1. Hosted accuracy baseline (Semmelweis design, Neumann runner change)

Write paths: `apps/desktop/electron/intune-chat/eval/run-chat-cache-eval.ts`
(add `--provider lm-studio|claude-code|codex`, default unchanged),
`apps/desktop/electron/intune-chat/eval/score.ts` only if hosted output needs a
scoring fix. Raw results go to the session scratchpad, not the repo.

Steps:
1. Add the provider flag using the runtime adapters; `providerIsLocal` follows
   the provider. The synthetic tenant is the only data sent. This is the only
   change in the baseline commit.
2. Pin the baseline: record the commit hash (the flag commit on top of the
   pre-change code), the question ids (`--split all` as of that commit, list
   saved with the results), the fixture (`eval/fixtures.ts` at that commit) and
   the provider and model. Run three times per hosted provider: accuracy,
   code-written count, model calls, time per answer.
3. A6's comparison reruns exactly those question ids, that fixture and that
   model. Questions A2 adds (the list-size split) are reported separately and
   never mixed into the baseline comparison.

Acceptance: three runs per provider complete on the pinned commit; results
table with commit hash, question ids, fixture and model recorded in SPEC.
`node --test` of `eval/score.test.ts` passes.
QA: `cd apps/desktop && node --import tsx electron/intune-chat/eval/run-chat-cache-eval.ts --split all --provider claude-code --out <scratchpad>/a1-claude-1.json`
(expected: JSON with one result per question, no request to localhost model
servers). Needs the owner's choice of providers and models when resumed.
Commit: `eval: run the Chat cache eval against a hosted provider`.

Note for resumption: A2 has since changed the corpus and the large-result
path, so "pre-change" then means the commit before A6's gate changes, not
before A2.

### A6. Code-written answers for every provider (Neumann; Semmelweis eval)

Depends on A1 (baseline), A2 and A5 (D1 built). Write paths:
`apps/desktop/electron/intune-chat/agentic-loop.ts`, `service.ts`, their tests
(`local-model-accuracy.test.ts`, `answer-accuracy.test.ts`,
`chat-service.test.ts`, `agentic-loop.test.ts`).

Gate by gate:

| Gate | Today | Change |
| --- | --- | --- |
| `agentic-loop.ts` 908 `list: true` for "which" counts | local | every provider |
| `agentic-loop.ts` 1079 code-written count after coverage check | local | every provider; keep the voice, invalid-query, required-source and coverage guards |
| `service.ts` 2305 and 2946 `localCodeAnswer` | local | every provider, both send paths; "Always investigative" still keeps the loop |
| `service.ts` 2580-2581 computed fallback after a failed loop | local | every provider when the structured matcher matched; else hosted keeps `buildDeterministicAnswer` |
| `agentic-loop.ts` 1707-1708 prompt notes | local | keep local; extend only if the hosted run shows the same miss |
| `agentic-loop.ts` 508 reply schema | local | keep local (decoding constraint of local servers, not authorship) |
| `agentic-loop.ts` 1626 system prompt variant | local | keep; review wording that says "the host writes the answer" |
| `service.ts` 2539 compact budget, `LOCAL_FALLBACK_NOTICES` | local | keep local |

Steps: change the gates; switch A2 rule (c) on for hosted providers with the
threshold measured through A1's flag (hosted threshold below); rerun the pinned
A1 question ids, fixture and models three times per hosted provider; compare.
Status strip copy unchanged.

Acceptance: hosted accuracy on the pinned A1 questions not lower than the A1
baseline in any run; code-written share for hosted reported; same question
gives the same number for a local and a hosted provider on the seeded fixture
(new test in `answer-accuracy.test.ts`); all desktop electron and renderer
suites pass.
QA: `npm run typecheck`; `npm run test -w @openadminos/desktop`;
`npm run test:renderer -w @openadminos/desktop`; eval command from A1.
Commit: `chat: write computed answers in code for every provider`.

Risk kept with it: the coverage check is a list of rules, not proven complete
(SPEC 2026-12-05); A6 extends its reach to hosted answers. Mitigation: the
A1/A6 eval plus a probe of unseen questions per provider before A6 merges.
Hosted eval runs cost vendor quota.

### Hosted size threshold (former open question 13)

Size threshold for hosted providers (A2 rule c). Default: local only until A6;
the hosted value is measured with A1's provider flag on the list-size split
and switched on in A6.

### Checks UI and phrasing

A "Run checks" button on a result table, and recognition of phrasings outside
B6's closed list.

## Risks

- `service.ts`, `agentic-loop.ts`, `tools.ts`, `sqlite-store.ts`,
  `structured-question.ts`, `count-answer.ts` and `packages/agent-sdk/src/index.ts`
  are shared by several items; parallel edits will conflict. Follow the order
  above.
- Hosted paths are covered by mocked tests only this round; a real hosted
  provider may behave differently (for example in what it sends as memory).
- Retention: A4 keeps sign-in rows outside the cache for up to 24 hours. The
  purge must run at start, not only on a timer.
- Interactive-only rests on the `/beta` default; A5's constructibility check
  decides the wording.
- Free-tenant licence refusal, >10,000 rows, budget stops and 429 cannot be
  reproduced on the test tenant; they are verified by tests only.
- Live collection starts without asking; on a large tenant it can spend up to 5
  minutes of the shared reporting-API budget and slow a cache refresh running
  at the same time.
- Shared IPs (offices, VPN, NAT) produce check 2 findings that are not
  attacks; factual titles and the error-code evidence carry that.
- Chat/agent parity on a live tenant depends on the same window and refresh
  time; only fixture parity is exact.
- A new workspace package can be missed by the packaged build (B1 check).
- Local model rounds and evals share one local server; running them together
  fails requests ("Context size has been exceeded").

## Out of scope

Hosted model runs and hosted in-app rounds (see "Deferred"); fresh-context
analysis subagent; MAD outliers; text clustering; first-seen and rare-value
checks; per-actor audit burst (allowed later, not in the first slice);
after-hours or per-person habit checks (not allowed); community checks;
persistence to finding records; tenant-tunable thresholds; beta D30 summary and
`Reports.Read.All`; Entra ID Protection risk detections; live collection for
directory audits and Intune audit events; non-English copy or phrases; Nova
voice paths (voice keeps its current guards); write agents; Apple Foundation
model; multi-tenant dossier.

## Authorization boundaries

- No commit, push, PR, merge, release or tag without the owner's explicit
  approval. The commit lines above are proposals. The current branch
  (`chat/local-answer-gate`) has an unrelated uncommitted `CLAUDE.md` change and
  the two untracked research notes; preserve them.
- B5 and B5b wait for a published build that carries B4; publishing that
  build is a release step and needs the owner's approval like any other.
- No new Graph scope, no new external dependency, no telemetry.
- The service principal is read-only; no write prompts or write agents.
- No hosted model runs this round, in evals or in the app.
- Local models may run on this Mac with any runtime (owner answer 2). No
  change to the Llama app, the local runtime's user config or model settings unless the
  owner asks; nothing hardcodes a model setting.
- Temporary evidence (debug logs, eval JSON, profile copies) stays in the
  session scratchpad and is removed after the round.

## Open questions for the owner

Only names remain open; code carries `TODO(ugur)` until answered, and work is
not blocked.

1. File name of the size-threshold module under
   `apps/desktop/electron/intune-chat/`. Default: `result-size.ts`.
2. Manifest name of the Graph-step time-window setting. Default:
   `window: { field: createdDateTime, hours: 24 }` on the graph step's
   `settings`.
3. Copy for the re-read line when no context was kept. Default: "The earlier
   list was not kept, so this re-read the current data."

## Execution log

Mode: execute. Branch `chat/large-results-checks` (from 456725d0), local
commits only, no push/PR/release (owner, 2026-12-06). Per item: Neumann (or
Arany for docs) implements uncommitted, Fable and GPT-6.2 Astra low review the
diff, Baross commits after approval. End-to-end in the app on the real tenant
with the local Qwen3.5-4B only. B5/B5b stop before merge: they need a
published build carrying B4.

- 2026-12-06 planning docs committed: dea2e18d, 6df7f9fa, 52884410.
- 2026-12-06 A0 + B0 (SPEC): in progress (Arany).
- 2026-12-06 A0 + B0 committed 69621209 (Fable approve_with_notes, Astra object → fixed). todo.md pointer left for A9.
- 2026-12-06 B1 committed 64db3a34 (Fable approve_with_notes, Astra object → round 2 approve).
- 2026-12-06 A4: round 2 Astra object (restart path could delete another tenant's rows) → fixing. A2, A3, B2 in progress.
- 2026-12-06 A2 implemented, uncommitted (Neumann). Evidence: `result-size.test.ts` (rules a-d, capped-window
  count, sentinel test in both turns for the local 4B path and a mocked hosted path, with a hosted capture
  control), `local-model-accuracy`, `answer-accuracy`, `chat-steps.e2e`, `agentic-loop`, `tools` unchanged in
  result; electron typecheck clean. List-size measurement, Qwen3.5-4B Q4_K_M (unsloth GGUF), Llama app with
  llama.cpp 1.1.1, ctx 65,536, `--split list-size`, three runs: 10/25/50 rows right 3/3, 100/200
  wrong 3/3 (one 50-row page read). Passing 50-row reads estimated 3,251-3,801 tokens, failing 100-row reads
  5,802+; threshold fraction 0.058 for the up-to-5B class (limit 3,801 tokens at 65,536). 6-15B and >15B
  classes unmeasured (`TODO(ugur)`). SPEC entry left for A9.
- 2026-12-06 A4 committed 36aa6d8a (Astra 3 rounds: tenant binding, restart ownership). B3 committed 927d8c38 (prototype-path fix). B2 committed a9008341 (Astra 4 rounds: capped lower bound, tied timestamp, asked-window filter, field check on in-window rows).
- Waiting: A3 round-1 fixes (token before pacing, full Retry-After, one event per cooldown, wiring test); A2 (4B measurement). B4 waits for A3 (shared agent-sdk index.ts); A7/B6 wait for A2/A3 (service.ts, tools.ts).
- 2026-12-06 A2 implemented; 4B threshold 0.058 of context. Fable round 1 object (F1 correction hints, F2 re-read leak, N1 filters form) → fixed; Astra review pending (Codex quota until 13:58). A3 round-2 Astra object (timer overflow) → fixed; Astra round 3 pending quota.
- New items from A2 review, owner decided: A2b OpenAI-compatible/LM Studio adapter reports the context window (packages/runtime; needed for rule c in the app, before A8). A2c answer-pack path follows the large-result rule (service.ts; after A3). A2d cache schema omits values of identifying fields (cache-schema.ts). Flag 4 (computed device answers put names in content) goes to A7.
- 2026-12-06 ~12:45 Codex quota ran out; owner: continue with Claude only. Second reviewer is now a Claude (Opus) Deák instead of Astra.
- Committed after Fable approval: A3 2a91003a + e8532c8a, A2b 4ed2da92 (agent-run preflight stays off by owner decision), A2d 15a624b2, A2 a136b8eb (4B threshold 0.058).
- In progress: A7 cache part (incl. A2 flag 4), B4. Next on service.ts: A2c, then A5, then A7 live part, then B6.
- 2026-12-06 B4 committed 675c2734 + d489a129 (Opus object → fixed: run-checks only on Graph step output; hours ≤ 720). A7 cache part committed c0e425f9 (Fable+Opus, 4 rounds: pin applied flag, direct answers honour pin, pinned pack over all pinned ids, partitive "of these", log coverage wording; flag 4 fixed with rule c).
- In progress: A2c (answer-pack follows large rule), B8 (perf). Next on service.ts: A5, then A7 live part, then B6.
- 2026-12-06 B8 measured (see B8): limits met at 10k; at 100k time and memory met, single calls 217-564 ms exceed 200 ms. Owner: accept as a known limit now; follow-up B8b moves projectRows + checks to a worker thread after the e2e. Record in SPEC at B9/A9.
- 2026-12-06 B8 script committed e7302b15. A2c committed 7281d136 (with the A7 not-kept-line regression fix; Fable 3 rounds + Opus 2 rounds; owner decisions on rule a for incomplete data and "these" after a large answer). A5 in progress. Then A7 live part, B6, B7, A8/B9 e2e (4B), A9/B9 docs, B8b worker thread.
- 2026-12-06 afternoon: Codex back; owner asked Astra to re-review all items. A3 approve. Follow-ups committed: A2d IPv6 ac63b47b, B4 resource provenance f7caf10b. A5 committed 97aa6a63 (Fable + Opus + Astra, 5 Astra rounds: exactness at both ends, commit order, sub-second bound, no slack, explicit bounds kept; owner: existing Stop, keep search_text, free tier = unknown). In progress: one batch fixing Astra findings on A2 (sorted first read, grouped re-read), A2b (abort signal), A7 (ids captured at read, re-read line only after a successful read), A2c (no breakdowns for withheld, covered zero).
- 2026-12-06 Astra follow-ups committed: 31f04d4d (A2), b3617a23 (A2b), 1089779c (A7), 020d5417 (A2c) after 3-4 rounds with Astra + Fable. Owner: department/officeLocation are categories, companyName identifying (fix in progress). Next: B6, B7, A7 live part, A8/B9 e2e (4B), A9/B9 docs, B8b.
- 2026-12-06 committed: 2cc68228 (department/officeLocation categories), 5baf19ab (A7 live), cf0d40e9 (B6), 602eadbe (B7).
- 2026-12-06 A8/B9 e2e on the real tenant, Qwen3.5-4B Q4_K_M, 65,536 ctx, 3 runs each: PASS live 30-day count (209 rows = recount), Stop (partials = recount), Checks (0 model calls), live "these" pins, Chat device Checks compared with the existing Compliance overview agent's output (B5b not built); no row values in 35 checked model calls. Graph /beta signIns accepts createdDateTime ge/le + $orderby desc + $top 1000; all rows isInteractive=true. FAIL: D1 "which users failed" counted rows as users (callCoverage without groupBy); D2 "list all sign-ins in 30 days" no table but answer claims one; D3 deterministic device list stores no pin context; D4 raw "status.errorCode neq 0" in copy; D5 live pin read told "7 days" window; D6 explainer reads latest 200 failures not 24 h (B5 not shipped yet). Not testable on this tenant: 500+ rows, changed-cache line. Evidence: session scratchpad e2e/.
- 2026-12-06 committed e2e fixes 4514f90d..1df29d55 (D1–D5) and a3524df4 (one paged query instead of daily slices; 1 request for a 209-row tenant). E2E round 2 (HEAD 1df29d55, 4B, 3 runs): D1–D5 PASS; servicePrincipals 849 rows: code table, 0 row values to the model, over-500 re-read line PASS; Stop and Checks PASS. New: D6 "Summarize that answer" after a large SP list reads 25 rows with values and replaces the 849-row pin; D7 count-only live answer stores no pin, "these" reads the cache with "7 days"; S3 summarize claims 7-day coverage; W1 model quotes raw field names; U1 new chat with live collection shows nothing until reopened, leading to overlapping collections. Evidence scratchpad e2e2/.
- 2026-12-06 committed round-2 fixes e8d3d755 (D7), 8a5d722e (D6, S3), b8f7723c (W1 labels), 45ae315b (U1 guard). E2E round 3 (HEAD 45ae315b, 4B, 3 runs): live 30-day count 16.6–35.4 s (one Graph request 11.5–15.8 s; was 56–73 s), 210 rows = recount, 0 row values in 21 model requests; D6, D7, S3, regression PASS; W1 partial (4/21 model answers still use raw names, was 16); U1 normal flow PASS in 14 new-chat runs, blank transcript only after a renderer reload mid-run (renderer stream listener lost; main completes and persists); D8 the in-flight refusal shows a raw "Error invoking remote method…" prefix. Evidence scratchpad e2e3/.
- Follow-ups recorded: renderer re-attach to a running answer after reload (U1-reload); graph_get and voice paths bypass the large-result rules (Opus note); W1 model wording; B8b worker thread; hosted A1/A6; B5/B5b after a published build.
- 2026-12-06 in-app check (Haiku observer, 4B, 2 runs each, changed behaviour only): re-attach after renderer reload PASS (progress, answer, Stop after reload); Checks via worker PASS ("Run checks on these devices" → 2 findings; "Run checks on users" → fixed message; renderer timer gap ≤20 ms).
