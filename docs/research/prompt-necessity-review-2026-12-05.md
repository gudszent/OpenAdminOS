# Prompt necessity and sufficiency review

Date: 2026-12-05 · Read-only, no code changed.

Question: is every element of the text the app sends to a model useful and consumed by the code, and does the code depend on anything the prompts leave out?

**Result: no.** About 15% of the local Chat system prompt can go without changing what the model can do, and a further 25% depends on a shorter tool listing that needs an eval run. The review also found defects where a prompt is refused, starved or contradicted before the model can answer. They are listed first because they cost more than the wasted tokens.

## How this was checked

1. GPT-6.2 Astra (Codex, high reasoning effort) reviewed the tree at `fc575a4c` (`chat/local-model-accuracy`).
2. Four independent passes then verified one surface each: the Chat tool loop, Nova and voice, registry agents and the draft generator, and tool descriptions with the deterministic answer path and provider adapters. Each ran the real builders with a recording fake model where that was possible.
3. The cited lines of every finding below were read again in the source.
4. Astra then reviewed this document and the proposal against the source. Its corrections are applied below and listed under "Second review".

The checkout moved during the review: it is on `chat/local-answer-gate` at `d4afade5`, twelve commits ahead of `fc575a4c`, with uncommitted edits by another session in `agentic-loop.ts`, `tools.ts`, `reply-schema.ts`, `sqlite-store.ts` and `count-answer.ts`. Line numbers are for `d4afade5`; in the working tree `agentic-loop.ts` is shifted after line 1062. Locate text by the quoted function or string.

No live model or tenant was used. Token counts use `estimateTokens` (`packages/runtime/src/prompt-fit.ts`), which overestimates by 3% to 43%. Effects on answer quality are not measured.

## Measured request sizes

Local text Chat, Qwen3.5-4B, one planned resource, captured from `runAgenticChat`:

| Request | System prompt | Estimated tokens |
|---|---:|---:|
| Local text, tenant question | 14,099 characters | 3,959 |
| Local text, docs question | 6,585 | 1,835 |
| Local voice, tenant question | 9,844 | 2,776 |
| Hosted text, tenant question | 14,104 | 3,961 |

With three planned resources the tenant prompt is about 15,900 characters. The `compact` budget changes retry limits only; it does not change one character of prompt text.

Largest fixed blocks in the tenant prompt:

| Block | Characters |
|---|---:|
| Tool listing, full (`toolDefinitionsForPrompt`) | 6,323 |
| `buildIntuneChatSystemPrompt` | 2,420 |
| Fixed cache-query rules (`agenticSystemParts`) | 1,586 |
| `AGENTIC_TOOL_PROTOCOL` | 916 |
| managedDevices hint | 724 |

Other fixed sizes: compact tool listing 1,770 (voice only); `novaCommandInstructions` 4,066 bytes; `deterministicChatSystemPrompt` for local voice 2,868; hosted Nova session instructions 6,340 to 6,638; manifest generator system 10,112; `MCP_QUERY_WRITER_SYSTEM` 1,059. With Splashtop connected the listing grows by 4,923 plus 468 of rules, and with Sophos by 1,265.

The local reply grammar is 92,097 bytes per call. It is sent as `format` (Ollama) or `response_format` (OpenAI-compatible), so it constrains output and is not prompt context.

One tool result with 14 rows adds 5,216 characters to the next prompt. About 300 of them are envelope: the call echoed a second time, `snapshot.scopeSet`, `pages`, `label` and the parsed `filters`. `timestampNote` is already stripped before the observation is written (`agentic-loop.ts`, `timestampNote: _timestampNote`).

## A. Defects: the prompt is refused, starved or contradicted

Each was reproduced by a run or read at both the prompt text and the consuming code.

