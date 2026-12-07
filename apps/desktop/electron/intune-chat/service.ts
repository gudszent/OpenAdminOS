import { CodexCliError, HostedRedactionResidueError } from "@openadminos/runtime";
import type { RedactionScope } from "../hosted-redaction.js";
import type { RedactionDisclosure } from "@openadminos/agent-sdk";
import { addCacheTable, resolveCachedAppAssignments, cacheTableAnswer, cacheListLimitNotice } from "./cache-table.js";
import { writeChatDebugEntry } from "./debug-log.js";
import type { ChatDateTimeLocale } from "../../src/shared/chat-date-time.js";
import { hostedOllamaDestination, providerForModel } from "@openadminos/agent-sdk";
import { voiceDeviceEvidenceAnswer, voiceDeviceEvidenceIntent } from "./voice-device-evidence.js";
import { MAX_PROMISE_NUDGES, PROMISE_REPAIR_PROMPT, completeWithPromiseNudge, looksLikeUnkeptPromise } from "./unkept-promise.js";
import type { WebSearch } from "./web-search.js";
import { voiceConversationContext, voiceInventoryAnswer, voiceAppPlatformCountAnswer, voiceDeviceSummaryAnswer, voiceResourcesForQuestion, compactVoiceAnswerPack, assertVoicePromptBudget, VOICE_ANSWER_INSTRUCTIONS, VOICE_PROMPT_BYTE_LIMIT } from "./voice-context.js";
import { randomUUID } from "node:crypto";
import { NOVA_PROFILE_BLOCK_END, novaProfilePromptBlock, novaReasoningProfileByteLimit, type NovaProfilePromptInput } from "../nova-profile.js";
import { fenceTenantData, isReasoningWithoutAnswerError, reasoningWithoutAnswerInChain, resolveContextWindow, withTenantDataOutputFilter } from "@openadminos/runtime";
import { estimateRowTokens, largeResultAnswer, resultRowTokenLimit, resultSize } from "./result-size.js";
import { questionCoverage, questionNamesResource } from "./question-coverage.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import {
  availableScopeSet,
  formatServiceList,
  grantedScopeSet,
  missingPartsForScopes,
  missingServiceCopy,
  notConnectedAnswerText,
  notGrantedServiceForScopes,
  partsNeededForScopes,
  serviceStatus,
  resolveProviderDefaultModel,
  graphAccessDenialFromError,
  graphAccessDenialFromStoredText,
  storedGraphAccessDenial,
  graphAccessDenialText,
  type AgentSummary,
  type ChatInvestigationMode,
  type IntuneChatNotConnected,
  type ChatInvestigationSettings,
  type DriftTimelineInput,
  type DriftTimelineResult,
  type GraphCacheRefreshResult,
  type GraphCacheRefreshResourceResult,
  type GraphCacheRefreshScheduleSettings,
  type GraphCacheResourceKind,
  type GraphCacheResourceStatus,
  type GraphCacheStatus,
  type HostedProviderBatchConsent,
  type IntuneChatConversation,
  type IntuneChatDocumentationSource,
  type IntuneChatInvestigationToolName,
  type IntuneChatMessage,
  type IntuneChatToolTraceEntry,
  type ChatDataTable,
  type McpServerSummary,
  type ModelFitIssue,
  type IntuneChatProgressStep,
  type IntuneChatStreamEvent,
  type IntuneChatStreamStage,
  type LocalDataSummary,
  type MultiTenantAgentBatch,
  type MultiTenantChatJob,
  type MultiTenantChatRunResult,
  type MultiTenantChatStreamEvent,
  type MultiTenantDeviceRow,
  type MultiTenantTenantComparison,
  type PreflightMultiTenantChatInput,
  type ProviderId,
  type ProviderSummary,
  type QueueMultiTenantAgentBatchInput,
  type QueueMultiTenantAgentBatchResult,
  type RefreshGraphCacheOptions,
  type ResetSelfTrainingInput,
  type RunGraphApi,
  type LlmOptions,
  type RunLlmApi,
  type RunLogLevel,
  type RunMultiTenantChatInput,
  type RunRecord,
  type SavedMultiTenantQuery,
  type SelfTrainingSettings,
  type SelfTrainingSuggestion,
  type SelfTrainingSuggestionStatus,
  type SendIntuneChatMessageInput,
  type SendIntuneChatMessageResult,
  type SetGraphCacheRefreshScheduleInput,
  type StartRunOptions,
  type TenantGroup,
  type TenantRecord,
  type TenantScopePreflight,
  type TenantSession,
  type WorkspacePromptContextInput,
  type WorkspacePromptContextSummary,
  GRAPH_CACHE_LOG_ROW_LIMIT,
  GRAPH_CACHE_LOG_WINDOW_DAYS,
  isGraphCacheLogResource,
  providerModelLabel,
} from "@openadminos/agent-sdk";

import { assertAgentCompatible, withAgentCompatibility } from "../agent-draft-helpers.js";
import { TenantClosedError } from "../tenant-lifecycle.js";
import {
  assertConversationAccess,
  assertConversationTenant,
  buildChatProgressSteps,
  boundedConversationMemory,
  CHAT_MEMORY_MAX_TURNS,
  buildIntuneChatSources,
  executedResourcesForAnswer,
  toolRefreshedResources,
  buildIntuneChatSystemPrompt,
  buildMultiTenantDossierMarkdown,
  buildMultiTenantSummary,
  buildSelfTrainingYaml,
  buildTenantComparison,
  emptyMultiTenantSummary,
  estimateChatProgressPercent,
  COUNTABLE_GRAPH_RESOURCES,
  resourceStalenessMs,
  GRAPH_REFRESH_CONCURRENCY,
  fetchGraphCachePages,
  GRAPH_CACHE_ROW_LIMIT,
  hashTenantId,
  intuneChatProviderBudget,
  isGraphCacheStatusStale,
  isWindowsCompliancePrompt,
  newestRefreshedAt,
  normalizeChatConversationTitle,
  normalizeMultiTenantDeviceRow,
  normalizeTenantGroupName,
  readPlannedChatRows,
  readinessRecovery,
  readinessWarnings,
  resolveTenantGroups,
  resolveTenantScopeIds,
  runWithConcurrency,
  sanitizeGraphResources,
  stableSuggestionId,
  summarizeMultiTenantResult,
  tenantNamesById,
  tenantReadinessStatus,
  trimForPrompt,
  updateJobTenantProgress,
} from "../state-helpers.js";
import { IntelligenceSqliteStore, type HostedProviderConsentAuditRecord } from "./sqlite-store.js";
import { failedRoadmapCheck, knownTerms, LOCAL_FALLBACK_NOTICES, questionWindow, ROADMAP_NOT_CONSULTED, runAgenticChat, type AgenticFailureReason, type RunAgenticChatInput } from "./agentic-loop.js";
import {
  chatResultContextFor,
  chatResultRevision,
  computedAnswerText,
  computedTraceEntry,
  computeStructuredResult,
  followUpPlanningText,
  followUpReference,
  listingContext,
  pinnedRowChanges,
  planStructuredQuery,
  readChatResultContext,
  type ChatListing,
  type ChatResultContext,
  type ChatResultLive,
  type ComputedResult,
  type FollowUpReference,
  type StructuredQuery,
} from "./structured-question.js";
import { answerWithChecks, checksRequests, type ChecksRequest } from "./checks-answer.js";
import { workerChecks } from "./checks-thread.js";
import { liveCoverageText, missingValueLines, pinnedChangeLine, reReadLine } from "./count-answer.js";
import {
  GRAPH_CACHE_RESOURCES,
  asksAboutMicrosoftRoadmap,
  buildAnswerPack,
  compactGraphObject,
  logWindowCoverage,
  chatTitleForPrompt,
  classifyChatQuestion,
  isExplicitDocsRequest,
  definitionForResource,
  hasStrongTenantReference,
  hasTenantReference,
  isSmallTalk,
  matchAgentsToQuestion,
  pathForResource,
  planChatContext,
  requiredScopesForResources,
  selfTrainingCandidateFromPrompt,
  type PlannedChatContext,
} from "./planner.js";
import { cacheListResult, executeIntuneChatTool, isTenantTool, liveSignInResult, pinnedQuestionForms, mcpPrivateTermsForTenant, withPinnedRows, type IntuneChatToolContext, type LiveSignInAsk, type LiveSignInCollector, type McpChatContext, type SplashtopChatContext, type SophosChatContext } from "./tools.js";
import {
  CitationRegistry,
  MICROSOFT_GRAPH,
  ON_DEVICE,
  formatIndexVersion,
  learnAnswered,
  mergeFollowUps,
  namedServers,
  planChatSources,
  QuestionKindTracker,
  RELEASE_COMMUNICATIONS_SERVER_ID,
  relabelUnverifiedLearn,
  modelStepHooks,
  startAnswerStep,
  tenantAnswerFollowUp,
  tenantTieInFollowUp,
  toolStepFinish,
  toolStepHooks,
  type AnswerModel,
  type ChatSourcePlan,
  ChatStepRecorder,
  type DocsIndexPassage,
  liveCollectionProgressText,
  liveCollectionThrottleText,
  liveCollectionWaitText,
} from "./chat-steps.js";
import { collectSignIns, knownSignInRetentionDays, LiveCollectionStop, type LiveSignInCollection } from "./log-collection.js";
import { TenantValueIndex } from "./tenant-values.js";
import { ReportPacer } from "./report-pacer.js";
import { chatModelFitFailure, guardModelFitLlm, loopFailureIssue, ModelFitOffers, ModelOverrideError, repeatedFailureIssue, resolveChatTurnProvider } from "./model-fit.js";
import { usedTenantEvidence } from "../../src/shared/chat-steps.js";

type WorkspacePromptContextPayload = {
  summary: WorkspacePromptContextSummary;
  promptBlock: string;
};

interface TenantResourceRestriction {
  /** Every planned resource was dropped: the whole answer. */
  blocked?: string;
  /** What `blocked` names, for the not-connected card. */
  notConnected?: IntuneChatNotConnected;
  /** Some were dropped: one line appended to the answer that names them. */
  omitted?: string;
}

/**
 * The scope of a Chat send while no tenant is connected. It grants
 * nothing, so `restrictPlannedResourcesForTenant` drops every planned
 * resource, and its empty id resolves to no tenant: `resolveTenant`
 * refuses it, so the cache refresh cannot start, and the tool context
 * built for it refuses every Graph request. A docs question is answered
 * from the model, the local docs index and enabled references; a tenant
 * or mixed question gets the not-connected result.
 */
const NO_TENANT_SCOPE: TenantRecord = Object.freeze({
  id: "",
  displayName: "",
  username: "",
  homeAccountId: "",
  addedAt: new Date(0).toISOString(),
  grantedScopes: [],
}) as TenantRecord;

const NO_TENANT_GRAPH_REFUSAL =
  "No organization is active, so Chat reads no tenant data. Connect Microsoft 365 to answer this.";

/**
 * Plans a question with the previous one as context when it reads as a
 * follow-up, with write intent read from the current question alone: a
 * read-only "only Windows" after "retire stale devices" is not a write.
 */
function planForFollowUp(content: string, previousQuestion: string | undefined): PlannedChatContext {
  const text = followUpPlanningText(content, previousQuestion);
  const planned = planChatContext(text);
  if (text !== content) planned.hasWriteIntent = planChatContext(content).hasWriteIntent;
  return planned;
}

/** Whether a model wrote a completed answer earlier in this conversation; its memory may hold a standing instruction. */
function modelAnsweredBefore(history: readonly IntuneChatMessage[]): boolean {
  return history.some((message) => message.role === "assistant" && message.status === "completed" && Boolean(message.model));
}

function restrictPlannedResourcesForTenant(
  planned: PlannedChatContext,
  tenant: TenantRecord,
  noTenant = false,
): TenantResourceRestriction {
  const originalResources = [...planned.resources];
  if (noTenant) {
    // Every tenant or mixed question is blocked, also when the planner
    // found no resource: the card then asks for a tenant without
    // preselecting a service.
    planned.resources = [];
    const notConnected: IntuneChatNotConnected = {
      reason: "no-tenant",
      partIds: partsNeededForScopes(requiredScopesForResources(originalResources), undefined).map((part) => part.id),
    };
    return { blocked: notConnectedAnswerText(notConnected), notConnected };
  }
  const available = availableScopeSet(tenant);
  const isAvailable = (resource: GraphCacheResourceKind) =>
    definitionForResource(resource).scopes.every((scope) => available.has(scope));
  planned.resources = originalResources.filter(isAvailable);
  const dropped = originalResources.filter((resource) => !isAvailable(resource));
  if (dropped.length === 0) return {};
  const reason =
    missingServiceCopy(tenant, requiredScopesForResources(dropped)) ??
    `This question needs Microsoft Graph access that is not granted for ${tenant.displayName}. Add it in Connections.`;
  if (planned.resources.length === 0) {
    const parts = partsNeededForScopes(requiredScopesForResources(dropped), tenant);
    const notConnected: IntuneChatNotConnected | undefined = parts.length > 0
      ? {
          reason: parts.some((part) => serviceStatus(tenant, part.service) === "missing") ? "service-missing" : "part-missing",
          partIds: parts.map((part) => part.id),
          tenantId: tenant.id,
        }
      : undefined;
    return { blocked: reason, ...(notConnected ? { notConnected } : {}) };
  }
  const labels = dropped.map((resource) => definitionForResource(resource).label);
  return { omitted: `Not included in this answer: ${formatServiceList(labels)}. ${reason}` };
}

/**
 * When the access line of a blocked question applies. The planner's
 * resources come from keywords, so a docs question that names a service
 * the tenant has not connected ("How does Sentinel group alerts into
 * incidents?") would be blocked although documentation answers it. With
 * a documentation source, a docs kind is never blocked: `now` blocks
 * before any model call when the kind is already tenant or mixed, and
 * `deferred` blocks once the model's kind settles to tenant or mixed.
 * Without any documentation source the line is the answer at once.
 */
function accessBlockTiming(
  blocked: string | undefined,
  plan: { sources: ChatSourcePlan; docsSourceAvailable: boolean } | undefined,
  modelClassifies: boolean,
  noTenant = false,
): { now?: string; deferred?: string } {
  if (!blocked) return {};
  // With no tenant a docs question is answered from the model alone when
  // no documentation source is installed: it needs no tenant data.
  // A docs kind can still become mixed when the model calls a tenant tool;
  // the deferred block then answers before any tenant data is loaded.
  if (noTenant) return !modelClassifies && plan?.sources.kind !== "docs" ? { now: blocked } : { deferred: blocked };
  if (!plan?.docsSourceAvailable) return { now: blocked };
  if (modelClassifies) return { deferred: blocked };
  return plan.sources.kind === "docs" ? {} : { now: blocked };
}

/**
 * Refuses a model call that has no verified hosted confirmation: a
 * backstop behind the routing decision, so no path can call a hosted
 * model without one. For a local model the check passes at once.
 */
export function gateHostedLlm<T extends { complete: (...args: never[]) => unknown; stream: (...args: never[]) => unknown }>(llm: T, verify: () => void): T {
  return {
    ...llm,
    complete: ((...args: never[]) => {
      verify();
      return llm.complete(...args);
    }) as T["complete"],
    stream: ((...args: never[]) => {
      verify();
      return llm.stream(...args);
    }) as T["stream"],
  };
}

/** The not-connected result of an answer that is the access line, for the card. */
function notConnectedFor(
  accessBlockedMessage: string | undefined,
  restriction: TenantResourceRestriction,
  answeredOtherwise: boolean,
): { notConnected?: IntuneChatNotConnected } {
  return accessBlockedMessage && restriction.notConnected && !answeredOtherwise ? { notConnected: restriction.notConnected } : {};
}

/**
 * A conversation continued while no tenant is connected must hold no
 * tenant data: its memory goes into the prompt, also to a hosted provider
 * under a no-tenant confirmation. A conversation that belongs to a tenant,
 * or whose earlier answers used tenant data, is refused.
 */
function assertNoTenantConversation(conversation: IntuneChatConversation, history: readonly IntuneChatMessage[]): void {
  if (conversation.scopeKind === "multi-tenant" || conversation.tenantId) {
    throw new Error("This conversation belongs to a tenant. Switch to that tenant, or start a new conversation.");
  }
  if (history.some((message) => message.role === "assistant" && usedTenantEvidence(message))) {
    throw new Error("Earlier answers in this conversation used tenant data. Connect that tenant, or start a new conversation.");
  }
}

/** A deferred access block: the kind settled to tenant or mixed, so the access line is the answer. */
class TenantAccessBlockedError extends Error {}

/**
 * What the answering prompt held besides the admin's current question,
 * public documentation and MCP results, and the app's own instructions.
 * Any other part makes the prompt private: the model writes its `next`
 * after reading it, and a follow-up the admin sends becomes the next
 * question. Recorded where the prompt is built, on the send and stream
 * paths alike.
 */
class PromptProvenance {
  private readonly parts = new Set<"memory" | "workspace" | "answer-pack" | "tenant-data">();

  /**
   * `memory`: conversation memory, which holds earlier answers, legacy
   * tenant answers among them; `workspace`: workspace evidence, notes or
   * instructions; `answer-pack`: the deterministic pack with cache status
   * and rows; `tenant-data`: a tenant or mixed kind, a Graph refresh or a
   * tenant tool result.
   */
  add(part: "memory" | "workspace" | "answer-pack" | "tenant-data", when = true): void {
    if (when) this.parts.add(part);
  }

  get isPrivate(): boolean {
    return this.parts.size > 0;
  }
}

interface UnavailableTenantResources {
  resources: GraphCacheResourceKind[];
  /** Scopes the tenant still has to grant, for the readiness row. */
  missingScopes: string[];
  /** The service or part to add, for the recovery line. */
  reason: string;
  /** Names the left-out resources and the service or part to add. */
  message: string;
}

/**
 * Resources a tenant cannot read with its current grants, by the same
 * part-level rule as single-tenant Chat. Multi-tenant Chat treats them
 * as missing access, so old cache rows of a service that is not
 * connected never count as a current result.
 */
function unavailableResourcesForTenant(
  resources: readonly GraphCacheResourceKind[],
  tenant: TenantRecord,
): UnavailableTenantResources | undefined {
  const available = availableScopeSet(tenant);
  const unavailable = resources.filter(
    (resource) => !definitionForResource(resource).scopes.every((scope) => available.has(scope)),
  );
  if (unavailable.length === 0) return undefined;
  const needed = requiredScopesForResources(unavailable);
  const granted = grantedScopeSet(tenant);
  const partScopes = missingPartsForScopes(needed, available).flatMap((part) =>
    part.scopes.filter((scope) => scope.audience === "graph").map((scope) => scope.name),
  );
  const notGranted = (partScopes.length > 0 ? partScopes : needed).filter((scope) => !granted.has(scope));
  const missingScopes = [
    ...new Set(notGranted.length > 0 ? notGranted : needed.filter((scope) => !available.has(scope))),
  ];
  const labels = unavailable.map((resource) => definitionForResource(resource).label);
  const reason =
    missingServiceCopy(tenant, needed) ??
    `This needs Microsoft Graph access that is not granted for ${tenant.displayName}. Add it in Connections.`;
  return {
    resources: unavailable,
    missingScopes,
    reason,
    message: `Not included: ${formatServiceList(labels)}. ${reason}`,
  };
}

/** Appends the left-out line to a completed answer so it is never silent. */
function withOmittedNotice(content: string, omitted: string | undefined): string {
  if (!omitted) return content;
  return content.trim() ? `${content.trimEnd()}\n\n${omitted}` : omitted;
}

type GraphCacheRefreshProgressEvent =
  | {
      type: "resource-start";
      resource: GraphCacheResourceKind;
      label: string;
      completed: number;
      total: number;
    }
  | {
      type: "resource-complete";
      result: GraphCacheRefreshResourceResult;
      completed: number;
      total: number;
    };

export interface ChatPersistedState {
  activeProviderId: ProviderId;
  activeModelByProviderId?: Partial<Record<ProviderId, string>>;
  installedAgents: AgentSummary[];
  tenants: TenantRecord[];
  activeTenantId?: string;
}

/** Said when a cache refresh meets a disconnect; nothing it read is saved. */

export interface ChatServiceHost {
  timestampLocale?: ChatDateTimeLocale;
  read(): Promise<ChatPersistedState>;
  /** False once a disconnect of this tenant began (see tenant-lifecycle.ts). */
  tenantWritable?(tenantId: string): boolean;
  /**
   * Run a tenant's work under its lease: refused when the tenant is not
   * open, drained by Disconnect, and `signal` fires when it starts closing.
   */
  tenantLease?<T>(tenantId: string, work: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** The signal that fires when this tenant starts closing. */
  tenantSignal?(tenantId: string): AbortSignal;
  /** Clock shared with the pilot Graph. Defaults to the system clock. */
  now?(): Date;
  requireIntelligenceStore(): IntelligenceSqliteStore;
  resolveTenant(persisted: ChatPersistedState, tenantId?: string): TenantRecord;
  listProviders(): Promise<ProviderSummary[]>;
  /** A fresh check that this provider runs this model on this device, before a model fit retry on it. */
  verifyOnDeviceModel?(providerId: ProviderId, model: string | undefined): Promise<boolean>;
  verifyLocalOllamaModel?(model: string): Promise<boolean>;
  /** Where a provider is reached now (address, or Azure resource and deployment) and its fingerprint, from one read. */
  providerTarget?(providerId: ProviderId): Promise<{ endpoint: string | undefined; destination: string }>;
  /** With a binding, the model is built only for that endpoint (see ProviderEndpointBinding in state.ts). */
  buildLlm(providerId: ProviderId, model: string | undefined, binding?: { endpoint: string | undefined; scope?: "model-fit" }, redaction?: RedactionScope): Promise<RunLlmApi>;
  buildGraph(
    pinnedTenantId?: string,
    agentScopes?: string[],
  ): Promise<{
    createGraph: (
      log: (
        level: RunLogLevel,
        message: string,
        metadata?: Record<string, unknown>,
      ) => void,
    ) => RunGraphApi;
    tenantId: string;
    tenantSession: TenantSession;
  }>;
  startRun(agentSlug: string, options?: StartRunOptions): Promise<RunRecord>;
  getDriftTimeline(input: DriftTimelineInput): Promise<DriftTimelineResult>;
  /**
   * Passages from the local documentation index for this question, with
   * their source paths. Returns [] when no index is installed, so the
   * answer degrades to tenant-data-only rather than failing.
   */
  retrieveDocumentation?(query: string): Promise<
    Array<{ file: string; title?: string; text: string; score: number }>
  >;
  /** The installed docs index version, such as "2026-08-26". Undefined when none is usable. */
  documentationIndexVersion?(): string | undefined;
  /**
   * Tools of the installed, enabled MCP servers for a Chat answer. Never
   * used by the external gateway's read tools.
   */
  mcpChatContext?(tenant: TenantRecord): Promise<McpChatContext | undefined>;
  listMcpServers?(): Promise<McpServerSummary[]>;
  /**
   * The Splashtop connection of the organization that holds this tenant,
   * for a Chat answer. Undefined when it has none.
   */
  sophosChatContext?(tenant: TenantRecord): Promise<SophosChatContext | undefined>;
  splashtopChatContext?(tenant: TenantRecord): Promise<SplashtopChatContext | undefined>;
  /** Appends a hosted-provider consent to the audit log. The Chat database keeps it either way. */
  recordHostedProviderConsent?(record: HostedProviderConsentAuditRecord): void;
  readonly appVersion: string;
  readonly userDataPath: string | undefined;
  readonly intelligenceStore: IntelligenceSqliteStore | undefined;
  readonly graphFactory:
    | ((input: {
        tenantId: string;
        scopes: string[];
        log: (
          level: RunLogLevel,
          message: string,
          metadata?: Record<string, unknown>,
        ) => void;
      }) => RunGraphApi)
    | undefined;
}

export interface IntuneChatStreamOptions {
  /** Main-process capability, passed only by a consented hosted Nova session. */
  webSearch?: WebSearch;
  voice?: boolean;
  voiceHistory?: import("@openadminos/agent-sdk").NovaConversationTurn[];
  /** Nova's profile for the voice prompt; built here within a share of the voice budget. */
  voiceProfile?: Omit<NovaProfilePromptInput, "byteLimit">;
  signal?: AbortSignal;
  /** Pin delegated voice work before fetching data or invoking a provider. */
  scope?: { tenantId: string; providerId: ProviderId; model?: string; isLocal?: boolean };
  /**
   * Main process only, for a Nova follow-up: its hosted consent was given
   * on the card when it was set, so it is checked against the stored
   * follow-up instead of the five-minute window of a typed send. The
   * renderer's Chat IPC never passes options.
   */
  scheduledConsent?: (check: { tenantId?: string; providerId: ProviderId; model?: string; acknowledgedAt: string }) => boolean;
  /**
   * Main process only, for a Nova follow-up: the model is built only for
   * the endpoint the follow-up was set for (Ollama, LM Studio, Azure
   * OpenAI resource and deployment). A configuration saved after the fire
   * decision makes the build fail before anything is sent.
   */
  providerBinding?: { endpoint: string | undefined; scope?: "model-fit" };
}

/**
 * The system prompt of a deterministic Chat answer. Nova's profile block,
 * in voice, comes first and is closed before the fixed rules, so the
 * rules follow the admin's text and override it.
 */
export function deterministicChatSystemPrompt(isLocalProvider: boolean, voice: boolean, voiceProfile: string): string {
  return [
    ...(voice && voiceProfile ? [voiceProfile, NOVA_PROFILE_BLOCK_END] : []),
    buildIntuneChatSystemPrompt(isLocalProvider, false, voice),
    voice ? VOICE_ANSWER_INSTRUCTIONS : "",
  ].filter(Boolean).join("\n");
}

export class IntuneChatService {
  /** Requests the local model could not do, each of which may be run again once with another provider. */
  private readonly modelFitOffers = new ModelFitOffers();
  /** Conversations with a turn running: a second send to one is refused (e2e round 2, U1: overlapping collections). */
  private readonly runningChatTurns = new Set<string>();
  /** Chat answers running now, by conversation: a reloaded Chat page attaches to one (e2e round 3, U1-reload). */
  private readonly runningChatAnswers = new Map<string, RunningChatAnswer>();
  private readonly preloadJobs = new Map<
    string,
    {
      controller: AbortController;
      job: import("@openadminos/agent-sdk").GraphCachePreloadJob;
      /** Settles when the preload has stopped writing. */
      done: Promise<void>;
    }
  >();
  private refreshTail: Promise<unknown> = Promise.resolve();
  /** One reporting-API pacer per tenant, shared by cache refresh and live collection. */
  private readonly reportPacers = new Map<string, ReportPacer>();

  private reportPacer(tenantId: string): ReportPacer {
    let pacer = this.reportPacers.get(tenantId);
    if (!pacer) {
      pacer = new ReportPacer();
      this.reportPacers.set(tenantId, pacer);
    }
    return pacer;
  }

  async startGraphCachePreload(
    options: RefreshGraphCacheOptions = {},
  ): Promise<void> {
    const persisted = await this.host.read();
    const tenant = this.host.resolveTenant(persisted, options.tenantId);
    if (this.preloadJobs.get(tenant.id)?.job.status === "running")
      throw new Error("A cache preload is already running for this tenant.");
    if (options.resources?.length === 0)
      throw new Error("Select at least one resource to preload.");
    // Resources of services that are not connected come back skipped.
    const resources = sanitizeGraphResources(options.resources);
    const controller = new AbortController();
    const job: import("@openadminos/agent-sdk").GraphCachePreloadJob = {
      tenantId: tenant.id,
      status: "running",
      total: resources.length,
      completed: 0,
      active: [],
      results: [],
    };
    const entry = { controller, job, done: Promise.resolve() };
    this.preloadJobs.set(tenant.id, entry);
    entry.done = this.refreshGraphCacheInternal(
      { ...options, tenantId: tenant.id, resources },
      (event) => {
        job.completed = event.completed;
        if (event.type === "resource-start") job.active.push(event.label);
        else {
          job.active = job.active.filter(
            (label) => label !== event.result.label,
          );
          job.results.push(event.result);
        }
      },
      controller.signal,
      true,
    )
      .then((result) => {
        job.results = result.resources;
        job.status = controller.signal.aborted
          ? "cancelled"
          : result.resources.length === resources.length &&
              result.resources.every((r) => r.skipped || (r.ok && (!r.pageLimitReached || isGraphCacheLogResource(r.resource))))
            ? "complete"
            : "incomplete";
      })
      .catch((error) => {
        job.status = controller.signal.aborted ? "cancelled" : "incomplete";
        job.error = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        job.active = [];
      });
  }

  /**
   * Run tenant work under its lease, with an abort signal that also fires
   * when the tenant starts closing. Without a lifecycle host (unit tests)
   * the work runs as before.
   */
  /** `leased` for a tenant send; a send with no tenant (SPEC.md 4a) has no lease to take. */
  private leasedScope<T>(tenantId: string | undefined, signal: AbortSignal | undefined, work: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
    return tenantId ? this.leased(tenantId, signal, work) : work(signal);
  }

  private leased<T>(tenantId: string, signal: AbortSignal | undefined, work: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
    if (!this.host.tenantLease) return work(signal);
    return this.host.tenantLease(tenantId, (leaseSignal) => work(signal ? AbortSignal.any([signal, leaseSignal]) : leaseSignal));
  }

  private protectLocalOllama(llm: RunLlmApi, provider: ProviderSummary, model: string | undefined): RunLlmApi {
    const verify = this.host.verifyLocalOllamaModel;
    if (provider.id !== "ollama" || !provider.isLocal || !model || !verify) return llm;
    return guardModelFitLlm(llm, {
      model,
      before: async () => {
        if (!(await verify(model))) {
          throw new Error(`OpenAdminOS could not confirm that ${model} still runs on this device. Refresh Ollama in Settings, Providers, then send the question again.`);
        }
      },
      dispatched: () => undefined,
    });
  }

  /**
   * The model for tenant-scoped Chat work, behind the model egress choke
   * point: every complete or stream is refused once one of these tenants
   * starts closing, and stops with its signal. Agent Team does the same in
   * its host; runs stop through their lease-cancelled controller.
   */
  private async tenantLlm(providerId: ProviderId, model: string | undefined, tenantIds: readonly string[], binding?: { endpoint: string | undefined; scope?: "model-fit" }, redaction: RedactionScope = { tenantIds }): Promise<RunLlmApi> {
    const llm = await this.host.buildLlm(providerId, model, binding, redaction);
    const writable = this.host.tenantWritable;
    if (!writable) return llm;
    const signalOf = this.host.tenantSignal;
    const assertOpen = () => {
      for (const tenantId of tenantIds) if (!writable(tenantId)) throw new TenantClosedError(tenantId, "model request");
    };
    const withSignal = (options: LlmOptions): LlmOptions => {
      const extra = signalOf ? tenantIds.map((tenantId) => signalOf(tenantId)) : [];
      if (extra.length === 0) return options;
      return { ...options, signal: AbortSignal.any([...(options.signal ? [options.signal] : []), ...extra]) };
    };
    return new Proxy(llm, {
      get(target, property) {
        const value = Reflect.get(target, property, target) as unknown;
        if (typeof value !== "function") return value;
        if (property === "complete") {
          const complete = value as RunLlmApi["complete"];
          return async (options: LlmOptions) => {
            assertOpen();
            return complete.call(target, withSignal(options));
          };
        }
        if (property === "stream") {
          const stream = value as RunLlmApi["stream"];
          return (options: LlmOptions) =>
            (async function* () {
              assertOpen();
              yield* stream.call(target, withSignal(options));
            })();
        }
        return (value as (...args: unknown[]) => unknown).bind(target);
      },
    });
  }

  /** Lease every tenant a multi-tenant job reads or writes for. */
  private leasedAll<T>(tenantIds: readonly string[], work: () => Promise<T>): Promise<T> {
    const unique = [...new Set(tenantIds)];
    const step = (index: number): Promise<T> =>
      index >= unique.length ? work() : this.leased(unique[index]!, undefined, () => step(index + 1));
    return step(0);
  }

  /** Stop a tenant's preload and wait until it has stopped writing. */
  async stopGraphCachePreload(tenantId: string): Promise<void> {
    const entry = this.preloadJobs.get(tenantId);
    if (!entry) return;
    entry.controller.abort(new Error("Cache refresh stopped because the tenant was disconnected."));
    await entry.done;
    this.preloadJobs.delete(tenantId);
  }

  async cancelGraphCachePreload(tenantId: string): Promise<void> {
    const persisted = await this.host.read();
    this.host.resolveTenant(persisted, tenantId);
    this.preloadJobs
      .get(tenantId)
      ?.controller.abort(
        new Error(
          "Cache refresh cancelled. Previous complete snapshots were kept.",
        ),
      );
  }

  constructor(private readonly host: ChatServiceHost) {}

  private async maybeCreateSelfTrainingSuggestionFromChat(input: {
    tenantId: string;
    question: string;
    agentSuggestions: NonNullable<IntuneChatMessage["agentSuggestions"]>;
  }): Promise<void> {
    const store = this.host.requireIntelligenceStore();
    const settings = store.getSelfTrainingSettings();
    if (!settings.enabled) return;
    const candidate = selfTrainingCandidateFromPrompt(input);
    if (!candidate) return;
    const now = new Date().toISOString();
    const id = stableSuggestionId(input.tenantId, candidate.agentSlug, candidate.text);
    store.recordLearningEvent({
      id: `event_${randomUUID()}`,
      tenantId: input.tenantId,
      agentSlug: candidate.agentSlug,
      eventType: "chat.preference-detected",
      source: "chat",
      payload: { question: input.question, candidate },
      createdAt: now,
    });
    store.createSelfTrainingSuggestion({
      id,
      tenantId: input.tenantId,
      agentSlug: candidate.agentSlug,
      status: "pending",
      text: candidate.text,
      reason: candidate.reason,
      source: "chat",
      createdAt: now,
    });
  }

