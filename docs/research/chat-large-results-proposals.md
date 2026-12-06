# Chat large results: owner decisions and proposals (draft, 2026-12-06)

Planning only. Builds on `chat-large-results-small-models.md` and its two
reviews (Fable, GPT-6.2 Astra low; both approve_with_notes). Nothing here is
implemented or in SPEC.md yet.

## D1. Large results and the 30-day window (owner decided)

Decision: change SPEC. When a result is large, Chat only reports it: code
writes the count, the window actually covered and the table, and the model
does not read the rows. Processing the rows (analysis, "what stands out")
happens only when the admin asks for it separately. Needs heavy testing.

Open for the plan:
- What "large" means (question shape and completeness first, bytes second;
  measured per model on the accuracy suites, not taken from a paper).
- Live collection beyond the 7-day cache for log resources: paged `$filter`
  on the event time, no `$count` on signIns, 1,000 rows per page, five
  requests per ten seconds. Designed states for progress, cancel, 429,
  retention shorter than asked (Free tenants keep 7 days), and a partial
  count that is never shown as a total.
- Alternative or complement: `getAzureADApplicationSignInSummary(period='D30')`
  (beta, new scope `Reports.Read.All`), server-side per-app counts.

## D2. Should hosted providers also get "code writes the answer"? (proposal)

Today (`agentic-loop.ts:1075-1079`) code writes the answer to a covered count
only when the provider is local. With a hosted provider (Claude Code, Codex,
Azure OpenAI) the model receives up to 50 rows and words the answer itself,
so those rows are sent to the vendor.

Proposal: use the same path for every provider. Code writes counts, tables
and the query description; the model plans the query and adds at most a
framing sentence.
- Fewer tenant rows leave the device with a hosted provider (only the
  metadata and the short preview the model uses to verify its query).
- One answer path to test instead of two; the same question gives the same
  number whichever provider is selected.
- Cost: hosted models lose some freedom in wording, and the status strip must
  keep saying exactly what was sent (the preview rows still go out).
- Trust messaging is an owner decision under CLAUDE.md, so this needs an
  explicit yes.

## D3. What a follow-up runs on (proposal)

Example: "Which Windows devices are non-compliant?" lists 12 devices. A
refresh runs, then the admin asks "Which of these are older than two years?"

- A. Re-run the saved query on the current cache. Current data, but "these"
  may now be 13 devices, not the 12 the admin saw.
- B. Pinned ids: work on the exact 12 rows shown. Matches what the admin saw,
  but can be stale. `ChatResultContext` already does this for managedDevices
  (up to 500 ids, `structured-question.ts`).