1. **Observation trimming can remove every row.** `trimObservation` (`agentic-loop.ts`) applies one `entries` limit to object keys and array items alike, and `rows` is the last key of a cache result. A default `query_cache` on `signIns` (25 rows, 57,580 characters) reached the model as 664 characters with no `rows` key, still saying `"returnedRows":25`. The identical call is then refused ("You already ran …"), because `answeredCalls` is cleared by `trimTurns` and `refresh_resource` but not when one observation is trimmed. Allowing the retry alone would repeat the loss; the trim has to keep the counts and some projected rows together.
2. **Nova's command classifier cannot run on Apple Foundation.** The instructions are 4,066 bytes and the preflight budget is 3,000 (`state.ts`, `classifyNovaCommand`). The refusal is swallowed (`nova.ts`, `catch { command = { kind: "clarify", reason: "unavailable" } }`), and the user hears "I could not reliably interpret that request." Any request that misses the regex fast paths ends there, for example "Are my devices compliant?". This breaks the no-silent-failures rule.
3. **Model-written tenant answers cannot fit on Apple Foundation voice.** The loop's system is at least 8,264 bytes against 3,000; the fallback `deterministicChatSystemPrompt` is 2,868 of the same 3,000. Two tenant questions gave zero model calls and status `failed`. Only code-written answers, the no-organization path and screen questions work.
4. **The voice loop has little room for evidence.** Its fixed system is 8,264 bytes with no planned resource and 12,660 with six, against 12,000. With two planned resources 1,160 bytes remain for the question, transcript and observations. A 500-row list result arrived as 591 characters with `totalCount` only.
5. **Voice reports documentation it did not send.** `runAgenticChat` registers all 12 retrieved passages, `buildVoiceLoopPrompt` sends at most two and can drop both, and `citations.sources.slice(0, consultedSources)` returns all 12.
6. **The Office planner never receives the handoff question.** `taskContext` sets `context.question` (`office.ts`); the request in `state.ts` serializes only `tenantId`, `evidence` and `conversation`. `handoff.reason` is not sent either. The planner chooses workflows without the finding that triggered it.
7. **Host instructions sit inside data fences**, where `TENANT_DATA_INSTRUCTIONS` says never to follow them:
   - `agents/intune-device-posture-auditor/agent.mjs` `buildPrompt` ("Write a compact report with these sections"); the broker fences the whole `prompt`.
   - `task.question` in `team-script-draft` and `team-evidence-review`: the host writes it, but `template-engine.ts` trusts only `settings.`, `descriptor.`, `ctx.` and `task.instructions`. The question embeds a finding title (`office.ts`, `Investigate ${f.title}…`), so the fix is to separate the host's directive from the title and keep the title fenced, not to trust the whole string.
   - The deterministic answer pack: `timestampInstruction`, `computedResult.rule`, `compaction.rule`, `sampleRowsNote`, `deterministicFindings[].note`, and `voiceContext` in voice (`service.ts` `buildAnswerPrompt` fences everything except `question` and `instruction`).
8. **The Nova profile is clipped by twice the overage** (`nova-profile.ts`, `clip(over * 2)`). On Apple Foundation 900 characters of instructions become none where about 440 fit. On the no-organization path a profile between 3,000 and 8,000 bytes is shortened without the notice.
9. **A non-exact approval drops the pending preview.** Only eight exact phrases match the fast path (`nova-command.ts`). "yes, go ahead" reaches the classifier, whose `reason=approval` is always rewritten to `ambiguous`, after the preview was cleared.
10. **The local grammar and the prompt disagree on what can be written.**
    - `filters` is described in both listings and in an error text (`tools.ts`), and the grammar allows `where` only (`reply-schema.ts`, `additionalProperties: false`). `gt`, `gte`, `lt`, `lte`, `in` and `startsWith` are taught only as `filters` operators, although all six work inside `where`.
    - `select` offers `@odata` in place of `@odata.type`; the executor rejects it.
    - On count questions the cache-read branches of the grammar offer `count_cached` only (other tools and a matching sorted read stay available), while the kind example, the malformed-reply repair and the evidence example all show `query_cache`.
    - When no resource is typed no grammar is built, so a local model can also run unconstrained; the text has to follow the contract of the actual turn.
    - The protocol asks for a fenced JSON block; the grammar emits the bare object.
    - `limit` is "hard-capped at 50" in the listing, 200 in the grammar, 50 in the handler.