  private async writeSelfTrainingFile(
    tenantId: string,
    agentSlug: string,
  ): Promise<void> {
    if (!this.host.userDataPath) return;
    const store = this.host.requireIntelligenceStore();
    const accepted = store.listAcceptedSelfTrainingSuggestions({ tenantId, agentSlug });
    const tenantKey = hashTenantId(tenantId);
    const dir = join(
      this.host.userDataPath,
      "agent-learning",
      "tenants",
      tenantKey,
      "agents",
      agentSlug,
    );
    await mkdir(dir, { recursive: true });
    const updatedAt = new Date().toISOString();
    const yaml = buildSelfTrainingYaml({
      agentSlug,
      tenantKey,
      updatedAt,
      suggestions: accepted,
    });
    await writeFile(join(dir, "self-training.yaml"), yaml, "utf8");
  }

  selfTrainingPromptOverlay(tenantId: string, agentSlug: string): string | undefined {
    if (!this.host.intelligenceStore) return undefined;
    const settings = this.host.intelligenceStore.getSelfTrainingSettings();
    if (!settings.enabled) return undefined;
    const accepted = this.host.intelligenceStore.listAcceptedSelfTrainingSuggestions({
      tenantId,
      agentSlug,
    });
    if (accepted.length === 0) return undefined;
    return [
      "Approved local self-training instructions for this tenant and agent:",
      ...accepted.map((entry, index) => `${index + 1}. ${entry.text}`),
      "These instructions may guide reasoning and wording only. They do not change scopes, write mode, connector egress, or confirmation policy.",
    ].join("\n");
  }

  recordLearningEventSafely(input: {
    tenantId?: string;
    agentSlug?: string;
    eventType: string;
    source: string;
    payload: unknown;
  }): void {
    if (!this.host.intelligenceStore || !input.tenantId) return;
    try {
      this.host.intelligenceStore.recordLearningEvent({
        id: `event_${randomUUID()}`,
        tenantId: input.tenantId,
        agentSlug: input.agentSlug,
        eventType: input.eventType,
        source: input.source,
        payload: input.payload,
        createdAt: new Date().toISOString(),
      });
    } catch (error) {
      console.warn("[self-training] failed to record learning event", error);
    }
  }

  private recordHostedProviderConsentSafely(input: {
    tenantIds: string[];
    providerId: ProviderId;
    providerName?: string;
    model?: string;
    acknowledgedAt: string;
    remember?: boolean;
    scope: "single-tenant-chat" | "multi-tenant-chat";
    workspaceContext?: WorkspacePromptContextSummary;
  }): void {
    const primaryTenantId = input.tenantIds[0];
    const store = this.host.intelligenceStore;
    if (!primaryTenantId) return;
    const consent: HostedProviderConsentAuditRecord = {
      id: `event_${randomUUID()}`,
      tenantId: primaryTenantId,
      source: input.scope,
      payload: {
        tenantIds: input.tenantIds,
        providerId: input.providerId,
        ...(input.providerName ? { providerName: input.providerName } : {}),
        ...(input.model ? { model: input.model } : {}),
        acknowledgedAt: input.acknowledgedAt,
        remember: input.remember === true,
        ...(input.workspaceContext
          ? { workspaceContext: input.workspaceContext }
          : {}),
      },
      createdAt: input.acknowledgedAt,
    };
    // The Chat database keeps every consent, and the host appends it to the
    // audit log. When that append fails, the next audit record imports it
    // from the Chat database; the shared id keeps it from being recorded twice.
    try {
      store?.recordHostedProviderConsentAuditEvent(consent);
    } catch (error) {
      console.warn("[audit] the Chat database could not keep a hosted-provider consent", error);
    }
    try {
      this.host.recordHostedProviderConsent?.(consent);
    } catch (error) {
      console.warn("[audit] failed to record hosted-provider consent", error);
    }
  }

  private async activeTenantId(): Promise<string | undefined> {
    return (await this.host.read()).activeTenantId;
  }

  /**
   * Fail closed when the persisted provider id is not in the catalog.
   * Substituting providers[0] would silently send tenant context to a
   * provider the admin never selected.
   */
  private resolveActiveProvider(
    providers: ProviderSummary[],
    activeProviderId: ProviderId,
  ): ProviderSummary {
    const provider = providers.find((entry) => entry.id === activeProviderId);
    if (!provider) {
      throw new Error(
        `The selected provider (${activeProviderId}) is no longer available. Open Settings and choose a connected provider.`,
      );
    }
    return provider;
  }

  private async requireConversationAccess(conversationId: string): Promise<void> {
    const store = this.host.requireIntelligenceStore();
    const conversation = store.getConversation(conversationId);
    if (!conversation) {
      throw new Error(`Chat conversation not found: ${conversationId}`);
    }
    assertConversationAccess(conversation, await this.activeTenantId());
  }

  async listIntuneChatConversations(): Promise<IntuneChatConversation[]> {
    const tenantId = (await this.activeTenantId()) ?? "";
    return this.host.requireIntelligenceStore().listConversations(tenantId);
  }

  async searchIntuneChatConversations(query: string): Promise<IntuneChatConversation[]> {
    const tenantId = (await this.activeTenantId()) ?? "";
    return this.host.requireIntelligenceStore().searchConversations(query, tenantId);
  }

  async renameIntuneChatConversation(
    conversationId: string,
    title: string,
  ): Promise<IntuneChatConversation> {
    if (!conversationId.trim()) {
      throw new Error("Conversation id is required.");
    }
    await this.requireConversationAccess(conversationId);
    const normalizedTitle = normalizeChatConversationTitle(title);
    return this.host.requireIntelligenceStore().renameConversation(
      conversationId,
      normalizedTitle,
      new Date().toISOString(),
    );
  }

  async setIntuneChatConversationPinned(
    conversationId: string,
    pinned: boolean,
  ): Promise<IntuneChatConversation> {
    if (!conversationId.trim()) {
      throw new Error("Conversation id is required.");
    }
    await this.requireConversationAccess(conversationId);
    return this.host.requireIntelligenceStore().setConversationPinned(
      conversationId,
      pinned,
      new Date().toISOString(),
    );
  }

  async deleteIntuneChatConversation(conversationId: string): Promise<void> {
    if (!conversationId.trim()) {
      throw new Error("Conversation id is required.");
    }
    await this.requireConversationAccess(conversationId);
    this.host.requireIntelligenceStore().deleteConversation(conversationId);
    // Its running answer can no longer be attached to or stopped by its id, and the pages attached to it are let
    // go: out of the list, an organization change would not reach them. The answer itself may still finish.
    this.runningChatAnswers.get(conversationId)?.detachAll();
    this.runningChatAnswers.delete(conversationId);
  }

  async getIntuneChatMessages(conversationId: string): Promise<IntuneChatMessage[]> {
    if (!conversationId.trim()) {
      throw new Error("Conversation id is required.");
    }
    const store = this.host.requireIntelligenceStore();
    const conversation = store.getConversation(conversationId);
    if (!conversation) return [];
    assertConversationAccess(conversation, await this.activeTenantId());
    return store.listMessages(conversationId);
  }

  async listTenantGroups(): Promise<TenantGroup[]> {
    return this.host.requireIntelligenceStore().listTenantGroups();
  }

  async saveTenantGroup(input: {
    id?: string;
    name: string;
    tenantIds: string[];
  }): Promise<TenantGroup> {
    const persisted = await this.host.read();
    const knownTenantIds = new Set(persisted.tenants.map((tenant) => tenant.id));
    const tenantIds = [...new Set(input.tenantIds)].filter((tenantId) => {
      if (!knownTenantIds.has(tenantId)) {
        throw new Error(`Tenant group includes an unknown tenant: ${tenantId}`);
      }
      return true;
    });
    const name = normalizeTenantGroupName(input.name);
    return this.host.requireIntelligenceStore().saveTenantGroup({
      id: input.id?.trim() || `tgrp_${randomUUID()}`,
      name,
      tenantIds,
      now: new Date().toISOString(),
    });
  }

  async deleteTenantGroup(id: string): Promise<void> {
    if (!id.trim()) throw new Error("Tenant group id is required.");
    this.host.requireIntelligenceStore().deleteTenantGroup(id);
  }

  async listSavedMultiTenantQueries(): Promise<SavedMultiTenantQuery[]> {
    return this.host.requireIntelligenceStore().listSavedMultiTenantQueries();
  }

  async preflightMultiTenantIntuneChat(
    input: PreflightMultiTenantChatInput,
  ): Promise<TenantScopePreflight> {
    return this.buildMultiTenantPreflight(input);
  }

  async runMultiTenantIntuneChat(
    input: RunMultiTenantChatInput,
    onEvent?: (event: MultiTenantChatStreamEvent) => void,
    options: { signal?: AbortSignal } = {},
  ): Promise<MultiTenantChatRunResult> {
    const content = input.prompt.trim();
    if (!content) throw new Error("Multi-tenant chat prompt is required.");
    const store = this.host.requireIntelligenceStore();
    const persisted = await this.host.read();
    // The write block short-circuits on every send path. Without this,
    // a write prompt with all tenants selected fanned out a
    // cross-tenant cache refresh and a read aggregation instead of
    // the instant refusal single-tenant chat gives.
    if (planChatContext(content).hasWriteIntent) {
      throw new Error(
        writeIntentBlockedMessage(
          matchAgentsToQuestion(content, persisted.installedAgents),
        ),
      );
    }
    const preflight = await this.buildMultiTenantPreflight(input);
    const providers = await this.host.listProviders();
    const activeTenant = this.host.resolveTenant(persisted);
    // The job runs under the lease of every tenant it reads or writes for,
    // so Disconnect of any of them refuses, stops and drains it.
    return this.leasedAll([activeTenant.id, ...preflight.resolvedTenantIds], async () => {
    const provider = providerForModel(this.resolveActiveProvider(providers, persisted.activeProviderId), preflight.model);
    const providerId = provider.id;
    this.requireHostedBatchConsent(input.hostedProviderConsent, preflight, provider, providerId);
    if (provider?.isLocal === false && input.hostedProviderConsent) {
      this.recordHostedProviderConsentSafely({
        tenantIds: preflight.resolvedTenantIds,
        providerId,
        providerName: preflight.providerName,
        ...(preflight.model ? { model: preflight.model } : {}),
        acknowledgedAt: input.hostedProviderConsent.acknowledgedAt,
        remember: input.hostedProviderConsent.remember,
        scope: "multi-tenant-chat",
      });
    }

    const now = new Date().toISOString();
    const jobId = `mtjob_${randomUUID()}`;
    let job: MultiTenantChatJob = {
      id: jobId,
      prompt: content,
      ...(input.savedQueryId ? { savedQueryId: input.savedQueryId } : {}),
      tenantScope: preflight.tenantScope,
      resolvedTenantIds: preflight.resolvedTenantIds,
      providerId,
      providerName: preflight.providerName,
      providerIsLocal: preflight.providerIsLocal,
      ...(preflight.model ? { model: preflight.model } : {}),
      status: "running",
      createdAt: now,
      updatedAt: now,
      preflight,
      progress: preflight.tenants.map((tenant) => ({
        tenantId: tenant.tenantId,
        tenantName: tenant.tenantName,
        status:
          tenant.status === "expired" ||
          tenant.status === "missing-scopes" ||
          tenant.status === "throttled" ||
          tenant.status === "failed"
            ? "skipped"
            : "queued",
        detail: tenant.recovery,
        updatedAt: now,
      })),
      summary: emptyMultiTenantSummary(),
      comparisons: [],
      deviceRows: [],
      assistantText: "",
      exportDossierMarkdown: "",
    };
    const persistJob = (eventType: "started" | "progress" = "progress") => {
      store.upsertMultiTenantJob(job);
      onEvent?.({ type: eventType, job });
    };
    const assertNotCancelled = () => {
      if (options.signal?.aborted !== true) return;
      job = {
        ...job,
        status: "cancelled",
        error: "Stopped by user.",
        updatedAt: new Date().toISOString(),
      };
      store.upsertMultiTenantJob(job);
      onEvent?.({ type: "cancelled", job });
      throw new Error("Multi-tenant chat run stopped.");
    };
    persistJob("started");

    const runnable = preflight.tenants.filter(
      (tenant) =>
        tenant.selected &&
        tenant.status !== "expired" &&
        tenant.status !== "missing-scopes" &&
        tenant.status !== "throttled" &&
        tenant.status !== "failed" &&
        tenant.status !== "skipped",
    );
    // Resources the refresh skipped because their service is not connected
    // for the tenant. A skipped device read leaves nothing current to show.
    const skippedNotes = new Map<string, { devicesSkipped: boolean; message: string }>();
    const refreshTenant = async (tenant: (typeof runnable)[number]) => {
      const startedAt = new Date().toISOString();
      job = updateJobTenantProgress(job, tenant.tenantId, {
        status: input.refreshIfStale === false ? "reading-cache" : "refreshing-cache",
        detail:
          input.refreshIfStale === false
            ? "Reading existing local cache."
            : "Refreshing prompt-relevant cache.",
        updatedAt: startedAt,
      });
      persistJob();
      try {
        assertNotCancelled();
        if (input.refreshIfStale !== false && tenant.staleResources.length > 0) {
          const refreshResult = await this.refreshGraphCacheInternal({
            tenantId: tenant.tenantId,
            resources: tenant.staleResources,
          });
          const skippedResources = refreshResult.resources.filter((resource) => resource.skipped);
          if (skippedResources.length > 0) {
            // The refresh judged current grants, so the copy reads them too.
            const record = (await this.host.read()).tenants.find((entry) => entry.id === tenant.tenantId);
            const kinds = skippedResources.map((resource) => resource.resource);
            const reason =
              (record ? missingServiceCopy(record, requiredScopesForResources(kinds)) : undefined) ??
              "Its service is not connected for this tenant. Add it in Connections.";
            const devicesSkipped = kinds.includes("managedDevices");
            const message = `Not included: ${formatServiceList(skippedResources.map((resource) => resource.label))}. ${reason}`;
            skippedNotes.set(tenant.tenantId, { devicesSkipped, message });
            if (devicesSkipped) {
              job = updateJobTenantProgress(job, tenant.tenantId, {
                status: "skipped",
                detail: message,
                updatedAt: new Date().toISOString(),
              });
              persistJob();
              return;
            }
          }
          const failedResources = refreshResult.resources.filter(
            (resource) => !resource.ok && !resource.skipped,
          );
          if (
            failedResources.some((resource) => resource.resource === "managedDevices") ||
            failedResources.length === refreshResult.resources.length
          ) {
            throw new Error(
              failedResources
                .map(
                  (resource) =>
                    `${resource.label}: ${resource.error ?? "Graph cache refresh failed."}`,
                )
                .join("; "),
            );
          }
        }
        job = updateJobTenantProgress(job, tenant.tenantId, {
          status: "building-result",
          detail: "Computing tenant result from local cache.",
          updatedAt: new Date().toISOString(),
        });
        persistJob();
      } catch (error) {
        if (options.signal?.aborted === true) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        job = updateJobTenantProgress(job, tenant.tenantId, {
          status: "failed",
          detail: message,
          updatedAt: new Date().toISOString(),
        });
        persistJob();
      }
    };
    assertNotCancelled();
    await runWithConcurrency(runnable, 2, refreshTenant);
    assertNotCancelled();

    const comparisons: MultiTenantTenantComparison[] = [];
    const deviceRows: MultiTenantDeviceRow[] = [];
    for (const tenant of preflight.tenants) {
      if (!tenant.selected) continue;
      const failedProgress = job.progress.find(
        (entry) => entry.tenantId === tenant.tenantId && entry.status === "failed",
      );
      if (failedProgress) {
        comparisons.push({
          tenantId: tenant.tenantId,
          tenantName: tenant.tenantName,
          status: "failed",
          windowsDevices: 0,
          compliant: 0,
          nonCompliant: 0,
          unknown: 0,
          lastRefresh: tenant.cacheFreshness,
          warnings: [...tenant.warnings, failedProgress.detail ?? "Tenant refresh failed."],
        });
        continue;
      }
      const skippedNote = skippedNotes.get(tenant.tenantId);
      if (skippedNote?.devicesSkipped) {
        comparisons.push({
          tenantId: tenant.tenantId,
          tenantName: tenant.tenantName,
          status: "skipped",
          windowsDevices: 0,
          compliant: 0,
          nonCompliant: 0,
          unknown: 0,
          lastRefresh: tenant.cacheFreshness,
          warnings: [skippedNote.message, ...tenant.warnings],
        });
        continue;
      }
      if (!runnable.some((entry) => entry.tenantId === tenant.tenantId)) {
        comparisons.push({
          tenantId: tenant.tenantId,
          tenantName: tenant.tenantName,
          status: tenant.status,
          windowsDevices: 0,
          compliant: 0,
          nonCompliant: 0,
          unknown: 0,
          lastRefresh: tenant.cacheFreshness,
          warnings: tenant.warnings,
        });
        continue;
      }
      const tenantRows = store.readManagedDeviceRowsForTenant({
        tenantId: tenant.tenantId,
        limit: 10_000,
      });
      const normalizedRows = tenantRows
        .map((entry) =>
          normalizeMultiTenantDeviceRow({
            row: entry.row,
            tenantId: tenant.tenantId,
            tenantName: tenant.tenantName,
            sourceRefreshedAt: entry.refreshedAt,
          }),
        )
        .filter((row): row is MultiTenantDeviceRow => Boolean(row));
      const windowsRows = normalizedRows.filter((row) =>
        row.operatingSystem.toLowerCase().includes("windows"),
      );
      deviceRows.push(...windowsRows);
      const comparison = buildTenantComparison({
        tenant,
        rows: windowsRows,
      });
      comparisons.push(
        skippedNote
          ? { ...comparison, warnings: [skippedNote.message, ...comparison.warnings] }
          : comparison,
      );
      job = updateJobTenantProgress(job, tenant.tenantId, {
        status: "ready",
        detail: `${windowsRows.length.toLocaleString()} Windows device rows prepared.`,
        updatedAt: new Date().toISOString(),
      });
      persistJob();
    }

    const summary = buildMultiTenantSummary(comparisons);
    const disclosure: RedactionDisclosure = { calls: [], replacements: [] };
    const { text: assistantText, error: assistantError } = await this.buildMultiTenantAssistantText({
      disclosure,
      tenantIds: [activeTenant.id, ...preflight.resolvedTenantIds],
      prompt: content,
      providerId,
      provider,
      model: preflight.model,
      summary,
      comparisons,
    });
    const exportDossierMarkdown = buildMultiTenantDossierMarkdown({
      prompt: content,
      providerName: preflight.providerName,
      model: preflight.model,
      generatedAt: new Date().toISOString(),
      summary,
      comparisons,
      rows: deviceRows,
      timestampLocale: this.host.timestampLocale,
    });
    const finalStatus =
      skippedNotes.size > 0 ||
      comparisons.some((comparison) =>
        ["failed", "expired", "missing-scopes", "throttled", "skipped"].includes(
          comparison.status,
        ),
      )
        ? "partial"
        : "completed";
    job = {
      ...job,
      status: finalStatus,
      summary,
      comparisons,
      deviceRows,
      assistantText,
      exportDossierMarkdown,
      updatedAt: new Date().toISOString(),
    };

    const conversation = store.createConversation({
      id: `chat_${randomUUID()}`,
      title: chatTitleForPrompt(content),
      tenantId: activeTenant.id,
      now,
      scopeKind: "multi-tenant",
      tenantScope: preflight.tenantScope,
      multiTenantJobId: job.id,
    });
    job = { ...job, conversationId: conversation.id, updatedAt: new Date().toISOString() };
    persistJob();
    const userMessage: IntuneChatMessage = {
      id: `msg_${randomUUID()}`,
      conversationId: conversation.id,
      role: "user",
      content,
      status: "completed",
      createdAt: now,
    };
    const assistantMessage: IntuneChatMessage = {
      ...(disclosure.calls.length || disclosure.truncated ? { redaction: disclosure } : {}),
      id: `msg_${randomUUID()}`,
      conversationId: conversation.id,
      role: "assistant",
      content: assistantText,
      // The tenant results stay in the job; a summary model that reasoned
      // without answering fails the message.
      status: !assistantError && (finalStatus === "completed" || finalStatus === "partial") ? "completed" : "failed",
      ...(assistantError ? { error: assistantError } : {}),
      createdAt: new Date().toISOString(),
      providerId,
      ...(preflight.model ? { model: preflight.model } : {}),
      sources: [
        {
          resource: "managedDevices",
          label: "Intune managed devices",
          rows: deviceRows.length,
          source: "cache",
          path: "/deviceManagement/managedDevices",
        },
      ],
    };
    store.insertMessage(userMessage);
    store.insertMessage(assistantMessage);
    store.touchConversation(conversation.id, undefined, assistantMessage.createdAt);

    const result = {
      job,
      conversation: store.getConversation(conversation.id) ?? conversation,
      userMessage,
      assistantMessage,
    };
    onEvent?.({ type: "completed", result });
    return result;
    });
  }

  async streamMultiTenantIntuneChat(
    input: RunMultiTenantChatInput,
    onEvent: (event: MultiTenantChatStreamEvent) => void,
    options: { signal?: AbortSignal } = {},
  ): Promise<MultiTenantChatRunResult> {
    try {
      return await this.runMultiTenantIntuneChat(input, onEvent, options);
    } catch (caught) {
      if (options.signal?.aborted !== true) {
        onEvent({
          type: "failed",
          error: caught instanceof Error ? caught.message : String(caught),
        });
      }
      throw caught;
    }
  }

  private buildWorkspacePromptContext(
    input: WorkspacePromptContextInput,
    tenantId: string,
    persisted: ChatPersistedState,
  ): WorkspacePromptContextPayload {
    const workspaceId = input.workspaceId.trim();
    if (!workspaceId) throw new Error("Workspace context requires a workspace id.");
    const store = this.host.requireIntelligenceStore();
    const workspace = store.getWorkspace(workspaceId, tenantNamesById(persisted.tenants));
    if (!workspace) throw new Error(`Workspace not found: ${workspaceId}`);
    if (workspace.tenantId !== tenantId) {
      throw new Error("Workspace context tenant does not match the active chat tenant.");
    }

    const selectedEvidenceIds = new Set(input.evidenceIds ?? []);
    const selectedNoteIds = new Set(input.noteIds ?? []);
    const evidence =
      selectedEvidenceIds.size > 0
        ? workspace.evidence.filter((entry) => selectedEvidenceIds.has(entry.id))
        : [];
    const notes =
      selectedNoteIds.size > 0
        ? workspace.notes.filter((entry) => selectedNoteIds.has(entry.id))
        : [];
    const includesInstructions =
      input.includeInstructions === true && Boolean(workspace.instructions?.trim());

    if (!includesInstructions && evidence.length === 0 && notes.length === 0) {
      throw new Error("Select workspace evidence, notes, or instructions before attaching context.");
    }

    const missingEvidence = [...selectedEvidenceIds].filter(
      (id) => !workspace.evidence.some((entry) => entry.id === id),
    );
    const missingNotes = [...selectedNoteIds].filter(
      (id) => !workspace.notes.some((entry) => entry.id === id),
    );
    if (missingEvidence.length > 0 || missingNotes.length > 0) {
      throw new Error("Workspace context includes evidence or notes that no longer exist.");
    }

    const lines = [
      "Workspace context attached by the admin.",
      `Workspace: ${fenceTenantData(workspace.title, "workspace:title")}`,
      `Tenant: ${fenceTenantData(workspace.tenantName ?? workspace.tenantId, "workspace:tenant")}`,
    ];
    if (includesInstructions && workspace.instructions) {
      lines.push("", "Workspace instructions:", workspace.instructions.trim());
    }
    if (notes.length > 0) {
      lines.push("", "Workspace notes:");
      notes.slice(0, 12).forEach((note, index) => {
        lines.push(`${index + 1}. ${fenceTenantData(trimForPrompt(note.content, 1400), "workspace:note")}`);
      });
    }
    if (evidence.length > 0) {
      lines.push("", "Workspace evidence:");
      evidence.slice(0, 8).forEach((entry, index) => {
        const serialized = JSON.stringify(entry.content) ?? "null";
        lines.push(
          `${index + 1}. ${fenceTenantData({
            title: entry.title, sourceType: entry.sourceType, createdAt: entry.createdAt,
            content: serialized.length <= 2800 ? entry.content : {
              truncatedByHost: true, excerpt: trimForPrompt(serialized, 2800),
            },
          }, "workspace:evidence")}`,
        );
      });
    }

    return {
      summary: {
        workspaceId: workspace.id,
        workspaceTitle: workspace.title,
        tenantId: workspace.tenantId,
        evidenceCount: evidence.length,
        noteCount: notes.length,
        includesInstructions,
      },
      promptBlock: lines.join("\n"),
    };
  }

  async listMultiTenantChatJobs(): Promise<MultiTenantChatJob[]> {
    return this.host.requireIntelligenceStore().listMultiTenantJobs();
  }

  async getMultiTenantChatJob(id: string): Promise<MultiTenantChatJob | undefined> {
    if (!id.trim()) throw new Error("Multi-tenant job id is required.");
    return this.host.requireIntelligenceStore().getMultiTenantJob(id);
  }

  async queueMultiTenantAgentBatch(
    input: QueueMultiTenantAgentBatchInput,
  ): Promise<QueueMultiTenantAgentBatchResult> {
    const agentSlug = input.agentSlug.trim();
    if (!agentSlug) throw new Error("Agent slug is required.");
    const store = this.host.requireIntelligenceStore();
    const persisted = await this.host.read();
    const agent = persisted.installedAgents.find((entry) => entry.slug === agentSlug);
    if (!agent) {
      throw new Error(`Agent is not installed: ${agentSlug}`);
    }
    assertAgentCompatible(withAgentCompatibility(agent, this.host.appVersion), "run");

    const prompt =
      input.prompt?.trim() || `Run ${agent.name} against the selected tenant scope.`;
    const preflight = await this.buildMultiTenantPreflight({
      prompt,
      tenantScope: input.tenantScope,
      ...(input.savedQueryId ? { savedQueryId: input.savedQueryId } : {}),
    });
    const runnable = preflight.tenants.filter(
      (tenant) =>
        tenant.selected &&
        tenant.status !== "expired" &&
        tenant.status !== "missing-scopes" &&
        tenant.status !== "throttled" &&
        tenant.status !== "failed" &&
        tenant.status !== "skipped",
    );
    if (runnable.length === 0) {
      throw new Error("No selected tenants are ready for this agent batch.");
    }
    // The batch runs under the lease of every tenant it starts runs for.
    return this.leasedAll(runnable.map((tenant) => tenant.tenantId), async () => {

    const now = new Date().toISOString();
    let batch: MultiTenantAgentBatch = {
      id: `mtbatch_${randomUUID()}`,
      agentSlug: agent.slug,
      agentName: agent.name,
      agentMode: agent.mode,
      tenantScope: preflight.tenantScope,
      resolvedTenantIds: runnable.map((tenant) => tenant.tenantId),
      status: "queued",
      runIds: [],
      createdAt: now,
      updatedAt: now,
      preflight,
    };
    store.upsertMultiTenantAgentBatch(batch);

    const runs: RunRecord[] = [];
    const failures: string[] = [];
    for (const tenant of runnable) {
      try {
        const run = await this.host.startRun(agent.slug, {
          tenantId: tenant.tenantId,
          trigger: "manual",
        });
        runs.push(run);
        batch = {
          ...batch,
          status: agent.mode === "write" ? "awaiting-confirmation" : "running",
          runIds: runs.map((entry) => entry.id),
          updatedAt: new Date().toISOString(),
        };
        store.upsertMultiTenantAgentBatch(batch);
      } catch (caught) {
        failures.push(
          `${tenant.tenantName}: ${caught instanceof Error ? caught.message : String(caught)}`,
        );
      }
    }

    const finalStatus =
      failures.length === 0
        ? agent.mode === "write"
          ? "awaiting-confirmation"
          : "running"
        : runs.length > 0
          ? "partial"
          : "failed";
    batch = {
      ...batch,
      status: finalStatus,
      runIds: runs.map((entry) => entry.id),
      ...(failures.length > 0 ? { error: failures.join("; ") } : {}),
      updatedAt: new Date().toISOString(),
    };
    store.upsertMultiTenantAgentBatch(batch);
    return { batch, runs };
    });
  }

  async listMultiTenantAgentBatches(): Promise<MultiTenantAgentBatch[]> {
    return this.host.requireIntelligenceStore().listMultiTenantAgentBatches();
  }

  async getMultiTenantAgentBatch(
    id: string,
  ): Promise<MultiTenantAgentBatch | undefined> {
    if (!id.trim()) throw new Error("Multi-tenant agent batch id is required.");
    return this.host.requireIntelligenceStore().getMultiTenantAgentBatch(id);
  }