Proposal: B when the follow-up points at the shown result ("these", "of
them", "the first five"); A when it asks a new question or changes criteria
("and the macOS ones?"). If the cache was refreshed in between, the answer
says so in one line ("1 device was added since that list; it is not
included"). Never change the set silently. Above the pin cap, fall back to A
and say so.

## D4. "What is suspicious in these sign-ins?" (proposal)

Proposal, in order:
1. Deterministic analysis first. A fixed set of read-only checks computed in
   code over the cached or live window, each with evidence rows:
   - failures grouped jointly by errorCode + app + user (composite group-by,
     which `count_cached` cannot do today);
   - many failures for one user in a short window (brute force) and one IP
     failing for many users (password spray), with 15-minute buckets;
   - first-seen country, IP or client app per user within the window;
   - legacy authentication and Conditional Access failures.
2. Ship it as a read-only agent ("Sign-in review"), not a free Chat subagent.
   Agents already need an LLM step (SPEC "Every agent invokes the LLM at
   least once"); here the model only reads the ranked findings table and
   writes the headline, never the raw rows. Chat answers "what is
   suspicious" by offering or starting this agent, so the same checks run
   every time and the result lands in run history.
3. A fresh-context Chat subagent with analysis tools comes later, only if a
   benchmark (fixed checks vs one model pass vs subagent: missed findings,
   unsupported labels, latency) shows it finds what the checks miss. Same
   active model, same consent checks, no MCP or web tools.
4. Entra ID Protection risk detections where the tenant is licensed (P2):
   needs a new scope; not checked yet.

Rule for all three: the model may label findings but may not write numbers;
"suspicious" wording stays factual ("37 failures for one user in 15
minutes"), not "attack".

## Review outcome (2026-12-06, Fable and GPT-6.2 Astra low)

Both agree with every proposal, with changes. Points to carry into the plan:

- D1: the decision covers question coverage and collection completeness first,
  then a per-model size threshold. Collect newest first in `createdDateTime`
  slices so the covered window is contiguous; record the asked interval, known
  retention and why collection stopped. The API budget is about 30,000 rows per
  minute, shared with cache refresh, and the cache keeps 10,000 rows, so a row
  and time budget and a home for rows beyond 10,000 are needed. Tenants without
  P1 need a licence state (reportedly refused by the API; unverified). v1.0
  signIns returns interactive sign-ins only; counts must say so. The beta D30
  summary is a separate, consented per-app option, not a filtered answer.
- D2: the premise was incomplete. Either provider can receive tenant values
  (groups, names, list rows). Local-only gates also sit at `agentic-loop.ts`
  508, 908, 1707 and `service.ts` 2305, 2946. The gate came from small-model
  misstatement only (commit 296143f5). Extend across providers with the same
  coverage, voice, error and required-source guards, after D1, after a hosted
  accuracy run. Status strip copy stays; "preview only" may be claimed only if
  every send supports it.
- D3: the split is already made in code by regex (`structured-question.ts`
  243-246, 375-463), keep it there. `ChatResultContext` covers managedDevices
  only and lacks display order and cache revision. Unmatched "these" follow-ups
  must pass the pinned ids or say the set was re-read. Over the cap, keep the
  current behaviour (ask, offer a fresh query) instead of falling back silently.
- D4: order confirmed. Reuse `agents/sign-in-failure-explainer` (v1.2.0, P1,
  `AuditLog.Read.All`) instead of a new agent; it currently sends 20 raw rows
  and lets the model write counts, against the rule above. Agent transforms are
  single-field (`packages/runtime/src/agent-template.ts` 1175-1187), so composite
  group-by, time buckets and distinct counts need new transform kinds or one
  shared code module used by Chat and the agent. All checks are computable from
  the cached signIns fields (`planner.ts` 1161-1183); first-seen must state its
  7-day baseline. P2 risk detections partly exist as `agents/risky-sign-in-triage`.

## Owner decisions (2026-12-06)

1. 30-day sign-ins: paged live collection only, with the existing
   `AuditLog.Read.All`. No beta D30 summary, no new scope.
2. Live results over 10,000 rows go to a temporary local store bound to that
   answer, with a row and time budget; deleted with the conversation or on
   expiry; the cache is unchanged. Hitting the budget gives a partial result
   stated as partial.
3. Code writes counts, tables and the query description for every provider,
   after D1 and after a hosted accuracy run. Status strip copy stays.
4. A "these / of them" follow-up that no pattern matches works on the pinned
   ids of the shown result and says if the cache changed since; without
   pinned ids it says the set was re-read.
5. D4 rejected as too sign-in specific. The owner asked for a general
   solution or a library of checks instead. Draft below (D5).

## D5. General analysis: a check library (draft, under review)

Three layers, all deterministic below the model:

1. Primitives (one shared code module, resource-agnostic, used by Chat and
   agents). Each takes rows plus field names and returns numbers and evidence
   row ids:
   - composite group-by over several fields, with missing values counted apart;
   - burst: count per key per time bucket above a threshold;
   - fan-out: distinct count of one field per key (one IP, many users);
   - first-seen / rare value per entity against a stated baseline window;
   - outlier against the entity's own or the population's baseline
     (median and MAD, no model);
   - free-text template clustering (numbers, ids, GUIDs masked; Drain-like).
2. Checks: declarative definitions (manifest-style, versioned, with
   fixtures), each one primitive plus parameters, bound to a resource and
   its required fields, scopes and licence tier. Examples:
   - signIns: failure burst per user (15 min), password spray (failures per IP
     across users), first-seen country per user, legacy client use,
     Conditional Access failures grouped by policy;
   - managedDevices: non-compliance clustered by OS + policy, sync gaps per
     model or OS version;
   - directoryAudits / Intune audit events: actor burst, rare operation per
     actor, after-hours changes;
   - apps / service principals: credentials expiring, unused with rights.
   Community-contributable through the registry like agents; a check runs
   only when its resource is cached or its service connected in the active
   organization.
3. Consumers:
   - Chat: "what stands out in these" runs the checks that apply to the
     resource of the current result set (or handle), code renders a ranked
     findings table with evidence links; the model writes at most a framing
     sentence and may label findings, never write numbers.
   - Agents: a new transform kind runs a named check pack;
     `sign-in-failure-explainer` and similar agents become pack consumers
     instead of sending raw rows.
   - Findings persist through the existing SQLite finding records
     (fingerprint, acknowledge/snooze/resolve), so repeat runs show what is new.
4. Later, benchmark-gated: a fresh-context subagent may compose primitives
   ad hoc (it picks primitive and parameters, code runs them), measured
   against the fixed packs on missed findings, unsupported labels, latency.

Open: names (module, check manifest, transform kind) are owner decisions;
where check definitions live (repo `checks/`, inside agent packages, or the
registry index); whether thresholds are tenant-tunable.

### D5 review outcome (Fable approve_with_notes, Astra object)

Both keep the direction (one shared deterministic engine; SPEC already has
that precedent for the RBAC auditor and Chat). Agreed changes:

- One primitive, not six: a grouped aggregate over a field tuple with a
  predicate, an optional time bucket, count and distinct-count measures and a
  threshold. Burst and fan-out are parameters of it. Defer MAD outliers, text
  clustering; first-seen needs a minimum prior history, not only a stated
  baseline.
- Every check returns findings, "none in the covered window", or "not
  evaluated" with a reason and recovery (scope, licence, field omitted,
  baseline too short, cap hit, expired handle). Every result carries its
  coverage (window, rows, cap, interactive-only).
- Inputs bound to organization, service, resource, cache revision. Gating
  derives from `services.ts` and `requiresEntraTier`, not per-check scope lists.
  A transform takes `source` and never fetches.
- Factual observational titles with the threshold shown ("failed sign-ins
  for 9 users from one IP in 15 minutes"), no "password spray", no model labels
  in v1.
- Fix the examples: managedDevices has no per-policy outcome; servicePrincipals
  lack activity and role data; CA policy detail needs `Policy.Read.All` and is
  an array; credential expiry overlaps `filter-by-age`; after-hours needs a
  timezone and working hours nobody stores.
- No persistence to finding records in v1 (store keys on tenant + persona +
  assessment and fingerprints the whole run). No community checks in v1
  (built-in only; registry trust boundary).
- Project only the named fields in SQL; measure at 10,000 and 100,000 rows.

Differ on the first slice: Astra wants sign-in failures by app + error code and
non-compliant devices by OS + version, from Chat and the failure explainer.
Fable wants failures per user per 15 min, failing users per IP per 15 min and
directory changes per actor per hour, Chat only.

### D5 owner decisions (2026-12-06)

1. First slice: three built-in checks, run from Chat and from
   `sign-in-failure-explainer`, proving both consumers get the same number:
   failed sign-ins per user per 15 minutes; users failing sign-in from one IP
   per 15 minutes; non-compliant devices by OS and version.
2. Audit checks: only a per-actor burst with a plain threshold. No
   after-hours or per-person habit checks (worker-monitoring boundary).
3. Thresholds are fixed, documented defaults in v1 and always shown in the
   table; tenant tuning only if real use calls for it.
4. Name: "Checks" (`@openadminos/checks`, transform kind `run-checks`, UI
   "Checks").

## Plan open questions, owner answers (2026-12-06)

Plan: `tasks/chat-large-results-checks-plan.md`.

- Device-check agent consumer: `compliance-overview` (adds `osVersion`).
- Local models on the maintainer's Mac: the old ban in `tasks/lessons.md` is
  lifted fully; local measurements and in-app local rounds run there.
- Thresholds 10 / 8 / at least 1; ids `signins.failures-per-user-15m`,
  `signins.failing-users-per-ip-15m`, `devices.noncompliant-by-os-version`.
- Explainer gets a 24-hour graph-step time window. Its model names findings by
  title and never restates counts.
- Failed sign-in = `status.errorCode` not 0, error-code split in evidence.
- Temporary store `chat_answer_rows`: 24 h, 100,000 rows, 5 minutes, all live
  rows. Live collection starts by itself past the cache window; sign-ins only.
- Size threshold in a new module per model size class, not `model-fit.ts`.
- Hosted providers are out of scope for this round: hosted baseline, code
  answers for every provider (owner decision 3) and the hosted threshold are
  deferred. Suppression stays provider-agnostic in code, mocked tests only.
- App development is English-only. Checks trigger v1: closed English phrase
  list; a button and broader phrasing are deferred.
- Over 500 pinned rows a follow-up re-reads current data and says so in one
  line (corrects the earlier "ask and offer" assumption; no such state exists).

## Execution decisions (2026-12-06)

- Auto mode: the answer-pack path for small local models (1-6B, which skip the
  tool loop) follows the same large-result rule; small results are unchanged.
- Cache schema in the system prompt never enumerates values of identifying
  fields (names, UPNs, e-mail, ids, IPs, device names); category fields keep
  their values for filter writing.
- Answer pack, uncovered question on incomplete data (e.g. capped sign-in log):
  rows may go to the model within the model's row budget, and the answer says
  the data is incomplete; over the budget only metadata goes (same as the
  tool loop's rule a). Decided 2026-12-06.
- A "these" follow-up after a large code-written answer is a separate request:
  covered → code answers on the pinned rows; not covered → pinned rows go to
  the model only within its row budget, otherwise metadata, and the answer says
  so. Decided 2026-12-06.
- department and officeLocation are categories (listable in the schema up to
  10 values, usable as group keys for large results); companyName stays
  identifying. Decided 2026-12-06.
- Checks: the A7 live part is built before the e2e, so "these" after a live
  answer means exactly the rows shown. Checks tables get their own title field.
  A detected "free" tier does not block checks (treated as unknown, as for A5).
  Later idea (not planned yet): collect important tenant facts (licences etc.)
  reliably instead of inferring them. Decided 2026-12-06.