11. **The tool listing contradicts the count rule.** `query_cache.select` says "For counts use select:[id] and limit:1"; the fixed rules and `count_cached` say to count with `count_cached` only. `list_cached_resources.staleAfterHours` says "Defaults to 6 hours"; the handler uses the per-resource TTL.
12. **Registry agent prompts state things the data does not support.**
    - `dormant-app-registrations`: "Created-age groups overlap; do not add their counts". The groups are disjoint (`agent-template.ts` breaks after the first match). `find-inactive-devices` labels the same disjoint bands ">=".
    - `sign-in-failure-explainer`: "in the last 24 hours" with no time filter in the query; the paginator reads retained failures up to its safety ceiling.
    - `risky-sign-in-triage`: the roll-up asks for "Highest-priority users" and receives `{text, model}` per item with no user in it.
    - `stale-guest-cleanup`: up to 50 per-guest rationale calls whose output the write step never references. `definition.result` names them as `perGuestRationale`, but that block is rendered only by `runAgentTemplate`, which refuses write agents.
    - `when: ctx.llm.available` on two manifests is read by no code; the runtime throws where the SDK comment says the step is skipped.
13. **The manifest generator teaches features the runtime ignores.** `inputs` on an LLM step is read by nothing, so `{{ inputs.devices }}` renders empty. A map-only LLM agent fails the top-level validation the generator's own rule leads to. Scheduled triggers are taught and not run. The one-write-step limit and the write step's `settings.summary` are never stated.
14. **The MCP query writer works blind.** It sees `earlierResults.slice(0, 20)` of an append-only list across all servers, so once 20 results have accumulated it sees none of the new ones it is told to copy a link from. The host limits (500 characters per string, 20 list values, 2,000 serialized) are not told. A refused query is retried with the same input at `temperature: 0`.
15. **`graph_get` drops input silently.** Query keys outside six names are skipped, and `$filter` is cut at 600 characters (other values at 300) and sent as a different filter. The full listing names the six keys; the length limits and the fact that a key or value was changed are stated nowhere.

## B. Text the model cannot act on

All in the local text Chat tenant request unless stated.

| Text | Characters | Why it is dead |
|---|---:|---|
| Answer-pack rules in `buildIntuneChatSystemPrompt` ("For any question about how many, use tenantTotal…", "When cachedRows is below…") | about 700 of 858 | `breakdownsCoverAllCachedRows`, `selectedRows`, `sampleRows`, `cachedRows` and `breakdowns` exist only in the deterministic pack (`planner.ts`). `tenantTotal` and `pageLimitReached` do reach the loop inside `snapshot`. |
| Read-only rule, four imperative statements | about 270 of 410 | One complete rule is enough, as long as it keeps the redirection to installed write agents; the listing says "GET only" twice more. |
| Answer style, twice | 62 | Same rule in `state-helpers.ts` and `agenticSystemParts`. |
| `next` follow-up instructions and `FOLLOW_UP_SCOPE` | 305 | `followUps` keeps `next` only when the question is docs-only. A question classified as docs in its first reply does use it, so the text belongs in `kindProtocol`, not in the tenant protocol. |
| `filters` descriptions | about 360 | Not emittable under the local grammar. |
| "Source names: name a source only when its tool ran…" | about 150 of 223 | The local-index and citation-number detail is unused on tenant questions with no documentation or MCP source. A short attribution rule stays, because it also covers turns where no source ran. |
| `Provider: …`, "Every tool call is visible to the admin…" | about 100 | Read by no code; `ANSWER_META_RULE` forbids mentioning the provider. |
| On docs-only questions: cache-query rules and pack rules | 1,586 + 1,214 | The docs listing has no cache tool. The malformed-reply repair still shows a `query_cache` call on `managedDevices`, and a tenant tool call upgrades the question to the full 14,099-character prompt. |
| Voice: `next` protocol, pack rules, managedDevices and mobileApps hints | about 300 + 860 + 1,100 | Nova never reads follow-ups; only the users hint was removed for voice. |
| Per tool result: the echoed call, `scopeSet`, `pages`, `label`, parsed `filters` | up to about 300 each | Repeats the model's own previous turn. The echo must stay when the host changed the parameters (a written MCP query, an added `list:true`, normalized filters). |

Elsewhere:

- **Deterministic path.** The system says "only from the retrieved tenant context" while documentation passages and citation instructions are added to the same request. "check the unfiltered count first" cannot be acted on without tools. `writeIntentDetected` is always false. `compaction` (332 characters) is cited by no instruction. The multi-tenant summary reuses a system prompt of which 1,419 of 2,420 characters name keys absent from its data, and sends pretty-printed JSON.
- **Nova hosted session.** "A result means finished" is stated three times plus an appended repeat; "delegate before answering" twice plus two appends; "small talk does not cancel pending work" three times; "tenant is connected" four times. The screen-question rule is unconditional although the feature can be off. `buildNovaInstructions` has one caller, which always passes `webSearch = true`, so the local-voice branch is dead.
- **Registry agents.** Each fenced interpolation costs 106 to 135 characters. The per-item prompts in `risky-sign-in-triage` and `stale-guest-cleanup` are 720 to 750 characters of fence around 72 to 123 characters of data. Whole records are passed to the model with fields no prompt uses (`offboarding-agent`, `find-inactive-devices`, `os-update-posture`, `sign-in-failure-explainer`, `secure-score-prioritizer`). `conditional-access-explainer` sends the unmodified-policy name list twice (about 5,000 characters at 100 policies); its glossary describes only fetched fields, so the first review's claim about unfetched fields does not hold. `team-script-draft` repeats `Get-MgContext`, `$select` and "never execute" three times each.
- **Manifest generator.** All four worked examples (57% of 10,112 characters) are sent on every draft, including the write example on read requests. The repair resends the whole system.
- **Workspace context.** The first 12 notes and 8 evidence items are sent while the full counts are reported, with no notice of omitted items. The maximum is about 53,000 to 58,000 characters, not the 49,200 first estimated.

## C. What was checked and is fine

Promise repair; public web research (search ran, citations present, status completed); the organization-free Nova classifier and answer; screen questions; profile ordering and the data-not-instructions framing; `intune-rbac-auditor` and `intune-rbac-hardener` (instructions in `system`, figures in `prompt`); `compliance-overview`, `tenant-change-audit`, `tenant-health-report`, `team-evidence-review` apart from the fenced task; chat title and question classification (code only); the provider smoke test. No adapter sends system or prompt twice. Every field the answer-pack rules name exists under that name in both pack profiles. The self-training overlay does not reach Chat.

Adapters that drop `responseSchema`: Azure OpenAI, Codex, Claude Code, Gemini, Copilot and Apple Foundation. Only Ollama and the OpenAI-compatible adapter enforce it, so on Apple Foundation the prompt text is the only output contract.

## Proposal

Three packages, in this order. Both reviews agree on the order and on every item unless noted under "Second review".

**0. Pin the failing cases first.** Before any fix, add a recording test for each defect in section A that captures the request the model would receive, so each fix has evidence and package 2 has a baseline.

**1. Fix the defects in section A.** They fail before or regardless of prompt size.
- Outside the files the other session is editing, and able to start on a separate branch now: 2, 6, 7, 8, 9, 12, 13 and 14.
- In `agentic-loop.ts`, `tools.ts`, `reply-schema.ts` and the voice path of `service.ts`, to be done together after that work lands: 1, 3, 4, 5, 10, 11 and 15. Items 1, 3, 4 and 5 share the voice builder and the observation trim and should be one change. For Apple Foundation, package 1 delivers the minimum instructions that let a grounded answer fit; further shortening stays in package 3.

**2. Delete and deduplicate.** Measured on 2026-12-05 and found not to be neutral on a 4B model (see "Package 2 measured"); what follows is the plan as it stood, and each item now needs the checks of package 3. Each item is checked by comparing the captured first-turn request (system and turn notes) before and after:
- split `buildIntuneChatSystemPrompt` into a shared core and pack rules that only the deterministic path adds, rewriting the two live clauses (`tenantTotal`, `pageLimitReached`) with the keys the tools return;
- state the answer style once; drop the provider line and the tool-visibility sentence;
- move `next` into `kindProtocol`, keep it in `DOCS_TOOL_PROTOCOL`, drop it in voice;
- build the tool listing, the examples and the malformed-reply repair from the contract of the actual turn: no `filters` on constrained cache branches, the six comparison operators shown under `where`, bare JSON when a grammar is active;
- send cache rules and pack rules only when a cache tool is in the listing;
- omit result keys that are identical to the model's own call; compact the multi-tenant JSON; drop `writeIntentDetected`.

Expected: tenant prompt 14,099 to about 12,000 characters; docs prompt 6,585 to about 3,800.