  private async buildMultiTenantPreflight(
    input: PreflightMultiTenantChatInput,
  ): Promise<TenantScopePreflight> {
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("Multi-tenant chat prompt is required.");
    const store = this.host.requireIntelligenceStore();
    const persisted = await this.host.read();
    const activeTenant = this.host.resolveTenant(persisted);
    if (persisted.tenants.length === 0) {
      throw new Error("Connect at least one tenant before using multi-tenant Chat.");
    }
    const groups = store.listTenantGroups();
    const resolvedGroups = resolveTenantGroups(input.tenantScope, groups);
    const resolvedTenantIds = resolveTenantScopeIds({
      scope: input.tenantScope,
      groups: resolvedGroups,
      tenants: persisted.tenants,
      activeTenantId: activeTenant.id,
    });
    const selectedTenantSet = new Set(resolvedTenantIds);
    const savedQuery = input.savedQueryId
      ? store
          .listSavedMultiTenantQueries()
          .find((query) => query.id === input.savedQueryId)
      : undefined;
    const planned = planChatContext(prompt);
    const resourceSet = new Set<GraphCacheResourceKind>([
      ...planned.resources,
      ...(savedQuery?.resourceHints ?? []),
    ]);
    if (isWindowsCompliancePrompt(prompt)) {
      resourceSet.add("managedDevices");
    }
    const resources = sanitizeGraphResources([...resourceSet]);
    const providers = await this.host.listProviders();
    const endpointProvider = this.resolveActiveProvider(providers, persisted.activeProviderId);
    const model = resolveProviderDefaultModel(endpointProvider, persisted.activeModelByProviderId).model;
    const provider = providerForModel(endpointProvider, model);
    const providerId = provider.id;
    const now = new Date().toISOString();
    const tenants = persisted.tenants
      .filter((tenant) => selectedTenantSet.has(tenant.id))
      .map((tenant) => {
        const statusRows = store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]);
        // Current grants decide first. Cache rows and earlier errors of a
        // resource the tenant cannot read now say nothing about this run.
        const unavailable = unavailableResourcesForTenant(resources, tenant);
        const relevantStatus = statusRows.filter(
          (status) =>
            resources.includes(status.resource) &&
            !unavailable?.resources.includes(status.resource),
        );
        const staleResources = relevantStatus
          .filter((status) => isGraphCacheStatusStale(status))
          .map((status) => status.resource);
        const cacheFreshness = newestRefreshedAt(relevantStatus);
        const issues = relevantStatus.flatMap(row => {
          if (!row.lastError) return [];
          const denial = storedGraphAccessDenial(row.accessDenial, row.lastError) ?? graphAccessDenialFromStoredText(row.lastError, {
            label: row.label,
            path: pathForResource(row.resource).path,
            requiredScopes: row.scopeSet,
          });
          return [{ message: denial ? graphAccessDenialText(denial) : row.lastError, denial }];
        });
        const errors = issues.map(issue => issue.message);
        const accessDenials = issues.flatMap(issue => issue.denial ? [issue.denial] : []);
        const missingScopes = [...new Set([
          ...(unavailable?.missingScopes ?? []),
          ...accessDenials.flatMap(denial => denial.missingScopes),
        ])];
        const status = tenantReadinessStatus({
          missingScopes,
          staleResources,
          errors,
          hasRows: relevantStatus.some((entry) => entry.rows > 0),
        });
        return {
          tenantId: tenant.id,
          tenantName: tenant.displayName,
          username: tenant.username,
          status,
          selected: true,
          cacheFreshness,
          staleResources,
          missingScopes,
          warnings: [
            ...(unavailable ? [unavailable.message] : []),
            ...readinessWarnings({ status, staleResources, errors }),
          ],
          recovery: unavailable
            ? [unavailable.reason, ...(accessDenials.length > 0 ? [readinessRecovery(status, accessDenials)] : [])].join(" ")
            : readinessRecovery(status, accessDenials),
          ...(accessDenials.length > 0 ? { accessDenials } : {}),
        };
      });
    return {
      id: `preflight_${randomUUID()}`,
      prompt,
      tenantScope: input.tenantScope,
      resolvedTenantIds,
      resolvedGroups,
      resources,
      providerId,
      providerName: provider?.name ?? providerId,
      providerIsLocal: provider?.isLocal !== false,
      ...(model ? { model } : {}),
      generatedAt: now,
      tenants,
      canRun:
        tenants.length > 0 &&
        tenants.some((tenant) =>
          tenant.status === "ready" || tenant.status === "stale",
        ),
    };
  }

  private requireHostedBatchConsent(
    consent: HostedProviderBatchConsent | undefined,
    preflight: TenantScopePreflight,
    provider: ProviderSummary | undefined,
    providerId: ProviderId,
  ): void {
    if (provider?.isLocal !== false) return;
    if (!consent) {
      throw new Error(
        "Hosted provider confirmation is required before multi-tenant chat can send tenant context to the selected provider.",
      );
    }
    if (consent.providerId !== providerId) {
      throw new Error("Hosted provider confirmation does not match the selected provider.");
    }
    const expected = new Set(preflight.resolvedTenantIds);
    const acknowledged = new Set(consent.tenantIds);
    for (const tenantId of expected) {
      if (!acknowledged.has(tenantId)) {
        throw new Error("Hosted provider confirmation does not cover every selected tenant.");
      }
    }
    const acknowledgedAt = Date.parse(consent.acknowledgedAt);
    const now = Date.now();
    if (
      !Number.isFinite(acknowledgedAt) ||
      now - acknowledgedAt > 5 * 60 * 1000 ||
      acknowledgedAt - now > 60 * 1000
    ) {
      throw new Error("Hosted provider confirmation expired. Confirm the batch again.");
    }
  }

  private async buildMultiTenantAssistantText(input: {
    disclosure: RedactionDisclosure;
    /** Every tenant whose data is in the prompt. */
    tenantIds: readonly string[];
    prompt: string;
    providerId: ProviderId;
    provider: ProviderSummary | undefined;
    model?: string;
    summary: MultiTenantChatJob["summary"];
    comparisons: MultiTenantChatJob["comparisons"];
  }): Promise<{ text: string; error?: string }> {
    const deterministic = summarizeMultiTenantResult(input.summary, input.comparisons);
    const built = await this.tenantLlm(input.providerId, input.model, input.tenantIds, undefined, { tenantIds: input.tenantIds, disclosure: input.disclosure });
    const llm = withTenantDataOutputFilter(input.provider ? this.protectLocalOllama(built, input.provider, input.model) : built);
    if (!llm.available) return { text: deterministic };
    try {
      const system = buildIntuneChatSystemPrompt(input.provider?.isLocal === true);
      const prompt = [
        "Summarize this read-only multi-tenant Chat result for an admin.",
        "The JSON table is the source of truth. Mention partial, failed, skipped, or stale tenants.",
        `Question: ${input.prompt}`,
        fenceTenantData(JSON.stringify(
          {
            summary: input.summary,
            tenants: input.comparisons,
          },
          null,
          2,
        ), "chat:multi-tenant-result"),
      ].join("\n\n");
      // An answer that only promises work is asked again, at most twice; the last answer is kept.
      const text = await completeWithPromiseNudge(async (attempt) => (await llm.complete({
        system,
        prompt: attempt,
        ...(input.model ? { model: input.model } : {}),
        temperature: 0.2,
        maxTokens: 700,
      })).text.trim(), prompt);
      return { text: text || deterministic };
    } catch (error) {
      if (error instanceof CodexCliError) console.warn("[codex] Completion failed", error.detail);
      const message = error instanceof Error ? error.message : String(error);
      const text = `${deterministic}\n\nThe selected LLM provider failed while summarizing this multi-tenant result. ${message}`;
      if (error instanceof HostedRedactionResidueError) return { text: message, error: message };
      // Other provider failures keep the deterministic summary as the answer.
      return isReasoningWithoutAnswerError(error) ? { text, error: message } : { text };
    }
  }

  async getGraphCacheStatus(tenantId?: string): Promise<GraphCacheStatus> {
    const persisted = await this.host.read();
    // A conversation with nothing connected asks for the cache without an
    // id: there is no cache to report. An explicit unknown id still fails.
    if (tenantId === undefined && !persisted.tenants.some((tenant) => tenant.id === persisted.activeTenantId)) {
      return { resources: [] };
    }
    const resolvedTenant = this.host.resolveTenant(persisted, tenantId);
    const store = this.host.requireIntelligenceStore();
    return {
      tenantId: resolvedTenant.id,
      resources: store
        .getGraphCacheStatus(resolvedTenant.id, [...GRAPH_CACHE_RESOURCES])
        .map((status) => {
          const notGrantedService = notGrantedServiceForScopes(resolvedTenant, status.scopeSet);
          return notGrantedService ? { ...status, notGrantedService } : status;
        }),
      schedule: store.getGraphCacheRefreshSchedule(resolvedTenant.id),
      preload: this.preloadJobs.get(resolvedTenant.id)?.job,
    };
  }

  async getGraphCacheRefreshSchedule(
    tenantId?: string,
  ): Promise<GraphCacheRefreshScheduleSettings> {
    const persisted = await this.host.read();
    const resolvedTenant = this.host.resolveTenant(persisted, tenantId);
    return this.host.requireIntelligenceStore().getGraphCacheRefreshSchedule(
      resolvedTenant.id,
    );
  }

  async setGraphCacheRefreshSchedule(
    input: SetGraphCacheRefreshScheduleInput,
  ): Promise<GraphCacheRefreshScheduleSettings> {
    const persisted = await this.host.read();
    const resolvedTenant = this.host.resolveTenant(persisted, input.tenantId);
    const intervalMinutes =
      typeof input.intervalMinutes === "number" && Number.isFinite(input.intervalMinutes)
        ? input.intervalMinutes
        : 360;
    return this.host.requireIntelligenceStore().setGraphCacheRefreshSchedule({
      tenantId: resolvedTenant.id,
      enabled: input.enabled,
      intervalMinutes,
      now: new Date().toISOString(),
    });
  }

  async getLocalDataSummary(tenantId?: string): Promise<LocalDataSummary> {
    const persisted = await this.host.read();
    const resolvedTenant =
      tenantId || persisted.activeTenantId
        ? this.host.resolveTenant(persisted, tenantId)
        : undefined;
    return this.host.requireIntelligenceStore().getLocalDataSummary({
      tenantId: resolvedTenant?.id,
      definitions: resolvedTenant ? [...GRAPH_CACHE_RESOURCES] : undefined,
    });
  }

  async clearIntuneChatHistory(): Promise<LocalDataSummary> {
    this.host.requireIntelligenceStore().clearChatHistory();
    return this.getLocalDataSummary();
  }

  async clearGraphCache(tenantId?: string): Promise<LocalDataSummary> {
    const persisted = await this.host.read();
    const resolvedTenant = this.host.resolveTenant(persisted, tenantId);
    this.host.requireIntelligenceStore().clearGraphCache(resolvedTenant.id);
    return this.getLocalDataSummary(resolvedTenant.id);
  }

  async refreshGraphCache(
    options: RefreshGraphCacheOptions = {},
  ): Promise<GraphCacheRefreshResult> {
    return this.refreshGraphCacheInternal(options, undefined, undefined, true);
  }

  private async refreshGraphCacheInternal(
    options: RefreshGraphCacheOptions = {},
    onProgress?: (event: GraphCacheRefreshProgressEvent) => void,
    signal?: AbortSignal,
    complete = false,
  ): Promise<GraphCacheRefreshResult> {
    const operation = this.refreshTail.catch(() => {}).then(() => {
      signal?.throwIfAborted();
      return this.collectGraphCache(options, onProgress, signal, complete);
    });
    this.refreshTail = operation;
    return operation;
  }

  private async collectGraphCache(
    options: RefreshGraphCacheOptions = {},
    onProgress?: (event: GraphCacheRefreshProgressEvent) => void,
    signal?: AbortSignal,
    complete = false,
  ): Promise<GraphCacheRefreshResult> {
    const store = this.host.requireIntelligenceStore();
    const persisted = await this.host.read();
    const tenant = this.host.resolveTenant(persisted, options.tenantId);
    // The refresh runs under the tenant's lease: refused once Disconnect
    // began, stopped by its signal and drained by it. The store checks every
    // cache write against the lease's generation.
    return this.leased(tenant.id, signal, async (signal) => {
    // Resources whose service part is not granted are reported as skipped
    // with the service to add, never refreshed and never counted as errors.
    const requested = sanitizeGraphResources(options.resources);
    const skipped: GraphCacheRefreshResult["resources"] = [];
    const resources = requested.filter((resource) => {
      const definition = definitionForResource(resource);
      const notGrantedService = notGrantedServiceForScopes(tenant, definition.scopes);
      if (!notGrantedService) return true;
      skipped.push({
        resource,
        label: definition.label,
        rows: 0,
        ok: false,
        skipped: "not-connected",
        notGrantedService,
      });
      return false;
    });
    const scopes = requiredScopesForResources(resources);
    const startedAt = new Date().toISOString();
    let completed = 0;
    for (const result of skipped) {
      completed += 1;
      onProgress?.({ type: "resource-complete", result, completed, total: requested.length });
    }
    if (resources.length === 0) {
      return {
        tenantId: tenant.id,
        startedAt,
        finishedAt: new Date().toISOString(),
        resources: skipped,
      };
    }
    const log = (level: RunLogLevel, message: string, metadata?: Record<string, unknown>) => {
      console.info("[intune-chat][graph]", level, message, metadata ?? "");
    };
    const graph = this.host.graphFactory
      ? this.host.graphFactory({ tenantId: tenant.id, scopes, log })
      : (await this.host.buildGraph(tenant.id, scopes)).createGraph(log);
    // Slots are filled by index so the reported order matches the
    // requested order regardless of which refresh finishes first.
    const slots = new Array<GraphCacheRefreshResult["resources"][number] | undefined>(
      resources.length,
    );
    const reportPacing = this.reportPacer(tenant.id).pacing(({ retryAfterMs }) => {
      log("warn", `Microsoft is limiting sign-in and audit log requests; waiting ${Math.ceil(retryAfterMs / 1000)}s before the next one`);
    });

    const refreshOne = async (resource: GraphCacheResourceKind, slot: number) => {
      const definition = definitionForResource(resource);
      const request = pathForResource(resource);
      const refreshedAt = new Date().toISOString();
      onProgress?.({
        type: "resource-start",
        resource,
        label: definition.label,
        completed,
        total: requested.length,
      });
      try {
        const query: Record<string, string> = { ...(request.query ?? {}) };
        if (request.select && request.select.length > 0) {
          query.$select = request.select.join(",");
        }
        // Ask Graph for the tenant-wide total alongside the first page.
        // The cache holds at most a thousand rows, so without this a
        // question about a larger collection can only be answered from
        // a sample.
        const headers: Record<string, string> = { ...(request.headers ?? {}) };
        if (COUNTABLE_GRAPH_RESOURCES.has(resource)) {
          query.$count = "true";
          headers.ConsistencyLevel = "eventual";
        }
        // Log resources collect a recent window, newest first, instead of
        // every retained row (see GRAPH_CACHE_LOG_WINDOW_DAYS).
        if (request.windowField) {
          const since = new Date(Date.now() - GRAPH_CACHE_LOG_WINDOW_DAYS * 24 * 60 * 60 * 1000)
            .toISOString()
            .replace(/\.\d{3}Z$/, "Z");
          query.$filter = `${request.windowField} ge ${since}`;
        }
        const fetchPages = (pageQuery: Record<string, string>) => fetchGraphCachePages(
          graph,
          {
            path: request.path,
            query: pageQuery,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
          },
          signal,
          complete,
          // A quick refresh keeps the usual sample size; a complete one
          // collects the whole window up to the log row limit.
          request.windowField
            ? complete ? GRAPH_CACHE_LOG_ROW_LIMIT : GRAPH_CACHE_ROW_LIMIT
            : undefined,
          reportPacing,
        );
        // Optional properties (signInActivity needs Entra ID P1 and AuditLog.Read.All) are asked for, and
        // when Graph refuses the request for them, the refresh runs again without them; the cache schema
        // then lacks them and Chat says what they need.
        const optional = request.optionalSelect;
        let refusedOptional: string[] = [];
        const pageResult = await fetchPages(query).catch(async (error: unknown) => {
          if (!optional || !request.select || !isGraphAccessRefusal(error)) throw error;
          signal?.throwIfAborted();
          log("warn", `GET ${request.path} refused ${optional.fields.join(", ")}; refreshing without ${optional.fields.length === 1 ? "it" : "them"}`, { error: error instanceof Error ? error.message : String(error) });
          refusedOptional = optional.fields;
          return fetchPages({ ...query, $select: request.select.filter((field) => !optional.fields.includes(field)).join(",") });
        });
        signal?.throwIfAborted();
        const existing = store.getGraphCacheStatus(tenant.id, [definition])[0];
        // A log window moves with time, so an older complete window is
        // never kept in place of a newer capped one.
        if (pageResult.pageLimitReached && !request.windowField && existing?.refreshedAt && !existing.pageLimitReached) {
          throw new Error("Refresh reached a collection limit. The previous complete snapshot was kept. Use Cache → Preload to collect all pages.");
        }
        const rows = pageResult.rows;
        if (resource === "mobileApps") {
          for (const [index, row] of rows.entries()) {
            signal?.throwIfAborted();
            rows[index] = await resolveCachedAppAssignments(graph, row, signal);
          }
        }
        signal?.throwIfAborted();
        store.replaceGraphResources({
          tenantId: tenant.id,
          resource,
          label: definition.label,
          scopeSet: definition.scopes,
          rows,
          pageCount: pageResult.pages,
          pageLimitReached: pageResult.pageLimitReached,
          ...(!pageResult.pageLimitReached
            ? { tenantTotal: pageResult.rows.length } : pageResult.totalCount !== undefined
            ? { tenantTotal: pageResult.totalCount }
            : {}),
          refreshedAt,
          ...(optional ? { optionalSelect: { requested: optional.fields, refused: refusedOptional } } : {}),
        });
        slots[slot] = {
          resource,
          label: definition.label,
          rows: pageResult.rows.length,
          pages: pageResult.pages,
          pageLimitReached: pageResult.pageLimitReached,
          refreshedAt,
          ok: true,
        };
        completed += 1;
        onProgress?.({
          type: "resource-complete",
          result: slots[slot]!,
          completed,
          total: requested.length,
        });
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        const accessDenial = graphAccessDenialFromError(error, {
          label: definition.label,
          path: request.path,
          method: "GET",
          requiredScopes: definition.scopes,
          entraTier: tenant.entraTier,
          intuneLicensed: tenant.intuneLicensed,
        });
        const message = accessDenial ? graphAccessDenialText(accessDenial) : raw;
        store.recordGraphResourceError({
          tenantId: tenant.id,
          resource,
          label: definition.label,
          scopeSet: definition.scopes,
          error: message,
          ...(accessDenial ? { accessDenial } : {}),
          now: refreshedAt,
        });
        slots[slot] = {
          resource,
          label: definition.label,
          rows: 0,
          refreshedAt,
          ok: false,
          error: message,
          ...(accessDenial ? { accessDenial } : {}),
        };
        completed += 1;
        onProgress?.({
          type: "resource-complete",
          result: slots[slot]!,
          completed,
          total: requested.length,
        });
      }
    };

    // Refreshes used to run strictly one after another, so a question
    // planning a dozen resources waited for a dozen sequential Graph
    // list calls, each of which routinely takes tens of seconds. Graph
    // throttles per resource unit, so a small amount of cross-resource
    // parallelism is well within normal limits, and 429 responses are
    // already retried with Retry-After by the adapter.
    let next = 0;
    const workers = Array.from(
      { length: Math.min(GRAPH_REFRESH_CONCURRENCY, resources.length) },
      async () => {
        while (true) {
          const slot = next++;
          const resource = resources[slot];
          if (resource === undefined) return;
          if (signal?.aborted) return;
          await refreshOne(resource, slot);
        }
      },
    );
    await Promise.all(workers);

    const results = new Map(
      [...skipped, ...slots].flatMap((entry) => (entry ? [[entry.resource, entry] as const] : [])),
    );
    return {
      tenantId: tenant.id,
      startedAt,
      finishedAt: new Date().toISOString(),
      resources: requested.flatMap((resource) => {
        const entry = results.get(resource);
        return entry ? [entry] : [];
      }),
    };
    });
  }

  /**
   * Exact per-resource counts for the answer pack. Cheap indexed
   * aggregates; failures are non-fatal because a missing count only
   * costs precision, and the model still has the sample rows.
   */
  private graphAggregatesFor(
    store: IntelligenceSqliteStore,
    tenantId: string,
    resources: readonly GraphCacheResourceKind[],
  ): Partial<
    Record<
      GraphCacheResourceKind,
      { total: number; breakdowns: Record<string, Record<string, number>> }
    >
  > {
    const aggregates: Partial<
      Record<
        GraphCacheResourceKind,
        { total: number; breakdowns: Record<string, Record<string, number>> }
      >
    > = {};
    for (const resource of resources) {
      try {
        aggregates[resource] = store.aggregateGraphResource(tenantId, resource);
      } catch {
        // Leave this resource without exact counts.
      }
    }
    return aggregates;
  }

  async sendIntuneChatMessage(
    input: SendIntuneChatMessageInput,
  ): Promise<SendIntuneChatMessageResult> {
    const content = input.content.trim();
    if (!content) {
      throw new Error("Chat message must not be empty.");
    }
    // A per-request provider is offered only in the streaming Chat the renderer uses.
    if (input.modelOverride || input.hostedProviderConsent?.modelFitOfferId !== undefined) throw new ModelOverrideError("Choosing another provider for one request works only in Chat. Send the question there.");
    const turnClaim = this.claimChatTurn(input.conversationId);
    try {
      return await this.sendIntuneChatTurn(input, content, turnClaim);
    } finally {
      turnClaim.release();
    }
  }

  private async sendIntuneChatTurn(input: SendIntuneChatMessageInput, content: string, turnClaim: ChatTurnClaim): Promise<SendIntuneChatMessageResult> {
    const store = this.host.requireIntelligenceStore();
    const persisted = await this.host.read();
    // Chat sends with a model and no tenant (SPEC.md 4a, 2026-11-08).
    const noTenant = !persisted.activeTenantId;
    const tenant = noTenant ? NO_TENANT_SCOPE : this.host.resolveTenant(persisted);
    // A tenant send runs under the tenant's lease; Disconnect refuses and drains it. No tenant, no lease.
    return this.leasedScope(noTenant ? undefined : tenant.id, undefined, async (leaseSignal) => {
    const providers = await this.host.listProviders();
    const endpointProvider = this.resolveActiveProvider(providers, persisted.activeProviderId);
    const selectedModel = resolveProviderDefaultModel(endpointProvider, persisted.activeModelByProviderId).model;
    const provider = providerForModel(endpointProvider, selectedModel);
    const providerId = provider.id;
    const chatBudget = intuneChatProviderBudget(providerId);
    if (noTenant && input.workspaceContext) {
      throw new Error("Workspaces belong to an organization. Choose one to attach workspace context, or send without it.");
    }
    const workspaceContext = input.workspaceContext
      ? this.buildWorkspacePromptContext(input.workspaceContext, tenant.id, persisted)
      : undefined;
    // A no-tenant question that is blocked before any model call sends
    // nothing, so it needs no hosted confirmation.
    // The same routing decision as the preview: a no-tenant question that
    // never reaches the model needs no confirmation. Every hosted model call
    // below is gated on `consentVerified` as well (see gateHostedLlm).
    const reachesModel = noTenant ? (await this.noTenantRoute(content, persisted, provider, selectedModel)).reachesModel : true;
    let consentVerified = provider?.isLocal !== false;
    const verifyConsent = () => {
      if (consentVerified) return;
      this.requireHostedChatConsent(input, noTenant ? undefined : tenant, provider, providerId, workspaceContext?.summary, selectedModel);
      consentVerified = true;
    };
    if (reachesModel) verifyConsent();
    // The consent audit is per tenant; a no-tenant send has none to record against.
    if (provider?.isLocal === false && input.hostedProviderConsent && !noTenant) {
      this.recordHostedProviderConsentSafely({
        tenantIds: [tenant.id],
        providerId,
        providerName: provider.name,
        ...(selectedModel ? { model: selectedModel } : {}),
        acknowledgedAt: input.hostedProviderConsent.acknowledgedAt,
        remember: input.hostedProviderConsent.remember,
        scope: "single-tenant-chat",
        ...(workspaceContext?.summary
          ? { workspaceContext: workspaceContext.summary }
          : {}),
      });
    }
    const now = new Date().toISOString();

    let conversation = input.conversationId
      ? store.getConversation(input.conversationId)
      : undefined;
    if (conversation) {
      if (noTenant) assertNoTenantConversation(conversation, store.listMessages(conversation.id));
      else {
        assertConversationTenant(conversation, tenant.id);
        // A conversation started without a tenant belongs to the first tenant it is continued in.
        if (!conversation.tenantId) store.bindConversationTenant(conversation.id, tenant.id);
      }
    }
    // A new chat is named after the question until the answer gives it a title.
    const newConversationTitle = conversation ? undefined : chatTitleForPrompt(content);
    if (!conversation) {
      conversation = store.createConversation({
        id: `chat_${randomUUID()}`,
        title: chatTitleForPrompt(content),
        tenantId: noTenant ? null : tenant.id,
        now,
      });
    }
    turnClaim.bind(conversation.id);

    const history = store.listMessages(conversation.id);
    const conversationMemory = boundedConversationMemory(history);
    const followUp = noTenant ? undefined : this.followUpContext(store, conversation.id, tenant.id, history);
    const planned = planForFollowUp(content, followUp?.previousQuestion);
    const directResources = voiceDeviceEvidenceIntent(content)
      ? ["managedDevices" as const]
      : voiceResourcesForQuestion(content);
    if (directResources && !planned.hasWriteIntent) planned.resources = directResources;
    // A Checks question (a phrase of the closed list) is answered by code on every provider, with no model call.
    const checks = followUp && !planned.hasWriteIntent ? checksRequests({ question: content, generatedAt: now, context: followUp.result, previousQuestion: followUp.previousQuestion, earlierShowedRows: earlierAnswerShowedRows(history), lastAnswer: lastAnswer(history) }) : undefined;
    if (checks) planned.resources = [...new Set(checks.map((request) => request.resource))];
    // Attached workspace instructions ("exclude LAB- devices") are read by the model; code answers none of them.
    // Nor does code read a standing instruction earlier in the chat ("for the rest of this chat, exclude WIN-"):
    // once a model wrote an answer here, the conversation memory may hold one, so the model answers.
    const structured = !checks && followUp && !planned.hasWriteIntent && !input.workspaceContext && !modelAnsweredBefore(history) ? planStructuredQuery({ question: content, generatedAt: now, ...(followUp.result ? { previous: followUp.result } : {}), store, tenantId: tenant.id, timestampLocale: this.host.timestampLocale }) : undefined;
    if (structured) planned.resources = [structured.resource];
    // A follow-up no shape answered that points at the earlier rows ("which of these have encryption off?") is answered
    // by the loop on those rows; without kept rows the current data is re-read, and the answer says so.
    const referenced = followUp && !checks && !structured && !planned.hasWriteIntent ? followUpReference({ question: content, generatedAt: now, ...(followUp.result ? { previous: followUp.result } : {}), ...(followUp.previousQuestion ? { previousQuestion: followUp.previousQuestion } : {}), earlierShowedRows: earlierAnswerShowedRows(history) }) : undefined;
    const reference = liveRowsKept(store, tenant.id, referenced);
    const pin = reference?.kind === "pin" ? reference : undefined;
    // Rows an earlier answer kept from the model stay kept for a question that does not name them, and what that
    // answer collected live is said to the model; the earlier resources this turn read and kept are in earlierKept.
    const carried = carriedWithheldRows(followUp ? history : [], content, reference);
    const earlierNote = earlierLiveNote(followUp?.result, pin);
    const earlierKept = new Set<GraphCacheResourceKind>();
    if (pin && !planned.resources.includes(pin.context.resource)) planned.resources = [...planned.resources, pin.context.resource];
    // Whether the answer read the pinned rows: through a tool (withPinnedRows) or in the answer pack.
    const pinUse = { tools: false, pack: false };
    const restriction = restrictPlannedResourcesForTenant(planned, tenant, noTenant);
    const userMessage: IntuneChatMessage = {
      id: `msg_${randomUUID()}`,
      conversationId: conversation.id,
      role: "user",
      content,
      status: "completed",
      createdAt: now,
    };
    store.insertMessage(userMessage);
    const steps = new ChatStepRecorder();
    // Known before the answer is saved: a live sign-in collection keeps its rows under it.
    const assistantId = `msg_${randomUUID()}`;
    // No Stop here, but Disconnect (the lease) ends a collection at once.
    const liveSignIns = noTenant ? undefined : this.liveSignInCollector({ tenant, conversationId: conversation.id, messageId: assistantId, question: content, steps, ...(leaseSignal ? { signal: leaseSignal } : {}) });
    const answerModel: AnswerModel = { ...(selectedModel ? { name: providerModelLabel(provider, selectedModel) } : {}), hosted: provider?.isLocal === false, providerName: provider.name };
    const toolsOffered = resolveAgenticCapability({
      mode: store.getChatInvestigationSettings().mode,
      provider,
      providerId,
      ...(selectedModel ? { model: selectedModel } : {}),
    }).enabled;
    // A tool-loop answer lets the model classify the question and reads the tenant only once it needs it.
    // directResources is set exactly when a direct answer can apply; direct answers read the cache
    // before any model call, so those questions keep the refresh before the answer.
    // With nothing connected, an explicit docs request is not left to the model's classification.
    const docsWithoutTenant = noTenant && !planned.hasWriteIntent && isExplicitDocsRequest(content);
    const roadmapQuestion = asksAboutMicrosoftRoadmap(content);
    // A local model never writes the answer to a question code has computed: code renders it, with no model
    // call, so no prose can contradict or pad the counts. The cache refreshes first, as for direct answers.
    // Always investigative keeps the loop the admin chose.
    const localCodeAnswer = provider?.isLocal === true && !roadmapQuestion && structured !== undefined && store.getChatInvestigationSettings().mode !== "always-agentic";
    const lazyRefresh = toolsOffered && (!directResources || roadmapQuestion) && !planned.hasWriteIntent && !docsWithoutTenant && !localCodeAnswer && !checks;
    const veto = docsWithoutTenant ? undefined : docsVeto(content, history);
    const answerPlan = await this.planAnswer({ content, planned, tenant, conversationId: conversation.id, toolsOffered, roadmapQuestion, modelClassifies: lazyRefresh, ...(veto ? { veto } : {}), ...(docsWithoutTenant ? { forceDocs: true } : {}), steps });
    const accessBlock = accessBlockTiming(restriction.blocked, answerPlan, lazyRefresh, noTenant);
    // Checks gate each check on the organization's grants and licence, and say what is not evaluated and why.
    let accessBlockedMessage = checks ? undefined : accessBlock.now;
    const provenance = new PromptProvenance();

    let refreshResult: GraphCacheRefreshResult | undefined;
    // A write prompt is answered by the deterministic block below.
    // Refreshing Graph data first only delays that answer (measured at
    // tens of seconds live) and spends tenant reads on a reply that
    // cannot use them.
    const refreshStaleOf = async (candidates: readonly GraphCacheResourceKind[]) => {
      if (input.refreshIfStale !== false && !planned.hasWriteIntent) {
        const before = store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]);
        const staleResources = candidates.filter((resource) => {
          const status = before.find((entry) => entry.resource === resource);
          if (!status?.refreshedAt || status.lastError || (status.pageLimitReached && !isGraphCacheLogResource(resource)) || (status.tenantTotal !== undefined && status.rows < status.tenantTotal)) return true;
          if (missesOptionalSelect(store, tenant.id, resource)) return true;
          return (
            Date.now() - new Date(status.refreshedAt).getTime() >
            resourceStalenessMs(resource)
          );
        });
        if (staleResources.length > 0) {
          const refreshStep = this.refreshStep(steps, staleResources);
          const result = await this.refreshGraphCache({
            tenantId: tenant.id,
            resources: staleResources,
          }).catch(refreshStep.fail);
          refreshResult = mergeRefreshResults(refreshResult, result);
          writeChatDebugEntry({ kind: "refresh", resources: staleResources, startedAt: result.startedAt, finishedAt: result.finishedAt, results: result.resources.map((entry) => ({ resource: entry.resource, ok: entry.ok, rows: entry.rows })) });
          refreshStep.finish(result);
          store.insertToolCall({
            id: `tool_${randomUUID()}`,
            conversationId: conversation.id,
            messageId: userMessage.id,
            type: "graph-cache-refresh",
            status: result.resources.some((resource) => resource.ok)
              ? "completed"
              : "failed",
            createdAt: now,
            completedAt: result.finishedAt,
            input: { resources: staleResources },
            output: result,
          });
        }
      }
    };
    const refreshPlanned = once(() => refreshStaleOf(planned.resources));
    if (!lazyRefresh && !roadmapQuestion) await refreshPlanned();

    const answerGeneratedAt = new Date().toISOString();
    const rowTokenLimit = await this.computedRowTokenLimit(provider, providerId, selectedModel, structured);
    const readPack = () => pinnedPack(store, tenant.id, pin, chatBudget.limitPerResource, () => { pinUse.pack = true; }, {
      cacheStatus: store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]),
      // Only for a tenant or mixed question whose resource this tenant grants: a docs answer never carries cached device facts.
      computed: this.computeStructured(store, tenant.id, !roadmapQuestion && structured && planned.resources.includes(structured.resource) && answerPlan?.sources.kind !== "docs" ? structured : undefined, answerGeneratedAt, rowTokenLimit),
      rows: readPlannedChatRows(store, {
        tenantId: tenant.id,
        question: content,
        generatedAt: answerGeneratedAt,
        resources: roadmapQuestion ? [] : planned.resources,
        searchTerms: planned.searchTerms,
        limitPerResource: chatBudget.limitPerResource,
      }),
      // Snapshot matching the rows just read for the deterministic
      // pack. If an investigation later refreshes resources and then
      // falls back, its sources and aggregates must describe this pack,
      // not the refreshed cache the fallback never used.
      packCacheStatus: store.getGraphCacheStatus(tenant.id, [
        ...GRAPH_CACHE_RESOURCES,
      ]),
      packAggregates: roadmapQuestion ? {} : this.graphAggregatesFor(
        store,
        tenant.id,
        planned.resources,
      ),
    });
    let { cacheStatus, rows, packCacheStatus, packAggregates, computed } = readPack();
    // As in the streaming path: a tool-loop run refreshes once the kind
    // needs it, and a fallback answers from the pack read right after.
    // A failed refresh shows on its step; the evidence guard and the
    // fallback then deal with the missing data.
    let lazyPack: ReturnType<typeof readPack> | undefined;
    const loadTenantData = once(async () => {
      if (accessBlock.deferred) throw new TenantAccessBlockedError(accessBlock.deferred);
      await refreshPlanned().catch(() => undefined);
      lazyPack = readPack();
    });
    const ensureTenantData = tenantDataLoader(loadTenantData, async (resource) => {
      if (accessBlock.deferred) throw new TenantAccessBlockedError(accessBlock.deferred);
      await refreshStaleOf([resource]).catch(() => undefined);
    }, planned.resources);
    const prepareDeterministic = async () => {
      if (!lazyRefresh) return;
      answerPlan.settleKind();
      if (answerPlan.sources.kind !== "docs") await loadTenantData();
      ({ cacheStatus, rows, packCacheStatus, packAggregates, computed } = lazyPack ?? readPack());
    };
    const agentSuggestions = matchAgentsToQuestion(content, persisted.installedAgents);

    let assistantContent: string;
    let usedDeterministic = false;
    let assistantStatus: IntuneChatMessage["status"] = "completed";
    let assistantError: string | undefined;
    let redactionBlocked = false;
    let engineNotice: string | undefined;
    let responseModel = selectedModel;
    let toolTrace: IntuneChatMessage["toolTrace"];
    const tableNotices = new Set<string>();
    // The cache reads whose rows the loop showed; the next "these" narrows them.
    const listings: ChatListing[] = [];
    // Resources whose list rows were kept from the model with no table, and what the answer pack did with rows.
    const forgotten = new Set<GraphCacheResourceKind>();
    const forgetRows = (resource: GraphCacheResourceKind) => { forgotten.add(resource); forgetListings(listings, resource); };
    // read: resources the pack's code answer read without showing a row (a covered zero).
    const packRowUse: { sent: GraphCacheResourceKind[]; withheld: GraphCacheResourceKind[]; read: GraphCacheResourceKind[] } = { sent: [], withheld: [], read: [] };
    // Tables whose rows the model did not see: those attached outside a tool's own run (the size rule's table, a large
    // computed list). A count_cached table attached while the tool ran came with its first rows to the model.
    const unseenTables = new Set<GraphCacheResourceKind>();
    let toolRunning = false;
    const loopAttachTable = (table: NonNullable<IntuneChatMessage["dataTables"]>[number]) => {
      if (!toolRunning) unseenTables.add(table.resource);
      return attachTable(table);
    };
    let usedCacheList = false;
    const dataTables: NonNullable<IntuneChatMessage["dataTables"]> = [];
    const attachTable = (table: (typeof dataTables)[number]) => addCacheTable(dataTables, table);
    let documentationSources: IntuneChatDocumentationSource[] = [];
    let modelFollowUps: string[] = [];
    let modelTitle: string | undefined;

    // Marks that the visible answer came from the computed result, which a follow-up may then narrow.
    let computedShown = false;
    const codeAnswer = (): string | undefined => {
      if (!localCodeAnswer || !computed) return undefined;
      computedShown = true;
      (toolTrace ??= []).push(computedTraceEntry(computed));
      return computedAnswerText(computed);
    };
    // Attached workspace context is read by the model; no direct answer from the cache stands in for it.
    // Neither does one after a model answer, whose memory may hold a standing instruction code cannot apply.
    // A follow-up on pinned rows ("why are these devices noncompliant?") is answered on them, never by a direct answer over every device.
    const directDeviceAnswer = !checks && !roadmapQuestion && !noTenant && !planned.hasWriteIntent && !accessBlockedMessage && answerPlan.sources.kind !== "docs" && !input.workspaceContext && !modelAnsweredBefore(history) && !pin
      ? codeAnswer() ?? await voiceDeviceEvidenceAnswer(content, cacheStatus, { ...this.buildChatToolContext(tenant), noteListing: (listing) => { listings.push(listing); } }, answerGeneratedAt, () => {}, entry => { (toolTrace ??= []).push(entry); }, this.host.timestampLocale) ??
        voiceAppPlatformCountAnswer(
          content, cacheStatus,
          (resource) => this.graphAggregatesFor(store, tenant.id, [resource])[resource],
          this.host.timestampLocale,
        )
      : undefined;
    const namedAgent = persisted.installedAgents.find(a => [a.name, a.slug].some(n => n.toLowerCase() === content.toLowerCase()));
    const disclosure: RedactionDisclosure = { calls: [], replacements: [] };
    const redaction = { conversationId: conversation.id, tenantIds: noTenant ? [] : [tenant.id], disclosure };
    if (namedAgent) {
      assistantContent = `${namedAgent.name} is an installed ${namedAgent.mode === "read" ? "read-only" : "write"} agent. Use its Run button to review and start it. Nothing has been started.${namedAgent.mode === "write" ? " Its change plan still requires confirmation." : ""}`;
      responseModel = undefined;
    } else if (planned.hasWriteIntent) {
      assistantContent = writeIntentBlockedMessage(agentSuggestions);
      responseModel = undefined;
    } else if (checks) {
      assistantContent = await this.checksAnswer({ store, tenant, conversationId: conversation.id, requests: checks, steps, attach: loopAttachTable, trace: (entries) => { (toolTrace ??= []).push(...entries); } });
      responseModel = undefined;
    } else if (accessBlockedMessage) {
      assistantContent = accessBlockedMessage;
      responseModel = undefined;
    } else if (answerPlan?.roadmapUnavailable) {
      assistantContent = answerPlan.roadmapUnavailable;
      responseModel = undefined;
    } else if (directDeviceAnswer !== undefined) {
      assistantContent = directDeviceAnswer;
      responseModel = undefined;
    } else {
      // Tenant work goes through the model egress choke point; a send with no tenant has none to close.
      const built = noTenant ? await this.host.buildLlm(providerId, selectedModel, undefined, redaction) : await this.tenantLlm(providerId, selectedModel, [tenant.id], undefined, redaction);
      const llm = withTenantDataOutputFilter(gateHostedLlm(this.protectLocalOllama(built, provider, selectedModel), verifyConsent));
      const withMemory = conversationMemory
        ? `Conversation so far (earliest first, may be truncated):\n${fenceTenantData(conversationMemory, "chat:history")}\n\nCurrent question: ${content}`
        : content;
      const modelQuestion = workspaceContext
        ? `${withMemory}\n\n${workspaceContext.promptBlock}`
        : withMemory;
      provenance.add("memory", Boolean(conversationMemory));
      provenance.add("workspace", Boolean(workspaceContext));
      const packSize = () => {
        const probe = { ...this.buildChatToolContext(tenant), ...(liveSignIns ? { liveSignIns } : {}) };
        return packResultSize({
          probe,
          record: { ...probe, attachTable, noteCacheList: () => { usedCacheList = true; }, noteTableOmission: (note) => tableNotices.add(note), noteListing: (listing) => { listings.push(listing); }, forgetListing: forgetRows },
          question: content, resources: roadmapQuestion ? [] : planned.resources, rows, cacheStatus,
          ...(computed ? { computedResource: computed.resource } : {}),
          ...(pin ? { pin } : {}),
          earlierWithheld: earlierWithheldRows(history),
          turnWithheld: new Set([...forgotten, ...unseenTables]),
          refersBack: followUpPlanningText(content, followUp?.previousQuestion) !== content,
          maxSampleRows: chatBudget.answerPackLimits.maxSampleRowsPerResource ?? 20,
          codeAnswer: !noTenant && answerPlan.sources.kind !== "docs" && !input.workspaceContext,
          rowTokenLimit: packRowTokenLimit(provider?.isLocal === true, llm, selectedModel),
        });
      };
      const buildDeterministicAnswer = async (notice?: string): Promise<{ content: string; model?: string }> => {
        await prepareDeterministic();
        const sized = await packSize();
        if (sized.code) {
          // Code wrote the answer from the covered result, as the loop does: no model call, and the table carries the rows.
          (toolTrace ??= []).push(sized.code.trace);
          steps.finish(steps.start({ kind: "tool", title: "Counting cached data", origin: "device", originLabel: ON_DEVICE }), toolStepFinish(sized.code.trace));
          if (pin?.context.resource === sized.code.resource) pinUse.tools = true;
          // A covered zero showed no row, so none was kept from the model; it still read the resource.
          (sized.code.empty ? packRowUse.read : packRowUse.withheld).push(sized.code.resource);
          engineNotice = notice;
          responseModel = undefined;
          return { content: sized.code.answer };
        }
        packRowUse.sent.push(...sized.sent);
        packRowUse.withheld.push(...sized.withheld);
        usedDeterministic = true;
        provenance.add("answer-pack");
        const answerPack = buildAnswerPack({
          timestampLocale: this.host.timestampLocale,
          question: modelQuestion,
          tenant,
          cacheStatus,
          rows: { ...rows, ...sized.rows },
          aggregates: packAggregates,
          hasWriteIntent: false,
          agentSuggestions,
          generatedAt: answerGeneratedAt,
          ...(computed ? { computed } : {}),
          ...(sized.withheld.length ? { withheldResources: sized.withheld, schemaFor: (resource: GraphCacheResourceKind) => store.graphCacheSchema(tenant.id, resource) } : {}),
          ...(Object.keys(sized.matches).length ? { matches: sized.matches } : {}),
          limits: chatBudget.answerPackLimits,
        });
        // A tenant question is answered from tenant data; the local docs index is not searched for it.
        const documentation = answerPlan.sources.kind === "tenant" ? [] : await this.searchDocsIndex(modelQuestion, steps);
        const citations = new CitationRegistry();
        citations.addPassages(documentation);
        documentationSources = citations.sources;
        const finishAnswerStep = startAnswerStep(steps, answerModel);
        const system = buildIntuneChatSystemPrompt(provider?.isLocal === true);
        let model: string | undefined;
        // An answer that only promises work is asked again, at most twice; the last answer is kept.
        const content = await completeWithPromiseNudge(async (attempt) => {
          const completion = await llm.complete({
            system,
            prompt: attempt,
            ...(selectedModel ? { model: selectedModel } : {}),
            temperature: 0.2,
            maxTokens: chatBudget.maxTokens,
          });
          model = completion.model;
          return completion.text.trim();
        }, withEarlierNote(buildAnswerPrompt(answerPack, documentation), earlierNote));
        engineNotice = notice;
        finishAnswerStep({ passages: documentation.length, tenantContext: planned.resources.length > 0 });
        // The answer was written from the computed result, so a follow-up may narrow it.
        if (computed && content.trim()) computedShown = true;
        return {
          content: content.trim() && sized.notes.length ? [content, ...sized.notes].join("\n\n") : content,
          model,
        };
      };

      if (!llm.available) {
        assistantStatus = "failed";
        assistantError =
          "No LLM provider is connected. Start Ollama or choose another provider in Settings, then try again.";
        assistantContent = assistantError;
      } else {
        try {
          const investigationSettings = store.getChatInvestigationSettings();
          const capability = resolveAgenticCapability({
            mode: investigationSettings.mode,
            provider,
            providerId,
            model: selectedModel ?? llm.defaultModel,
          });
          const mcp = answerPlan.mcp;
          if (capability.enabled) {
            const tenantObservations = new TenantValueIndex();
            const toolSteps = toolStepHooks(steps, mcp.mcp, answerModel.providerName);
            const indexLater = indexWaits(answerPlan.sources, lazyRefresh);
            const documentation = indexLater || answerPlan.sources.kind === "tenant" ? [] : await this.searchDocsIndex(modelQuestion, steps);
            // In auto mode a local model in Chat gets the compact budget. Always investigative keeps the full loop.
            const localChat = provider?.isLocal === true && investigationSettings.mode === "auto";
            const agentic = await this.rememberingTenantValues(conversation.id, tenantObservations, async () => runAgenticChat({
              question: modelQuestion,
              adminQuestion: content,
              ...(localChat ? { budget: "compact" as const } : {}),
              ...(newConversationTitle ? { askTitle: true } : {}),
              modelStep: modelStepHooks(steps, answerModel, mcp.mcp),
              documentation,
              ...(indexLater ? { documentationFallback: (reason?: string) => this.searchDocsIndex(modelQuestion, steps, reason) } : {}),
              questionKind: answerPlan.sources.kind,
              requiredServerIds: answerPlan.sources.requiredServerIds,
              ...(lazyRefresh ? modelClassification(veto, answerPlan.kind, ensureTenantData) : noTenant ? noTenantUpgrade(answerPlan.kind, ensureTenantData) : {}),
              tenant,
              ...(noTenant ? { noTenant: true } : {}),
              providerId,
              providerIsLocal: provider?.isLocal === true,
              ...(selectedModel ? { model: selectedModel } : {}),
              llm,
              tools: pinnedTools({ ...this.buildChatToolContext(tenant), ...(liveSignIns ? { liveSignIns } : {}), ...mcp, tenantObservations, attachTable: loopAttachTable, noteCacheList: () => { usedCacheList = true; }, noteTableOmission: (note) => tableNotices.add(note), noteListing: (listing) => { listings.push(listing); }, forgetListing: forgetRows }, pin, () => { pinUse.tools = true; }),
              plannedResources: planned.resources,
              earlierWithheld: carried,
              onEarlierWithheld: (resource: GraphCacheResourceKind) => { earlierKept.add(resource); },
              ...(earlierNote ? { earlierNote } : {}),
              smallTalk: isSmallTalk(content),
              agentSuggestions,
              generatedAt: answerGeneratedAt,
              maxTokens: chatBudget.maxTokens,
              onToolStart: (event) => { toolRunning = true; toolSteps.start(event.tool, event.params); },
              onToolSending: (event) => toolSteps.sending(event.tool, event.params),
              onToolFinish: (event) => {
                toolRunning = false;
                toolSteps.finish(event.traceEntry);
                if (roadmapQuestion) (toolTrace ??= []).push(event.traceEntry);
              },
            }));
            responseModel = agentic.model ?? responseModel;
            toolTrace = agentic.toolTrace;
            // Track failures that reflect tool-use reliability. Context overflows apply to
            // this request, and an unreachable provider did not attempt the tool loop.
            if (agentic.ok || (agentic.reason !== "provider-unavailable" && agentic.reason !== "context-limit")) recordAgenticOutcome(providerId, selectedModel ?? llm.defaultModel, agentic.ok, agentic.ok ? undefined : agentic.failureReason);
            if (agentic.ok) {
              assistantContent = withEarlierKeptNotes(agentic.answer, earlierKept);
              modelFollowUps = agentic.followUps ?? [];
              modelTitle = agentic.title;
              documentationSources = agentic.documentationSources ?? [];
            } else if (provider.isLocal || roadmapQuestion) {
              computed = provider.isLocal && !roadmapQuestion && !accessBlock.deferred && answerPlan?.sources.kind !== "docs" && structured && planned.resources.includes(structured.resource)
                ? this.computeStructured(store, tenant.id, structured, answerGeneratedAt, rowTokenLimit) : undefined;
              if (computed) {
                assistantContent = answerFromComputedCache(computed, steps, toolTrace);
                computedShown = true;
                engineNotice = LOCAL_FALLBACK_NOTICES[agentic.failureReason];
                responseModel = undefined;
              } else {
                assistantStatus = "failed";
                assistantError = incompleteChatAnswer({ steps, toolTrace, roadmapQuestion, questionKind: answerPlan?.sources.kind, failure: agentic.failureReason, local: provider.isLocal });
                assistantContent = assistantError;
              }
            } else {
              const deterministic = await buildDeterministicAnswer(agentic.fallbackNotice);
              assistantContent = deterministic.content;
              responseModel = deterministic.model ?? responseModel;
            }
          } else {
            const failureRouted = provider.isLocal && investigationSettings.mode === "auto" && capability.reason === "capability-fallback" && !capability.tooSmall;
            if (failureRouted || roadmapQuestion) {
              assistantStatus = "failed";
              assistantError = incompleteChatAnswer({ steps, roadmapQuestion, questionKind: answerPlan?.sources.kind, skippedNotice: failureRouted ? capability.notice : undefined, local: provider.isLocal });
              assistantContent = assistantError;
            } else {
              const deterministic = await buildDeterministicAnswer(withMcpSkippedNotice(capability, answerPlan.mcpInstalled));
              assistantContent = deterministic.content;
              responseModel = deterministic.model ?? responseModel;
            }
          }
        } catch (caught) {
          if (caught instanceof TenantAccessBlockedError) {
            accessBlockedMessage = caught.message;
            assistantContent = caught.message;
            responseModel = undefined;
          } else {
            assistantStatus = "failed";
            if (caught instanceof CodexCliError) console.warn("[codex] Completion failed", caught.detail);
            assistantError = caught instanceof Error ? caught.message : String(caught);
            const roadmapFailure = roadmapQuestion ? failedRoadmapCheck(toolTrace ?? []) : undefined;
            redactionBlocked = caught instanceof HostedRedactionResidueError;
            const failureMessage = caught instanceof CodexCliError
              ? assistantError
              : `The selected LLM provider failed while answering this chat message. ${assistantError}`;
            assistantContent = redactionBlocked ? assistantError : [roadmapFailure, failureMessage].filter(Boolean).join(" ");
          }
        }
      }
    }

    assistantContent = relabelUnverifiedLearn(assistantContent, learnAnswered(toolTrace ?? []));
    answerPlan.settleKind();
    // A docs answer reads no tenant data, so nothing tenant side was left out of it.
    if (assistantStatus === "completed" && !namedAgent && !planned.hasWriteIntent && !answerPlan.roadmapUnavailable && answerPlan.sources.kind !== "docs") {
      assistantContent = withOmittedNotice(assistantContent, restriction.omitted);
    }
    steps.settle(assistantStatus === "failed" ? "failed" : "completed");
    const refreshedResources = refreshedResourceSet(refreshResult);
    const answered = assistantStatus === "completed" && !namedAgent && !planned.hasWriteIntent && !accessBlockedMessage && !answerPlan?.roadmapUnavailable;
    const tenantDataRead = readTenantData(answerPlan.sources.kind, refreshResult, toolTrace);
    const followUpLine = answered && answerPlan.sources.kind !== "docs" ? referenceLine(store, tenant.id, reference, { usedDeterministic, computedShown, toolTrace, pinRead: pinUse.tools || (usedDeterministic && pinUse.pack), earlierResources: earlierAnswerResources(history, followUp?.result), codeRead: codeReadResources({ computed: computedShown ? computed : undefined, pack: packRowUse }) }) : undefined;
    if (followUpLine && !redactionBlocked) assistantContent = `${followUpLine}\n\n${assistantContent}`;
    provenance.add("tenant-data", tenantDataRead);
    const { followUps, tenantFollowUps } = answered
      ? this.answerFollowUps({ content, sources: answerPlan.sources, tieInResources: answerPlan.tieInResources, tenantId: tenant.id, cacheStatus, modelFollowUps, readTenantData: tenantDataRead, privatePrompt: provenance.isPrivate })
      : { followUps: [], tenantFollowUps: [] };
    // Planned resources reach the answer as tenant rows or tool evidence; docs questions have none.
    const tenantContext = answered && planned.resources.length > 0;
    if (computed?.dataTable) unseenTables.add(computed.dataTable.resource);
    if (computed?.dataTable && !attachTable(computed.dataTable)) {
      tableNotices.add(cacheListLimitNotice(computed.dataTable.totalCount));
    }
    const assistantMessage: IntuneChatMessage = {
      ...(disclosure.calls.length || disclosure.truncated ? { redaction: disclosure } : {}),
      id: assistantId,
      conversationId: conversation.id,
      role: "assistant",
      content: redactionBlocked ? assistantContent : cacheTableAnswer(assistantContent, dataTables.length, tableNotices, usedCacheList, dataTables.length > 0 && dataTables.every((table) => table.liveCoverage)),
      status: assistantStatus,
      createdAt: new Date().toISOString(),
      providerId,
      model: responseModel,
      ...(engineNotice ? { engineNotice } : {}),
      questionKind: answerPlan.sources.kind,
      ...(notConnectedFor(accessBlockedMessage, restriction, Boolean(namedAgent) || planned.hasWriteIntent)),
      steps: steps.steps,
      ...(documentationSources.length > 0 ? { documentationSources } : {}),
      ...(followUps.length > 0 ? { followUps } : {}),
      ...(tenantFollowUps.length > 0 ? { tenantFollowUps } : {}),
      ...(tenantContext ? { tenantContext: true } : {}),
      ...(answered && provenance.isPrivate ? { privatePrompt: true } : {}),
      sources: buildIntuneChatSources({
        cacheStatus: usedDeterministic
          ? packCacheStatus
          : store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]),
        plannedResources: planned.resources,
        executedResources: executedResourcesForAnswer({
          toolTrace,
          usedDeterministic,
          usedNoData: assistantStatus !== "completed" || Boolean(namedAgent) || planned.hasWriteIntent || Boolean(answerPlan?.roadmapUnavailable),
        }),
        toolTrace,
        refreshedResources: usedDeterministic
          ? refreshedResources
          : new Set([...refreshedResources, ...toolRefreshedResources(toolTrace)]),
      }),
      ...(toolTrace && toolTrace.length > 0 ? { toolTrace } : {}),
      ...(dataTables.length ? { dataTables } : {}),
      ...(assistantStatus === "completed" ? { cacheRows: cacheRowUse({ pack: packRowUse, dataTables, unseenTables, toolTrace, forgotten: new Set([...forgotten, ...earlierKept]) }) } : {}),
      agentSuggestions,
      ...(assistantError ? { error: assistantError } : {}),
    };
    store.insertMessage(assistantMessage);
    if (toolTrace && toolTrace.length > 0) {
      this.persistToolTrace({
        conversationId: conversation.id,
        messageId: assistantMessage.id,
        toolTrace,
      });
    }
    store.touchConversation(conversation.id, this.answeredChatTitle(conversation.id, newConversationTitle, modelTitle), assistantMessage.createdAt);
    // The next question can narrow this answer's computed result; any other answer clears it.
    if (followUp) store.setChatResultContext(conversation.id, answered ? nextResultContext(store, { tenantId: tenant.id, question: content, computedAt: assistantMessage.createdAt, computed: computedShown ? computed : undefined, listings: usedDeterministic ? [] : listings, pin, previous: followUp.result, kept: new Set([...earlierKept, ...packRowUse.withheld.filter((resource) => carried.has(resource))]) }) : undefined, assistantMessage.createdAt);

    if (!noTenant) {
      await this.maybeCreateSelfTrainingSuggestionFromChat({
        tenantId: tenant.id,
        question: content,
        agentSuggestions,
      });
    }

    return {
      conversation: store.getConversation(conversation.id) ?? conversation,
      userMessage,
      assistantMessage,
      cacheStatus: {
        ...(noTenant ? {} : { tenantId: tenant.id }),
        resources: store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]),
        schedule: store.getGraphCacheRefreshSchedule(tenant.id),
      },
    };
    });
  }

  async streamIntuneChatMessage(
    input: SendIntuneChatMessageInput,
    onEvent: (event: IntuneChatStreamEvent) => void,
    options: IntuneChatStreamOptions = {},
  ): Promise<SendIntuneChatMessageResult> {
    const content = input.content.trim();
    if (!content) {
      throw new Error("Chat message must not be empty.");
    }
    let turnClaim = this.claimChatTurn(input.conversationId);
    // Only the renderer's Chat send has a Stop: that answer can be attached to again after a reload.
    const attachable = Boolean(options.signal) && !options.voice && !options.scope && !options.scheduledConsent;
    const running = attachable ? new RunningChatAnswer() : undefined;
    if (running) {
      options = { ...options, signal: AbortSignal.any([options.signal!, running.stop.signal]) };
      const send = onEvent;
      onEvent = (event) => {
        running.record(event);
        send(event);
      };
      // Listed from the turn's start, so a page reloaded before the host reported the start attaches too.
      if (input.conversationId) this.runningChatAnswers.set(input.conversationId, running);
      const claim = turnClaim;
      turnClaim = {
        bind: (id) => {
          claim.bind(id);
          this.runningChatAnswers.set(id, running);
        },
        release: () => claim.release(),
      };
    }
    try {
      return await this.streamIntuneChatTurn(input, content, onEvent, options, turnClaim);
    } finally {
      turnClaim.release();
      if (running) {
        for (const [id, entry] of this.runningChatAnswers) if (entry === running) this.runningChatAnswers.delete(id);
        running.end();
      }
    }
  }

  /**
   * Attaches to the Chat answer running in a conversation, for a Chat page reloaded while it ran: `onEvent` gets
   * the answer so far (its start, latest steps, status and text), then each later event. Resolves once the answer
   * ended, or at once with false when none runs.
   */
  async attachIntuneChatAnswer(conversationId: string, onEvent: (event: IntuneChatStreamEvent) => void): Promise<boolean> {
    const access = await this.runningAnswerAccess(conversationId);
    const running = access && this.runningChatAnswers.get(conversationId);
    if (!running) return false;
    await running.attach(onEvent, access.tenantId);
    return true;
  }

  /** The admin's Stop on an attached answer; false when none runs in the conversation. */
  async stopIntuneChatAnswer(conversationId: string): Promise<boolean> {
    const access = await this.runningAnswerAccess(conversationId);
    const running = access && this.runningChatAnswers.get(conversationId);
    running?.stop.abort();
    return Boolean(running);
  }

  /**
   * The active organization changed: pages attached to an answer of another organization stop getting its events,
   * as a page that sent the question stops showing them. The answer itself runs on.
   */
  activeTenantChanged(tenantId: string | undefined): void {
    for (const running of new Set(this.runningChatAnswers.values())) running.detachOutside(tenantId);
  }

  /**
   * Refuses another organization's conversation, as reading its messages does, and gives its tenant, if it has one.
   * Undefined when the conversation is gone: a running entry left under its id is never reached without the check.
   */
  private async runningAnswerAccess(conversationId: string): Promise<{ tenantId: string | undefined } | undefined> {
    const conversation = this.host.requireIntelligenceStore().getConversation(conversationId);
    if (!conversation) return undefined;
    assertConversationAccess(conversation, await this.activeTenantId());
    return { tenantId: conversation.scopeKind === "multi-tenant" ? undefined : conversation.tenantId ?? undefined };
  }

  private async streamIntuneChatTurn(input: SendIntuneChatMessageInput, content: string, onEvent: (event: IntuneChatStreamEvent) => void, options: IntuneChatStreamOptions, turnClaim: ChatTurnClaim): Promise<SendIntuneChatMessageResult> {

    const store = this.host.requireIntelligenceStore();
    const persisted = await this.host.read();
    // Chat sends with a model and no tenant (SPEC.md 4a, 2026-11-08).
    const noTenant = !persisted.activeTenantId;
    const tenant = noTenant ? NO_TENANT_SCOPE : this.host.resolveTenant(persisted);
    // A tenant send runs under the tenant's lease; Disconnect stops and drains it. No tenant, no lease.
    // The admin's Stop in Chat during a live sign-in collection ends the collection, and the answer shows what it
    // covered. Only the renderer's Chat send has that Stop: a Nova follow-up's signal (its timeout) and voice end the turn.
    const adminStop = Boolean(options.signal) && !options.voice && !options.scope && !options.scheduledConsent;
    const liveStop = adminStop ? new LiveCollectionStop(options.signal) : undefined;
    if (liveStop) options = { ...options, signal: liveStop.turnSignal };
    const userSignal = options.signal;
    return this.leasedScope(noTenant ? undefined : tenant.id, options.signal, async (leaseSignal) => {
    if (leaseSignal) options = { ...options, signal: leaseSignal };
    const providers = await this.host.listProviders();
    const activeProvider = this.resolveActiveProvider(providers, persisted.activeProviderId);
    // One request may run on a provider the admin chose after the local model could not do it (model-fit.ts),
    // once, for the offer the host made with that failed answer.
    const fitOffer = input.modelOverride
      ? this.modelFitOffers.check(input.modelOverride.offerId, { conversationId: input.conversationId, tenantId: persisted.activeTenantId ?? undefined, content, workspaceKey: workspaceKeyOf(input.workspaceContext) })
      : undefined;
    if (fitOffer && !store.getConversation(fitOffer.conversationId)) {
      throw new ModelOverrideError("That conversation was deleted, so nothing was sent. Send the question again.");
    }
    const turn = resolveChatTurnProvider({
      override: input.modelOverride,
      offer: fitOffer,
      providers,
      active: activeProvider,
      activeModel: resolveProviderDefaultModel(activeProvider, persisted.activeModelByProviderId).model,
      activeModelByProviderId: persisted.activeModelByProviderId,
      consent: input.hostedProviderConsent,
      nova: Boolean(options.voice || options.scope),
    });
    const provider = providerForModel(turn.provider, turn.model);
    const providerId = provider.id;
    // An on-device retry goes out only after a fresh check that the model runs here.
    if (turn.switchedFrom && provider.isLocal && !(await this.host.verifyOnDeviceModel?.(providerId, turn.model))) {
      throw new ModelOverrideError(`OpenAdminOS could not confirm that ${turn.model ?? provider.name} runs on this device, so nothing was sent. Choose another model, or a hosted provider.`);
    }
    // A hosted choice goes only to the destination its accept step saw (for
    // Azure OpenAI the resource and deployment, not only the deployment name),
    // and the request is built only for it. One read serves the check and the
    // binding, so a settings change in between cannot redirect it.
    if (turn.switchedFrom && this.host.providerTarget) {
      const target = await this.host.providerTarget(providerId);
      if (!provider.isLocal && input.modelOverride?.destination !== target.destination) {
        throw new ModelOverrideError(`${provider.name}'s settings changed after you chose it, so nothing was sent. Choose it again to review where the request goes.`);
      }
      if (!options.providerBinding) options = { ...options, providerBinding: { endpoint: target.endpoint, scope: "model-fit" } };
    }
    // Whether a model request of this turn went out, so the answer names where it went ("Answered by",
    // or "Attempted through" for a failed or stopped call) only when one did.
    let modelFitDispatched = false;
    // A closing tenant ends the send here. Stop pressed while providers were still being read goes on to the
    // designed cancelled answer below, never out of the send as an abort error.
    if (!userSignal?.aborted) options.signal?.throwIfAborted();
    // Nova routes public voice answers outside the tenant investigation pipeline.
    if (noTenant && (options.voice || options.scope)) {
      throw new Error("Nova voice needs an organization. Connect Microsoft 365, or ask in Chat, which answers without one.");
    }
    if (options.scope && (options.scope.tenantId !== tenant.id || options.scope.providerId !== providerId))
      throw new Error("Nova's tenant or provider changed. Start a new conversation.");
    const selectedModel = turn.model;
    if (options.scope && (("model" in options.scope && options.scope.model !== selectedModel) || (options.scope.isLocal !== undefined && options.scope.isLocal !== provider?.isLocal)))
      throw new Error("Nova's reasoning model or provider trust changed. Start a new conversation.");
    const chatBudget = intuneChatProviderBudget(providerId);
    if (noTenant && input.workspaceContext) {
      throw new Error("Workspaces belong to an organization. Choose one to attach workspace context, or send without it.");
    }
    const workspaceContext = input.workspaceContext
      ? this.buildWorkspacePromptContext(input.workspaceContext, tenant.id, persisted)
      : undefined;
    // A no-tenant question that is blocked before any model call sends
    // nothing, so it needs no hosted confirmation.
    // The same routing decision as the preview: a no-tenant question that
    // never reaches the model needs no confirmation. Every hosted model call
    // below is gated on `consentVerified` as well (see gateHostedLlm).
    const reachesModel = noTenant ? (await this.noTenantRoute(content, persisted, provider, selectedModel)).reachesModel : true;
    let consentVerified = provider?.isLocal !== false;
    const verifyConsent = () => {
      if (consentVerified) return;
      this.requireHostedChatConsent(input, noTenant ? undefined : tenant, provider, providerId, workspaceContext?.summary, selectedModel, options.scheduledConsent);
      consentVerified = true;
    };
    if (reachesModel) verifyConsent();
    const now = new Date().toISOString();

    let conversation = input.conversationId
      ? store.getConversation(input.conversationId)
      : undefined;
    if (conversation) {
      if (noTenant) assertNoTenantConversation(conversation, store.listMessages(conversation.id));
      else {
        assertConversationTenant(conversation, tenant.id);
        // A conversation started without a tenant belongs to the first tenant it is continued in.
        if (!conversation.tenantId) store.bindConversationTenant(conversation.id, tenant.id);
      }
    }
    // The offer is used up once this request is cleared to send: consent and conversation checks passed.
    // The conversation is read again here, after the awaits above.
    if (fitOffer) {
      if (!conversation || conversation.id !== fitOffer.conversationId) throw new ModelOverrideError("That conversation was deleted, so nothing was sent. Send the question again.");
      // The organization and model the offer was made for are read again here, after the awaits above,
      // and the claim follows with no await in between.
      const latest = await this.host.read();
      if (
        (latest.activeTenantId ?? undefined) !== (persisted.activeTenantId ?? undefined) ||
        latest.activeProviderId !== persisted.activeProviderId ||
        resolveProviderDefaultModel(activeProvider, latest.activeModelByProviderId).model !== fitOffer.anchor.model
      ) {
        throw new ModelOverrideError("The organization or model in Chat changed, so nothing was sent. Send the question again.");
      }
      // The conversation is read again after that await too; a deletion in between refuses the send.
      if (!store.getConversation(fitOffer.conversationId)) throw new ModelOverrideError("That conversation was deleted, so nothing was sent. Send the question again.");
      this.modelFitOffers.claim(fitOffer.id);
    }
    // Audited once the send is cleared: a refused send records no consent.
    // The consent audit is per tenant; a no-tenant send has none to record against.
    // A follow-up's consent was recorded when it was set; the fire time adds none.
    if (provider?.isLocal === false && input.hostedProviderConsent && !noTenant && !options.scheduledConsent) {
      this.recordHostedProviderConsentSafely({
        tenantIds: [tenant.id],
        providerId,
        providerName: provider.name,
        ...(selectedModel ? { model: selectedModel } : {}),
        acknowledgedAt: input.hostedProviderConsent.acknowledgedAt,
        remember: input.hostedProviderConsent.remember,
        scope: "single-tenant-chat",
        ...(workspaceContext?.summary
          ? { workspaceContext: workspaceContext.summary }
          : {}),
      });
    }
    // A new chat is named after the question until the answer gives it a title.
    const newConversationTitle = conversation ? undefined : chatTitleForPrompt(content);
    if (!conversation) {
      conversation = store.createConversation({
        id: `chat_${randomUUID()}`,
        title: chatTitleForPrompt(content),
        tenantId: noTenant ? null : tenant.id,
        now,
      });
    }
    turnClaim.bind(conversation.id);

    const voiceContext = options.voice
      ? voiceConversationContext(content, input.conversationId ? store.listMessages(conversation.id) : [], providerId === "apple-foundation", options.voiceHistory)
      : undefined;
    const history = options.voice ? [] : store.listMessages(conversation.id);
    const conversationMemory = options.voice
      ? undefined
      : boundedConversationMemory(history);
    // The profile has its own room: on a full-size model it is added to the
    // room for the question and its evidence; a small on-device model keeps
    // its total and gives the profile a part of it.
    const smallVoiceModel = providerId === "apple-foundation";
    const voiceProfile = options.voice && options.voiceProfile ? novaProfilePromptBlock({ ...options.voiceProfile, byteLimit: novaReasoningProfileByteLimit(providerId) }) : "";
    const voiceByteLimit = smallVoiceModel ? 3000 : VOICE_PROMPT_BYTE_LIMIT + Buffer.byteLength(voiceProfile) + (voiceProfile ? Buffer.byteLength(NOVA_PROFILE_BLOCK_END) + 2 : 0);
    const followUp = options.voice || noTenant ? undefined : this.followUpContext(store, conversation.id, tenant.id, history);
    const planned = voiceContext?.planningQuestion ? planChatContext(voiceContext.planningQuestion) : planForFollowUp(content, followUp?.previousQuestion);
    const directResources = voiceDeviceEvidenceIntent(content) ? ["managedDevices" as const] : voiceResourcesForQuestion(content);
    if (directResources && !planned.hasWriteIntent) planned.resources = directResources;
    // A Checks question (a phrase of the closed list) is answered by code on every provider, with no model call.
    const checks = followUp && !planned.hasWriteIntent ? checksRequests({ question: content, generatedAt: now, context: followUp.result, previousQuestion: followUp.previousQuestion, earlierShowedRows: earlierAnswerShowedRows(history), lastAnswer: lastAnswer(history) }) : undefined;
    if (checks) planned.resources = [...new Set(checks.map((request) => request.resource))];
    // Attached workspace instructions ("exclude LAB- devices") are read by the model; code answers none of them.
    // Nor does code read a standing instruction earlier in the chat ("for the rest of this chat, exclude WIN-"):
    // once a model wrote an answer here, the conversation memory may hold one, so the model answers.
    const structured = !checks && followUp && !planned.hasWriteIntent && !input.workspaceContext && !modelAnsweredBefore(history) ? planStructuredQuery({ question: content, generatedAt: now, ...(followUp.result ? { previous: followUp.result } : {}), store, tenantId: tenant.id, timestampLocale: this.host.timestampLocale }) : undefined;
    // Code answers this question exactly from one resource; nothing else is planned or refreshed for it.
    if (structured) planned.resources = [structured.resource];
    // A follow-up no shape answered that points at the earlier rows ("which of these have encryption off?") is answered
    // by the loop on those rows; without kept rows the current data is re-read, and the answer says so.
    const referenced = followUp && !checks && !structured && !planned.hasWriteIntent ? followUpReference({ question: content, generatedAt: now, ...(followUp.result ? { previous: followUp.result } : {}), ...(followUp.previousQuestion ? { previousQuestion: followUp.previousQuestion } : {}), earlierShowedRows: earlierAnswerShowedRows(history) }) : undefined;
    const reference = liveRowsKept(store, tenant.id, referenced);
    const pin = reference?.kind === "pin" ? reference : undefined;
    // Rows an earlier answer kept from the model stay kept for a question that does not name them, and what that
    // answer collected live is said to the model; the earlier resources this turn read and kept are in earlierKept.
    const carried = carriedWithheldRows(followUp ? history : [], content, reference);
    const earlierNote = earlierLiveNote(followUp?.result, pin);
    const earlierKept = new Set<GraphCacheResourceKind>();
    if (pin && !planned.resources.includes(pin.context.resource)) planned.resources = [...planned.resources, pin.context.resource];
    // Whether the answer read the pinned rows: through a tool (withPinnedRows) or in the answer pack.
    const pinUse = { tools: false, pack: false };
    const restriction = restrictPlannedResourcesForTenant(planned, tenant, noTenant);
    const userMessage: IntuneChatMessage = {
      id: `msg_${randomUUID()}`,
      conversationId: conversation.id,
      role: "user",
      content,
      status: "completed",
      createdAt: now,
    };
    store.insertMessage(userMessage);

    const assistantId = `msg_${randomUUID()}`;
    const pendingAssistant: IntuneChatMessage = {
      id: assistantId,
      conversationId: conversation.id,
      role: "assistant",
      content: "",
      status: "streaming",
      createdAt: new Date().toISOString(),
      providerId,
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(turn.switchedFrom ? { switchedFrom: turn.switchedFrom } : {}),
    };
    const initialCacheStatus: GraphCacheStatus = {
      ...(noTenant ? {} : { tenantId: tenant.id }),
      resources: store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]),
      schedule: store.getGraphCacheRefreshSchedule(tenant.id),
    };
    onEvent({
      type: "started",
      conversation,
      userMessage,
      assistantMessage: pendingAssistant,
      cacheStatus: initialCacheStatus,
    });
    const steps = new ChatStepRecorder((list) => onEvent({ type: "steps", conversationId: conversation.id, assistantMessageId: assistantId, steps: list }));
    // Voice keeps its own guards; live collection is a Chat answer's.
    const liveSignIns = noTenant || options.voice ? undefined : this.liveSignInCollector({ tenant, conversationId: conversation.id, messageId: assistantId, question: content, steps, ...(options.signal ? { signal: options.signal } : {}), ...(liveStop ? { stop: liveStop } : {}) });
    const answerModel: AnswerModel = { ...(selectedModel ? { name: providerModelLabel(provider, selectedModel) } : {}), hosted: provider?.isLocal === false, providerName: provider.name };
    const toolsOffered = !options.voice && resolveAgenticCapability({
      mode: store.getChatInvestigationSettings().mode,
      provider,
      providerId,
      ...(selectedModel ? { model: selectedModel } : {}),
    }).enabled;
    // A tool-loop answer lets the model classify the question and reads the tenant only once it needs it.
    // directResources is set exactly when a direct answer can apply; direct answers read the cache
    // before any model call, so those questions keep the refresh before the answer.
    // With nothing connected, an explicit docs request is not left to the model's classification.
    const docsWithoutTenant = noTenant && !planned.hasWriteIntent && isExplicitDocsRequest(content);
    const roadmapQuestion = !options.voice && asksAboutMicrosoftRoadmap(content);
    // A local model never writes the answer to a question code has computed: code renders it, with no model
    // call, so no prose can contradict or pad the counts. The cache refreshes first, as for direct answers.
    // Always investigative keeps the loop the admin chose.
    const localCodeAnswer = !options.voice && provider?.isLocal === true && !roadmapQuestion && structured !== undefined && store.getChatInvestigationSettings().mode !== "always-agentic";
    const lazyRefresh = toolsOffered && (!directResources || roadmapQuestion) && !planned.hasWriteIntent && !docsWithoutTenant && !localCodeAnswer && !checks;
    const veto = docsWithoutTenant ? undefined : docsVeto(content, history);
    // Voice keeps its own bounded tool set and no source plan; MCP tools are Chat only.
    const answerPlan = options.voice
      ? undefined
      : await this.planAnswer({ content, planned, tenant, conversationId: conversation.id, toolsOffered, roadmapQuestion, modelClassifies: lazyRefresh, ...(veto ? { veto } : {}), ...(docsWithoutTenant ? { forceDocs: true } : {}), steps });
    const accessBlock = accessBlockTiming(restriction.blocked, answerPlan, lazyRefresh, noTenant);
    // Checks gate each check on the organization's grants and licence, and say what is not evaluated and why.
    let accessBlockedMessage = checks ? undefined : accessBlock.now;
    const provenance = new PromptProvenance();
    const isCancelled = () => options.signal?.aborted === true;
    const finishCancelled = (): SendIntuneChatMessageResult => {
      const cancelledAt = new Date().toISOString();
      // A stopped turn is the latest one: the next follow-up must not narrow an older answer.
      if (followUp) store.setChatResultContext(conversation.id, undefined, cancelledAt);
      const currentCacheStatus = store.getGraphCacheStatus(tenant.id, [
        ...GRAPH_CACHE_RESOURCES,
      ]);
      steps.settle("failed");
      const assistantMessage: IntuneChatMessage = {
        id: assistantId,
        conversationId: conversation.id,
        role: "assistant",
        content: "Response stopped by user before a final answer was saved.",
        status: "cancelled",
        createdAt: cancelledAt,
        providerId,
        ...(selectedModel ? { model: selectedModel } : {}),
        // A stopped request on a chosen provider still says where it went, once a request went out.
        ...(turn.switchedFrom && modelFitDispatched ? { switchedFrom: turn.switchedFrom } : {}),
        ...(answerPlan ? { questionKind: answerPlan.sources.kind } : {}),
        steps: steps.steps,
        sources: buildIntuneChatSources({
          cacheStatus: currentCacheStatus,
          plannedResources: planned.resources,
          executedResources: new Set(),
          refreshedResources: new Set(),
        }),
        error: "Stopped by user.",
      };
      store.insertMessage(assistantMessage);
      store.touchConversation(conversation.id, undefined, assistantMessage.createdAt);
      return {
        conversation: store.getConversation(conversation.id) ?? conversation,
        userMessage,
        assistantMessage,
        cacheStatus: {
          ...(noTenant ? {} : { tenantId: tenant.id }),
          resources: currentCacheStatus,
          schedule: store.getGraphCacheRefreshSchedule(tenant.id),
        },
      };
    };

    if (isCancelled()) {
      const result = finishCancelled();
      onEvent({ type: "cancelled", result });
      return result;
    }

    let refreshResult: GraphCacheRefreshResult | undefined;
    let progressRefreshResources: GraphCacheResourceKind[] = [];
    let progressRefreshResults: GraphCacheRefreshResourceResult[] = [];
    let progressActiveResource: GraphCacheResourceKind | undefined;
    let progressToolSteps: IntuneChatProgressStep[] = [];
    const sendProgress = (input: {
      message: string;
      stage: IntuneChatStreamStage;
      cacheCheckStatus?: IntuneChatProgressStep["status"];
      contextStatus?: IntuneChatProgressStep["status"];
      modelStatus?: IntuneChatProgressStep["status"];
      cacheStatus?: GraphCacheStatus;
    }) => {
      const progressSteps = buildChatProgressSteps({
        refreshResources: progressRefreshResources,
        refreshResults: progressRefreshResults,
        activeResource: progressActiveResource,
        cacheCheckStatus: input.cacheCheckStatus ?? "completed",
        contextStatus: input.contextStatus ?? "pending",
        modelStatus: input.modelStatus ?? "pending",
      });
      if (progressToolSteps.length > 0) {
        const modelIndex = progressSteps.findIndex((step) => step.id === "model-answer");
        progressSteps.splice(
          modelIndex >= 0 ? modelIndex : progressSteps.length,
          0,
          ...progressToolSteps,
        );
      }
      onEvent({
        type: "status",
        conversationId: conversation.id,
        message: input.message,
        stage: input.stage,
        progressSteps,
        progressPercent: estimateChatProgressPercent(progressSteps),
        ...(input.cacheStatus ? { cacheStatus: input.cacheStatus } : {}),
      });
    };
    sendProgress({
      message: "Checking cached tenant data.",
      stage: "checking-cache",
      cacheCheckStatus: "active",
    });

    // Same short-circuit as the non-streaming path: the write block
    // answers without tenant data, so no refresh runs first.
    const refreshStaleOf = async (candidates: readonly GraphCacheResourceKind[]) => {
      if (input.refreshIfStale !== false && !planned.hasWriteIntent) {
        const before = store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]);
        const staleResources = candidates.filter((resource) => {
          const status = before.find((entry) => entry.resource === resource);
          if (!status?.refreshedAt || status.lastError || (status.pageLimitReached && !isGraphCacheLogResource(resource)) || (status.tenantTotal !== undefined && status.rows < status.tenantTotal)) return true;
          if (missesOptionalSelect(store, tenant.id, resource)) return true;
          return (
            Date.now() - new Date(status.refreshedAt).getTime() >
            resourceStalenessMs(resource)
          );
        });
        progressRefreshResources = staleResources;
        if (staleResources.length > 0) {
          sendProgress({
            message: `Refreshing ${staleResources.length} tenant data source${staleResources.length === 1 ? "" : "s"} before answering.`,
            stage: "refreshing-cache",
          });
          const refreshStep = this.refreshStep(steps, staleResources);
          const result = await this.refreshGraphCacheInternal(
            {
              tenantId: tenant.id,
              resources: staleResources,
            },
            (event) => {
              if (event.type === "resource-start") {
                progressActiveResource = event.resource;
                refreshStep.progress(event.label);
                sendProgress({
                  message: `Refreshing ${event.label}.`,
                  stage: "refreshing-cache",
                });
                return;
              }
              progressActiveResource = undefined;
              progressRefreshResults = [...progressRefreshResults, event.result];
              sendProgress({
                message: event.result.ok
                  ? `Cached ${event.result.label}.`
                  : event.result.skipped
                    ? `Skipped ${event.result.label}, its service is not connected.`
                    : `Could not refresh ${event.result.label}.`,
                stage: "refreshing-cache",
              });
            },
            // Stop used to be checked only before and after the whole
            // refresh, so pressing it mid-refresh let every remaining
            // Graph call run to completion before the result was thrown
            // away. The signal now reaches the requests themselves.
            options.signal,
          ).catch(refreshStep.fail);
          refreshResult = mergeRefreshResults(refreshResult, result);
          writeChatDebugEntry({ kind: "refresh", resources: staleResources, startedAt: result.startedAt, finishedAt: result.finishedAt, results: result.resources.map((entry) => ({ resource: entry.resource, ok: entry.ok, rows: entry.rows })) });
          refreshStep.finish(result);
          store.insertToolCall({
            id: `tool_${randomUUID()}`,
            conversationId: conversation.id,
            messageId: userMessage.id,
            type: "graph-cache-refresh",
            status: result.resources.some((resource) => resource.ok)
              ? "completed"
              : "failed",
            createdAt: now,
            completedAt: result.finishedAt,
            input: { resources: staleResources },
            output: result,
          });
          sendProgress({
            message: "Building answer context from local cache.",
            stage: "building-context",
            contextStatus: "active",
            cacheStatus: {
              ...(noTenant ? {} : { tenantId: tenant.id }),
              resources: store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]),
              schedule: store.getGraphCacheRefreshSchedule(tenant.id),
            },
          });
        } else {
          sendProgress({
            message: "Using cached tenant context.",
            stage: "building-context",
            contextStatus: "active",
          });
        }
      }
    };
    const refreshPlanned = once(() => refreshStaleOf(planned.resources));
    if (!lazyRefresh && !roadmapQuestion) {
      // Stop during the refresh ends in the designed cancelled answer below, as on the lazy path,
      // never as an abort error out of the send.
      try {
        await refreshPlanned();
      } catch (error) {
        if (!isCancelled()) throw error;
      }
    }
    if (isCancelled()) {
      const result = finishCancelled();
      sendProgress({
        message: "Response stopped.",
        stage: "failed",
        contextStatus: "completed",
        modelStatus: "failed",
        cacheStatus: result.cacheStatus,
      });
      onEvent({ type: "cancelled", result });
      return result;
    }

    const answerGeneratedAt = new Date().toISOString();
    const rowTokenLimit = await this.computedRowTokenLimit(provider, providerId, selectedModel, structured, options.signal);
    const readPack = () => pinnedPack(store, tenant.id, pin, chatBudget.limitPerResource, () => { pinUse.pack = true; }, {
      cacheStatus: store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]),
      // Only for a tenant or mixed question whose resource this tenant grants: a docs answer never carries cached device facts.
      computed: this.computeStructured(store, tenant.id, !roadmapQuestion && structured && planned.resources.includes(structured.resource) && answerPlan?.sources.kind !== "docs" ? structured : undefined, answerGeneratedAt, rowTokenLimit),
      rows: readPlannedChatRows(store, {
        tenantId: tenant.id,
        question: voiceContext?.planningQuestion ?? content,
        generatedAt: answerGeneratedAt,
        resources: roadmapQuestion ? [] : planned.resources,
        searchTerms: planned.searchTerms,
        limitPerResource: chatBudget.limitPerResource,
      }),
      // Snapshot matching the rows just read for the deterministic
      // pack. If an investigation later refreshes resources and then
      // falls back, its sources and aggregates must describe this pack,
      // not the refreshed cache the fallback never used.
      packCacheStatus: store.getGraphCacheStatus(tenant.id, [
        ...GRAPH_CACHE_RESOURCES,
      ]),
      packAggregates: roadmapQuestion ? {} : this.graphAggregatesFor(
        store,
        tenant.id,
        planned.resources,
      ),
    });
    let { cacheStatus, rows, packCacheStatus, packAggregates, computed } = readPack();
    // A tool-loop run refreshes once the kind needs it. As on the
    // deterministic path, a fallback answers from the pack read right
    // after that refresh, not from data a tool refreshed later.
    // A failed refresh shows on its step and the answer continues: the
    // evidence guard and the fallback deal with the missing data. A stop
    // still ends the answer.
    let lazyPack: ReturnType<typeof readPack> | undefined;
    const loadTenantData = once(async () => {
      if (accessBlock.deferred) throw new TenantAccessBlockedError(accessBlock.deferred);
      await refreshPlanned().catch((error: unknown) => {
        if (isCancelled()) throw error;
      });
      lazyPack = readPack();
    });
    const ensureTenantData = tenantDataLoader(loadTenantData, async (resource) => {
      if (accessBlock.deferred) throw new TenantAccessBlockedError(accessBlock.deferred);
      await refreshStaleOf([resource]).catch((error: unknown) => {
        if (isCancelled()) throw error;
      });
    }, planned.resources);
    /** Before a deterministic answer in a tool-loop run, the kind is settled and a tenant or mixed question reads the tenant. */
    const prepareDeterministic = async () => {
      if (!lazyRefresh) return;
      answerPlan?.settleKind();
      if (answerPlan?.sources.kind !== "docs") await loadTenantData();
      ({ cacheStatus, rows, packCacheStatus, packAggregates, computed } = lazyPack ?? readPack());
    };
    const agentSuggestions = matchAgentsToQuestion(content, persisted.installedAgents);
    let assistantContent = "";
    let usedDeterministic = false;
    let assistantStatus: IntuneChatMessage["status"] = "completed";
    let assistantError: string | undefined;
    let redactionBlocked = false;
    let engineNotice: string | undefined;
    let modelFit: ModelFitIssue | undefined;
    // The model this turn runs on: the selected one, or the adapter's own default when none is named
    // (a provider list that reports no models). A model fit issue and its on-device check name it.
    let fitModel = selectedModel;
    let responseModel = selectedModel;
    let toolTrace: IntuneChatMessage["toolTrace"];
    const tableNotices = new Set<string>();
    // The cache reads whose rows the loop showed; the next "these" narrows them.
    const listings: ChatListing[] = [];
    // Resources whose list rows were kept from the model with no table, and what the answer pack did with rows.
    const forgotten = new Set<GraphCacheResourceKind>();
    const forgetRows = (resource: GraphCacheResourceKind) => { forgotten.add(resource); forgetListings(listings, resource); };
    // read: resources the pack's code answer read without showing a row (a covered zero).
    const packRowUse: { sent: GraphCacheResourceKind[]; withheld: GraphCacheResourceKind[]; read: GraphCacheResourceKind[] } = { sent: [], withheld: [], read: [] };
    // Tables whose rows the model did not see: those attached outside a tool's own run (the size rule's table, a large
    // computed list). A count_cached table attached while the tool ran came with its first rows to the model.
    const unseenTables = new Set<GraphCacheResourceKind>();
    let toolRunning = false;
    const loopAttachTable = (table: NonNullable<IntuneChatMessage["dataTables"]>[number]) => {
      if (!toolRunning) unseenTables.add(table.resource);
      return attachTable(table);
    };
    let usedCacheList = false;
    const dataTables: NonNullable<IntuneChatMessage["dataTables"]> = [];
    const attachTable = (table: (typeof dataTables)[number]) => addCacheTable(dataTables, table);
    let documentationSources: IntuneChatDocumentationSource[] = [];
    let modelFollowUps: string[] = [];
    let modelTitle: string | undefined;

    const emitDelta = (content: string, delta: string = content) => {
      onEvent({
        type: "delta",
        conversationId: conversation.id,
        assistantMessageId: assistantId,
        delta,
        content,
        providerId,
        model: responseModel,
      });
    };

    // Live text carries the whole answer so far, so a dropped update loses
    // nothing: updates are sent at most every LIVE_TEXT_INTERVAL_MS, and the
    // stored answer is always sent in full at the end. Withdrawing is never held back.
    let lastLiveAt = 0;
    const emitLive = (content: string, delta?: string) => {
      const now = Date.now();
      if (content !== "" && now - lastLiveAt < LIVE_TEXT_INTERVAL_MS) return;
      lastLiveAt = now;
      emitDelta(content, delta);
    };

    // Marks that the visible answer came from the computed result, which a follow-up may then narrow.
    let computedShown = false;
    const codeAnswer = (): string | undefined => {
      if (!localCodeAnswer || !computed) return undefined;
      computedShown = true;
      (toolTrace ??= []).push(computedTraceEntry(computed));
      return computedAnswerText(computed);
    };
    // Attached workspace context is read by the model; no direct answer from the cache stands in for it.
    // Neither does one after a model answer, whose memory may hold a standing instruction code cannot apply.
    // A follow-up on pinned rows is answered on them, never by a direct answer over every device.
    const directVoiceAnswer = checks || roadmapQuestion || noTenant || accessBlockedMessage || answerPlan?.sources.kind === "docs" || (!options.voice && input.workspaceContext) || modelAnsweredBefore(history) || pin
      ? undefined
      : codeAnswer() ?? await voiceDeviceEvidenceAnswer(
          content, cacheStatus, { ...this.buildChatToolContext(tenant, options.signal), noteListing: (listing) => { listings.push(listing); } }, answerGeneratedAt,
          message => sendProgress({ message, stage: "running-tools" }),
          entry => { (toolTrace ??= []).push(entry); },
          this.host.timestampLocale,
        ) ?? voiceInventoryAnswer(content, cacheStatus, this.host.timestampLocale)
        ?? voiceAppPlatformCountAnswer(
          content, cacheStatus,
          (resource) => this.graphAggregatesFor(store, tenant.id, [resource])[resource],
          this.host.timestampLocale,
        ) ?? voiceDeviceSummaryAnswer(
          content, cacheStatus,
          () => this.graphAggregatesFor(store, tenant.id, ["managedDevices"]).managedDevices,
          this.host.timestampLocale,
        );
    const namedAgent = persisted.installedAgents.find(a => [a.name, a.slug].some(n => n.toLowerCase() === content.toLowerCase()));
    const disclosure: RedactionDisclosure = { calls: [], replacements: [] };
    const redaction = { conversationId: conversation.id, tenantIds: noTenant ? [] : [tenant.id], disclosure };
    if (namedAgent) {
      assistantContent = `${namedAgent.name} is an installed ${namedAgent.mode === "read" ? "read-only" : "write"} agent. Use its Run button to review and start it. Nothing has been started.${namedAgent.mode === "write" ? " Its change plan still requires confirmation." : ""}`;
      responseModel = undefined;
      emitDelta(assistantContent);
    } else if (planned.hasWriteIntent) {
      assistantContent = writeIntentBlockedMessage(agentSuggestions);
      responseModel = undefined;
      emitDelta(assistantContent);
    } else if (checks) {
      assistantContent = await this.checksAnswer({ store, tenant, conversationId: conversation.id, requests: checks, steps, attach: loopAttachTable, trace: (entries) => { (toolTrace ??= []).push(...entries); }, signal: options.signal });
      responseModel = undefined;
      emitDelta(assistantContent);
    } else if (accessBlockedMessage) {
      assistantContent = accessBlockedMessage;
      responseModel = undefined;
      emitDelta(assistantContent);
    } else if (answerPlan?.roadmapUnavailable) {
      assistantContent = answerPlan.roadmapUnavailable;
      responseModel = undefined;
      emitDelta(assistantContent);
    } else if (directVoiceAnswer !== undefined) {
      assistantContent = directVoiceAnswer;
      responseModel = undefined;
      emitDelta(assistantContent);
    } else {
      // Tenant work goes through the model egress choke point; a send with no tenant has none to close.
      let built: RunLlmApi;
      try {
        built = noTenant ? await this.host.buildLlm(providerId, selectedModel, options.providerBinding, redaction) : await this.tenantLlm(providerId, selectedModel, [tenant.id], options.providerBinding, redaction);
      } catch (error) {
        if (turn.switchedFrom && error instanceof Error && error.name === "ProviderEndpointChangedError") {
          throw new ModelOverrideError("The provider's settings changed after you chose it, so nothing was sent. Send the question again.");
        }
        throw error;
      }
      // A model fit request checks an on-device model again before every call, and records that a call went out.
      if (turn.switchedFrom) {
        built = guardModelFitLlm(built, {
          before: async () => {
            // The check reads the address the provider is reached at now; the adapter sends to the
            // bound one, so a moved address stops the call instead of checking the wrong server.
            const bound = options.providerBinding;
            if (bound && this.host.providerTarget && (await this.host.providerTarget(providerId)).endpoint !== bound.endpoint) {
              throw new ModelOverrideError(`${provider.name}'s settings changed while this request ran, so nothing more was sent.`);
            }
            if (provider.isLocal && !(await this.host.verifyOnDeviceModel?.(providerId, selectedModel))) {
              throw new ModelOverrideError(`OpenAdminOS could not confirm that ${selectedModel ?? provider.name} still runs on this device, so nothing more was sent to it.`);
            }
          },
          dispatched: () => { modelFitDispatched = true; },
          model: selectedModel,
        });
      }
      if (!turn.switchedFrom) built = this.protectLocalOllama(built, provider, selectedModel);
      const llm = withTenantDataOutputFilter(gateHostedLlm(built, verifyConsent));
      fitModel = selectedModel ?? llm.defaultModel;
      const contextualQuestion =
        voiceContext?.history ??
        (conversationMemory
          ? `Conversation so far (earliest first, may be truncated):\n${fenceTenantData(conversationMemory, "chat:history")}\n\nCurrent question: ${content}`
          : content);
      const modelQuestion = workspaceContext
        ? `${contextualQuestion}\n\n${workspaceContext.promptBlock}`
        : contextualQuestion;
      provenance.add("memory", Boolean(voiceContext?.history ?? conversationMemory));
      provenance.add("workspace", Boolean(workspaceContext));
      const streamDeterministicAnswer = async (notice?: string) => {
        await prepareDeterministic();
        // A spoken answer follows the same large-result rule as text, as in the loop: its model states the counts, and
        // code neither writes the answer nor attaches a table.
        const probe = { ...this.buildChatToolContext(tenant, options.signal), ...(liveSignIns ? { liveSignIns } : {}) };
        const sized: PackSize = await packResultSize({
          probe,
          record: { ...probe, attachTable, noteCacheList: () => { usedCacheList = true; }, noteTableOmission: (note) => tableNotices.add(note), noteListing: (listing) => { listings.push(listing); }, forgetListing: forgetRows },
          question: content, resources: roadmapQuestion ? [] : planned.resources, rows, cacheStatus,
          ...(computed ? { computedResource: computed.resource } : {}),
          ...(pin ? { pin } : {}),
          earlierWithheld: earlierWithheldRows(history),
          turnWithheld: new Set([...forgotten, ...unseenTables]),
          refersBack: followUpPlanningText(content, followUp?.previousQuestion) !== content,
          maxSampleRows: chatBudget.answerPackLimits.maxSampleRowsPerResource ?? 20,
          codeAnswer: !noTenant && answerPlan?.sources.kind !== "docs" && !input.workspaceContext,
          rowTokenLimit: packRowTokenLimit(provider?.isLocal === true, llm, selectedModel, options.signal),
          ...(options.voice ? { voice: true } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        // A stop during the probe ends the answer before any model call.
        if (isCancelled()) return;
        if (sized.code) {
          // Code wrote the answer from the covered result, as the loop does: no model call, and the table carries the rows.
          (toolTrace ??= []).push(sized.code.trace);
          steps.finish(steps.start({ kind: "tool", title: "Counting cached data", origin: "device", originLabel: ON_DEVICE }), toolStepFinish(sized.code.trace));
          if (pin?.context.resource === sized.code.resource) pinUse.tools = true;
          // A covered zero showed no row, so none was kept from the model; it still read the resource.
          (sized.code.empty ? packRowUse.read : packRowUse.withheld).push(sized.code.resource);
          assistantContent = sized.code.answer;
          responseModel = undefined;
          engineNotice = notice;
          emitDelta(assistantContent);
          return;
        }
        packRowUse.sent.push(...sized.sent);
        packRowUse.withheld.push(...sized.withheld.filter((resource) => !sized.read?.includes(resource)));
        packRowUse.read.push(...(sized.read ?? []));
        usedDeterministic = true;
        provenance.add("answer-pack");
        let answerPack = buildAnswerPack({
          timestampLocale: this.host.timestampLocale,
          question: modelQuestion,
          tenant,
          cacheStatus,
          rows: { ...rows, ...sized.rows },
          aggregates: packAggregates,
          hasWriteIntent: false,
          agentSuggestions,
          generatedAt: answerGeneratedAt,
          ...(computed ? { computed } : {}),
          ...(sized.withheld.length ? { withheldResources: sized.withheld, schemaFor: (resource: GraphCacheResourceKind) => store.graphCacheSchema(tenant.id, resource) } : {}),
          ...(Object.keys(sized.matches).length ? { matches: sized.matches } : {}),
          limits: chatBudget.answerPackLimits,
        });
        const system = deterministicChatSystemPrompt(provider?.isLocal === true, Boolean(options.voice), voiceProfile);
        const streamDocumentation = options.voice
          ? await this.retrieveDocumentationSafely(content)
          : answerPlan?.sources.kind === "tenant" ? [] : await this.searchDocsIndex(modelQuestion, steps);
        const documentation = options.voice ? streamDocumentation.slice(0, 2).map(d => ({ ...d, text: d.text.slice(0, 600) })) : streamDocumentation;
        const citations = new CitationRegistry();
        citations.addPassages(documentation);
        documentationSources = citations.sources;
        const finishAnswerStep = startAnswerStep(steps, answerModel);
        const overhead = Buffer.byteLength(buildAnswerPrompt("", documentation)) + Buffer.byteLength(system);
        if (options.voice) answerPack = compactVoiceAnswerPack(answerPack, voiceByteLimit - overhead);
        const prompt = withEarlierNote(buildAnswerPrompt(answerPack, documentation), earlierNote);
        if (options.voice) assertVoicePromptBudget(system, prompt, voiceByteLimit);
        // An answer that only promises work is asked again, at most twice; the last answer is kept.
        let attemptPrompt = prompt;
        for (let nudge = 0; ; nudge += 1) {
          for await (const chunk of llm.stream({
            system,
            prompt: attemptPrompt,
            ...(selectedModel ? { model: selectedModel } : {}),
            temperature: 0.2,
            maxTokens: chatBudget.maxTokens,
            signal: options.signal,
          })) {
            if (isCancelled()) {
              break;
            }
            responseModel = chunk.model;
            assistantContent = chunk.accumulated;
            if (assistantContent.trim()) finishAnswerStep.writing();
            // No Learn call runs on this path, so the live text is relabelled the same way as the stored one.
            emitLive(relabelUnverifiedLearn(assistantContent, false), chunk.delta);
          }
          if (isCancelled() || nudge >= MAX_PROMISE_NUDGES || !looksLikeUnkeptPromise(assistantContent)) break;
          const repaired = `${prompt}\n\nYour previous reply:\n${assistantContent.trim()}\n\n${PROMISE_REPAIR_PROMPT}`;
          // A voice prompt keeps its byte budget; without room for the repair, the answer stands.
          if (options.voice && Buffer.byteLength(system) + Buffer.byteLength(repaired) > voiceByteLimit) break;
          attemptPrompt = repaired;
        }
        assistantContent = relabelUnverifiedLearn(assistantContent.trim(), false);
        if (assistantContent && !isCancelled() && sized.notes.length) assistantContent = [assistantContent, ...sized.notes].join("\n\n");
        // The notice ("Answered from cached data instead") is said only once that answer exists.
        if (!isCancelled()) engineNotice = notice;
        // The answer was written from the computed result, so a follow-up may narrow it; a blank one shows nothing.
        if (computed && assistantContent.trim()) computedShown = true;
        emitDelta(assistantContent, "");
        finishAnswerStep({ passages: documentation.length, tenantContext: planned.resources.length > 0, failed: isCancelled() });
      };

      if (!llm.available) {
        assistantStatus = "failed";
        assistantError =
          "No LLM provider is connected. Start Ollama or choose another provider in Settings, then try again.";
        assistantContent = assistantError;
      } else {
        try {
          const investigationSettings = store.getChatInvestigationSettings();
          const capability = resolveAgenticCapability({
            mode: investigationSettings.mode,
            provider,
            providerId,
            model: selectedModel ?? llm.defaultModel,
          });
          const mcp = answerPlan?.mcp ?? {};
          const tenantObservations = new TenantValueIndex();
          if (capability.enabled || options.webSearch) {
            sendProgress({
              message: "Investigative mode started.",
              stage: "running-tools",
              contextStatus: "completed",
              modelStatus: "active",
              cacheStatus: {
                ...(noTenant ? {} : { tenantId: tenant.id }),
                resources: cacheStatus,
                schedule: store.getGraphCacheRefreshSchedule(tenant.id),
              },
            });
            const toolSteps = toolStepHooks(steps, mcp.mcp, answerModel.providerName);
            const indexLater = answerPlan ? indexWaits(answerPlan.sources, lazyRefresh) : false;
            const documentation = options.voice
              ? options.webSearch ? [] : await this.retrieveDocumentationSafely(modelQuestion)
              : indexLater || answerPlan?.sources.kind === "tenant" ? [] : await this.searchDocsIndex(modelQuestion, steps);
            // In auto mode a local model in Chat gets the compact budget. Always investigative keeps the full loop.
            const localChat = provider?.isLocal === true && !options.voice && investigationSettings.mode === "auto";
            const agentic = await this.rememberingTenantValues(conversation.id, tenantObservations, async () => runAgenticChat({
              question: modelQuestion,
              adminQuestion: content,
              ...(localChat ? { budget: "compact" as const } : {}),
              ...(newConversationTitle ? { askTitle: true } : {}),
              modelStep: modelStepHooks(steps, answerModel, mcp.mcp),
              documentation,
              ...(indexLater ? { documentationFallback: (reason?: string) => this.searchDocsIndex(modelQuestion, steps, reason) } : {}),
              ...(answerPlan ? { questionKind: answerPlan.sources.kind, requiredServerIds: answerPlan.sources.requiredServerIds } : {}),
              ...(answerPlan && lazyRefresh ? modelClassification(veto, answerPlan.kind, ensureTenantData) : answerPlan && noTenant ? noTenantUpgrade(answerPlan.kind, ensureTenantData) : {}),
              tenant,
              ...(noTenant ? { noTenant: true } : {}),
              providerId,
              providerIsLocal: provider?.isLocal === true,
              ...(selectedModel ? { model: selectedModel } : {}),
              llm,
              tools: pinnedTools({ ...this.buildChatToolContext(tenant, options.signal), ...(liveSignIns ? { liveSignIns } : {}), webSearch: options.webSearch, ...mcp, tenantObservations, attachTable: loopAttachTable, noteCacheList: () => { usedCacheList = true; }, noteTableOmission: (note) => tableNotices.add(note), noteListing: (listing) => { listings.push(listing); }, forgetListing: forgetRows }, pin, () => { pinUse.tools = true; }),
              ...(options.voice ? { voice: true, promptByteLimit: voiceByteLimit, observationCharBudget: 6000, ...(voiceProfile ? { voiceProfile } : {}) } : {}),
              plannedResources: planned.resources,
              earlierWithheld: carried,
              onEarlierWithheld: (resource: GraphCacheResourceKind) => { earlierKept.add(resource); },
              ...(earlierNote ? { earlierNote } : {}),
              smallTalk: isSmallTalk(content),
              agentSuggestions: options.voice ? [] : agentSuggestions,
              generatedAt: answerGeneratedAt,
              maxTokens: chatBudget.maxTokens,
              signal: options.signal,
              // The final answer streams as it arrives; the stored answer below replaces it.
              ...(options.voice ? {} : { onAnswerText: (text: string, learn: boolean) => emitLive(relabelUnverifiedLearn(text, learn)) }),
              onToolSending: (event) => toolSteps.sending(event.tool, event.params),
              onToolStart: (event) => {
                toolRunning = true;
                toolSteps.start(event.tool, event.params);
                const stepId = `tool-${progressToolSteps.length + 1}-${event.tool}`;
                progressToolSteps = [
                  ...progressToolSteps,
                  {
                    id: stepId,
                    label: event.message,
                    status: "active",
                  },
                ];
                onEvent({
                  type: "tool-step-start",
                  conversationId: conversation.id,
                  assistantMessageId: assistantId,
                  tool: event.tool,
                  params: event.params,
                  message: event.message,
                  startedAt: event.startedAt,
                });
                sendProgress({
                  message: event.message,
                  stage: "running-tools",
                  contextStatus: "completed",
                  modelStatus: "active",
                });
              },
              onToolFinish: (event) => {
                toolRunning = false;
                toolSteps.finish(event.traceEntry);
                if (roadmapQuestion) (toolTrace ??= []).push(event.traceEntry);
                progressToolSteps = progressToolSteps.map((step, index) =>
                  index === progressToolSteps.length - 1
                    ? {
                        ...step,
                        status: event.traceEntry.error ? "failed" : "completed",
                        detail: event.traceEntry.resultSummary,
                      }
                    : step,
                );
                onEvent({
                  type: "tool-step-finish",
                  conversationId: conversation.id,
                  assistantMessageId: assistantId,
                  traceEntry: event.traceEntry,
                  message: event.message,
                });
                sendProgress({
                  message: event.message,
                  stage: "running-tools",
                  contextStatus: "completed",
                  modelStatus: "active",
                });
              },
            }));
            responseModel = agentic.model ?? responseModel;
            toolTrace = agentic.toolTrace;
            // Track failures that reflect tool-use reliability. Context overflows apply to
            // this request, and an unreachable provider did not attempt the tool loop.
            if (agentic.ok || (agentic.reason !== "provider-unavailable" && agentic.reason !== "context-limit")) recordAgenticOutcome(providerId, selectedModel ?? llm.defaultModel, agentic.ok, agentic.ok ? undefined : agentic.failureReason);
            if (agentic.ok) {
              modelFollowUps = agentic.followUps ?? [];
              modelTitle = agentic.title;
              documentationSources = agentic.documentationSources ?? [];
              sendProgress({
                message: "Model response started.",
                stage: "generating-answer",
                contextStatus: "completed",
                modelStatus: "active",
                cacheStatus: {
                  ...(noTenant ? {} : { tenantId: tenant.id }),
                  resources: store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]),
                  schedule: store.getGraphCacheRefreshSchedule(tenant.id),
                },
              });
              assistantContent = withEarlierKeptNotes(relabelUnverifiedLearn(agentic.answer.trim(), learnAnswered(agentic.toolTrace)), earlierKept);
              emitDelta(assistantContent);
            } else {
              if (options.webSearch || options.voice || (!provider.isLocal && !roadmapQuestion)) {
                sendProgress({
                  message: options.webSearch ? "Nova could not complete the investigation within its tool or context limits." : agentic.fallbackNotice.replace(/Answered from cached data instead\.$/, "Answering from cached data instead."),
                  stage: "building-context",
                  contextStatus: "active",
                  modelStatus: "pending",
                });
              }
              if (options.webSearch) {
                // A tenant-only fallback would discard web evidence and could invent current facts.
                assistantStatus = "failed";
                assistantError = agentic.reason === "context-limit"
                  ? "This question exceeded Nova's voice context budget. Ask about fewer details or open Chat for a longer investigation."
                  : agentic.reason === "unfinished-answer"
                    ? "The reasoning model described a lookup without finishing it. No completed answer is available. Retry or open Chat to inspect the evidence."
                  : agentic.reason === "empty-answer"
                    ? "The reasoning model returned an empty answer. No completed answer is available. Retry or open Chat to inspect the evidence."
                  : agentic.reason === "malformed-output"
                    ? "The selected reasoning model could not produce a valid tool request. Retry or select a model that supports tool use."
                  : agentic.reason === "no-evidence"
                    ? "The selected reasoning model answered without checking tenant data. No verified answer is available. Retry or open Chat to inspect the evidence."
                    : agentic.reason === "provider-unavailable"
                      ? "The selected reasoning model is unavailable. Check the provider connection and retry."
                      : "Nova reached its tool-call limit before finishing. Ask a more focused question or open Chat to inspect the evidence.";
                assistantContent = assistantError;
                emitDelta(assistantContent);
              } else {
                // The local model could not do this request (a prompt too large for its context, a
                // reasoning-only reply), or failed the investigation often enough that Chat stops trying
                // it: the answer carries the model fit offer. Nothing goes elsewhere unless
                // the admin chooses it.
                if (!options.voice && !options.scope) modelFit = loopFailureIssue(agentic, provider, fitModel) ?? (agentic.reason !== "context-limit" && agentic.reason !== "provider-unavailable" && agenticModelHasFailedRepeatedly(providerId, fitModel) ? repeatedFailureIssue(provider, fitModel) : undefined);
                if ((!options.voice && provider.isLocal) || roadmapQuestion) {
                  computed = provider.isLocal && !roadmapQuestion && !accessBlock.deferred && answerPlan?.sources.kind !== "docs" && structured && planned.resources.includes(structured.resource)
                    ? this.computeStructured(store, tenant.id, structured, answerGeneratedAt, rowTokenLimit) : undefined;
                  if (computed) {
                    assistantContent = answerFromComputedCache(computed, steps, toolTrace);
                    computedShown = true;
                    engineNotice = LOCAL_FALLBACK_NOTICES[agentic.failureReason];
                    responseModel = undefined;
                  } else {
                    assistantStatus = "failed";
                    assistantError = incompleteChatAnswer({ steps, toolTrace, roadmapQuestion, questionKind: answerPlan?.sources.kind, failure: agentic.failureReason, local: provider.isLocal });
                    assistantContent = assistantError;
                  }
                  emitDelta(assistantContent);
                } else {
                  await streamDeterministicAnswer(agentic.fallbackNotice);
                }
              }
            }
          } else {
            const notice = withMcpSkippedNotice(capability, answerPlan?.mcpInstalled ?? false);
            if (capability.reason === "capability-fallback" && !capability.tooSmall && !options.voice && !options.scope) modelFit = repeatedFailureIssue(provider, fitModel);
            const failureRouted = provider.isLocal && !options.voice && investigationSettings.mode === "auto" && capability.reason === "capability-fallback" && !capability.tooSmall;
            if (failureRouted || roadmapQuestion) {
              assistantStatus = "failed";
              assistantError = incompleteChatAnswer({ steps, roadmapQuestion, questionKind: answerPlan?.sources.kind, skippedNotice: failureRouted ? capability.notice : undefined, local: provider.isLocal });
              assistantContent = assistantError;
              emitDelta(assistantContent);
            } else {
              await streamDeterministicAnswer(notice);
            }
          }
        } catch (caught) {
          if (isCancelled()) {
            const result = finishCancelled();
            sendProgress({
              message: "Response stopped.",
              stage: "failed",
              contextStatus: "completed",
              modelStatus: "failed",
              cacheStatus: result.cacheStatus,
            });
            onEvent({ type: "cancelled", result });
            return result;
          }
          if (caught instanceof TenantAccessBlockedError) {
            accessBlockedMessage = caught.message;
            assistantContent = caught.message;
            responseModel = undefined;
            // Another provider would be blocked the same way, so an issue the loop found is not offered.
            modelFit = undefined;
            emitDelta(assistantContent);
          } else {
            assistantStatus = "failed";
            if (caught instanceof CodexCliError) console.warn("[codex] Completion failed", caught.detail);
            assistantError = turn.switchedFrom && caught instanceof Error && caught.name === "ProviderEndpointChangedError"
              ? "The provider's settings changed after you chose it, so nothing was sent with the new settings. Send the question again."
              : caught instanceof Error ? caught.message : String(caught);
            // Nova (voice or a follow-up's scope) never gets an offer: it cannot take an override.
            // A reply with reasoning and no answer has its own cause, whatever its text (a model name) matches.
            modelFit = options.voice || options.scope || caught instanceof HostedRedactionResidueError || reasoningWithoutAnswerInChain(caught) ? undefined : chatModelFitFailure(caught, provider, fitModel) ?? modelFit;
            redactionBlocked = caught instanceof HostedRedactionResidueError;
            const failureMessage = caught instanceof CodexCliError
              ? assistantError
              : `The selected LLM provider failed while answering this chat message. ${assistantError}`;
            assistantContent = redactionBlocked ? assistantError : [assistantContent.trim(), failureMessage].filter(Boolean).join("\n\n");
            const roadmapFailure = roadmapQuestion ? failedRoadmapCheck(toolTrace ?? []) : undefined;
            if (roadmapFailure && !redactionBlocked) assistantContent = `${roadmapFailure} ${assistantContent}`;
          }
        }
      }
    }
    // The model's locality is confirmed when the request failed: a provider list read before an
    // alias turned remote-backed must not let the notice say nothing left this device. It runs
    // before the last stop check, so a Stop during the check still ends the request as stopped.
    if (modelFit && !(await this.host.verifyOnDeviceModel?.(providerId, fitModel).catch(() => false))) modelFit = undefined;
    if (isCancelled()) {
      const result = finishCancelled();
      sendProgress({
        message: "Response stopped.",
        stage: "failed",
        contextStatus: "completed",
        modelStatus: "failed",
        cacheStatus: result.cacheStatus,
      });
      onEvent({ type: "cancelled", result });
      return result;
    }

    const webFailures = (toolTrace ?? []).filter(t => t.tool === "web_search" && t.error);
    const searched = (toolTrace ?? []).some(t => t.tool === "web_search" && !t.error);
    if (!redactionBlocked && webFailures.length && !searched) {
      assistantStatus = "failed";
      assistantError = `Public web research could not be verified. ${webFailures[0]!.error}`;
      assistantContent = assistantError;
      emitDelta(assistantContent, "");
    } else if (!redactionBlocked && webFailures.length) {
      assistantContent += "\n\nSome public searches failed; the web evidence is incomplete. See What ran for details.";
    }
    const webSources = [...new Map((toolTrace ?? []).flatMap(t => t.webSources ?? []).map(source => [source.url, source])).values()];
    if (!redactionBlocked && webSources.length) {
      assistantContent += "\n\nPublic web sources:\n" + webSources.map(source =>
        `- [${source.title.replace(/[\[\]\\\n\r]/g, " ") || "Source"}](<${source.url.replace(/>/g, "%3E")}>)`
      ).join("\n");
      emitDelta(assistantContent, "");
    }
    assistantContent = relabelUnverifiedLearn(assistantContent, learnAnswered(toolTrace ?? []));
    answerPlan?.settleKind();
    // A docs answer reads no tenant data, so nothing tenant side was left out of it.
    if (assistantStatus === "completed" && !namedAgent && !planned.hasWriteIntent && !answerPlan?.roadmapUnavailable && restriction.omitted && answerPlan?.sources.kind !== "docs") {
      assistantContent = withOmittedNotice(assistantContent, restriction.omitted);
      emitDelta(assistantContent, "");
    }
    steps.settle(assistantStatus === "failed" ? "failed" : "completed");
    const refreshedResources = refreshedResourceSet(refreshResult);
    const answered = assistantStatus === "completed" && !namedAgent && !planned.hasWriteIntent && !accessBlockedMessage && !answerPlan?.roadmapUnavailable;
    const tenantDataRead = readTenantData(answerPlan?.sources.kind ?? "tenant", refreshResult, toolTrace);
    const followUpLine = answered && answerPlan && answerPlan.sources.kind !== "docs" ? referenceLine(store, tenant.id, reference, { usedDeterministic, computedShown, toolTrace, pinRead: pinUse.tools || (usedDeterministic && pinUse.pack), earlierResources: earlierAnswerResources(history, followUp?.result), codeRead: codeReadResources({ computed: computedShown ? computed : undefined, pack: packRowUse }) }) : undefined;
    if (followUpLine && !redactionBlocked) {
      assistantContent = `${followUpLine}\n\n${assistantContent}`;
      emitDelta(assistantContent, "");
    }
    provenance.add("tenant-data", tenantDataRead);
    const { followUps, tenantFollowUps } = answerPlan && answered
      ? this.answerFollowUps({ content, sources: answerPlan.sources, tieInResources: answerPlan.tieInResources, tenantId: tenant.id, cacheStatus, modelFollowUps, readTenantData: tenantDataRead, privatePrompt: provenance.isPrivate })
      : { followUps: [], tenantFollowUps: [] };
    // Planned resources reach the answer as tenant rows or tool evidence; docs questions have none.
    const tenantContext = answered && planned.resources.length > 0;
    if (computed?.dataTable) unseenTables.add(computed.dataTable.resource);
    if (computed?.dataTable && !attachTable(computed.dataTable)) {
      tableNotices.add(cacheListLimitNotice(computed.dataTable.totalCount));
    }
    const assistantMessage: IntuneChatMessage = {
      ...(disclosure.calls.length || disclosure.truncated ? { redaction: disclosure } : {}),
      id: assistantId,
      conversationId: conversation.id,
      role: "assistant",
      content: redactionBlocked ? assistantContent : cacheTableAnswer(assistantContent, dataTables.length, tableNotices, usedCacheList, dataTables.length > 0 && dataTables.every((table) => table.liveCoverage)),
      status: assistantStatus,
      createdAt: new Date().toISOString(),
      providerId,
      ...(responseModel ? { model: responseModel } : {}),
      ...(engineNotice ? { engineNotice } : {}),
      ...(modelFit
        ? {
            modelFit: {
              ...modelFit,
              ...this.modelFitOffers.issue({
                conversationId: conversation.id,
                tenantId: noTenant ? undefined : tenant.id,
                content,
                workspaceKey: workspaceKeyOf(input.workspaceContext),
                // A failed one-request retry keeps the active model as the one it stands in for.
                anchor: turn.switchedFrom ? { providerId: turn.switchedFrom.providerId, model: turn.switchedFrom.model } : { providerId, model: selectedModel },
                failed: { providerId, model: fitModel },
                reason: modelFit.reason,
              }),
            },
          }
        : {}),
      // Named only when a model request of this turn went out: an answer made without the model says nothing about it.
      ...(turn.switchedFrom && modelFitDispatched ? { switchedFrom: turn.switchedFrom } : {}),
      ...(answerPlan ? { questionKind: answerPlan.sources.kind } : {}),
      ...(notConnectedFor(accessBlockedMessage, restriction, Boolean(namedAgent) || planned.hasWriteIntent)),
      steps: steps.steps,
      ...(documentationSources.length > 0 ? { documentationSources } : {}),
      ...(followUps.length > 0 ? { followUps } : {}),
      ...(tenantFollowUps.length > 0 ? { tenantFollowUps } : {}),
      ...(tenantContext ? { tenantContext: true } : {}),
      ...(answered && provenance.isPrivate ? { privatePrompt: true } : {}),
      sources: buildIntuneChatSources({
        cacheStatus: usedDeterministic
          ? packCacheStatus
          : store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]),
        plannedResources: planned.resources,
        executedResources: executedResourcesForAnswer({
          toolTrace,
          usedDeterministic,
          usedNoData: assistantStatus !== "completed" || Boolean(namedAgent) || planned.hasWriteIntent || Boolean(answerPlan?.roadmapUnavailable),
        }),
        toolTrace,
        refreshedResources: usedDeterministic
          ? refreshedResources
          : new Set([...refreshedResources, ...toolRefreshedResources(toolTrace)]),
      }),
      ...(toolTrace && toolTrace.length > 0 ? { toolTrace } : {}),
      ...(dataTables.length ? { dataTables } : {}),
      ...(assistantStatus === "completed" ? { cacheRows: cacheRowUse({ pack: packRowUse, dataTables, unseenTables, toolTrace, forgotten: new Set([...forgotten, ...earlierKept]) }) } : {}),
      agentSuggestions,
      ...(assistantError ? { error: assistantError } : {}),
    };
    store.insertMessage(assistantMessage);
    if (toolTrace && toolTrace.length > 0) {
      this.persistToolTrace({
        conversationId: conversation.id,
        messageId: assistantMessage.id,
        toolTrace,
      });
    }
    store.touchConversation(conversation.id, this.answeredChatTitle(conversation.id, newConversationTitle, modelTitle), assistantMessage.createdAt);
    // The next question can narrow this answer's computed result; any other answer clears it.
    if (followUp) store.setChatResultContext(conversation.id, answered ? nextResultContext(store, { tenantId: tenant.id, question: content, computedAt: assistantMessage.createdAt, computed: computedShown ? computed : undefined, listings: usedDeterministic ? [] : listings, pin, previous: followUp.result, kept: new Set([...earlierKept, ...packRowUse.withheld.filter((resource) => carried.has(resource))]) }) : undefined, assistantMessage.createdAt);

    if (!noTenant) {
      await this.maybeCreateSelfTrainingSuggestionFromChat({
        tenantId: tenant.id,
        question: content,
        agentSuggestions,
      });
    }

    const result: SendIntuneChatMessageResult = {
      conversation: store.getConversation(conversation.id) ?? conversation,
      userMessage,
      assistantMessage,
      cacheStatus: {
        ...(noTenant ? {} : { tenantId: tenant.id }),
        resources: store.getGraphCacheStatus(tenant.id, [...GRAPH_CACHE_RESOURCES]),
        schedule: store.getGraphCacheRefreshSchedule(tenant.id),
      },
    };

    sendProgress({
      message:
        assistantStatus === "failed"
          ? "Chat answer failed."
          : "Chat answer ready.",
      stage: assistantStatus === "failed" ? "failed" : "completed",
      contextStatus: "completed",
      modelStatus: assistantStatus === "failed" ? "failed" : "completed",
      cacheStatus: result.cacheStatus,
    });

    if (assistantStatus === "failed") {
      onEvent({
        type: "failed",
        result,
        error: assistantError ?? "The selected LLM provider failed.",
      });
    } else {
      onEvent({ type: "completed", result });
    }
    return result;
    });
  }

  /**
   * The previous question of a conversation and the structured result of
   * its answer, when that answer was the last one and counted devices.
   */
  private followUpContext(store: IntelligenceSqliteStore, conversationId: string, tenantId: string, history: readonly IntuneChatMessage[]): { previousQuestion?: string; result?: ChatResultContext } {
    const previousQuestion = [...history].reverse().find((message) => message.role === "user" && message.status === "completed")?.content;
    const result = readChatResultContext(store, conversationId, tenantId);
    return { ...(previousQuestion ? { previousQuestion } : {}), ...(result ? { result } : {}) };
  }

  /** Exact counts for a structured question, from the cache as it is now. */
  private computeStructured(store: IntelligenceSqliteStore, tenantId: string, query: StructuredQuery | undefined, generatedAt: string, rowTokenLimit?: number): ComputedResult | undefined {
    if (!query) return undefined;
    return computeStructuredResult({ store, tenantId, query, cacheStatus: store.getGraphCacheStatus(tenantId, [...GRAPH_CACHE_RESOURCES]), generatedAt, timestampLocale: this.host.timestampLocale, ...(rowTokenLimit !== undefined ? { rowTokenLimit } : {}) });
  }

  /**
   * The code-written answer to a Checks question (checks-answer.ts): its
   * text, with the findings as "Checks" tables the model never sees. The
   * rows are read and checked in a worker thread (B8b); a Stop ends it, and
   * the caller's stop check then ends the turn as stopped.
   */
  private async checksAnswer(input: { store: IntelligenceSqliteStore; tenant: TenantRecord; conversationId: string; requests: readonly ChecksRequest[]; steps: ChatStepRecorder; attach: (table: ChatDataTable) => boolean; trace: (entries: IntuneChatToolTraceEntry[]) => void; signal?: AbortSignal | undefined }): Promise<string> {
    const step = input.steps.start({ kind: "tool", title: "Running checks", origin: "device", originLabel: ON_DEVICE });
    let answer: Awaited<ReturnType<typeof answerWithChecks>>;
    try {
      answer = await answerWithChecks({
        store: input.store,
        tenantId: input.tenant.id,
        conversationId: input.conversationId,
        // The recorded grants, as the service registry reads them. Only a verified P1 or P2 tier is passed: a Free or
        // unknown one never blocks a check (owner decision 2026-12-06), as for live collection.
        access: { grantedScopes: input.tenant.grantedScopes, ...(input.tenant.entraTier === "p1" || input.tenant.entraTier === "p2" ? { entraTier: input.tenant.entraTier } : {}) },
        requests: input.requests,
        timestampLocale: this.host.timestampLocale,
        evaluate: workerChecks(input.store.path, input.signal),
        signal: input.signal,
      });
    } catch (error) {
      // Stopped: the step stays active, and the turn's stop handling settles it as stopped.
      if (!input.signal?.aborted) throw error;
      return "";
    }
    input.steps.finish(step, { detail: answer.detail });
    input.trace(answer.trace);
    // A table the answer's table limit leaves out is said, never dropped silently.
    const dropped = answer.tables.filter((table) => !input.attach(table)).map((table) => table.title ?? table.filters);
    return dropped.length
      ? `${answer.content}\n\nChat attaches at most 3 tables to one answer, so ${dropped.length === 1 ? "this one was" : "these were"} not attached: ${dropped.join("; ")}. Ask to run checks on one of sign-ins or devices at a time to see ${dropped.length === 1 ? "it" : "them"}.`
      : answer.content;
  }

  /**
   * Marks a conversation as answering until the claim is released. A send to a conversation that is still answering
   * is refused before anything is stored or sent: a second turn would start a second sign-in collection beside the
   * first. A new conversation is bound once it is created.
   */
  private claimChatTurn(conversationId: string | undefined): ChatTurnClaim {
    if (conversationId && this.runningChatTurns.has(conversationId)) throw new ChatTurnRunningError();
    const claimed = new Set<string>();
    const bind = (id: string) => {
      if (claimed.has(id)) return;
      if (this.runningChatTurns.has(id)) throw new ChatTurnRunningError();
      this.runningChatTurns.add(id);
      claimed.add(id);
    };
    if (conversationId) bind(conversationId);
    return { bind, release: () => { for (const id of claimed) this.runningChatTurns.delete(id); claimed.clear(); } };
  }

  /**
   * The row token budget of the active local model for a computed list
   * (result-size.ts rule c): a list over it is shown as a table only. Read
   * only for a question code computes; hosted providers have none yet.
   */
  private async computedRowTokenLimit(provider: { isLocal?: boolean } | undefined, providerId: ProviderId, model: string | undefined, structured: StructuredQuery | undefined, signal?: AbortSignal): Promise<number | undefined> {
    if (!structured || structured.kind !== "count" || provider?.isLocal !== true) return undefined;
    // The lookup sends no tenant data: it asks the provider for the model's context window.
    const llm = await this.host.buildLlm(providerId, model).catch(() => undefined);
    if (!llm) return undefined;
    const name = model ?? llm.defaultModel;
    const contextWindow = await resolveContextWindow(llm, name, signal);
    return resultRowTokenLimit({ providerIsLocal: true, ...(name ? { model: name } : {}), ...(contextWindow ? { contextWindow } : {}) });
  }

  /**
   * Execute a single read-only chat tool for a fixed tenant. Used by
   * the MCP gateway to expose the exact same read surface (allowlist,
   * caps, drift access) to external AI clients without going through
   * the conversational loop.
   */
  async executeReadTool(
    tenantId: string,
    name: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const allowed: readonly IntuneChatInvestigationToolName[] = [
      "list_cached_resources",
      "query_cache",
      "graph_get",
      "query_drift",
    ];
    const match = allowed.find((candidate) => candidate === name);
    if (!match) {
      throw new Error(`Tool is not available through the gateway: ${name}`);
    }
    const persisted = await this.host.read();
    const tenant = this.host.resolveTenant(persisted, tenantId);
    // Gateway reads run under the tenant's lease, like every other tenant read.
    return this.leased(tenant.id, undefined, async () => {
    const ctx = this.buildChatToolContext(tenant);
    const execution = await executeIntuneChatTool(ctx, match, params);
    if (execution.trace.error) {
      throw new Error(execution.trace.error);
    }
    return execution.result;
    });
  }

  /**
   * Documentation retrieval must never take an answer down: a missing
   * index, an embedding model that was not pulled, or a stopped Ollama
   * all degrade to an ungrounded answer rather than an error.
   */
  private async retrieveDocumentationSafely(
    query: string,
    onFailure?: (reason: string) => void,
  ): Promise<Array<{ file: string; title?: string; text: string; score: number }>> {
    if (!this.host.retrieveDocumentation) return [];
    try {
      return await this.host.retrieveDocumentation(query);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.info("[intune-chat] documentation retrieval unavailable:", reason);
      onFailure?.(reason);
      return [];
    }
  }

  /**
   * Classifies the question by keyword rules, chooses its sources and
   * starts the first step. When the model classifies, the step stays open
   * and the keyword kind is only its fallback; otherwise the keyword kind
   * is decided here. A docs question keeps the planner's resources only as
   * the tenant tie-in for follow-ups: `settleKind` empties its plan, so
   * nothing reads the tenant.
   */
  private async planAnswer(input: {
    content: string;
    planned: PlannedChatContext;
    tenant: TenantRecord;
    conversationId: string;
    toolsOffered: boolean;
    roadmapQuestion: boolean;
    modelClassifies: boolean;
    /** Why a docs label is not allowed, when it is not. */
    veto?: string;
    /** With nothing connected, a request to write a query or script is docs. */
    forceDocs?: boolean;
    steps: ChatStepRecorder;
  }): Promise<{ mcp: { mcp?: McpChatContext; splashtop?: SplashtopChatContext; sophos?: SophosChatContext }; mcpInstalled: boolean; docsSourceAvailable: boolean; roadmapUnavailable?: string; readonly sources: ChatSourcePlan; kind: QuestionKindTracker; settleKind: () => void; tieInResources: GraphCacheResourceKind[] }> {
    // The first step shows at once; its detail follows when the kind and sources are known.
    const planStep = input.steps.start({ kind: "plan", title: "Reading the question", origin: "device", originLabel: ON_DEVICE });
    const installed = await this.mcpToolsFor(input.tenant, input.conversationId);
    // A model that skips the tool loop is offered no MCP tools, so none is planned as a source.
    const mcp = input.toolsOffered ? installed : {};
    const servers = mcp.mcp?.servers ?? [];
    let roadmapUnavailable: string | undefined;
    if (input.roadmapQuestion && !input.planned.hasWriteIntent && !servers.some((server) => server.id === RELEASE_COMMUNICATIONS_SERVER_ID)) {
      const catalog = await this.host.listMcpServers?.();
      const release = catalog?.find((server) => server.id === RELEASE_COMMUNICATIONS_SERVER_ID);
      let recovery: string;
      if (catalog && !release) {
        recovery = "Microsoft Release Communications is unavailable in Marketplace. Check with your IT department.";
      } else if (!release?.installed) {
        recovery = "Microsoft Release Communications is not installed. Add it in Marketplace, then ask again.";
      } else if (!release.enabled) {
        recovery = "Microsoft Release Communications is turned off. Turn it on in Marketplace, then ask again.";
      } else if (!installed.mcp?.servers?.some((server) => server.id === RELEASE_COMMUNICATIONS_SERVER_ID)) {
        recovery = "Microsoft Release Communications has no tools available to Chat. Check its connection in Marketplace, then ask again.";
      } else if (this.host.requireIntelligenceStore().getChatInvestigationSettings().mode === "always-deterministic") {
        recovery = "Chat is in Deterministic mode and does not use Microsoft Release Communications. Set Chat investigation mode to Investigative in Settings, then ask again.";
      } else {
        recovery = "the selected model cannot use Microsoft Release Communications here. Choose a model with tool support, then ask again.";
      }
      roadmapUnavailable = `Roadmap items were not checked because ${recovery}`;
    }
    const keywordKind = input.forceDocs
      ? "docs"
      : input.planned.hasWriteIntent
      ? "tenant"
      : classifyChatQuestion(input.content, { plannedResources: input.planned.resources, namesSource: namedServers(input.content, servers).length > 0 });
    const context = { question: input.content, servers, docsIndexAvailable: Boolean(this.host.documentationIndexVersion?.()) };
    const kind = new QuestionKindTracker(input.steps, planStep, { ...context, ...(input.veto ? { veto: input.veto } : {}) }, planChatSources({ ...context, kind: keywordKind }));
    const tieInResources = [...input.planned.resources];
    const settleKind = () => {
      kind.settle();
      if (kind.sources.kind === "docs") input.planned.resources = [];
    };
    // The first step's time is local planning only; a model classification shows on the model step.
    if (!input.modelClassifies || roadmapUnavailable) settleKind();
    else kind.awaitModel();
    // An MCP server offered to the model or the local docs index can answer a docs question.
    const docsSourceAvailable = servers.length > 0 || context.docsIndexAvailable;
    return { mcp, mcpInstalled: Boolean(installed.mcp), docsSourceAvailable, ...(roadmapUnavailable ? { roadmapUnavailable } : {}), get sources() { return kind.sources; }, kind, settleKind, tieInResources };
  }

  /**
   * Searches the local docs index and records the step. Passages carry the
   * index version. `fallbackReason` says why the index stands in for
   * Microsoft Learn, such as "Microsoft Learn returned nothing".
   */
  private async searchDocsIndex(query: string, steps: ChatStepRecorder, fallbackReason?: string): Promise<DocsIndexPassage[]> {
    const version = this.host.documentationIndexVersion?.();
    const because = fallbackReason ? `, because ${fallbackReason}` : "";
    const title = `Searched the local docs index${because}`;
    const step = () => ({ kind: "docs-index" as const, title, origin: "device" as const, originLabel: ON_DEVICE });
    const id = version ? steps.start({ ...step(), title: `Searching the local docs index${because}` }) : undefined;
    let failure: string | undefined;
    const retrieved = await this.retrieveDocumentationSafely(query, (reason) => { failure = reason; });
    if (failure !== undefined) {
      steps.finish(id ?? steps.start(step()), {
        status: "failed",
        title: `Could not search the local docs index${because}`,
        detail: `${failure} Check the local documentation index in Settings, Privacy, then ask again.`,
      });
      return [];
    }
    const passages: DocsIndexPassage[] = retrieved.map((passage) => ({
      file: passage.file,
      ...(passage.title ? { title: passage.title } : {}),
      text: passage.text,
      ...(version ? { indexVersion: version } : {}),
    }));
    const detail = `${passages.length > 0 ? `${passages.length} ${passages.length === 1 ? "passage" : "passages"}` : "No passages matched"}${version ? ` · index from ${formatIndexVersion(version)}` : ""}`;
    if (id) steps.finish(id, { title, detail });
    else if (passages.length > 0) steps.finish(steps.start(step()), { detail });
    return passages;
  }

  /** Records the pre-answer Graph refresh as one step, with its live progress. */
  private refreshStep(steps: ChatStepRecorder, resources: readonly GraphCacheResourceKind[]) {
    const id = steps.start({
      kind: "graph-refresh",
      title: "Refreshing tenant data",
      detail: `${resources.length} ${resources.length === 1 ? "source" : "sources"}`,
      origin: "graph",
      originLabel: MICROSOFT_GRAPH,
    });
    return {
      progress: (label: string) => steps.update(id, { detail: label }),
      /** Shows the real reason on the step, then rethrows. */
      fail: (error: unknown): never => {
        steps.finish(id, { status: "failed", title: "Could not refresh tenant data", detail: error instanceof Error ? error.message : String(error) });
        throw error;
      },
      finish: (result: GraphCacheRefreshResult) => {
        const ok = result.resources.filter((resource) => resource.ok);
        // A resource of a service that is not connected is skipped, not failed.
        const skipped = result.resources.filter((resource) => resource.skipped);
        const failed = result.resources.filter((resource) => !resource.ok && !resource.skipped);
        const first = ok[0];
        const skippedDetail = skipped.length > 0 ? ` · ${skipped.length} skipped, service not connected` : "";
        steps.finish(id, ok.length === 0 && failed.length === 0
          ? { title: "Skipped tenant data", detail: `${skipped.map((resource) => resource.label).join(", ")} · service not connected` }
          : ok.length === 0
            ? { status: "failed", title: "Could not refresh tenant data", detail: failed[0]?.error ?? "Every refresh failed." }
            : {
                title: "Refreshed tenant data",
                detail: `${first!.label} · ${first!.rows.toLocaleString()} rows${ok.length > 1 ? ` and ${ok.length - 1} more ${ok.length === 2 ? "source" : "sources"}` : ""}${failed.length > 0 ? ` · ${failed.length} failed` : ""}${skippedDetail}`,
              });
      },
    };
  }

  /**
   * Follow-ups for an answer, the one place the stored message, the chip
   * and the composer ghost text get them from. A docs answer that read no
   * tenant data gets the tenant tie-in first. The model's own follow-ups
   * follow only when its prompt was public: the current question, public
   * documentation and MCP results, and the app's instructions. After a
   * private prompt (conversation memory, workspace context, the answer
   * pack or tenant data, see {@link PromptProvenance}) only the follow-up
   * code builds is offered: the model wrote its `next` after reading that
   * content, and a suggestion becomes the next question.
   */
  private answerFollowUps(input: {
    content: string;
    sources: ChatSourcePlan;
    tieInResources: readonly GraphCacheResourceKind[];
    tenantId: string;
    cacheStatus: readonly GraphCacheResourceStatus[];
    modelFollowUps?: readonly string[];
    readTenantData: boolean;
    /** The answering prompt held more than public-only inputs. */
    privatePrompt: boolean;
  }): { followUps: string[]; tenantFollowUps: string[] } {
    const store = this.host.requireIntelligenceStore();
    const devices = input.cacheStatus.find((status) => status.resource === "managedDevices");
    const deviceCounts = devices?.refreshedAt && input.tieInResources.includes("managedDevices")
      ? { deviceCountsByOs: this.graphAggregatesFor(store, input.tenantId, ["managedDevices"]).managedDevices?.breakdowns.operatingSystem ?? {} }
      : {};
    const tieIn = input.readTenantData
      ? tenantAnswerFollowUp({ question: input.content, resources: input.tieInResources, ...deviceCounts })
      : tenantTieInFollowUp({ question: input.content, kind: input.sources.kind, tieInResources: input.tieInResources, ...deviceCounts });
    const followUps = mergeFollowUps([tieIn], input.privatePrompt || input.readTenantData ? [] : input.modelFollowUps ?? []);
    // The chip of a docs answer says when its follow-up would read tenant data.
    return { followUps, tenantFollowUps: followUps.filter((text) => text === tieIn || hasTenantReference(text)) };
  }

  /**
   * The model's title for a chat this answer started, unless the chat was
   * renamed meanwhile. Without one the chat keeps the trimmed question.
   */
  private answeredChatTitle(conversationId: string, initialTitle: string | undefined, modelTitle: string | undefined): string | undefined {
    if (!initialTitle || !modelTitle) return undefined;
    return this.host.requireIntelligenceStore().getConversation(conversationId)?.title === initialTitle ? modelTitle : undefined;
  }

  /**
   * MCP tools for one answer, with the tenant values earlier turns
   * observed, and the organization's Splashtop tools when it has them.
   */
  private async mcpToolsFor(tenant: TenantRecord, conversationId: string): Promise<{ mcp?: McpChatContext; splashtop?: SplashtopChatContext; sophos?: SophosChatContext }> {
    const splashtop = await this.host.splashtopChatContext?.(tenant).catch((error: unknown) => {
      // A missing token or a removed connection leaves Chat without Splashtop, never without an answer.
      console.warn("[intune-chat] Splashtop is not offered for this answer:", error instanceof Error ? error.message : error);
      return undefined;
    });
    const sophos = await this.host.sophosChatContext?.(tenant).catch((error: unknown) => {
      console.warn("[intune-chat] Sophos Central is not offered for this answer:", error instanceof Error ? error.message : error);
      return undefined;
    });
    const vendorTools = {
      ...(splashtop && splashtop.tools.length > 0 ? { splashtop } : {}),
      ...(sophos ? { sophos } : {}),
    };
    const mcp = await this.host.mcpChatContext?.(tenant);
    if (!mcp || mcp.tools.length === 0) return vendorTools;
    mcp.tenantValues.addAll(this.host.requireIntelligenceStore().listChatTenantValues(conversationId));
    return { mcp, ...vendorTools };
  }

  /**
   * Stores what the turn's tenant tools observed, also when the loop
   * fails, so later turns and MCP servers installed later still see it.
   */
  private async rememberingTenantValues<T>(conversationId: string, observations: TenantValueIndex, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } finally {
      if (observations.size > 0) this.host.requireIntelligenceStore().addChatTenantValues(conversationId, observations.values());
    }
  }

  /**
   * Live sign-in collection for one answer (SPEC "30-day sign-ins"): a read
   * past the cached window collects the asked interval into the answer's
   * temporary rows, with a progress step, the shared reporting-API pacer and
   * Stop. One collection per answer; a later read within it reuses it.
   */
  private liveSignInCollector(input: { tenant: TenantRecord; conversationId: string; messageId: string; question: string; steps: ChatStepRecorder; signal?: AbortSignal; stop?: LiveCollectionStop }): LiveSignInCollector | undefined {
    const { tenant } = input;
    if (!tenant.id) return undefined;
    const window = questionWindow(input.question, "signIns");
    let current: Promise<LiveSignInCollection> | undefined;
    const run = async (asked: LiveSignInAsk): Promise<LiveSignInCollection> => {
      const store = this.host.requireIntelligenceStore();
      const scope = { tenantId: tenant.id, conversationId: input.conversationId, messageId: input.messageId };
      const step = input.steps.start({ kind: "tool", title: "Collecting sign-ins", detail: liveCollectionProgressText({ rows: 0 }), origin: "graph", originLabel: MICROSOFT_GRAPH });
      let detail = liveCollectionProgressText({ rows: 0 });
      const scopes = [...definitionForResource("signIns").scopes].sort();
      const log = (level: RunLogLevel, message: string, metadata?: Record<string, unknown>) => console.info("[intune-chat][live-sign-ins]", level, message, metadata ?? "");
      const collectedAt = new Date().toISOString();
      try {
        // Built on the first request, so a sign-in that has to be renewed fails inside the collection, in designed copy.
        let built: Promise<RunGraphApi> | undefined;
        const connect = () => (built ??= (async () => this.host.graphFactory ? this.host.graphFactory({ tenantId: tenant.id, scopes, log }) : (await this.host.buildGraph(tenant.id, scopes)).createGraph(log))());
        const graph: RunGraphApi = {
          listManagedDevices: async () => (await connect()).listManagedDevices(),
          retireManagedDevice: async () => { throw new Error("A live sign-in collection makes no writes."); },
          request: async (request) => (await connect()).request(request),
        };
        const pacing = this.reportPacer(tenant.id).pacing(({ retryAfterMs }) => input.steps.update(step, { detail: `${detail}. ${liveCollectionThrottleText(retryAfterMs)}` }));
        const work = () => collectSignIns({
          graph, pacing, asked,
          knownRetentionDays: knownSignInRetentionDays(tenant.entraTier),
          // Only a verified P1 or P2 tier: a Free or unknown one is never read as the cause of a refusal.
          ...(tenant.entraTier === "p1" || tenant.entraTier === "p2" ? { entraTier: tenant.entraTier } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
          ...(input.stop ? { stop: input.stop.stopSignal } : {}),
          write: (rows, record) => { store.appendChatAnswerRows({ ...scope, resource: "signIns", rows, record, collectedAt }); },
          discard: () => store.resetChatAnswerRows(scope),
          onProgress: (progress) => { detail = liveCollectionProgressText(progress); input.steps.update(step, { detail }); },
          onWait: (wait) => input.steps.update(step, { detail: `${detail}. ${liveCollectionWaitText(wait)}` }),
        });
        const { errorDetail, ...result } = input.stop ? await input.stop.during(work) : await work();
        const collection: LiveSignInCollection = { ...scope, collectedAt, ...result, ...(asked.openEnded ? { openEnded: true } : {}) };
        const failed = result.record.stopReason === "licence" || result.record.stopReason === "error";
        input.steps.finish(step, { status: failed ? "failed" : "completed", detail: liveCoverageText(collection, { exact: result.record.stopReason === null }) });
        // Graph's or the system's own error text goes to the debug log only, never to the answer or the model.
        writeChatDebugEntry({ kind: "live-collection", asked, rows: result.rowCount, stopReason: result.record.stopReason, covered: result.record.coveredInterval, ...(errorDetail ? { error: errorDetail } : {}) });
        return collection;
      } catch (error) {
        input.steps.finish(step, { status: "failed" });
        throw error;
      }
    };
    return {
      ...(window?.kind === "recent" ? { questionDays: window.days } : {}),
      // One collection per answer, with one row budget and one deadline: a later read, wider or not, is answered from
      // it (the read's own interval within what was collected), so no rows behind a shown table are replaced.
      collect: (asked) => (current ??= run(asked)),
    };
  }

  private buildChatToolContext(tenant: TenantRecord, signal?: AbortSignal): IntuneChatToolContext {
    const tenantId = tenant.id;
    const store = this.host.requireIntelligenceStore();
    const log = (
      level: RunLogLevel,
      message: string,
      metadata?: Record<string, unknown>,
    ) => {
      console.info("[intune-chat][tool-graph]", level, message, metadata ?? "");
    };
    return {
      tenantId,
      store,
      signal,
      timestampLocale: this.host.timestampLocale,
      // Titles and follow-ups are checked for tenant names and cached values also without an MCP server.
      privateTerms: mcpPrivateTermsForTenant(tenant),
      cachedTenantValues: () => store.tenantIdentityValues(tenantId),
      // A partly granted part is not usable, matching Settings.
      grantedScopes: availableScopeSet(tenant),
      graphForScopes: async (scopes) => {
        if (!tenantId) throw new Error(NO_TENANT_GRAPH_REFUSAL);
        const uniqueScopes = [...new Set(scopes)].sort();
        return this.host.graphFactory
          ? this.host.graphFactory({ tenantId, scopes: uniqueScopes, log })
          : (await this.host.buildGraph(tenantId, uniqueScopes)).createGraph(log);
      },
      refreshResource: async (resource) => {
        if (!tenantId) throw new Error(NO_TENANT_GRAPH_REFUSAL);
        const result = await this.refreshGraphCacheInternal({
          tenantId,
          resources: [resource],
        }, undefined, signal);
        const resourceResult = result.resources[0];
        if (resourceResult) return resourceResult;
        const definition = definitionForResource(resource);
        return {
          resource,
          label: definition.label,
          rows: 0,
          refreshedAt: result.finishedAt,
          ok: false,
          error: "Refresh did not return a resource result.",
        };
      },
      getDriftTimeline: (input) =>
        tenantId ? this.host.getDriftTimeline(input) : Promise.reject(new Error(NO_TENANT_GRAPH_REFUSAL)),
    };
  }

  private persistToolTrace(input: {
    conversationId: string;
    messageId: string;
    toolTrace: NonNullable<IntuneChatMessage["toolTrace"]>;
  }): void {
    const store = this.host.requireIntelligenceStore();
    for (const trace of input.toolTrace) {
      store.insertToolCall({
        id: trace.id,
        conversationId: input.conversationId,
        messageId: input.messageId,
        type: trace.tool,
        status: trace.error ? "failed" : "completed",
        createdAt: trace.createdAt,
        completedAt: trace.completedAt,
        input: trace.params,
        output: trace,
        ...(trace.error ? { error: trace.error } : {}),
      });
    }
  }

  /**
   * A hosted send needs a fresh acknowledgement bound to the provider and
   * to the send's scope: the active tenant, or no tenant (`tenant`
   * undefined). A no-tenant acknowledgement covers the question, the
   * conversation and reference results only, so it is refused for any
   * send that includes tenant context; the first send with a tenant asks
   * again with the tenant-bound confirmation.
   */
  /**
   * Whether a send with no tenant reaches the model, the same way the send
   * decides it: blocked questions (a write request, a named agent, or a
   * tenant question decided by the keyword rules without the tool loop)
   * get their answer on the device.
   */
  /**
   * The one routing decision for a send with no tenant, used by the send
   * itself and by the renderer's preview: whether the question reaches the
   * model. It follows the send step by step: planned resources are cleared
   * (nothing is connected), a request to write code is docs, the keyword
   * kind is vetoed to mixed by a tenant reference, and without the tool loop
   * only a docs kind is answered by the model.
   */
  private async noTenantRoute(content: string, persisted: ChatPersistedState, provider: ProviderSummary, model: string | undefined): Promise<{ reachesModel: boolean }> {
    const planned = planChatContext(content);
    if (planned.hasWriteIntent) return { reachesModel: false };
    if (persisted.installedAgents.some((agent) => [agent.name, agent.slug].some((name) => name.toLowerCase() === content.toLowerCase()))) return { reachesModel: false };
    const docsWithoutTenant = isExplicitDocsRequest(content);
    const toolsOffered = resolveAgenticCapability({ mode: this.host.requireIntelligenceStore().getChatInvestigationSettings().mode, provider, providerId: provider.id, ...(model ? { model } : {}) }).enabled;
    const directResources = voiceDeviceEvidenceIntent(content) || Boolean(voiceResourcesForQuestion(content));
    if (toolsOffered && !directResources && !docsWithoutTenant) return { reachesModel: true };
    if (docsWithoutTenant) return { reachesModel: true };
    const servers = toolsOffered ? (await this.mcpToolsFor(NO_TENANT_SCOPE, "")).mcp?.servers ?? [] : [];
    const keyword = classifyChatQuestion(content, { plannedResources: [], namesSource: namedServers(content, servers).length > 0 });
    const kind = keyword === "docs" && hasTenantReference(content) ? "mixed" : keyword;
    return { reachesModel: kind === "docs" };
  }

  /** For the renderer: whether a send with no tenant would reach the model and so needs a hosted confirmation. */
  async previewIntuneChatSend(input: { content: string }): Promise<{ reachesModel: boolean }> {
    const persisted = await this.host.read();
    if (persisted.activeTenantId) return { reachesModel: true };
    const providers = await this.host.listProviders();
    const provider = this.resolveActiveProvider(providers, persisted.activeProviderId);
    const model = resolveProviderDefaultModel(provider, persisted.activeModelByProviderId).model;
    return this.noTenantRoute(input.content.trim(), persisted, providerForModel(provider, model), model);
  }

  private requireHostedChatConsent(
    input: SendIntuneChatMessageInput,
    tenant: TenantRecord | undefined,
    provider: ProviderSummary | undefined,
    providerId: ProviderId,
    workspaceContext?: WorkspacePromptContextSummary,
    model?: string,
    scheduled?: IntuneChatStreamOptions["scheduledConsent"],
  ): void {
    if (provider?.isLocal !== false) {
      return;
    }

    const consent = input.hostedProviderConsent;
    if (!consent) {
      throw new Error(
        tenant
          ? "Hosted provider confirmation is required before Chat can send tenant context to the selected provider."
          : "Hosted provider confirmation is required before Chat can send your question to the selected provider.",
      );
    }

    if (consent.providerId !== providerId) {
      throw new Error(
        "Hosted provider confirmation does not match the selected provider. Confirm the chat send again.",
      );
    }
    if (!scheduled && consent.ollamaDestination !== hostedOllamaDestination(provider, model)) {
      throw new Error("The Ollama destination changed or was not confirmed. Review where the question will be sent and confirm again.");
    }
    if (tenant && consent.noTenant === true) {
      throw new Error(
        "Hosted provider confirmation covered a send with no organization. This send includes tenant context, so confirm it again.",
      );
    }
    if (!tenant && consent.noTenant !== true) {
      throw new Error(
        "Hosted provider confirmation names a tenant, and no tenant is connected. Confirm the chat send again.",
      );
    }
    if (tenant && consent.tenantId !== tenant.id) {
      throw new Error(
        "Hosted provider confirmation does not match the active tenant and provider. Confirm the chat send again.",
      );
    }
    // A no-tenant decision is per model; a tenant decision names one when the window sent it.
    if ((consent.noTenant === true || consent.model !== undefined) && consent.model !== model) {
      throw new Error(
        "Hosted provider confirmation names a different model than the one selected. Confirm the chat send again.",
      );
    }

    const acknowledgedAt = Date.parse(consent.acknowledgedAt);
    const now = Date.now();
    if (scheduled) {
      if (!Number.isFinite(acknowledgedAt) || !scheduled({ ...(tenant ? { tenantId: tenant.id } : {}), providerId, ...(model ? { model } : {}), acknowledgedAt: consent.acknowledgedAt }))
        throw new Error("This follow-up's consent does not match its organization, provider or model now. Nothing was asked. Ask Nova again to set it.");
    } else if (
      !Number.isFinite(acknowledgedAt) ||
      now - acknowledgedAt > 5 * 60 * 1000 ||
      acknowledgedAt - now > 60 * 1000
    ) {
      throw new Error(
        "Hosted provider confirmation expired. Confirm the chat send again.",
      );
    }

    if (!workspaceContext) {
      return;
    }

    const acknowledgedWorkspace = consent.workspaceContext;
    if (
      !acknowledgedWorkspace ||
      acknowledgedWorkspace.workspaceId !== workspaceContext.workspaceId ||
      acknowledgedWorkspace.tenantId !== workspaceContext.tenantId ||
      acknowledgedWorkspace.evidenceCount !== workspaceContext.evidenceCount ||
      acknowledgedWorkspace.noteCount !== workspaceContext.noteCount ||
      acknowledgedWorkspace.includesInstructions !== workspaceContext.includesInstructions
    ) {
      throw new Error(
        "Hosted provider confirmation does not include the attached workspace context. Confirm the chat send again.",
      );
    }
  }

  async getSelfTrainingSettings(): Promise<SelfTrainingSettings> {
    return this.host.requireIntelligenceStore().getSelfTrainingSettings();
  }

  async getChatInvestigationSettings(): Promise<ChatInvestigationSettings> {
    return this.host.requireIntelligenceStore().getChatInvestigationSettings();
  }

  async setChatInvestigationMode(
    mode: ChatInvestigationMode,
  ): Promise<ChatInvestigationSettings> {
    return this.host.requireIntelligenceStore().setChatInvestigationMode(
      mode,
      new Date().toISOString(),
    );
  }

  async setSelfTrainingEnabled(enabled: boolean): Promise<SelfTrainingSettings> {
    const now = new Date().toISOString();
    return this.host.requireIntelligenceStore().setSelfTrainingEnabled(enabled, now);
  }

  async listSelfTrainingSuggestions(
    status?: SelfTrainingSuggestionStatus,
  ): Promise<SelfTrainingSuggestion[]> {
    return this.host.requireIntelligenceStore().listSelfTrainingSuggestions(status);
  }

  async approveSelfTrainingSuggestion(id: string): Promise<SelfTrainingSuggestion> {
    const suggestion = this.host.requireIntelligenceStore().decideSelfTrainingSuggestion(
      id,
      "accepted",
      new Date().toISOString(),
    );
    await this.writeSelfTrainingFile(suggestion.tenantId, suggestion.agentSlug);
    return suggestion;
  }

  async rejectSelfTrainingSuggestion(id: string): Promise<SelfTrainingSuggestion> {
    return this.host.requireIntelligenceStore().decideSelfTrainingSuggestion(
      id,
      "rejected",
      new Date().toISOString(),
    );
  }

  async resetSelfTrainingSuggestions(
    input: ResetSelfTrainingInput,
  ): Promise<SelfTrainingSuggestion[]> {
    const persisted = await this.host.read();
    const tenantId = this.host.resolveTenant(persisted, input.tenantId).id;
    const reset = this.host.requireIntelligenceStore().resetAcceptedSelfTrainingSuggestions({
      tenantId,
      agentSlug: input.agentSlug,
      now: new Date().toISOString(),
    });
    await this.writeSelfTrainingFile(tenantId, input.agentSlug);
    return reset;
  }

  async refreshDueGraphCaches(): Promise<void> {
    if (!this.host.intelligenceStore) return;
    const persisted = await this.host.read();
    const nowMs = Date.now();

    for (const tenant of persisted.tenants) {
      // A closing tenant is not refreshed and its refresh schedule is not marked.
      if (this.host.tenantWritable && !this.host.tenantWritable(tenant.id)) continue;
      if (!this.host.intelligenceStore.isGraphCacheRefreshDue(tenant.id, nowMs)) continue;
      const startedAt = new Date(nowMs).toISOString();
      try {
        const result = await this.refreshGraphCache({ tenantId: tenant.id });
        const failures = result.resources.filter((resource) => !resource.ok && !resource.skipped);
        this.host.intelligenceStore.markGraphCacheRefreshScheduleRun({
          tenantId: tenant.id,
          startedAt,
          success: failures.length === 0,
          ...(failures.length > 0
            ? {
                error: failures
                  .map((failure) => `${failure.label}: ${failure.error ?? "failed"}`)
                  .join("; "),
              }
            : {}),
        });
      } catch (error) {
        // A tenant that started closing during its refresh is skipped: its
        // schedule is not marked, and the other tenants still refresh.
        if (this.host.tenantWritable && !this.host.tenantWritable(tenant.id)) continue;
        this.host.intelligenceStore.markGraphCacheRefreshScheduleRun({
          tenantId: tenant.id,
          startedAt,
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
        console.error(
          `[intune-chat] scheduled Graph cache refresh failed for tenant ${tenant.id}:`,
          error,
        );
      }
    }
  }
}


/** Use the same computed rows for the count, the list and the timeline. */
function answerFromComputedCache(computed: ComputedResult, steps: ChatStepRecorder, trace: IntuneChatToolTraceEntry[]): string {
  const entry = computedTraceEntry(computed);
  trace.push(entry);
  const step = steps.start({ kind: "tool", title: "Counting cached data", origin: "device", originLabel: ON_DEVICE });
  steps.finish(step, toolStepFinish(entry));
  return computedAnswerText(computed);
}

/** Explains what happened when the investigation has no completed answer. */
function incompleteChatAnswer(input: {
  steps: ChatStepRecorder;
  toolTrace?: readonly IntuneChatToolTraceEntry[];
  roadmapQuestion: boolean;
  questionKind: IntuneChatMessage["questionKind"];
  failure?: AgenticFailureReason;
  skippedNotice?: string;
  local: boolean;
}): string {
  const reason = input.failure
    ? input.local ? LOCAL_FALLBACK_NOTICES[input.failure].replace(" Answered from cached data instead.", "") : "The model could not finish the investigation."
    : input.skippedNotice?.replace("Answered from cached data without the tool loop: ", "").replace("Chat skips the tool loop", "Chat skipped the tool loop");
  const roadmapFailure = input.roadmapQuestion ? failedRoadmapCheck(input.toolTrace ?? []) : undefined;
  const roadmap = input.roadmapQuestion
    ? roadmapFailure ?? ((input.toolTrace ?? []).some((entry) => entry.mcpSource?.serverId === RELEASE_COMMUNICATIONS_SERVER_ID && !entry.error)
      ? "Microsoft Release Communications responded. The model did not finish reviewing the results."
      : ROADMAP_NOT_CONSULTED)
    : undefined;
  const tenantRead = input.toolTrace?.some((entry) => isTenantTool(entry.tool) && entry.tool !== "list_cached_resources" && entry.tool !== "find_graph_endpoint" && !entry.error);
  const tenantRefreshed = input.steps.steps.some((step) => step.kind === "graph-refresh" && step.status === "completed");
  const tenant = tenantRead || tenantRefreshed
    ? "Tenant data was checked during the investigation."
    : input.questionKind === "tenant" || input.questionKind === "mixed" ? "Tenant data was not checked." : undefined;
  const recovery = roadmapFailure && !input.local ? "Try again later." : "Try again, or choose another model.";
  const step = input.steps.start({ kind: "answer", title: "Could not complete the answer", detail: "No verified cached answer for this question.", origin: "device", originLabel: ON_DEVICE });
  input.steps.finish(step, { status: "failed" });
  return [reason, roadmap, tenant, recovery].filter(Boolean).join(" ");
}

/**
 * Observed agentic capability, per provider+model.
 *
 * Model names are a poor proxy for whether a model can hold the
 * investigative JSON protocol: a name-based rule both misses capable
 * models and keeps re-attempting models that provably cannot emit the
 * tool schema, burning a round trip on every question before falling
 * back. Record what actually happened instead and stop retrying a model
 * that has failed repeatedly. A context overflow is specific to the
 * current request, so it does not count against the model's tool use.
 *
 * Deliberately in-memory: if the user pulls a better build of the same
 * tag, or the failures were caused by a transient provider problem, a
 * restart re-evaluates rather than permanently branding the model.
 */
const AGENTIC_FAILURE_LIMIT = 2;
const AGENTIC_FAILURE_REASONS_KEPT = 10;
const agenticFailuresByModel = new Map<string, number>();
/** What went wrong on each failed tool-loop answer per model since its last success, for an honest notice. */
const agenticFailureReasonsByModel = new Map<string, AgenticFailureReason[]>();

/** Plain words for what a model did on its failed turns. */
const FAILURE_WORDS: Record<AgenticFailureReason, string> = {
  malformed: "it did not return a valid tool request",
  "thinking-only": "it returned only its reasoning and no answer",
  "context-too-small": "the question and its data did not fit its context window",
  "iteration-cap": "it did not finish its plan",
  "no-evidence": "it answered without checking tenant data",
  "empty-answer": "it returned an empty answer",
  unfinished: "it described a lookup without finishing it",
  "provider-unavailable": "it was not available",
};

function agenticModelKey(providerId: string, model: string | undefined): string {
  return `${providerId}::${model ?? "default"}`;
}

export function recordAgenticOutcome(
  providerId: string,
  model: string | undefined,
  ok: boolean,
  failure?: AgenticFailureReason,
): void {
  const key = agenticModelKey(providerId, model);
  if (ok) {
    agenticFailuresByModel.delete(key);
    agenticFailureReasonsByModel.delete(key);
    return;
  }
  agenticFailuresByModel.set(key, (agenticFailuresByModel.get(key) ?? 0) + 1);
  // Always investigative mode keeps running a failing model, so only the latest reasons are kept.
  if (failure) agenticFailureReasonsByModel.set(key, [...(agenticFailureReasonsByModel.get(key) ?? []), failure].slice(-AGENTIC_FAILURE_REASONS_KEPT));
}

/** "the question and its data did not fit its context window twice; it did not finish its plan once", first seen first. */
function failureReasonsText(reasons: readonly AgenticFailureReason[]): string {
  const counts = new Map<AgenticFailureReason, number>();
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts].map(([reason, count]) => `${FAILURE_WORDS[reason]} ${count === 1 ? "once" : count === 2 ? "twice" : `${count} times`}`).join("; ");
}

function agenticModelHasFailedRepeatedly(
  providerId: string,
  model: string | undefined,
): boolean {
  return (
    (agenticFailuresByModel.get(agenticModelKey(providerId, model)) ?? 0) >=
    AGENTIC_FAILURE_LIMIT
  );
}

type AgenticCapabilityDecision = {
  enabled: boolean;
  reason: "setting" | "capable" | "capability-fallback";
  /** The model is too small for tool use, as opposed to having failed the format. */
  tooSmall?: true;
  notice?: string;
};

/** The workspace selection of a send, for binding a model fit offer to it. The IPC validator fixes its key order. */
function workspaceKeyOf(context: SendIntuneChatMessageInput["workspaceContext"]): string | undefined {
  return context ? JSON.stringify(context) : undefined;
}

/** The plain line Chat and the Marketplace show when the model is too small for tool use. */
export function smallModelNotice(model: string): string {
  return `${model} is too small for tool use. Chat answers from cached tenant data only and Marketplace tools are off. Use a model of 8B or larger.`;
}

/**
 * Why the question may not be docs only: its wording refers to the
 * tenant, or an answer in the conversation memory used tenant data, so a
 * docs answer could repeat tenant facts without fresh evidence. First
 * person wording in a how-to is not such a reference.
 */
function docsVeto(content: string, history: readonly IntuneChatMessage[]): string | undefined {
  if (hasStrongTenantReference(content)) return "the question mentions your tenant";
  const recent = history.filter((message) => message.role === "assistant" && message.status === "completed").slice(-CHAT_MEMORY_MAX_TURNS);
  if (recent.some((message) => usedTenantEvidence(message))) return "earlier answers in this chat used your tenant data";
  return undefined;
}

/** Runs a refresh at most once; later calls wait for the same run. */
function once(run: () => Promise<void>): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => (pending ??= run());
}

