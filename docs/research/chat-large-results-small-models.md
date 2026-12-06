# Chat over large results with small local models

Owner decisions and reviewed proposals: `chat-large-results-proposals.md`.

Research note, 2026-12-06. Question: how do other projects let small local LLMs (about 4B-30B) answer questions over large tabular or log data without loading the rows into context, and what transfers to OpenAdminOS Chat. Planning input only; nothing here is built or decided.

Source status: every link below was opened during this research unless marked "not opened". Claims about OpenAdminOS code come from `apps/desktop/electron/intune-chat/` (`tools.ts`, `count-answer.ts`) as read on this date. A review on the same date corrected the code and source claims below against `agentic-loop.ts`, `structured-question.ts`, `cache-table.ts`, `service.ts` and the cited papers.

## Summary

Part 1, "model plans, code answers" above a row threshold.

- The pattern is well established. Anthropic's programmatic tool calling and code-execution-with-MCP, Cloudflare Code Mode, all keep bulk results out of the model and let code produce or render them; Vanna's table/chart streaming is a related rendering split, but whether raw rows reach its LLM is unverified (see pattern 2). Cite: [Anthropic PTC docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling), [Anthropic code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp).
- The evidence that small models need it is strong: accuracy on tabular input falls quickly with size, and in Wolff and Hulsebos the 7B and 8B models "break" on large tables and emit Python instead of answering ([Wolff and Hulsebos](https://arxiv.org/html/2505.07453); cell-locating in cropped tables also degrades with size in [NeedleInATable](https://arxiv.org/html/2504.06560v3)). OpenAdminOS already acts on this for counts (`count-answer.ts`); the plan generalizes it to tables and lists.
- What code already does today, so the plan builds on it: code writes the answer only for a local provider, non-voice, count-shaped and covered questions (`agentic-loop.ts` ~1075-1132); `countAnswer` returns nothing when the query has filters, more than one `groupBy`, a corrected count or wider matches (`count-answer.ts` ~36-43). "Which X" lists and every hosted answer are worded by the model. The local-only gates are also at `agentic-loop.ts` ~508, ~908, ~1707 and `service.ts` ~2305, ~2946.
- Return a handle plus metadata, a count and the first few rows to the model. MCP already has the vocabulary: `resource_link` and `structuredContent` ([MCP tools spec](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)). Cursor and Anthropic's multi-agent system use the same idea with files ([Cursor](https://cursor.com/blog/dynamic-context-discovery), [Anthropic](https://www.anthropic.com/engineering/multi-agent-research-system)).
- Follow-ups: have the model emit an edit of the previous structured query, not a new query from scratch. CoE-SQL reports this beats other in-context baselines on multi-turn text-to-SQL ([CoE-SQL](https://arxiv.org/abs/2405.02712)). Keep the query a small JSON object (it already is: `resource`, `where`, `filters`, `groupBy`), not SQL, to keep edits short for a 4-8B model.
- Prefer a fixed query vocabulary plus documented semantics over free-form SQL. A hand-written 4 KB semantics document lifted accuracy by 17-23 points across three frontier models ([arXiv 2604.25149](https://arxiv.org/abs/2604.25149)); the existing `cache-schema.ts` value-meaning layer is the OpenAdminOS equivalent.

Part 2, open analytical questions to a fresh-context subagent.

- Do not hand a small model raw log rows to find "suspicious". Pre-aggregate in code, then let the model read a short table of findings. Reference designs: Drain template mining plus one representative per cluster ([Red Hat LogAn](https://developers.redhat.com/articles/2026/05/28/logan-large-scale-log-analysis-small-language-models)), Elastic's deterministic generators next to a small LLM sample ([Elastic](https://www.elastic.co/observability-labs/blog/elastic-knowledge-indicators-log-extraction)), and Elastic's Entra brute-force rules, which are time-bucketed distinct-count aggregates, not LLM judgement ([Elastic rule](https://www.elastic.co/docs/reference/security/prebuilt-rules/rules/integrations/azure/credential_access_entra_id_brute_force_activity)).
- Expose the analysis tools as deterministic functions (group failures, rare values, time buckets, distinct-count ratios) and keep the subagent's job to choosing and ordering them. A fresh context and a condensed return value are Anthropic's own subagent design; it also costs about 15x the tokens of a chat, which matters less on a local model but still costs latency ([Anthropic](https://www.anthropic.com/engineering/multi-agent-research-system)).
- No source found reports accuracy of 4-30B local models on "what is suspicious" over sign-in logs. Treat that as untested for OpenAdminOS and evaluate it in the existing `eval/` setup before relying on it.

## Evidence for the design: small models and large inputs

| Finding | Source | Note |
|---|---|---|
| Accuracy decreases as tabular input grows. Llama-3.1-8B average-task accuracy 47.21% at 1k tokens, 35.68% at 2k, 16.33% at 4k, 8.04% at 8k. At 4k, Qwen2.5 scores 36.92% on count but 11.28% on average. Llama-3.1 and Qwen2.5 often write Python instead of answering. | [Wolff and Hulsebos, arXiv 2505.07453](https://arxiv.org/html/2505.07453) | 350 is the judge-validation sample (350 LLM answers checked by humans), not the benchmark size; one prompt template, so small differences are not meaningful. Counting is the easiest aggregation but still degrades. |
| Cell locating (given a row and column index, return the cell value) in cropped tables falls with size, steeper for small models. Qwen2.5-7B 26.35 at 8x8 to 2.9 at 32x32; Qwen2.5-14B 28.96 to 9.31; GPT-4o 50.21 to 17.32. First and last rows are located more reliably than middle rows. | [arXiv 2504.06560](https://arxiv.org/html/2504.06560v3) (title "NeedleInATable" taken from a search snippet) | Support for lost-in-the-middle on rows. The task is cell-locating, not natural-language lookup, so it is indirect evidence for question answering. |
| Performance degrades with input length even on simple tasks, across 18 models including Qwen3-8B and Qwen3-32B. On LongMemEval, focused prompts (~300 tokens) beat full prompts (~113k tokens). Coherent haystacks hurt more than shuffled ones. | [Chroma, Context Rot](https://www.trychroma.com/research/context-rot) | Needle and text tasks, not tables. Degradation is shown at lengths far above 50 rows; the table results above are the better threshold evidence. |
| Llama-3.1 (8B) "breaks" on larger tables or complex queries; Qwen2.5 (7B) and Llama-3.1 write Python snippets instead of answering. | [arXiv 2505.07453](https://arxiv.org/html/2505.07453) | Matches the OpenAdminOS observation recorded in `count-answer.ts` ("8 users" for 8 sign-ins). |

Not verified: any measurement of hallucinated numbers specifically for log or sign-in rows with local 4-30B models. None was found.

## Patterns

### 1. Code executes, only a filtered result reaches the model (programmatic tool calling, code execution with MCP, Code Mode)

What: the model writes code that calls tools; tool results go to the code, and only what the code prints or returns enters context.

Who:
- Anthropic programmatic tool calling: intermediate results "are not loaded into Claude's context window"; only the final code output is. The docs' own use case is "Large tool results that can be filtered, aggregated, or summarized before reaching Claude's context" ([docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling)). It is a hosted, Claude-only feature that requires the code execution tool, so it does not run locally.
- Anthropic engineering post: in a 10,000-row spreadsheet example the agent "sees five rows instead of 10,000" (count plus first five rows), and intermediate results stay in the execution environment by default ([post](https://www.anthropic.com/engineering/code-execution-with-mcp)).
- Cloudflare Code Mode: convert MCP tools to a TypeScript API, have the model write code, run it in a sandbox, and "only read back the final results it needs" ([blog](https://blog.cloudflare.com/code-mode/)). Experimental package status comes from a search snippet; not opened.
- CodeAct and smolagents: actions as Python rather than JSON tool calls; CodeAct reports up to 20% higher success rate and, per a search snippet, up to 30% fewer actions ([abstract](https://arxiv.org/abs/2402.01030)). smolagents supports local `transformers` and llama.cpp models and also offers a JSON `ToolCallingAgent` ([README](https://github.com/huggingface/smolagents)). Its "30% fewer steps" claim has no separate evidence on the page, and no small-model result was found.

Mapping: the hosted variants violate the local-first constraint for local providers. The idea transfers as: `query_cache` and `graph_get` keep returning to code first; code decides what the model sees. OpenAdminOS has no general code sandbox, and a model-written-code approach would add an execution surface that the project would have to secure; the structured-query variant (pattern 2) avoids that.

Local-model caveats: code generation by 4-8B models is the weak step. Wolff and Hulsebos saw local models reach for Python unprompted, which suggests ability, but no source measures the correctness of such code at 4-30B. Not verified.

### 2. LLM as query planner, code renders the result (text-to-SQL and dataframe QA)

What: the model produces a query or program from schema and question; code executes it and presents the result.

Who:
- Vanna 2.0 streams results to its web component as a data table, Plotly chart and then a natural-language summary; the SQL tool returns "filtered results" to the agent, and custom tools have a `result_for_llm` field. The page does not say whether raw rows reach the LLM, and gives no row limits or data-flow statement ([README](https://github.com/vanna-ai/vanna)). The `result_for_llm` split is a useful shape to copy; how Vanna uses it is not verified.
- DataFrame QA: prompts the model with column names only, executes the generated pandas code, reports GPT-4 pass@1 of 86% on WikiSQL and 97% on the authors' benchmark ([arXiv 2401.15463](https://arxiv.org/abs/2401.15463)). Hosted-model numbers; the privacy idea (schema, not rows) transfers.
- LangChain SQL agent: `top_k` limit stated in the prompt (tutorial uses 5), model-run query checker, optional human approval before execution. The limit is a prompt instruction, not enforced; the model still words the answer from returned rows, and the tutorial gives no large-result handling ([docs](https://docs.langchain.com/oss/python/langchain/sql-agent)). This is the "today" design of OpenAdminOS with a 50-row cap in code.
- PandasAI: README text (not opened; reported via search) says only a randomized head is sent, with an `enforce_privacy` flag for column names only; current v3 behavior not verified.

Mapping: two mechanisms already cover part of this. `ChatResultContext` (`structured-question.ts` ~41, 61-79, 887-912) stores per-conversation follow-up state for `managedDevices` only, with up to 500 pinned ids (`CONTEXT_ID_LIMIT`), and the follow-up split is done by regex in code (~243-246, 375-463). `count_cached` with `list:true` already attaches a host-rendered table (`cache-table.ts` ~38-40, 118; `tools.ts` ~1814-1821) of up to 10,000 rows or 4 MiB while the model sees 50 rows. `count_cached` is also already this pattern for counts: the model writes `{resource, where, groupBy}`, code answers via `countAnswer`. Extending it to lists and tables means covering `query_cache` and the non-device resources, which have no host table or follow-up state today, and a rule that the model receives `{rowCount, columns, first N rows, handle}` and the final text is composed by code or by a fixed template plus the model's one-line framing.

Local-model caveats: text-to-SQL benchmarks for 7B-14B models are reported with fine-tuning or execution-guided decoding and are not comparable across papers (OmniSQL and others, arXiv 2503.02240, via search snippet, not opened). OpenAdminOS's structured JSON query is simpler than SQL, which should help, but the project's own accuracy suites (`local-model-accuracy.test.ts`, `eval/`) are the real evidence.

### 3. Result handles and files instead of payloads (MCP resource links, Cursor files, subagent artifacts)

What: a tool returns a reference to the data; the client or a later step reads it selectively.

Who:
- MCP: tool results may contain `resource_link` items (a URI the client can fetch), embedded resources, and `structuredContent` (server-produced data "unrelated to LLM structured outputs"); clients should "validate tool results before passing to LLM" ([spec](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)). The spec does not say clients must keep linked data out of the model; that is a client decision.
- Cursor: long tool output is written to a file instead of truncated, and the agent reads it with tools such as `tail`; reports fewer unnecessary summarizations at context limits. The 46.9% token reduction in the post is from a different change (MCP tool descriptions), not from this one ([post](https://cursor.com/blog/dynamic-context-discovery)).
- Anthropic multi-agent system: subagents write outputs to external storage and pass back a short reference, avoiding copying large outputs through conversation history ([post](https://www.anthropic.com/engineering/multi-agent-research-system)).
- Anthropic tool-writing guidance: combine pagination, range selection, filtering and truncation with sensible defaults, cap responses (Claude Code: 25,000 tokens), steer the model when truncating, and offer a `response_format` of concise or detailed (about one third of the tokens in their example) ([post](https://www.anthropic.com/engineering/writing-tools-for-agents)).

Mapping: a result handle is a main-process id (`result_id`) that references a stored result set in the Electron main process, never in the renderer or model context. The renderer asks the main process for a page, so the table view pages without the model. A handle can also be a saved query, not saved rows, which keeps the cache and the view consistent after a refresh. The live Graph case (`graph_get`, `$top` capped at 50) needs paging by `@odata.nextLink` in code; handles there would hold the nextLink chain and are bounded by Graph throttling, which this note did not research.

Local-model caveats: a 4-8B model that is told "the full result is in handle X" may answer from the preview rows as if they were complete. The count and a `complete: false` marker have to be in the data the model sees and in the rendered answer. Not verified in any source; it follows from the failure modes above.

### 4. Follow-ups as query edits

What: the next question is expressed as a modification of the previous query.

Who: CoE-SQL treats each turn as an edit of the previous SQL, with 14 edit rules derived from the training set, and reports state of the art on SParC and CoSQL among LLM in-context methods ([abstract](https://arxiv.org/abs/2405.02712); rule count from a search snippet, not on the abstract page). Earlier EditSQL-style work reports that editing fails when the new question is unrelated to context (via search; not opened).

Mapping: `ChatResultContext` already does this for `managedDevices` (see pattern 2); the proposal extends it to other resources. Store the last structured query per conversation (resource, where, filters, groupBy, sort, select). A follow-up ("only Windows", "now by OS", "sort by last sign-in") becomes a small patch: add or remove a filter, change `groupBy`, change the sort. Code applies the patch and re-runs it. Detecting an unrelated question (new resource or new topic) should start a fresh query, which is the known weak spot of edit-based methods. Interaction with `questionCoverage` is unresearched here.

Local-model caveats: edit operations on JSON are shorter than regenerating, but no source measures this for 4-8B models. Because OpenAdminOS already measures local-model query accuracy, adding follow-up cases to that suite is the check.

### 5. Semantic layer or semantics document instead of free-form SQL

What: the model picks from governed metrics and dimensions; code compiles the query.

Who:
- dbt Labs benchmark (vendor-run, 11 questions, 20 runs each, 15-table dataset): Sonnet 4.6 text-to-SQL 90.0% vs semantic layer 98.2% after adding models; the semantic layer declines out-of-scope questions with an error instead of a wrong number ([post](https://docs.getdbt.com/blog/semantic-layer-vs-text-to-sql-2026)). Authors sell the product.
- Independent: 100 questions over a retail dataset in ClickHouse, a 4 KB markdown semantics document raised accuracy by 17-23 points for Claude Opus 4.7, Sonnet 4.6 and GPT-5.4 (accuracy 45.5-50.5% without, 67.7-68.7% with) ([arXiv 2604.25149](https://arxiv.org/abs/2604.25149)). Frontier hosted models only.

Mapping: `cache-schema.ts` (`valueMeaning`, `formatCacheSchema`) and the fixed query shape already act as a semantic layer. The "decline instead of guess" behavior corresponds to the existing coverage check. No small-model figures exist in these sources.

### 6. Fresh-context subagent with dedicated tools

What: a lead agent delegates a narrow task to a worker with its own context, tools and instructions; the worker returns a condensed result.

Who: Anthropic's research system (separate context windows, filters, condensed returns, roughly 15x chat token use, poor fit for tasks with many cross-agent dependencies) ([post](https://www.anthropic.com/engineering/multi-agent-research-system)). Chroma's results support the premise that a focused short context beats a long one: LongMemEval accuracy was much higher with ~300-token prompts than with ~113k-token prompts ([Chroma](https://www.trychroma.com/research/context-rot)).

Mapping: pass the subagent the question, the resource and time window, the last structured query, and the tool list, not the conversation. On a single local model this means a second sequential run, not parallel work; each run reloads a prompt, so latency, not token price, is the cost. Whether two sequential runs beat one on a given local model is untested in these sources.

## Threshold heuristics

No source gives a row-count threshold for small models; the numbers that exist are token limits, and they are for hosted models.

| Heuristic | Source | Use for OpenAdminOS |
|---|---|---|
| Hard token ceiling on tool responses (25,000 tokens in Claude Code) | [Anthropic](https://www.anthropic.com/engineering/writing-tools-for-agents) | Far too high for 4-8B models. The tabular studies show large losses already at 1k-2k tokens (Llama-3.1-8B average-task accuracy 47% at 1k, 36% at 2k) and more at 4k-8k. |
| Filter in code and return count plus the first five rows | [Anthropic](https://www.anthropic.com/engineering/code-execution-with-mcp) | Matches the plan's "metadata plus the first few rows". |
| `top_k` in the prompt (5 in the tutorial) | [LangChain](https://docs.langchain.com/oss/python/langchain/sql-agent) | Prompt-only limits are not enforced; keep the cap in code (as `QUERY_CACHE_ROW_CAP = 50` is). |
| Switch on token cost of the actual result, not only row count | inference from [arXiv 2505.07453](https://arxiv.org/html/2505.07453) (tokens, not rows, were the unit) | Rows with long strings (device names, UPNs, app lists) cost far more than 50 short rows. A threshold in estimated tokens, scaled by the model's context length and measured size class, is more defensible than a fixed row count. |

No safe size is established. Wolff and Hulsebos show Llama-3.1 already at 47% at 1k tokens and 36% at 2k, so "below 1-2k tokens is safe" is not supported. The existing `GRAPH_GET_PAYLOAD_BYTE_CAP` (24,000 bytes, `tools.ts` ~62) already exceeds any such threshold, and `QUERY_CACHE_ROW_CAP` is 50 rows. The trigger should therefore be question shape and completeness first (does the question need every row, a count, a breakdown or a judgement over a set), with result size, in estimated tokens, as the second signal. The numeric threshold, if any, must come from running the project's own accuracy suites per model, not from this note.

Where a per-model value could live is open. `src/shared/model-fit.ts` holds provider-override offers (which configured alternative to offer after a local model fails), not per-model values, and SPEC.md (~3009-3015) says Chat itself never switches models. A per-model threshold would be a new setting, not an extension of that file.

Proposed: switch regardless of size for counts, breakdowns and "which X" lists. Today only local, non-voice, covered count-shaped questions are code-answered; "which X" lists are worded by the model (up to 50 rows, plus the host table above that), so this would be new behavior.

## "Suspicious" analysis tools

Reference designs and what each suggests exposing as a tool. All run locally in code; the model chooses and sequences them.

| Tool idea | Reference | Notes |
|---|---|---|
| Group similar failures by template | Drain template mining: mask IPs, numbers and paths, cluster by parse tree. LogAn reduced a 199,181-line (63 MB) production log to 97 templates (41 non-informational); separately, inference that takes about 3,000 s for 150K logs stays at roughly 10-12 s with label broadcasting from one representative per cluster ([Red Hat](https://developers.redhat.com/articles/2026/05/28/logan-large-scale-log-analysis-small-language-models)) | For Entra sign-ins the "template" is closer to (error code, app, client app, result reason) than free text, so a plain `groupBy` on a few fields plays the Drain role. Free-text template mining matters for audit log descriptions. LogAn reports no classification accuracy, its classifier is a zero-shot text classifier (the article mentions a fine-tuned encoder; not a generative model, and not named), and an error in one representative spreads to its cluster (inference from the article). |
| Time bucketing with distinct counts | Elastic's Entra brute-force rule: 15-minute buckets; per bucket event count, distinct users, distinct IPs, distinct result descriptions, duration; classifies credential stuffing, password spraying and password guessing with fixed thresholds (for example spraying: at least 15 distinct users, exactly 1 result description, at least 15 events, at most 30 minutes) ([Elastic](https://www.elastic.co/docs/reference/security/prebuilt-rules/rules/integrations/azure/credential_access_entra_id_brute_force_activity)) | Directly applicable to `signIns`. The rule excludes certain agents and sets IP caveats (proxies and VPNs make users share an IP). Thresholds need tuning per tenant; the rule is a pattern source, not a drop-in. |
| Rare value and first-seen detection | Elastic's pipeline pairs LLM extraction over about 20 sampled logs with deterministic generators for statistical summaries, samples, pattern clusters and error features, which are computed, not inferred ([Elastic](https://www.elastic.co/observability-labs/blog/elastic-knowledge-indicators-log-extraction)) | Per-user or per-device rare country, app, IP, user agent; new-this-window values against the other cached days. The 7-day, 10,000-row cache bounds the baseline; say so in the output. |
| Outlier by ratio | same Elastic rule logic: distinct users to distinct IPs ratio separates stuffing from guessing | A few ratios (failures per user, users per IP, error-code concentration) rank candidates; the model reads the ranked list. |
| Map-reduce summarization over chunks | Splunk describes chunking logs, analyzing each chunk, then aggregating, in a hosted-model example (search snippet; page not opened) | Not recommended as the first choice for small models: it still passes raw rows to the model in each chunk, so every chunk carries the failure modes above. Pre-aggregation avoids that. |

Output rule for the subagent: every number in the final answer comes from a tool result by code, with the model supplying ordering and wording, as `count-answer.ts` does for counts. The LogAn and Elastic designs both keep computed values separate from model judgement (Elastic assigns computed features confidence 100 and LLM features a model-given 0-100 score).

Graph facts for `signIns` ([Microsoft Learn](https://learn.microsoft.com/en-us/graph/api/signin-list?view=graph-rest-1.0), [retention](https://learn.microsoft.com/en-us/entra/identity/monitoring-health/reference-reports-data-retention)): the endpoint supports only `$top`, `$skiptoken` and `$filter` (no `$count`), with up to 1,000 rows per page; v1.0 returns interactive sign-ins (and successful federated ones) only, so non-interactive sign-ins are absent from any analysis built on it; Entra ID Free tenants retain 7 days (P1 and P2: 30). A time-range `$filter` is advised to avoid timeouts.

Not found: a published evaluation of local 4-30B models on sign-in or audit anomaly questions. A survey of LLM event-log analysis says closed models did slightly better than open ones but cannot keep data local (arXiv 2502.00677, via search snippet; not opened). Impossible-travel detection was not covered by any source found.

## Local-model caveats that apply across patterns

- The tool-use and code steps are where small models fail. The tabular papers show lookup, subtraction and average errors; the repo already records misstated counts. Anything that makes the model do arithmetic or tallies over visible rows should move into code.
- Ollama and llama.cpp-style servers can constrain output to a JSON schema through `format` (Ollama: schema in the `format` field; docs advise also putting the schema in the prompt and using temperature 0) ([Ollama docs](https://docs.ollama.com/capabilities/structured-outputs)). This fits query objects and query patches. The repo's `reply-schema.ts` appears to do related work; not reviewed here.
- Evidence on frontier models (dbt, arXiv 2604.25149, DataFrame QA) does not predict 4-30B accuracy. Treat all hosted-model numbers as upper bounds.

## Open questions for the owner

1. Is the threshold per model (from measured accuracy) or global? What is the unit: rows or estimated tokens of the result?
2. When a result is in "handle" mode, should the model write any prose, or only a one-line framing around a code-rendered view? A model sentence after a table can contradict the table.
3. Where does a result handle live and for how long: main-process memory for the chat turn, or persisted with the chat so follow-ups survive restart? Persisting rows from the cache raises retention questions beyond the 7-day log window.
4. For logs, the cache holds 7 days and at most 10,000 rows. Should analysis tools say when the window or row cap truncated the baseline, and should they offer a live Graph fetch for a longer window?
5. Are the analysis tools allowed to read live Graph logs, or cache only? Graph paging and throttling for large log pulls were not researched.
6. Which fields count as the "template" for each log resource (sign-in, audit)? Free-text template mining (Drain) is only worth adding if audit descriptions need it.
7. Does the subagent use the same loaded model as the main chat (sequential, slower) or may it use a different local model? Memory limits on the owner's machine decide this.
8. How is "suspicious" defined for output? Fixed rule outputs like Elastic's labelled classes are easy to verify; open-ended judgement is not, and no local-model evidence was found.

## Not verified or not opened

- Vanna: whether raw rows reach the LLM (page silent).
- PandasAI current privacy behavior (README text via search only).
- Cloudflare Code Mode package status, Splunk chunking page, OmniSQL and SLM-SQL numbers, EditSQL failure on unrelated questions, the LogLlama project, the event-log survey (all from search snippets).
- Original Drain paper and any benchmark of Drain with small models; the benchmark paper arXiv 2604.12218 was surfaced by search but not opened.
- Any accuracy for local models on log anomaly questions, and any measured effect of pre-aggregation on small-model hallucination of numbers.
- Task titles for arXiv 2504.06560 ("NeedleInATable") are from a search listing.