**3. Shorten what the model reads, behind checks on the affected surface.**
- a tool listing for local text Chat between the two existing ones: the compact form plus `sort`, the `where` operators and the resource names (6,323 to roughly 2,500 characters);
- an observation budget derived from the context left in the request, replacing the fixed 36,000 characters;
- read-only consolidated to one complete rule; the source-name rule shortened where no passage can appear;
- a voice loop system that leaves room for evidence at 12,000 bytes, without losing the encryption, compliance and Company Portal hints;
- generator examples chosen by the request; agent prompts that project fields before the LLM step and fence one record per item; duplicate rules removed from `team-script-draft` and the hosted Nova instructions.

Expected with the shorter listing: tenant prompt about 8,500 characters, 40% below today.

**The gate for package 3.** `apps/desktop/electron/intune-chat/eval/run-chat-cache-eval.ts` covers local text Chat on tenant questions only: it fixes `budget: "compact"`, `questionKind: "tenant"` and `providerId: "lm-studio"`, defaults to the `dev` split, uses a synthetic cache whose largest collection has 40 rows, and exits successfully whatever the pass rate. It is the right gate for the tool listing and the cache rules when run with Qwen3.5-4B and `--split all` and compared case by case with a baseline of the same model. It does not cover docs classification and citations, voice, Apple Foundation budgets, hosted adapters, lists above 50 rows, registry agents or the generator. Those need their own checks: recording tests for byte budgets and visible evidence, a docs and mixed transition case, a 51-row attachment case, and model-backed cases for Nova, the generator and any registry prompt that changes.

## Second review

Astra's verdict on this document: agree with changes. It re-read the code for all fifteen defects and accepted each as real. Its corrections, applied above:

- A5 is in `agentic-loop.ts`, so it belongs with the changes that wait; A3 and A4 were missing from both groups.
- `task.question` carries a finding title and must not be trusted whole.
- The count-only restriction applies to cache-read branches, and a local turn can run without a grammar.
- `KIND_REPAIR` is not sent on the compact budget and `TITLE_PROTOCOL` cannot be withheld before the host knows code will write the answer, so neither is a saving. Both rows were removed from the table.
- `timestampNote` is already stripped from observations; the per-result saving is about 300 characters, not 450.
- One complete read-only rule and a short attribution rule must stay, and removing them is a behaviour change.
- Consolidating voice hints, registry rules, generator examples and the hosted Nova rules changes model behaviour and moves from package 2 to package 3.
- The size after package 3 is about 8,500, not 8,200: the earlier figure counted the `filters` text twice.
- The named eval alone is not an adequate gate (see above).

Astra withdrew its own earlier suggestion to delete `next` from the tenant protocol: classification and `validFollowUps` run in the same iteration, so the text moves into `kindProtocol`. It also accepted leaving the reply-grammar consolidation out of the prompt savings.

One correction was not adopted. Astra held that `stale-guest-cleanup` does show the rationales because `definition.result` references them. That block is rendered only by `runAgentTemplate`, which throws for a write agent, so the original finding stands; the remedy Astra proposes (bind the rationales to the proposed actions, or change the output contract) is the right one.

Four additions from the second review, each read in the source:

- **A rule teaches the wrong missing-value query.** "To count rows without a value, use {"neq":value}" reads as a way to find missing values; SQL `!=` excludes nulls. The rule needs separate examples for "not reported" and "reported but different".
- **The eval is not a pass/fail gate.** `const pass = misses.length === 0` feeds counters only; the runner exits normally after failures or an empty selection.
- **The generator falls back to an unrelated read.** "If none of the candidates fit, fall back to GET /deviceManagement/managedDevices" produces a valid draft that cannot answer a question in another domain.
- **Voice asks for a retry the loop refuses.** The omission message says "retrieve it again if needed", but voice-only eviction works on a copy of the turns and never clears `answeredCalls`.

## Implementation status

Branch `chat/prompt-defects`, from `d4afade5`, 2026-12-05. It holds the defects that do not touch the files another session is editing. Each fix has a test that captures the request or the result.