/**
 * A snapshot whose refresh never asked for the resource's optional
 * properties (written before they were added) is refreshed once. One that
 * asked and was refused is not: the refusal is recorded with it.
 */
function missesOptionalSelect(store: IntelligenceSqliteStore, tenantId: string, resource: GraphCacheResourceKind): boolean {
  const optional = pathForResource(resource).optionalSelect;
  if (!optional) return false;
  const requested = store.graphCacheOptionalSelect(tenantId, resource)?.requested ?? [];
  return optional.fields.some((field) => !requested.includes(field));
}

/**
 * Graph refused the request with 403 (typed by the Graph adapter): a
 * missing licence or permission for an optional property. Only then is the
 * refresh repeated without the optional properties; a 401, a timeout or a
 * server error is never retried that way.
 */
function isGraphAccessRefusal(error: unknown): boolean {
  return error instanceof Error && error.name === "GraphAccessDeniedError";
}

/** One answer's refreshes, in order: the planned set and any single resources a tool read refreshed. */
function mergeRefreshResults(previous: GraphCacheRefreshResult | undefined, next: GraphCacheRefreshResult): GraphCacheRefreshResult {
  return previous ? { ...next, startedAt: previous.startedAt, resources: [...previous.resources, ...next.resources] } : next;
}

/**
 * Tenant data for the tool loop: the planned set once, or one resource
 * once when a cache read names it. A resource the planned refresh already
 * covers waits for that refresh instead of starting its own.
 */
function tenantDataLoader(
  loadTenantData: () => Promise<void>,
  refreshOne: (resource: GraphCacheResourceKind) => Promise<void>,
  plannedResources: readonly GraphCacheResourceKind[],
): (resource?: GraphCacheResourceKind) => Promise<void> {
  let planned: Promise<void> | undefined;
  const single = new Map<GraphCacheResourceKind, Promise<void>>();
  return (resource) => {
    // The planned refresh covers only the planned resources; any other one a tool reads is refreshed on its own.
    if (!resource || (planned && plannedResources.includes(resource))) return (planned ??= loadTenantData());
    let pending = single.get(resource);
    if (!pending) single.set(resource, (pending = refreshOne(resource)));
    return pending;
  };
}

function refreshedResourceSet(result: GraphCacheRefreshResult | undefined): Set<GraphCacheResourceKind> {
  return new Set(result?.resources.filter((resource) => resource.ok).map((resource) => resource.resource) ?? []);
}

/**
 * The model classifies the question in its first reply, the keyword
 * check vetoes a docs label that refers to the tenant, and the tenant is
 * refreshed only once the kind needs it.
 */
/**
 * Whether the local docs index waits instead of going into the prompt up
 * front. It waits when a server is chosen for the question, and always
 * while the model has yet to classify the question: the loop then loads
 * it for a docs or mixed kind with no server in play, never for a tenant
 * kind, and when no chosen server answers (offline, blocked or nothing
 * returned).
 */