| Defect | Status | What was done |
|---|---|---|
| A2 classifier on Apple Foundation | Closed | Nova now says the reasoning model is too small and names the direct wordings that work. The classifier still cannot run there; the owner put the Apple model out of scope on 2026-12-05. |
| A6 Office planner | Done | The planner request carries the handoff question as `assignment`, inside the fence. `handoff.reason` is still not sent; adding it changes `OfficeTaskContext` in the SDK. |
| A7 instructions inside fences | Done | The posture auditor's report format and the answer pack's timestamp rule are outside the fence. The Team agents read `task.directive` (fixed host text, followed) and `task.subject` (the finding's title, fenced); the owner chose these names on 2026-12-05. The pack's descriptive notes (`compaction.rule`, `sampleRowsNote`) stay with the data they describe. |
| A8 profile clip | Done | The clip is the largest that fits; the no-organization notice uses that path's own limit. |
| A9 approval | Done, differently | The fixed wordings were widened ("yes, go ahead", "approve it", "ok, send it"). A classifier's `approval` is still rewritten: trusting it would let a misread request keep a replaced preview up for confirmation. |
| A12 registry agents | Done for read agents | Age-group wording, the roll-up's users and the dead `when` lines are fixed. `sign-in-failure-explainer` has a real window: a `windowHours` setting and the new `hoursAgo` filter put `createdDateTime ge <instant>` into the Graph query. Microsoft's reference recommends a time-range filter on this endpoint; the combination with `status/errorCode ne 0` has not been run against a live tenant. `stale-guest-cleanup` is unchanged: it is a write agent, and the owner set the focus on read-only functions. |
| A13 generator | Done | The `inputs` rule is gone; the one-write-step limit, the write step's `summary`, the map-only rejection and the trigger's real effect are stated. Example selection and the `managedDevices` fallback are package 3. |
| A14 MCP query writer | Partly | Newest results of the tool's own server first, host limits stated, the `query` example only for tools that take one. Passing a refusal back to the writer needs `agentic-loop.ts`. |
| A1 observation trimming | Done | `trimObservation` shrinks lists and long text before it drops any key, keeps every field of a kept row, and names each cut list with how many entries are shown (`listsCut`). The repeat guard is unchanged: with the rows kept, the first result is usable. |
| A10 grammar and prompt disagree | Partly | The reply schema offers `@odata.type` whole in `select` and stops `limit` at the tool's 50 rows; the malformed-reply repair shows only calls the turn can make. Still open: `filters` in the listing and the fenced-JSON wording, which are prompt text and need measuring. |
| A15 `graph_get` | Done | An unsupported query key or an over-long value fails the call before anything is sent, naming the key, the limit and what is supported. |
| A11 listing contradictions | Waiting | Tool descriptions are prompt text on every tenant request. They change only behind repeated runs (see "Package 2 measured"). |
| A3, A4, A5 voice | Waiting | In the voice path of `agentic-loop.ts` and `service.ts`. |

Package 2 was written and measured, and none of it was kept; see "Package 2 measured" below. Package 3 has not started.

Checks run on the branch at its last commit: 2,068 desktop main-process tests (one failure, `retrieval/local-redirect.test.ts`, which fails the same way on `d4afade5`), 651 runtime tests, 1,060 renderer tests, the three TypeScript projects, and `run-chat-cache-eval.ts --split all` on Qwen3.5-4B, 101 of 101. The script tests have one failure, `release-workflows.test.mjs`, also present on `d4afade5`.

**Review.** GPT-6.2 Astra was to review the commits and ran out of quota; Claude Opus 5.5 reviewed the first fourteen from git objects and implemented A10's schema fixes and A15. Its review found three defects, all fixed on the branch: the new observation trimming dropped every bucket of a breakdown with many values; "ok, send it" was not read as an approval because the request parser drops a leading "ok"; and a plain `minAppVersion: 0.8.2` admitted 0.8.2 nightlies built before the features existed. It also found that five corrected agents kept their version, so installed copies would not have been offered the fix, and asked for the control run recorded below.

Open from that review: `risky-sign-in-triage` learns which user a triage line is about only from the model's own echo of the user name, which a small model can get wrong; the MCP query writer groups earlier results by server name where the egress check uses the server ID; one voice rule (`voiceContext`) is still inside the fenced pack. The Team agent prompts, the registry prompts, the draft generator and the query writer changed text that reaches a model without a repeated measurement on one.

## Package 2 measured: removing unread text is not neutral

Measured on 2026-12-05 with Qwen3.5-4B (llama.cpp, Q4_K_M) on this branch. The package 2 deletions were written, captured and run before any was kept. None was kept.

**Tenant questions.** `run-chat-cache-eval.ts --split all` passed 101 of 101 on the unchanged prompt and 100 of 101 with five deletions applied (tenant system prompt 14,099 to 13,036 characters). The one failure, "How many sign-ins were there for each client app?", grouped by `appDisplayName` in place of `clientAppUsed`. Repeating that one question:

| Prompt | Wrong grouping field |
|---|---:|
| Unchanged | 1 of 30, 3 of 40 |
| All five deletions | 14 of 30 |
| All five restored again | 1 of 20 |
| Only the `next` follow-up lines removed | 14 of 20 |
| Only "Every tool call is visible to the admin…" removed | 7 of 20 |
| Only the answer-pack sentences replaced by the two live clauses | 3 of 20 |
| Only the `Provider:` line removed | 3 of 20 |
| Only the duplicate answer-style line removed | 1 of 20 |
| Answer-pack sentences replaced and style line removed | 6 of 40 |

The `next` lines are read by no code on a tenant question, and the visibility sentence by none at all. Removing either changes which field a 4B model groups by on an unrelated question. A single eval pass does not show this reliably: replies vary from run to run at temperature 0.1, and the full run differed in one case of 101.

**Control.** The review of this work pointed out that those runs had no meaning-free change to compare with, so they could not tell "this text steers the model" from "this question flips on any change nearby". Four versions were then run in rotation, 24 runs each:

| Prompt | Wrong grouping field |
|---|---:|
| Unchanged | 1 of 24 |
| The two `next` lines replaced by filler of the same length that states no rule | 1 of 24 |
| The two `next` lines moved to the top of the protocol | 1 of 24 |
| The two `next` lines removed | 18 of 24 |

The content of the lines does not matter: filler in their place, or the same lines elsewhere, leaves the answer as it was. Removing them does. The question depends on the prompt's layout, which nothing in the prompt intends. So the lines are not needed for what they say, and they cannot simply be deleted either: the dependable order is to make the fragile question robust in code first (a term link from "client app" to `clientAppUsed`), then measure the deletions again.

**Documentation questions.** No eval covered them, so `run-chat-docs-check.ts` was added. With the cache rules and answer-pack rules left out of a docs request (6,585 to 3,575 characters), over 30 runs of six questions:

| | Unchanged | Shortened |
|---|---:|---:|
| Answered | 30 of 30 | 30 of 30 |
| Looked a Graph path up with `find_graph_endpoint` (two path questions) | 0 of 10, 3 of 10 | 10 of 10 |
| Follow-ups on "report-only mode" and "retire and wipe", repeated eight times each | in 16 of 16 runs | in 0 of 16 runs |
| Model calls | 31 | 46 |

The shortened prompt looked paths up and named the right one where the unchanged prompt answered `/devices` and a path under `policies/{policyId}` from memory. It also answered in prose where the JSON protocol is asked for, which the parser accepts as the answer and which loses the follow-ups and the title. A docs request has no reply schema, so nothing but the prompt holds the protocol. The change trades one behaviour for another, so it was not kept either.

**Consequences for the proposal.**

- Package 2 as written does not exist. Every change to prompt text, including a deletion of text no code reads, belongs behind the checks of package 3.
- One run per question is not a check. A change is compared on repeated runs of the affected questions, run in rotation with the unchanged prompt and with a meaning-free change of the same size, and the full suite is run more than once. The full suite was not rerun for each deletion here, so a question a deletion would have fixed was never looked for.
- "Keep all text" is not the conclusion. The text is kept for now because one question depends on the layout; once that question is robust, the deletions are worth measuring again.
- The docs path needs a reply schema before its prompt is shortened. With the protocol enforced by the grammar, the shorter prompt's better tool use may come without the loss of follow-ups; that is the next thing to measure.
- "How many sign-ins for each client app" depends on wording nothing in the prompt intends. A term link from "client app" to `clientAppUsed` would make it robust; the term links are in the region another session is editing.

What was kept from this step is not a deletion: the malformed-reply repair now shows only calls the turn can make (no cache call on a docs question, `count_cached` where a local reply schema offers only counts). It is sent only after a reply that was not valid JSON.

## Not traced

Live behaviour of the hosted realtime session; the Swift helper's token preflight on Apple Foundation; Sophos and Splashtop parameters through their vendor readers beyond the description checks; the individual result notes in `tools.ts`; `chat-steps.ts` beyond `validFollowUps` and `validTitle`; real MCP server schemas; real tenant cache sizes (synthetic rows were used); the uncommitted `questionCheck` text added by the other session; the existing test suites were not run.