/** How often live answer text is sent while it streams: about every other frame. */
const LIVE_TEXT_INTERVAL_MS = 32;

function indexWaits(sources: ChatSourcePlan, modelClassifies: boolean): boolean {
  return sources.serversFirst || modelClassifies;
}

function modelClassification(
  veto: string | undefined,
  kind: QuestionKindTracker,
  loadTenantData: NonNullable<RunAgenticChatInput["ensureTenantData"]>,
): Pick<RunAgenticChatInput, "classify" | "onUpgrade" | "ensureTenantData"> {
  return {
    classify: { tenantReference: Boolean(veto), onKind: (decided, reason, declared) => kind.resolve(decided, reason, declared) },
    onUpgrade: () => { kind.upgrade(); },
    ensureTenantData: loadTenantData,
  };
}

/**
 * With nothing connected and the kind already decided, a tenant tool call
 * still upgrades the kind and meets the access block before it runs.
 */
function noTenantUpgrade(
  kind: QuestionKindTracker,
  loadTenantData: NonNullable<RunAgenticChatInput["ensureTenantData"]>,
): Pick<RunAgenticChatInput, "onUpgrade" | "ensureTenantData"> {
  return { onUpgrade: () => { kind.upgrade(); }, ensureTenantData: loadTenantData };
}

/** The rows a list read showed, from its trace: a query_cache page, a count_cached list or a live graph_get read. */
function listedTraceRows(entry: IntuneChatToolTraceEntry): number {
  if (entry.error) return 0;
  if (entry.tool === "graph_get") return entry.graphSource?.rows ?? 0;
  const rows = (pattern: RegExp) => Number(pattern.exec(entry.resultSummary)?.[1]?.replace(/,/g, "") ?? 0);
  if (entry.tool === "query_cache") return rows(/^([\d,]+) of [\d,]+ cached rows returned/);
  if (entry.tool === "count_cached" && (entry.params as { list?: unknown } | undefined)?.list === true) return rows(/· ([\d,]+) listed/);
  return 0;
}

/**
 * What an answer did with cached rows, stored with it: whether rows were
 * shown (to the model, in the answer pack or a tool result, or in a table)
 * and which resources' rows were kept from the model. A list whose rows were
 * withheld with no table, or that matched nothing, showed no rows.
 */
function cacheRowUse(input: {
  pack: { sent: readonly GraphCacheResourceKind[]; withheld: readonly GraphCacheResourceKind[] };
  dataTables: readonly NonNullable<IntuneChatMessage["dataTables"]>[number][];
  /** The tables whose rows the model did not see. */
  unseenTables: ReadonlySet<GraphCacheResourceKind>;
  toolTrace: IntuneChatMessage["toolTrace"];
  forgotten: ReadonlySet<GraphCacheResourceKind>;
}): NonNullable<IntuneChatMessage["cacheRows"]> {
  const resourceOf = (entry: IntuneChatToolTraceEntry) => (entry.params as { resource?: unknown } | undefined)?.resource;
  const shown = input.pack.sent.length > 0 || input.dataTables.length > 0
    || (input.toolTrace ?? []).some((entry) => listedTraceRows(entry) > 0 && !input.forgotten.has(resourceOf(entry) as GraphCacheResourceKind));
  const withheld = [...new Set([...input.pack.withheld, ...input.forgotten, ...input.unseenTables])];
  const resources = [...new Set([
    ...input.pack.sent, ...withheld, ...input.dataTables.map((table) => table.resource),
    ...(input.toolTrace ?? []).filter((entry) => listedTraceRows(entry) > 0).flatMap((entry) => traceResource(entry) ?? []),
  ])];
  return { shown, ...(withheld.length ? { withheld } : {}), ...(resources.length ? { resources } : {}) };
}

/** The last completed answer, which a follow-up refers to. */
function lastAnswer(history: readonly IntuneChatMessage[]): IntuneChatMessage | undefined {
  return [...history].reverse().find((message) => message.role === "assistant" && message.status === "completed");
}

/**
 * The cached resources whose rows the last completed answer showed: its
 * stored list, the resources it recorded, its tables and listed reads. An
 * answer stored before resources were recorded may name none.
 */
function earlierAnswerResources(history: readonly IntuneChatMessage[], previous: ChatResultContext | undefined): Set<GraphCacheResourceKind> {
  const answer = lastAnswer(history);
  return new Set([
    ...(previous ? [previous.resource] : []),
    ...(answer?.cacheRows?.resources ?? []),
    ...(answer?.dataTables ?? []).map((table) => table.resource),
    ...(answer?.toolTrace ?? []).filter((entry) => listedTraceRows(entry) > 0).flatMap((entry) => traceResource(entry) ?? []),
  ]);
}

/**
 * The cached resource whose rows a tool call read: a cache read names it (a
 * live sign-in collection is one), a graph_get reads its path. Any other tool
 * (list_cached_resources, refresh_resource) reads no rows, whatever it names.
 */
function traceResource(entry: IntuneChatToolTraceEntry): GraphCacheResourceKind | undefined {
  const params = (entry.params ?? {}) as { resource?: unknown; path?: unknown };
  if (entry.tool === "query_cache" || entry.tool === "count_cached") {
    return typeof params.resource === "string" ? GRAPH_CACHE_RESOURCES.find((definition) => definition.resource === params.resource)?.resource : undefined;
  }
  if (entry.tool !== "graph_get" || typeof params.path !== "string") return undefined;
  const path = params.path.split("?")[0]!.replace(/^\/(?:v1\.0|beta)(?=\/)/, "").replace(/\/$/, "").toLowerCase();
  return GRAPH_CACHE_RESOURCES.find((definition) => pathForResource(definition.resource).path.toLowerCase() === path)?.resource;
}

/**
 * Whether this answer's tools re-read the earlier rows: a tenant read that
 * succeeded, of a resource the earlier answer showed. A call the host
 * rejected or that failed read nothing.
 */
function reReadRows(trace: IntuneChatMessage["toolTrace"], resources: ReadonlySet<GraphCacheResourceKind>): boolean {
  return (trace ?? []).some((entry) => {
    if (!isTenantTool(entry.tool) || entry.error) return false;
    const resource = traceResource(entry);
    return resource !== undefined && resources.has(resource);
  });
}

/** The resources code read for an answer: the one a shown computed result counts over, and those whose rows the answer pack read. */
function codeReadResources(input: { computed: ComputedResult | undefined; pack: { sent: readonly GraphCacheResourceKind[]; withheld: readonly GraphCacheResourceKind[]; read: readonly GraphCacheResourceKind[] } | undefined }): Set<GraphCacheResourceKind> {
  return new Set([...(input.computed ? [input.computed.resource] : []), ...(input.pack?.sent ?? []), ...(input.pack?.withheld ?? []), ...(input.pack?.read ?? [])]);
}

/** Whether the last completed answer showed cache rows. An answer stored before cacheRows is read from its trace. */
function earlierAnswerShowedRows(history: readonly IntuneChatMessage[]): boolean {
  const answer = lastAnswer(history);
  if (!answer) return false;
  if (answer.cacheRows) return answer.cacheRows.shown;
  return Boolean(answer.dataTables?.length) || (answer.toolTrace ?? []).some((entry) => listedTraceRows(entry) > 0);
}

/**
 * The resources whose rows the last completed answer kept from the model. An
 * answer stored before cacheRows counts every table it showed.
 */
function earlierWithheldRows(history: readonly IntuneChatMessage[]): ReadonlySet<GraphCacheResourceKind> {
  const answer = lastAnswer(history);
  if (answer?.cacheRows) return new Set(answer.cacheRows.withheld ?? []);
  return new Set((answer?.dataTables ?? []).map((table) => table.resource));
}

/** The tool context of a follow-up answered on an earlier list: every cache read of its resource sees only those rows. */
function pinnedTools(ctx: IntuneChatToolContext, pin: Extract<FollowUpReference, { kind: "pin" }> | undefined, onApplied: () => void): IntuneChatToolContext {
  return pin ? withPinnedRows(ctx, pinnedRowsOf(pin), onApplied) : ctx;
}

/** The rows a pin limits reads to: cache ids, or an earlier answer's live rows. */
function pinnedRowsOf(pin: Extract<FollowUpReference, { kind: "pin" }>): { resource: GraphCacheResourceKind; ids: string[]; live?: ChatResultLive } {
  return { resource: pin.context.resource, ids: pin.ids, ...(pin.context.live ? { live: pin.context.live } : {}) };
}

/**
 * A pin on an earlier answer's live rows holds only while they are kept: once
 * they expired (24 hours, or the conversation's rows were removed), the
 * follow-up re-reads the current data and says so.
 */
function liveRowsKept(store: IntelligenceSqliteStore, tenantId: string, reference: FollowUpReference | undefined): FollowUpReference | undefined {
  const live = reference?.kind === "pin" ? reference.context.live : undefined;
  if (!live || store.getChatAnswerCollection({ tenantId, conversationId: live.conversationId, messageId: live.messageId })) return reference;
  return { kind: "re-read", reason: "expired" };
}

/**
 * The code-written line a follow-up answer leads with: that the planner
 * re-read the current data (no rows were kept, and tenant data was read), or
 * how the cache changed since the pinned list (only when the pinned rows were
 * read, by a tool or in the answer pack).
 */
function referenceLine(
  store: IntelligenceSqliteStore,
  tenantId: string,
  reference: FollowUpReference | undefined,
  answer: { usedDeterministic: boolean; computedShown: boolean; toolTrace: IntuneChatMessage["toolTrace"]; pinRead: boolean; earlierResources: ReadonlySet<GraphCacheResourceKind>; codeRead: ReadonlySet<GraphCacheResourceKind> },
): string | undefined {
  if (!reference) return undefined;
  if (reference.kind === "re-read") {
    // Only with evidence: this answer read a resource the earlier answer showed, through a tool, the answer pack or a
    // computed result. An earlier resource that is not known gives no evidence either way, so no line.
    const readData = [...answer.codeRead].some((resource) => answer.earlierResources.has(resource)) || reReadRows(answer.toolTrace, answer.earlierResources);
    return readData ? reReadLine(reference.reason) : undefined;
  }
  // Only an answer that read the pinned rows says how that list changed; an unrelated question gets no line.
  if (!answer.pinRead) return undefined;
  const changes = pinnedRowChanges(store, tenantId, reference);
  return changes ? pinnedChangeLine({ resource: reference.context.resource, ...changes }) : undefined;
}

/**
 * The answer pack of a follow-up on pinned rows: the pinned resource's block
 * is the earlier list. Its rows are those rows (up to the pack's limit), its
 * row count is how many of them are still cached, and its breakdowns are
 * counted in SQL over every pinned row, so a pack answer reads the list the
 * admin saw, never the whole set.
 */
function pinnedPack<T extends {
  rows: Record<GraphCacheResourceKind, unknown[]>;
  packAggregates: Partial<Record<GraphCacheResourceKind, { total: number; breakdowns: Record<string, Record<string, number>> }>>;
  cacheStatus: GraphCacheResourceStatus[];
  packCacheStatus: GraphCacheResourceStatus[];
}>(
  store: IntelligenceSqliteStore,
  tenantId: string,
  pin: Extract<FollowUpReference, { kind: "pin" }> | undefined,
  limit: number,
  onPinned: () => void,
  pack: T,
): T {
  const resource = pin?.context.resource;
  if (!pin || !resource || !Object.prototype.hasOwnProperty.call(pack.rows, resource)) return pack;
  onPinned();
  const fields = Object.keys(pack.packAggregates[resource]?.breakdowns ?? {});
  const live = pin.context.live;
  const counted = store.countGraphCache({ tenantId, resource, ids: pin.ids, groupBy: fields, listLimit: Math.min(limit, pin.ids.length), ...(live ? { answer: { conversationId: live.conversationId, messageId: live.messageId } } : {}) });
  const earlierList = (statuses: GraphCacheResourceStatus[]) => statuses.map((status) => {
    if (status.resource !== resource) return status;
    // The block counts the earlier list, not the tenant's total. A capped log window stays capped: the list was read
    // from it, so its coverage still says the window is not complete.
    const { tenantTotal: _tenantTotal, pageLimitReached, ...rest } = status;
    const log = isGraphCacheLogResource(resource);
    // A log block keeps the cache's row count apart, so its coverage describes the window, not the list (planner.ts logWindowCoverage).
    // A live list's block describes its collection, not the cache window.
    // An inexact collection keeps its list incomplete, so a read of it stays large (rule b).
    if (live) return { ...rest, refreshedAt: live.collectedAt, liveCoverage: live.coverage, ...(live.exact ? {} : { pageLimitReached: true }), label: `${status.label}, the earlier list`, rows: counted.total } as GraphCacheResourceStatus;
    return { ...rest, ...(pageLimitReached && log ? { pageLimitReached } : {}), ...(log ? { pinnedFromRows: status.rows } : {}), label: `${status.label}, the earlier list`, rows: counted.total };
  });
  return {
    ...pack,
    rows: { ...pack.rows, [resource]: counted.rows ?? [] },
    packAggregates: { ...pack.packAggregates, [resource]: { total: counted.total, breakdowns: counted.groups } },
    cacheStatus: earlierList(pack.cacheStatus),
    packCacheStatus: earlierList(pack.packCacheStatus),
  };
}

/** What the answer pack does with each asked resource's rows (see packResultSize). */
interface PackSize {
  /** Resources whose block reaches the model with counts, coverage and field names only. */
  withheld: GraphCacheResourceKind[];
  /** Resources whose rows reach the model. */
  sent: GraphCacheResourceKind[];
  /** A covered small result's own rows, which replace the pack's text-matched selection. */
  rows: Partial<Record<GraphCacheResourceKind, unknown[]>>;
  /** A covered small result's exact match count and conditions, which the block states. */
  matches: Partial<Record<GraphCacheResourceKind, { total: number; conditions: string }>>;
  /** Code-written lines the model's answer ends with: that its rows were incomplete, or not sent. */
  notes: string[];
  /** Resources in `withheld` whose rows were read and none kept from the model (a covered zero in voice). */
  read?: GraphCacheResourceKind[];
  /** The answer code wrote from a covered large result, or a covered zero (empty): no model call. */
  code?: { answer: string; trace: IntuneChatToolTraceEntry; resource: GraphCacheResourceKind; empty?: true };
}


/** The where map the question's known terms and day window give for a resource, and whether it covers the question. */
function packCoverage(ctx: IntuneChatToolContext, question: string, resource: GraphCacheResourceKind): { covered: boolean; where: Record<string, unknown> } {
  const schema = ctx.store.graphCacheSchema(ctx.tenantId, resource);
  const terms = knownTerms(question);
  const window = questionWindow(question, resource);
  const where: Record<string, unknown> = {};
  for (const term of terms) if (term.resource === resource && term.where && !term.undecided) Object.assign(where, term.where);
  if (window?.fields.length === 1) where[window.fields[0]!] = { [window.kind === "recent" ? "withinLastDays" : "olderThanDays"]: window.days };
  if (!schema) return { covered: false, where };
  const coverage = questionCoverage({ question, resource, where, groupBy: [], schema, terms, ...(window ? { window } : {}) });
  return { covered: coverage.covered && !coverage.drop?.length && !coverage.sameAs?.length && !coverage.rank, where };
}

/** The sentence code adds when rows of an incomplete resource reached the model. */
function incompleteNote(status: GraphCacheResourceStatus): string {
  const log = logWindowCoverage(status).coverage;
  return (log ?? "The last refresh stopped before every row was read, so the cache holds part of this resource and counts are not tenant-wide totals.")
    .replace(/\brefreshedAt\b/g, "the last refresh");
}

/**
 * The answer pack follows the large-result rule of the tool loop (SPEC
 * "Large results", rules in result-size.ts). The pack has no call of the
 * model's, so the call is the filter the question's known terms and day
 * window give, probed with a plain tool context: nothing is attached or
 * pinned unless the result is judged large.
 *
 * (a) A covered result that is incomplete (b) or over the model's row
 *     budget (c) is written by code with its table, with no model call. A covered small result replaces the pack's
 *     selection with its own rows, and the budget check below still runs.
 * Not covered (owner decision, 2026-12-06): the pack's rows reach the model
 * within the row budget, measured on the rows as the pack sends them; over
 * it, the block carries counts, coverage and field names only. Rows of an
 * incomplete resource that reach the model get a code-written line saying
 * the data is incomplete.
 * After an answer that kept a resource's rows from the model, a later turn
 * ("Summarize that answer") does not send them either. A follow-up on that
 * answer's pinned rows ("which of these ...") is answered by code when
 * covered, and otherwise gets the pinned rows within the budget, or their
 * counts with a line saying so.
 */
async function packResultSize(input: {
  /** A plain context: the probe attaches, notes and pins nothing. */
  probe: IntuneChatToolContext;
  /** The answer's context: a large result's table and listing go through it. */
  record: IntuneChatToolContext;
  question: string;
  resources: readonly GraphCacheResourceKind[];
  rows: Record<GraphCacheResourceKind, unknown[]>;
  cacheStatus: readonly GraphCacheResourceStatus[];
  /** The computed result's resource: its block carries no sample rows already. */
  computedResource?: GraphCacheResourceKind;
  pin?: Extract<FollowUpReference, { kind: "pin" }>;
  /** Resources whose rows the previous answer kept from the model. */
  earlierWithheld: ReadonlySet<GraphCacheResourceKind>;
  /** Resources whose rows this turn's tool loop already kept from the model, before it fell back to the pack. */
  turnWithheld: ReadonlySet<GraphCacheResourceKind>;
  /** The question points back to the earlier answer, so its plan took in the earlier question. */
  refersBack: boolean;
  maxSampleRows: number;
  /** Whether code may write the answer: not for a docs or workspace question. */
  codeAnswer: boolean;
  rowTokenLimit: () => Promise<number | undefined>;
  /** A spoken answer: a covered large result or a covered zero reaches the model as counts only, with no code answer and no table. */
  voice?: boolean;
  signal?: AbortSignal;
}): Promise<PackSize> {
  const result: PackSize = { withheld: [], sent: [], rows: {}, matches: {}, notes: [] };
  for (const resource of input.resources) {
    if (input.signal?.aborted) break;
    if (resource === input.computedResource || !Object.prototype.hasOwnProperty.call(input.rows, resource)) continue;
    const pin = input.pin?.context.resource === resource ? input.pin : undefined;
    const afterLarge = input.earlierWithheld.has(resource);
    // A follow-up on rows the admin saw in full keeps today's pinned pack.
    if (pin && !afterLarge) continue;
    const status = input.cacheStatus.find((entry) => entry.resource === resource);
    let selected = input.rows[resource] ?? [];
    let coveredSmall = false;
    if (input.codeAnswer) {
      // A follow-up's pointing words are not a condition: "which of these failed" asks "which sign-ins failed" of the pinned rows.
      const questions = pin ? pinnedQuestionForms(input.question, resource) : [input.question];
      const match = questions.map((text) => packCoverage(input.probe, text, resource)).find((entry) => entry.covered);
      if (match) {
        const params = { resource, where: match.where, list: true };
        const probe = pin ? withPinnedRows(input.probe, pinnedRowsOf(pin)) : input.probe;
        const execution = await executeIntuneChatTool(probe, "count_cached", params);
        if (input.signal?.aborted) break;
        const record = pin ? withPinnedRows(input.record, pinnedRowsOf(pin)) : input.record;
        // Sign-ins collected live past the cached window: code writes the answer and its tables, as in the loop.
        const live = execution.trace.error ? undefined : liveSignInResult(record, "count_cached", params, execution.result);
        if (live) {
          writeChatDebugEntry({ kind: "large-result", path: "answer-pack", reason: "live collection", rowCount: live.metadata.rowCount });
          return { ...result, code: { answer: live.answer(), trace: execution.trace, resource } };
        }
        const listed = execution.trace.error ? undefined : cacheListResult(record, "count_cached", params, execution.result);
        // A covered zero the tool found no other reading for is the answer: code states it, and the pack's own
        // selection, rows that do not match the question, never reaches the model. Pinned rows of a large answer too.
        if (listed?.plainList && listed.total === 0 && !listed.corrections && input.voice) {
          // Voice states the zero from the block's exact match count. The block is withheld: no pack row reaches its
          // model, its breakdowns follow the shared group-key rule and its field names come from the pack's selection.
          // Recorded as read, as text records a covered zero: no row of it was kept from the model.
          writeChatDebugEntry({ kind: "large-result", path: "answer-pack", reason: "covered zero, voice", rowCount: 0 });
          result.matches[resource] = { total: 0, conditions: listed.conditions };
          result.withheld.push(resource);
          (result.read ??= []).push(resource);
          continue;
        }
        if (listed?.plainList && listed.total === 0 && !listed.corrections) {
          writeChatDebugEntry({ kind: "code-answer", path: "answer-pack", reason: pin ? "covered zero on pinned rows" : "covered zero" });
          const label = GRAPH_CACHE_RESOURCES.find((entry) => entry.resource === resource)?.label ?? resource;
          const metadata = { rowCount: 0, complete: listed.complete, ...(listed.coverage ? { coverage: listed.coverage } : {}), fieldNames: listed.fieldNames, queryDescription: `count_cached on ${resource}${listed.conditions ? ` where ${listed.conditions}` : ", no filter"}` };
          // Rows the comparison left out for want of a value are said, as countAnswer says them; the names of a large
          // answer's pinned rows are not written.
          const more = missingValueLines(execution.result, { names: !pin });
          return { ...result, code: { answer: largeResultAnswer({ label: pin ? `${label} of the earlier list` : label, filters: listed.filters, metadata, more, collected: Boolean(pin?.context.live) }), trace: execution.trace, resource, empty: true } };
        }
        // A corrected result needs the model's reading, as in the loop.
        if (listed?.plainList && listed.total > 0 && !listed.corrections) {
          const rowTokenLimit = listed.complete ? await input.rowTokenLimit() : undefined;
          // Measured on the rows as the pack would send them, scaled to every matching row.
          const rowTokens = estimateRowTokens(listed.rows.map(compactGraphObject), listed.total);
          const size = resultSize({ covered: true, complete: listed.complete, rowTokens, ...(rowTokenLimit !== undefined ? { rowTokenLimit } : {}) });
          // Pinned rows of a large answer are answered by code whenever the question is covered (owner decision, 2026-12-06).
          const large = size.large || Boolean(pin);
          if (large && input.voice) {
            // Voice states the counts from the block: the rows are withheld, and no table is attached or promised.
            writeChatDebugEntry({ kind: "large-result", path: "answer-pack", reason: `${size.large ? size.reason : "pinned rows of a large answer"}, voice`, rowCount: listed.total, rowTokens, rowTokenLimit, tableShown: false });
            result.rows[resource] = listed.rows;
            result.matches[resource] = { total: listed.total, conditions: listed.conditions };
            result.withheld.push(resource);
            continue;
          }
          if (large) {
            const tableShown = listed.attachTable();
            writeChatDebugEntry({ kind: "large-result", path: "answer-pack", reason: size.large ? size.reason : "pinned rows of a large answer", rowCount: listed.total, rowTokens, rowTokenLimit, tableShown });
            const label = GRAPH_CACHE_RESOURCES.find((entry) => entry.resource === resource)?.label ?? resource;
            const metadata = {
              rowCount: listed.total,
              complete: listed.complete,
              ...(listed.coverage ? { coverage: listed.coverage } : {}),
              fieldNames: listed.fieldNames,
              queryDescription: `count_cached on ${resource}${listed.conditions ? ` where ${listed.conditions}` : ", no filter"}`,
            };
            // Rows the comparison left out for want of a value are said, without names: these rows stay with the table.
            return { ...result, code: { answer: largeResultAnswer({ label: pin ? `${label} of the earlier list` : label, filters: listed.filters, metadata, more: missingValueLines(execution.result, { names: false }), collected: Boolean(pin?.context.live) }), trace: execution.trace, resource } };
          }
          selected = listed.rows;
          result.rows[resource] = selected;
          result.matches[resource] = { total: listed.total, conditions: listed.conditions };
          coveredSmall = true;
        }
      }
    }
    if (!status || !selected.length) continue;
    const label = GRAPH_CACHE_RESOURCES.find((entry) => entry.resource === resource)?.label ?? resource;
    // Rows kept from the model stay kept for a question that does not name them itself ("Summarize that answer"), and
    // within this turn. A question that names the resource is the separate request the large answer asked for: it is
    // judged fresh below, and a fresh verdict carries no earlier mark forward.
    const named = questionNamesRows(input.question, resource);
    const sameTurn = input.turnWithheld.has(resource);
    if ((sameTurn || (afterLarge && !named)) && !pin && !coveredSmall) {
      result.withheld.push(resource);
      // Said only when the question is about these rows: this turn read them, or it points back to the earlier answer
      // ("Summarize that answer"). An unrelated question ("What is Conditional Access?") gets no line.
      // TODO(ugur): copy for rows kept from the model, in this answer and since the earlier answer.
      if (sameTurn) result.notes.push(`The ${label} rows were not given to the model. To have them analysed, ask about them in a question of their own.`);
      else if (input.refersBack) result.notes.push(`The ${label} rows behind the earlier answer were not given to the model. To have them analysed, ask about them in a question of their own.`);
      continue;
    }
    const rowTokenLimit = await input.rowTokenLimit();
    if (rowTokenLimit !== undefined && estimateRowTokens(selected.slice(0, input.maxSampleRows).map(compactGraphObject), Math.min(selected.length, input.maxSampleRows)) > rowTokenLimit) {
      result.withheld.push(resource);
      // TODO(ugur): copy for rows too many for the model, pinned or not.
      result.notes.push(pin
        ? "The rows of the earlier list were not sent to the model, as they are too many for it, so this answer rests on their counts only."
        : `The ${label} rows were not given to the model, as they are too many for it, so this answer rests on their counts only.`);
      continue;
    }
    result.sent.push(resource);
    const complete = !status.pageLimitReached && !(status.tenantTotal !== undefined && status.rows < status.tenantTotal);
    if (!complete) result.notes.push(incompleteNote(status));
  }
  return result;
}

/** The local model's row budget for the answer pack (rule c), read from the provider once and only when needed. */
function packRowTokenLimit(providerIsLocal: boolean, llm: RunLlmApi, selectedModel: string | undefined, signal?: AbortSignal): () => Promise<number | undefined> {
  let limit: Promise<number | undefined> | undefined;
  return () => (limit ??= (async () => {
    if (!providerIsLocal) return undefined;
    // The lookup sends no tenant data: it asks the provider for the model's context window.
    const model = selectedModel ?? llm.defaultModel;
    const contextWindow = await resolveContextWindow(llm, model, signal);
    return resultRowTokenLimit({ providerIsLocal: true, ...(model ? { model } : {}), ...(contextWindow ? { contextWindow } : {}) });
  })());
}

/**
 * One running Chat answer: the latest of each event that carries the whole state so far, and the pages attached
 * to it. Tool step events are passed on live only; the steps event carries the timeline they change.
 */
class RunningChatAnswer {
  readonly stop = new AbortController();
  private readonly latest = new Map<"started" | "steps" | "status" | "delta", IntuneChatStreamEvent>();
  /** Each attached page, with the tenant of the conversation it attached to and how to let it go. */
  private readonly listeners = new Map<(event: IntuneChatStreamEvent) => void, { tenantId: string | undefined; done: () => void }>();
  private ended = false;

  record(event: IntuneChatStreamEvent): void {
    if (event.type === "started" || event.type === "steps" || event.type === "status" || event.type === "delta") this.latest.set(event.type, event);
    for (const [listener, entry] of this.listeners) {
      // A page that went away must not end the answer.
      try { listener(event); } catch { this.detach(listener, entry); }
    }
  }

  /** Resolves once the answer ended or the page was let go. */
  attach(onEvent: (event: IntuneChatStreamEvent) => void, tenantId: string | undefined): Promise<void> {
    if (this.ended) return Promise.resolve();
    for (const type of ["started", "steps", "status", "delta"] as const) {
      const event = this.latest.get(type);
      if (event) onEvent(event);
    }
    return new Promise((done) => this.listeners.set(onEvent, { tenantId, done }));
  }

  /** Lets go of the pages attached to a conversation of another tenant than `tenantId`. */
  detachOutside(tenantId: string | undefined): void {
    for (const [listener, entry] of this.listeners) if (entry.tenantId !== undefined && entry.tenantId !== tenantId) this.detach(listener, entry);
  }

  /** Lets go of every attached page; the answer runs on. */
  detachAll(): void {
    for (const [listener, entry] of this.listeners) this.detach(listener, entry);
  }

  end(): void {
    this.ended = true;
    this.detachAll();
  }

  private detach(listener: (event: IntuneChatStreamEvent) => void, entry: { done: () => void }): void {
    this.listeners.delete(listener);
    entry.done();
  }
}

interface ChatTurnClaim {
  bind(conversationId: string): void;
  release(): void;
}

/** A send to a conversation whose answer is still running. */
export class ChatTurnRunningError extends Error {
  constructor() {
    super("An answer is still running in this conversation, so nothing was sent. Wait for it to finish or stop it, then send again.");
    this.name = "ChatTurnRunningError";
  }
}

/** Drops a resource's query_cache pages: their rows were withheld and no table was attached. */
function forgetListings(listings: ChatListing[], resource: GraphCacheResourceKind): void {
  for (let index = listings.length - 1; index >= 0; index -= 1) {
    const listing = listings[index]!;
    if (listing.resource === resource && listing.order.kind === "query") listings.splice(index, 1);
  }
}

/** The rows the next question can narrow: the computed result shown, or the list the loop showed; none otherwise. */
function nextResultContext(
  store: IntelligenceSqliteStore,
  input: {
    tenantId: string; question: string; computedAt: string; computed: ComputedResult | undefined; listings: readonly ChatListing[]; pin: Extract<FollowUpReference, { kind: "pin" }> | undefined;
    /** The list the earlier answer left for "these". */
    previous?: ChatResultContext | undefined;
    /** Resources whose rows this turn read and kept from the model because an earlier answer kept them. */
    kept?: ReadonlySet<GraphCacheResourceKind>;
  },
): ChatResultContext | undefined {
  if (input.computed) return chatResultContextFor(input.computed, { tenantId: input.tenantId, question: input.question, computedAt: input.computedAt, revision: chatResultRevision(store, input.tenantId, input.computed.resource) });
  const next = listingContext({ tenantId: input.tenantId, question: input.question, computedAt: input.computedAt, listings: input.listings, ...(input.pin ? { pinned: { resource: input.pin.context.resource, ids: input.pin.ids } } : {}) });
  const previous = input.previous;
  if (!previous || input.pin) return next;
  // A turn that read the earlier list's rows and kept them from the model showed no new list: "these" still means it.
  if (!next && input.kept?.has(previous.resource)) return previous;
  // A page of rows the larger earlier list already holds ("Summarize that answer" read its first 25 rows) is not a new
  // list the admin saw: the earlier list stays (e2e round 2, D6). A question that names the rows asks for a new list.
  const previousIds = new Set(previous.ids ?? []);
  const sameSet = next && next.resource === previous.resource && JSON.stringify(next.filters) === JSON.stringify(previous.filters)
    && (next.live?.messageId ?? "") === (previous.live?.messageId ?? "")
    && Boolean(previous.ids && next.ids?.length && next.ids.every((id) => previousIds.has(id)))
    && !questionNamesRows(input.question, previous.resource);
  if (sameSet && next.partOfMatch && next.total < previous.total) return previous;
  return next;
}

/**
 * The resources whose rows the last answer kept from the model and that stay kept in this turn (owner decision
 * 2026-12-06): a question that names them is the separate request the large answer asked for, and a "these"
 * follow-up on the earlier rows is one too, so neither carries the mark.
 */
function carriedWithheldRows(history: readonly IntuneChatMessage[], question: string, reference: FollowUpReference | undefined): ReadonlySet<GraphCacheResourceKind> {
  if (reference) return new Set();
  return new Set([...earlierWithheldRows(history)].filter((resource) => !questionNamesRows(question, resource)));
}

/** A question names the rows by a noun ("sign-ins") or by a term that stands for them ("guests", "managed identities"). */
function questionNamesRows(question: string, resource: GraphCacheResourceKind): boolean {
  return questionNamesResource(question, resource)
    || knownTerms(question).some((term) => term.resource === resource && term.rows && !term.undecided);
}

/** The code line for rows a turn read and kept from the model because an earlier answer kept them. */
function withEarlierKeptNotes(answer: string, kept: ReadonlySet<GraphCacheResourceKind>): string {
  if (!answer.trim() || !kept.size) return answer;
  // TODO(ugur): copy for rows kept from the model since the earlier answer (same line as the answer pack's).
  const notes = [...kept].map((resource) => `The ${GRAPH_CACHE_RESOURCES.find((entry) => entry.resource === resource)?.label ?? resource} rows behind the earlier answer were not given to the model. To have them analysed, ask about them in a question of their own.`);
  return [answer, ...notes].join("\n\n");
}

/**
 * What the model is told about an earlier answer that collected sign-ins live: the window that collection covered,
 * which the cached sign-in logs do not (e2e round 2, S3). A follow-up pinned on those rows reads it from its tools.
 */
function earlierLiveNote(previous: ChatResultContext | undefined, pin: Extract<FollowUpReference, { kind: "pin" }> | undefined): string | undefined {
  const live = previous?.live;
  if (!live || pin) return undefined;
  return `The earlier answer did not read the cache: its sign-ins were collected live from Microsoft Graph. ${live.coverage} When you describe that answer, state the window it covered. The cached sign-in logs cover only the last ${GRAPH_CACHE_LOG_WINDOW_DAYS} days; that does not change what the earlier answer covered.`;
}

function withEarlierNote(prompt: string, note: string | undefined): string {
  return note ? `${prompt}\n\n${note}` : prompt;
}

/** Whether an answer read tenant data: a tenant or mixed kind, a Graph refresh, or a tenant tool call. */
function readTenantData(kind: ChatSourcePlan["kind"], refresh: GraphCacheRefreshResult | undefined, trace: IntuneChatMessage["toolTrace"]): boolean {
  return kind !== "docs" || refresh !== undefined || (trace ?? []).some((entry) => isTenantTool(entry.tool));
}

/** Says so when installed MCP tools were held back from a model that skips the tool loop. */
function withMcpSkippedNotice(capability: AgenticCapabilityDecision, mcpInstalled: boolean): string | undefined {
  // The small-model line already says Marketplace tools are off.
  if (!mcpInstalled || capability.enabled || capability.tooSmall) return capability.notice;
  const skipped = capability.reason === "setting"
    ? "Installed MCP tools were not used because Chat is set to deterministic retrieval."
    : "Installed MCP tools were not used because Chat skips the tool loop for this model.";
  return capability.notice ? `${capability.notice} ${skipped}` : skipped;
}

/**
 * Whether Chat runs its tool loop for this provider and model, so the
 * Marketplace and Chat can say when MCP tools will not be offered.
 */
export function chatToolUseStatus(input: Parameters<typeof resolveAgenticCapability>[0]): { available: boolean; notice?: string } {
  const capability = resolveAgenticCapability(input);
  if (capability.enabled) return { available: true };
  return {
    available: false,
    notice: capability.reason === "setting"
      ? "Chat is set to deterministic retrieval, so it does not call tools. MCP tools are not used."
      : capability.notice,
  };
}

/** Test seam for the capability decision; not used by app code. */
export function resolveAgenticCapabilityForTest(
  input: Parameters<typeof resolveAgenticCapability>[0],
): AgenticCapabilityDecision {
  return resolveAgenticCapability(input);
}

function resolveAgenticCapability(input: {
  mode: ChatInvestigationMode;
  provider: ProviderSummary | undefined;
  providerId: ProviderId;
  model?: string;
}): AgenticCapabilityDecision {
  if (input.mode === "always-agentic") {
    return { enabled: true, reason: "setting" };
  }
  if (input.mode === "always-deterministic") {
    return { enabled: false, reason: "setting" };
  }
  const observedModel =
    input.model ?? input.provider?.defaultModel ?? input.provider?.models?.[0];
  if (agenticModelHasFailedRepeatedly(input.providerId, observedModel)) {
    const key = agenticModelKey(input.providerId, observedModel);
    const failures = agenticFailuresByModel.get(key) ?? AGENTIC_FAILURE_LIMIT;
    const reasons = failureReasonsText(agenticFailureReasonsByModel.get(key) ?? []);
    return {
      enabled: false,
      reason: "capability-fallback",
      notice: `Answered from cached data without the tool loop: ${observedModel ?? input.providerId} did not complete its last ${failures} tool-loop answers${reasons ? `: ${reasons}` : ""}. Chat skips the tool loop for this model until OpenAdminOS restarts or another model is selected.`,
    };
  }
  if (input.provider?.isLocal === false) {
    return { enabled: true, reason: "capable" };
  }
  const model = observedModel;
  if (modelSuggestsSmallLocalModel(model)) {
    return {
      enabled: false,
      reason: "capability-fallback",
      tooSmall: true,
      notice: smallModelNotice(model ?? input.provider?.name ?? input.providerId),
    };
  }
  return { enabled: true, reason: "capable" };
}

function modelSuggestsSmallLocalModel(model: string | undefined): boolean {
  if (!model) return false;
  const lower = model.toLowerCase();
  if (/^(mock|test)(?:[-_:]|$)/.test(lower)) {
    return true;
  }
  if (/\b(tiny|small|mini|nano|phi|gemma:2b|gemma2:2b)\b/.test(lower)) {
    return true;
  }
  const match = lower.match(/(?:^|[^0-9])([1-6](?:\.\d+)?)\s*b(?:$|[^a-z0-9])/);
  return Boolean(match);
}

function writeIntentBlockedMessage(
  agentSuggestions: NonNullable<IntuneChatMessage["agentSuggestions"]>,
): string {
  const writeAgent = agentSuggestions.find((suggestion) => suggestion.mode === "write");
  return [
    "I cannot perform tenant changes directly from chat.",
    writeAgent
      ? `This looks like work for ${writeAgent.agentName}. Use the installed write agent so the normal plan and confirmation flow stays in force.`
      : "Use an installed write agent so the normal plan and confirmation flow stays in force.",
  ].join("\n\n");
}

/**
 * Put Microsoft documentation in front of the tenant data, and say
 * plainly which is which. The model must not present documentation as
 * observed tenant state, and it must cite the file a claim came from so
 * an admin can check it.
 */
function buildAnswerPrompt(
  answerPack: string,
  documentation: ReadonlyArray<{ file: string; title?: string; text: string }>,
): string {
  const pack = answerPack ? JSON.parse(answerPack) as Record<string, unknown> : {};
  // The host's own rules follow the fence. Inside it they would be tenant data, which the model is told not to follow.
  const { question, instruction, timestampInstruction, ...evidence } = pack;
  const context = [
    `Admin question:\n${typeof question === "string" ? question : ""}`,
    "Retrieved tenant context:",
    fenceTenantData(evidence, "chat:answer-pack"),
    [instruction, timestampInstruction].filter((rule): rule is string => typeof rule === "string" && rule.length > 0).join(" "),
  ].join("\n\n");
  if (documentation.length === 0) {
    return `Use this retrieved tenant context to answer the admin.\n\n${context}`;
  }
  const passages = documentation
    .map(
      (chunk, index) =>
        `[${index + 1}] ${chunk.title ? `${chunk.title} - ` : ""}${chunk.file}\n${chunk.text.trim()}`,
    )
    .join("\n\n");
  return [
    "Microsoft documentation passages from the local docs index on this device. Call them the local docs index, never Microsoft Learn:",
    passages,
    "",
    "The documentation above describes how Microsoft 365 behaves in general. It is not this tenant's state. When you rely on it, cite the source in square brackets, for example [1]. A passage about another product or topic is not a source: do not cite it, also not to say that it does not apply. If it does not cover the question, say so rather than guessing.",
    "",
    "Retrieved tenant context, which is this tenant's actual state:",
    context,
  ].join("\n");
}
