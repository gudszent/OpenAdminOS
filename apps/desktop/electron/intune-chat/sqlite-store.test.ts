import { SERVICE_PARTS } from "@openadminos/agent-sdk";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, mock } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { IntelligenceSqliteStore } from "./sqlite-store.js";
import {
  GRAPH_CACHE_RESOURCES,
  pathForResource,
  matchAgentsToQuestion,
  planChatContext,
  selfTrainingCandidateFromPrompt,
  staleManagedDeviceSyncThresholdDays,
  thresholdIsoDaysBefore,
} from "./planner.js";
import type {
  AgentSummary,
  GraphCacheResourceKind,
  MultiTenantAgentBatch,
  MultiTenantChatJob,
} from "@openadminos/agent-sdk";

describe("Intune Chat SQLite store", () => {
  it("reads a schema stored under an older rule without the values of identifying fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-stale-schema-"));
    const dbPath = join(dir, "openadminos.db");
    try {
      const store = new IntelligenceSqliteStore(dbPath);
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "managedDevices", label: "Managed devices", scopeSet: ["DeviceManagementManagedDevices.Read.All"],
        refreshedAt: "2026-12-01T10:00:00.000Z", rows: [{ id: "d1", deviceName: "LAPTOP-0", operatingSystem: "Windows" }],
      });
      // The schema an older build stored: deviceName and ipAddress with their values.
      const stale = {
        rows: 1,
        fields: [
          { path: "deviceName", types: ["text"], filled: 1, values: ["LAPTOP-0"], counts: [1] },
          { path: "ipAddress", types: ["text"], filled: 1, values: ["10.0.0.1"], counts: [1] },
          { path: "operatingSystem", types: ["text"], filled: 1, values: ["Windows"], counts: [1] },
          { path: "source", types: ["text"], filled: 1, values: ["1:2:3:4:5:6:7:8"], counts: [1] },
          { path: "tags", types: ["list"], filled: 1, values: ["00000000-1111-2222-3333-444444444444", "All"], counts: [1, 2] },
        ],
      };
      const db = new DatabaseSync(dbPath);
      db.prepare("UPDATE graph_cache_schemas SET schema_json = ? WHERE tenant_id = ? AND resource = ?").run(JSON.stringify(stale), "tenant-1", "managedDevices");
      db.close();

      const fields = new Map(store.graphCacheSchema("tenant-1", "managedDevices")?.fields.map(field => [field.path, field]));
      assert.deepEqual(fields.get("deviceName"), { path: "deviceName", types: ["text"], filled: 1 });
      assert.deepEqual(fields.get("ipAddress"), { path: "ipAddress", types: ["text"], filled: 1 });
      assert.deepEqual(fields.get("source"), { path: "source", types: ["text"], filled: 1 });
      assert.deepEqual(fields.get("operatingSystem")?.values, ["Windows"]);
      assert.deepEqual([fields.get("tags")?.values, fields.get("tags")?.counts], [["All"], [2]]);
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not infer removals from a capped Graph cache window", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-capped-drift-"));
    try {
      const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
      const common = {
        tenantId: "tenant-1",
        resource: "configurationPolicies" as const,
        label: "Settings catalog policies",
        scopeSet: ["DeviceManagementConfiguration.Read.All"],
      };
      store.replaceGraphResources({
        ...common,
        refreshedAt: "2026-08-01T10:00:00.000Z",
        rows: [
          { id: "policy-1", displayName: "One", setting: "A" },
          { id: "policy-2", displayName: "Two", setting: "B" },
        ],
      });
      store.replaceGraphResources({
        ...common,
        refreshedAt: "2026-08-01T10:05:00.000Z",
        pageLimitReached: true,
        rows: [{ id: "policy-1", displayName: "One", setting: "A2" }],
      });

      const cappedSnapshot = store.listDriftSnapshots("tenant-1", {
        resource: "configurationPolicies",
      })[0];
      assert.ok(cappedSnapshot);
      assert.equal(cappedSnapshot.changesModified, 1);
      assert.equal(cappedSnapshot.changesRemoved, 0);

      store.replaceGraphResources({
        ...common,
        refreshedAt: "2026-08-01T10:10:00.000Z",
        rows: [
          { id: "policy-1", displayName: "One", setting: "A2" },
          { id: "policy-2", displayName: "Two", setting: "B" },
        ],
      });
      const history = store.getDriftObjectHistory(
        "tenant-1",
        "configurationPolicies",
        "policy-2",
      );
      assert.equal(history.length, 1);
      assert.equal(history[0]?.removedAt, undefined);
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("marks only the written tenant's named resources stale after a write", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-invalidate-"));
    try {
      const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
      const base = {
        label: "Managed devices",
        scopeSet: ["DeviceManagementManagedDevices.ReadWrite.All"],
        refreshedAt: "2026-08-01T10:00:00.000Z",
        rows: [{ id: "device-1", deviceName: "WIN-01" }],
      };
      store.replaceGraphResources({ ...base, tenantId: "tenant-1", resource: "managedDevices" });
      store.replaceGraphResources({ ...base, tenantId: "tenant-2", resource: "managedDevices" });

      assert.equal(store.markGraphResourcesStale("tenant-1", ["managedDevices"]), 1);
      assert.equal(store.markGraphResourcesStale("tenant-1", []), 0);

      const tenant1 = store.getGraphCacheStatus("tenant-1", [...GRAPH_CACHE_RESOURCES])
        .find((status) => status.resource === "managedDevices");
      const tenant2 = store.getGraphCacheStatus("tenant-2", [...GRAPH_CACHE_RESOURCES])
        .find((status) => status.resource === "managedDevices");
      assert.equal(tenant1?.refreshedAt, "1970-01-01T00:00:00.000Z");
      assert.equal(tenant2?.refreshedAt, "2026-08-01T10:00:00.000Z");

      // A refresh whose fetch started before the invalidation holds
      // pre-write rows: completing it must not clear the stale marker.
      store.replaceGraphResources({
        ...base,
        tenantId: "tenant-1",
        resource: "managedDevices",
        refreshedAt: new Date(Date.now() - 3_600_000).toISOString(),
        rows: [{ id: "device-2", deviceName: "WIN-02" }],
      });
      const afterStaleRefresh = store.getGraphCacheStatus("tenant-1", [...GRAPH_CACHE_RESOURCES])
        .find((status) => status.resource === "managedDevices");
      assert.equal(afterStaleRefresh?.refreshedAt, "1970-01-01T00:00:00.000Z");
      assert.equal(afterStaleRefresh?.rows, 1);

      // A refresh started after the invalidation clears it normally.
      store.replaceGraphResources({
        ...base,
        tenantId: "tenant-1",
        resource: "managedDevices",
        refreshedAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const afterFreshRefresh = store.getGraphCacheStatus("tenant-1", [...GRAPH_CACHE_RESOURCES])
        .find((status) => status.resource === "managedDevices");
      assert.notEqual(afterFreshRefresh?.refreshedAt, "1970-01-01T00:00:00.000Z");
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists conversations, messages, cache rows, and self-training decisions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-"));
    try {
      const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
      const now = "2026-06-01T10:00:00.000Z";
      const conversation = store.createConversation({
        id: "chat_1",
        title: "Stale devices",
        tenantId: "tenant-1",
        now,
      });
      store.insertMessage({
        id: "msg_1",
        conversationId: conversation.id,
        role: "user",
        content: "Which Windows devices are stale?",
        status: "completed",
        engineNotice: "Deterministic retrieval: test metadata.",
        createdAt: now,
      });
      store.insertToolCall({
        id: "tool_1",
        conversationId: conversation.id,
        messageId: "msg_1",
        type: "graph-cache-refresh",
        status: "completed",
        createdAt: now,
        completedAt: now,
        input: { resources: ["managedDevices"] },
        output: { rows: 2 },
      });

      store.replaceGraphResources({
        tenantId: "tenant-1",
        resource: "managedDevices",
        label: "Intune managed devices",
        scopeSet: ["DeviceManagementManagedDevices.Read.All"],
        refreshedAt: now,
        pageCount: 2,
        rows: [
          {
            id: "device-1",
            deviceName: "WIN-01",
            operatingSystem: "Windows",
            complianceState: "noncompliant",
            lastSyncDateTime: "2026-01-01T00:00:00.000Z",
          },
          {
            id: "device-2",
            deviceName: "WIN-OLD",
            operatingSystem: "Windows",
            complianceState: "compliant",
            lastSyncDateTime: "2025-12-01T00:00:00.000Z",
          },
        ],
      });

      assert.equal(store.listConversations().length, 1);
      assert.equal(store.listMessages(conversation.id)[0]?.content, "Which Windows devices are stale?");
      assert.equal(
        store.listMessages(conversation.id)[0]?.engineNotice,
        "Deterministic retrieval: test metadata.",
      );
      assert.equal(store.searchConversations("Windows")[0]?.id, conversation.id);
      const renamed = store.renameConversation(
        conversation.id,
        "Renamed stale device review",
        "2026-06-01T10:01:00.000Z",
      );
      assert.equal(renamed.title, "Renamed stale device review");
      const pinned = store.setConversationPinned(
        conversation.id,
        true,
        "2026-06-01T10:02:00.000Z",
      );
      assert.equal(Boolean(pinned.pinnedAt), true);
      const secondConversation = store.createConversation({
        id: "chat_2",
        title: "Later unpinned chat",
        tenantId: "tenant-1",
        now: "2026-06-01T10:03:00.000Z",
      });
      assert.equal(store.listConversations()[0]?.id, conversation.id);
      const otherTenantConversation = store.createConversation({
        id: "chat_other_tenant",
        title: "Other tenant Windows review",
        tenantId: "tenant-2",
        now: "2026-06-01T10:04:00.000Z",
      });
      const multiTenantConversation = store.createConversation({
        id: "chat_multi",
        title: "Cross tenant Windows summary",
        tenantId: "tenant-2",
        scopeKind: "multi-tenant",
        now: "2026-06-01T10:05:00.000Z",
      });
      assert.deepEqual(
        store.listConversations("tenant-1").map((entry) => entry.id).sort(),
        [conversation.id, secondConversation.id, multiTenantConversation.id].sort(),
      );
      assert.equal(
        store.searchConversations("Windows", "tenant-1").some((entry) => entry.id === otherTenantConversation.id),
        false,
      );
      assert.equal(
        store.searchConversations("Windows", "tenant-2")[0]?.id,
        multiTenantConversation.id,
      );
      store.deleteConversation(otherTenantConversation.id);
      store.deleteConversation(multiTenantConversation.id);
      store.deleteConversation(secondConversation.id);
      assert.equal(store.getConversation(secondConversation.id), undefined);

      const status = store.getGraphCacheStatus("tenant-1", [...GRAPH_CACHE_RESOURCES]);
      const devices = status.find((entry) => entry.resource === "managedDevices");
      assert.equal(devices?.rows, 2);
      assert.equal(devices?.pages, 2);
      assert.equal(devices?.pageLimitReached, false);
      assert.equal(devices?.refreshedAt, now);

      const rows = store.readGraphRows({
        tenantId: "tenant-1",
        resources: ["managedDevices"],
        searchTerms: ["windows"],
        limitPerResource: 10,
      });
      assert.equal((rows.managedDevices?.[0] as { deviceName?: string }).deviceName, "WIN-01");

      const staleRows = store.readManagedDevicesLastSyncBefore({
        tenantId: "tenant-1",
        thresholdIso: "2025-12-15T00:00:00.000Z",
        limit: 10,
      });
      assert.deepEqual(
        staleRows.map((row) => (row as { deviceName?: string }).deviceName),
        ["WIN-OLD"],
      );

      const settings = store.setSelfTrainingEnabled(true, now);
      assert.equal(settings.enabled, true);
      const suggestion = store.createSelfTrainingSuggestion({
        id: "suggestion_1",
        tenantId: "tenant-1",
        agentSlug: "offboarding-agent",
        status: "pending",
        text: "Never offboard shared kiosk devices.",
        reason: "Repeated chat preference.",
        source: "chat",
        createdAt: now,
      });
      assert.equal(suggestion.status, "pending");
      assert.equal(store.listSelfTrainingSuggestions("pending").length, 1);
      assert.equal(store.decideSelfTrainingSuggestion("suggestion_1", "accepted", now).status, "accepted");
      assert.equal(
        store.listAcceptedSelfTrainingSuggestions({
          tenantId: "tenant-1",
          agentSlug: "offboarding-agent",
        }).length,
        1,
      );
      assert.equal(
        store.resetAcceptedSelfTrainingSuggestions({
          tenantId: "tenant-1",
          agentSlug: "offboarding-agent",
          now,
        })[0]?.status,
        "reset",
      );
      assert.equal(
        store.listAcceptedSelfTrainingSuggestions({
          tenantId: "tenant-1",
          agentSlug: "offboarding-agent",
        }).length,
        0,
      );
      const schedule = store.setGraphCacheRefreshSchedule({
        tenantId: "tenant-1",
        enabled: true,
        intervalMinutes: 60,
        now,
      });
      assert.equal(schedule.enabled, true);
      assert.equal(schedule.nextRunAt, "2026-06-01T11:00:00.000Z");
      assert.equal(
        store.isGraphCacheRefreshDue(
          "tenant-1",
          new Date("2026-06-01T10:30:00.000Z").getTime(),
        ),
        false,
      );
      assert.equal(
        store.isGraphCacheRefreshDue(
          "tenant-1",
          new Date("2026-06-01T11:00:01.000Z").getTime(),
        ),
        true,
      );
      const refreshed = store.markGraphCacheRefreshScheduleRun({
        tenantId: "tenant-1",
        startedAt: "2026-06-01T11:01:00.000Z",
        success: true,
      });
      assert.equal(refreshed.lastSuccessAt, "2026-06-01T11:01:00.000Z");
      assert.equal(refreshed.nextRunAt, "2026-06-01T12:01:00.000Z");

      const summary = store.getLocalDataSummary({
        tenantId: "tenant-1",
        definitions: [...GRAPH_CACHE_RESOURCES],
      });
      assert.ok(summary.sqliteBytes > 0);
      assert.equal(summary.chatConversationCount, 1);
      assert.equal(summary.chatMessageCount, 1);
      assert.equal(summary.chatToolCallCount, 1);
      assert.equal(summary.graphRowCount, 2);
      assert.equal(summary.activeTenantGraphRowCount, 2);
      assert.equal(
        summary.activeTenantCacheResources?.find(
          (resource) => resource.resource === "managedDevices",
        )?.rows,
        2,
      );
      assert.equal(summary.selfTrainingSuggestionCount, 1);

      store.clearGraphCache("tenant-1");
      const graphCleared = store.getLocalDataSummary({
        tenantId: "tenant-1",
        definitions: [...GRAPH_CACHE_RESOURCES],
      });
      assert.equal(graphCleared.graphRowCount, 0);
      assert.equal(graphCleared.activeTenantGraphRowCount, 0);
      assert.equal(
        graphCleared.activeTenantCacheResources?.find(
          (resource) => resource.resource === "managedDevices",
        )?.rows,
        0,
      );
      assert.equal(store.getGraphCacheRefreshSchedule("tenant-1").enabled, true);

      store.clearChatHistory();
      const chatCleared = store.getLocalDataSummary({
        tenantId: "tenant-1",
        definitions: [...GRAPH_CACHE_RESOURCES],
      });
      assert.equal(chatCleared.chatConversationCount, 0);
      assert.equal(chatCleared.chatMessageCount, 0);
      assert.equal(chatCleared.chatToolCallCount, 0);
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists tenant groups, multi-tenant jobs, and tenant-scoped workspaces", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-chat-"));
    try {
      const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
      const now = "2026-06-01T10:00:00.000Z";
      const tenantNames = new Map([
        ["tenant-1", "Contoso"],
        ["tenant-2", "Fabrikam"],
      ]);

      const group = store.saveTenantGroup({
        id: "group_1",
        name: "Pilot tenants",
        tenantIds: ["tenant-1", "tenant-2", "tenant-1"],
        now,
      });
      assert.deepEqual(group.tenantIds, ["tenant-1", "tenant-2"]);
      assert.equal(store.listTenantGroups()[0]?.name, "Pilot tenants");
      assert.ok(
        store
          .listSavedMultiTenantQueries()
          .some((query) => query.id === "windows-compliance"),
      );

      const conversation = store.createConversation({
        id: "chat_1",
        title: "Compliance query",
        tenantId: "tenant-1",
        now,
      });
      store.insertMessage({
        id: "msg_1",
        conversationId: conversation.id,
        role: "assistant",
        content: "Contoso has one non-compliant Windows device.",
        status: "completed",
        createdAt: now,
      });

      const job: MultiTenantChatJob = {
        id: "mtjob_1",
        conversationId: conversation.id,
        prompt: "List Windows compliance across every connected tenant.",
        tenantScope: { kind: "all" },
        resolvedTenantIds: ["tenant-1", "tenant-2"],
        providerId: "ollama",
        providerName: "Ollama",
        providerIsLocal: true,
        status: "partial",
        createdAt: now,
        updatedAt: now,
        preflight: {
          id: "preflight_1",
          prompt: "List Windows compliance across every connected tenant.",
          tenantScope: { kind: "all" },
          resolvedTenantIds: ["tenant-1", "tenant-2"],
          resolvedGroups: [group],
          resources: ["managedDevices"],
          providerId: "ollama",
          providerName: "Ollama",
          providerIsLocal: true,
          generatedAt: now,
          tenants: [
            {
              tenantId: "tenant-1",
              tenantName: "Contoso",
              username: "admin@contoso.example",
              status: "ready",
              selected: true,
              cacheFreshness: now,
              staleResources: [],
              missingScopes: [],
              warnings: [],
              recovery: "Ready to run.",
            },
            {
              tenantId: "tenant-2",
              tenantName: "Fabrikam",
              username: "admin@fabrikam.example",
              status: "failed",
              selected: true,
              staleResources: ["managedDevices"],
              missingScopes: [],
              warnings: ["Graph request failed."],
              recovery: "Review the cached error or remove this tenant from the run.",
            },
          ],
          canRun: true,
        },
        progress: [
          {
            tenantId: "tenant-1",
            tenantName: "Contoso",
            status: "ready",
            detail: "1 Windows device row prepared.",
            updatedAt: now,
          },
          {
            tenantId: "tenant-2",
            tenantName: "Fabrikam",
            status: "failed",
            detail: "Graph request failed.",
            updatedAt: now,
          },
        ],
        summary: {
          tenantsScanned: 2,
          failedTenants: 1,
          skippedTenants: 0,
          staleTenants: 0,
          windowsDevices: 1,
          compliant: 0,
          nonCompliant: 1,
          unknown: 0,
        },
        comparisons: [
          {
            tenantId: "tenant-1",
            tenantName: "Contoso",
            status: "ready",
            windowsDevices: 1,
            compliant: 0,
            nonCompliant: 1,
            unknown: 0,
            lastRefresh: now,
            warnings: [],
          },
          {
            tenantId: "tenant-2",
            tenantName: "Fabrikam",
            status: "failed",
            windowsDevices: 0,
            compliant: 0,
            nonCompliant: 0,
            unknown: 0,
            warnings: ["Graph request failed."],
          },
        ],
        deviceRows: [
          {
            tenantId: "tenant-1",
            tenantName: "Contoso",
            deviceId: "device-1",
            deviceName: "WIN-01",
            complianceState: "noncompliant",
            operatingSystem: "Windows",
            osVersion: "11.0.1",
            lastSyncDateTime: now,
            owner: "owner@contoso.example",
            sourceRefreshedAt: now,
            stale: false,
          },
        ],
        assistantText: "Contoso has one non-compliant Windows device; Fabrikam failed.",
        exportDossierMarkdown: "# Multi-tenant Chat dossier\n",
      };
      store.upsertMultiTenantJob(job);
      assert.equal(store.getMultiTenantJob(job.id)?.summary.failedTenants, 1);

      const batch: MultiTenantAgentBatch = {
        id: "mtbatch_1",
        agentSlug: "retire-stale-devices",
        agentName: "Retire stale devices",
        agentMode: "write",
        tenantScope: { kind: "all" },
        resolvedTenantIds: ["tenant-1", "tenant-2"],
        status: "awaiting-confirmation",
        runIds: ["run_1", "run_2"],
        createdAt: now,
        updatedAt: now,
        preflight: job.preflight,
      };
      store.upsertMultiTenantAgentBatch(batch);
      assert.equal(
        store.getMultiTenantAgentBatch(batch.id)?.status,
        "awaiting-confirmation",
      );
      assert.deepEqual(
        store.listMultiTenantAgentBatches()[0]?.runIds,
        ["run_1", "run_2"],
      );

      const workspace = store.createWorkspace({
        id: "wksp_1",
        tenantId: "tenant-1",
        tenantName: "Contoso",
        title: "Contoso compliance review",
        instructions: "Use only locally pinned evidence.",
        now,
        conversationId: conversation.id,
      });
      assert.equal(workspace.links.length, 1);
      assert.equal(workspace.tenantId, "tenant-1");

      const note = store.addWorkspaceNote({
        id: "note_1",
        workspaceId: workspace.id,
        content: "Check the owner before any remediation.",
        now,
      });
      assert.equal(note.tenantId, "tenant-1");
      const evidence = store.pinWorkspaceEvidence({
        id: "ev_1",
        workspaceId: workspace.id,
        tenantId: "tenant-1",
        title: "WIN-01 compliance row",
        sourceType: "graph-cache-row",
        sourceRef: { resource: "managedDevices", id: "device-1" },
        content: { deviceName: "WIN-01", complianceState: "noncompliant" },
        freshness: {
          resource: "managedDevices",
          refreshedAt: now,
          rowCount: 1,
          cacheStatus: "cache",
        },
        now,
      });
      assert.equal(evidence.tenantId, "tenant-1");
      assert.throws(
        () =>
          store.pinWorkspaceEvidence({
            id: "ev_bad",
            workspaceId: workspace.id,
            tenantId: "tenant-2",
            title: "Wrong tenant",
            sourceType: "manual",
            content: {},
            now,
          }),
        /tenant does not match/,
      );

      const split = store.importMultiTenantResultToWorkspaces({
        job,
        tenantNames,
        mappings: [
          { tenantId: "tenant-1", workspaceId: workspace.id },
          { tenantId: "tenant-2", title: "Fabrikam compliance review" },
        ],
        createWorkspaceId: () => "wksp_2",
        createEvidenceId: (() => {
          let index = 1;
          return () => `split_ev_${index++}`;
        })(),
        now,
      });
      assert.equal(split.workspaces.length, 2);
      assert.equal(split.evidence.length, 2);
      assert.equal(
        store.getWorkspace("wksp_2", tenantNames)?.tenantId,
        "tenant-2",
      );

      const dossier = store.exportWorkspaceDossier(workspace.id, tenantNames);
      assert.match(dossier, /Contoso compliance review/);
      assert.match(dossier, /WIN-01 compliance row/);
      assert.match(dossier, /Check the owner/);

      store.deleteWorkspace(workspace.id);
      assert.equal(store.getWorkspace(workspace.id, tenantNames), undefined);
      assert.equal(store.getConversation(conversation.id)?.id, conversation.id);
      assert.equal(store.getMultiTenantJob(job.id)?.id, job.id);
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Intune Chat planner", () => {
  it("only flags write intent for whole-word imperative verbs", () => {
    const readQuestions = [
      "Which required apps are assigned but not installed on targeted devices?",
      "Which endpoint security policies are assigned to all devices?",
      "Which devices have BitLocker enabled?",
      "Which accounts were disabled last week?",
      "Show recently deleted devices.",
      "Which devices have pending updates?",
      "Show licenses granted to the finance group.",
      "When was the compliance policy last updated?",
      "Show devices that failed to update to Windows 11.",
      "Which Conditional Access policies grant access without MFA?",
      "Does the policy block legacy authentication?",
      "Why did Windows fail to update the device?",
      "How do I add a device to Autopilot?",
      "Which policies block legacy authentication?",
      "Add up the assigned licenses per department",
      "Why do users need to change their passwords?",
      "Which policies disable legacy authentication and block risky sign-ins?",
      "What did the admin create and assign yesterday?",
      "Summarize the change history for this policy",
      "Give me the delete audit log",
      "Describe how to configure BitLocker",
      "Explain the update rings and how they deploy",
      "Compare the two assignment filters",
      "Audit the group membership changes last week",
      "Explain how to disable an account and then delete it.",
      "Describe how to retire a device and then wipe it",
      "Please list policies that block legacy authentication",
      "Show the policies that disable legacy authentication and block risky sign-ins",
      "create a kql query",
      "Create a KQL query for guest sign-ins without MFA",
      "Can you create a PowerShell script to delete stale devices?",
      "I need to create a sign-in report for guest users",
      "Update the query to only include guest users",
      "Change the script so it skips Windows 10 devices",
      "Modify the KQL query, it should cover 30 days",
      "Create a PowerShell script to export Intune devices to CSV",
      "Create a KQL query for group membership changes",
      "Create a KQL query where failed sign-ins > 5 in the last day",
      "Create a KQL query to find devices that run Windows 10",
    ];
    for (const question of readQuestions) {
      assert.equal(
        planChatContext(question).hasWriteIntent,
        false,
        `expected no write intent for: ${question}`,
      );
    }
    const writeQuestions = [
      "Retire stale Intune devices that have not synced",
      "Disable the accounts of departed users",
      "Assign the sales app to the field team",
      "Grant the finance group access to the VPN app",
      "Update the compliance policy to require encryption",
      "Rename the baseline policy for Windows laptops",
      "Block sign-ins for the dormant guest accounts",
      "Please retire the stale laptops in Berlin",
      "Can you update the compliance policy to require encryption?",
      "I need to delete the old Autopilot profile",
      "Show me the devices and then retire the stale ones",
      "Show me the devices and retire the stale ones",
      "Can you show me the devices and retire the stale ones?",
      "Show me the devices that have not synced in 90 days, and retire them",
      "Show me the stale devices. Retire them.",
      "Explain which devices are stale. Retire them.",
      "Show me the stale devices. Can you retire them?",
      "Explain which devices are stale, then retire them.",
      "Describe the stale devices, then wipe them.",
      "Explain which devices are stale, and retire them.",
      "Explain how to identify stale devices, and retire them.",
      "Create a conditional access policy that requires MFA for guests",
      "Create an assignment filter for corporate devices",
      "Create a script-based compliance policy",
      "Update the query rules on the dynamic group",
      "Update the devices in the report to Windows 11",
      "Deploy the script to all Windows devices",
      "Create a report and retire the stale devices",
      "Create a KQL query, then disable the guest accounts",
      "Create a KQL query. Disable the guest accounts.",
      "Create a report of the stale devices then retire them",
      "Create a report and also retire the stale devices",
      "Create a report on stale devices, also delete them",
      "Create a report of devices that have not synced in 90 days and retire them",
      "Update the script that targets all devices and delete the old assignment",
      "Create a script to delete stale devices and delete the old profile",
      "Update the remediation script assigned to all devices",
      "Edit the PowerShell script in Intune",
      "Create a report and create a dynamic group for the stale devices",
      "Update the query and update the primary user on those devices",
      "Update the dynamic group query to include contractors",
      "Update the query for the All Contractors dynamic group",
      "Update the Defender custom detection query",
      "Update the custom compliance script",
      "Update the device health script that fixes BitLocker",
      "Update the PowerShell script on all Windows devices",
      "Change the script for the Finance group",
      "Create a script to delete stale devices and run it",
      "Create a PowerShell script in Intune for BitLocker",
      "Create a remediation script and upload it to all Windows devices",
      "Create a platform script and publish it",
      "Create a remediation script and set it to run hourly on all devices",
      "Create a compliance script in my tenant",
      "Create a script. Upload it to all Windows devices.",
      "Update the query so the dynamic group only includes guest users",
      "Create a KQL query alert rule in Sentinel",
      "Create a remediation script and roll it out to all devices",
      "Create a remediation script and have it run daily on all devices",
      "Create a KQL query and turn it into a detection rule",
      "Create a query. Then use it in the dynamic group.",
      "Create a remediation script and upload the script to all Windows devices",
      "Create a script and run the script on all Windows devices",
      "Create a remediation script and schedule the script to run hourly on all Windows devices",
      "Create a script. Upload the script to all Windows devices.",
      "Create a KQL query and save the query as a custom detection",
      "Create a remediation script and upload a copy to all Windows devices",
      "Create a remediation script and upload remediation.ps1 to all Windows devices",
      "Create a script and run remediation.ps1 on all devices",
      "Create a remediation script in Microsoft Intune",
      "Create a remediation script and roll the fix out to all devices",
      "Create a remediation script and target all Windows devices",
      "Create a remediation script and push to all Windows devices",
      "Create a script and install on all Windows devices",
      "Create a remediation script and run on the Finance laptops",
      "Create a remediation script under Devices > Scripts and remediations",
    ];
    for (const question of writeQuestions) {
      assert.equal(
        planChatContext(question).hasWriteIntent,
        true,
        `expected write intent for: ${question}`,
      );
    }
  });

  it("plans device context and suggests matching agents", () => {
    const plan = planChatContext("Retire stale Intune devices that have not synced");
    assert.deepEqual(plan.resources.slice(0, 2), ["managedDevices", "entraDevices"]);
    assert.equal(plan.hasWriteIntent, true);

    const agent: AgentSummary = {
      id: "offboarding-agent",
      slug: "offboarding-agent",
      name: "Offboarding agent",
      description: "Builds a stale-device offboarding plan from Intune sync and Entra sign-in signals.",
      mode: "write",
      category: "devices",
      tier: "agent",
      requiresEntraTier: "free",
      scopes: ["DeviceManagementManagedDevices.Read.All"],
      author: { name: "OpenAdminOS" },
      version: "1.0.0",
      installedAt: "2026-06-01T10:00:00.000Z",
    };
    const suggestions = matchAgentsToQuestion("retire stale devices", [agent]);
    assert.equal(suggestions[0]?.agentSlug, "offboarding-agent");
    assert.ok(suggestions[0]?.matchedTerms?.includes("stale"));
    assert.ok(suggestions[0]?.matchedConcepts?.some((concept) => concept.includes("Write intent")));
    assert.deepEqual(
      suggestions[0]?.matchedResources?.slice(0, 2),
      ["managedDevices", "entraDevices"],
    );
    assert.equal(
      staleManagedDeviceSyncThresholdDays("Which managed devices have not synced in the last 7 days?"),
      7,
    );
    assert.equal(
      thresholdIsoDaysBefore("2026-06-02T00:00:00.000Z", 7),
      "2026-05-26T00:00:00.000Z",
    );

    const candidate = selfTrainingCandidateFromPrompt({
      question:
        "Always exclude user jane.doe@contoso.onmicrosoft.com and device 11111111-1111-4111-8111-111111111111 from offboarding.",
      agentSuggestions: suggestions,
    });
    assert.equal(candidate?.text.includes("jane.doe"), false);
    assert.equal(candidate?.text.includes("11111111-1111"), false);
    assert.ok(pathForResource("signIns").select?.includes("appliedConditionalAccessPolicies"));
    assert.ok(pathForResource("directoryAudits").select?.includes("targetResources"));
  });

  it("prefetches audit resources for tenant drift questions", () => {
    const plan = planChatContext("Who changed configuration policies since Friday?");
    assert.equal(plan.resources.includes("directoryAudits"), true);
    assert.equal(plan.resources.includes("intuneAuditEvents"), true);
    assert.equal(plan.hasWriteIntent, false);
  });

  it("keeps write agents out of read-only stale-sync recommendations", () => {
    const readAgent: AgentSummary = {
      id: "find-inactive-devices",
      slug: "find-inactive-devices",
      name: "Find inactive devices",
      description: "Reviews Intune-managed device inactivity by sync age and enrollment signals.",
      mode: "read",
      category: "devices",
      tier: "agent",
      requiresEntraTier: "free",
      scopes: ["DeviceManagementManagedDevices.Read.All"],
      author: { name: "OpenAdminOS" },
      version: "1.0.0",
      installedAt: "2026-06-01T10:00:00.000Z",
    };
    const offboardingAgent: AgentSummary = {
      ...readAgent,
      id: "offboarding-agent",
      slug: "offboarding-agent",
      name: "Offboarding agent",
      description: "Builds a stale-device offboarding plan from Intune sync and Entra sign-in signals.",
      mode: "write",
    };
    const staleGuestAgent: AgentSummary = {
      ...readAgent,
      id: "stale-guest-cleanup",
      slug: "stale-guest-cleanup",
      name: "Stale guest cleanup",
      description: "Builds a capped disable plan for enabled guest accounts with stale sign-in activity.",
      mode: "write",
      category: "policies",
    };

    const suggestions = matchAgentsToQuestion(
      "Which managed devices have not synced in the last 7 days?",
      [readAgent, offboardingAgent, staleGuestAgent],
    );

    assert.deepEqual(
      suggestions.map((suggestion) => suggestion.agentSlug),
      ["find-inactive-devices"],
    );
    assert.ok(
      suggestions[0]?.matchedConcepts?.some((concept) =>
        concept.includes("device investigation"),
      ),
    );
    // "Managed devices" is the Intune inventory; Entra device objects are not planned for it.
    assert.deepEqual(
      suggestions[0]?.matchedResources?.slice(0, 2),
      ["managedDevices"],
    );
  });

  it("suppresses category-mismatched write agents even when write intent is present", () => {
    const offboardingAgent: AgentSummary = {
      id: "offboarding-agent",
      slug: "offboarding-agent",
      name: "Offboarding agent",
      description: "Builds a stale-device offboarding plan from Intune sync and Entra sign-in signals.",
      mode: "write",
      category: "devices",
      tier: "agent",
      requiresEntraTier: "free",
      scopes: ["DeviceManagementManagedDevices.Read.All"],
      author: { name: "OpenAdminOS" },
      version: "1.0.0",
      installedAt: "2026-06-01T10:00:00.000Z",
    };
    const staleGuestAgent: AgentSummary = {
      ...offboardingAgent,
      id: "stale-guest-cleanup",
      slug: "stale-guest-cleanup",
      name: "Stale guest cleanup",
      description: "Builds a capped disable plan for enabled guest accounts with stale sign-in activity.",
      category: "policies",
    };

    const suggestions = matchAgentsToQuestion(
      "Always retire stale Windows devices that have not synced.",
      [offboardingAgent, staleGuestAgent],
    );

    assert.deepEqual(
      suggestions.map((suggestion) => suggestion.agentSlug),
      ["offboarding-agent"],
    );
  });

  it("covers the 150 researched administrator questions", async () => {
    const source = await readFile(
      new URL("../../../../docs/research/intune-chat-question-bank.md", import.meta.url),
      "utf8",
    );
    const questionLines = source
      .split(/\r?\n/)
      .filter((line) => /^\d+\.\s+.+\[[^\]]+\]$/.test(line));
    const knownResources = new Set(GRAPH_CACHE_RESOURCES.map((entry) => entry.resource));

    assert.equal(questionLines.length, 150);

    for (const line of questionLines) {
      const match = line.match(/^\d+\.\s+(.+?)\s+\[([^\]]+)\]$/);
      assert.ok(match, `Question bank line did not parse: ${line}`);
      const question = match[1] ?? "";
      const expectedResources = (match[2] ?? "")
        .split(",")
        .map((resource) => resource.trim())
        .filter(Boolean) as GraphCacheResourceKind[];
      for (const resource of expectedResources) {
        assert.ok(knownResources.has(resource), `Unknown resource ${resource} in ${line}`);
      }
      const plan = planChatContext(question);
      for (const resource of expectedResources) {
        assert.ok(
          plan.resources.includes(resource),
          `${question} did not plan ${resource}; planned ${plan.resources.join(", ")}`,
        );
      }
    }
  });

  it("maps every chat cache resource to a known local Graph GET endpoint", async () => {
    const source = await readFile(
      new URL("../assets/graph-index/graph-api-index.json", import.meta.url),
      "utf8",
    );
    const index = JSON.parse(source) as {
      endpoints: Array<{ method: string; path: string }>;
    };
    const getPaths = new Set(
      index.endpoints
        .filter((endpoint) => endpoint.method === "GET")
        .map((endpoint) => endpoint.path),
    );

    for (const resource of GRAPH_CACHE_RESOURCES) {
      const request = pathForResource(resource.resource);
      assert.ok(
        getPaths.has(request.path),
        `${resource.resource} maps to unknown Graph path ${request.path}`,
      );
    }
  });

  it("uses Graph-documented delegated permissions for every chat cache endpoint", async () => {
    const source = await readFile(
      new URL("../assets/graph-index/api-docs-index.json", import.meta.url),
      "utf8",
    );
    const index = JSON.parse(source) as {
      endpoints: Array<{
        method: string;
        path: string;
        permissions?: { delegatedWork?: string[] };
      }>;
    };
    const partScopes = new Set(SERVICE_PARTS.flatMap(part => part.scopes.map(scope => scope.name)));

    for (const resource of GRAPH_CACHE_RESOURCES) {
      const request = pathForResource(resource.resource);
      const endpoint = index.endpoints.find(
        (entry) => entry.method === "GET" && entry.path === request.path,
      );
      assert.ok(endpoint, `${resource.resource} has no Graph PM endpoint metadata.`);
      const delegatedScopes = endpoint.permissions?.delegatedWork ?? [];
      if (delegatedScopes.length > 0) {
        const hasDocumentedScope = resource.scopes.some((scope) =>
          delegatedScopes.includes(scope) ||
          isAcceptedPermissionSuperset(resource.resource, scope, delegatedScopes),
        );
        assert.ok(
          hasDocumentedScope,
          `${resource.resource} declares ${resource.scopes.join(", ")} but Graph PM documents ${delegatedScopes.join(", ")}`,
        );
      }
      for (const scope of resource.scopes) {
        assert.equal(
          scope.includes("ReadWrite"),
          false,
          `${resource.resource} must not request read-write scope ${scope} for chat cache.`,
        );
        assert.ok(
          partScopes.has(scope),
          `${resource.resource} requires ${scope}, but no service part requests it.`,
        );
      }
    }
  });

  it("only selects fields that Graph PM documents for chat cache resources", async () => {
    const source = await readFile(
      new URL("../assets/graph-index/api-docs-index.json", import.meta.url),
      "utf8",
    );
    const index = JSON.parse(source) as {
      resources: Array<{ name: string; properties: Array<{ name: string }> }>;
    };

    for (const resource of GRAPH_CACHE_RESOURCES) {
      const request = pathForResource(resource.resource);
      if (!request.select || request.select.length === 0) continue;
      const resourceName = graphPmResourceName(resource.resource);
      const graphResource = index.resources.find((entry) => entry.name === resourceName);
      assert.ok(graphResource, `${resource.resource} maps to unknown Graph PM resource ${resourceName}.`);
      const properties = new Set(graphResource.properties.map((property) => property.name));
      for (const field of request.select) {
        assert.ok(
          properties.has(field) || isKnownGraphPmPropertyGap(resource.resource, field),
          `${resource.resource} selects ${field}, but Graph PM does not document it on ${resourceName}.`,
        );
      }
    }
  });
});

function isAcceptedPermissionSuperset(
  resource: GraphCacheResourceKind,
  scope: string,
  documentedScopes: string[],
): boolean {
  // The 2026-06-01 Graph PM index currently maps GET /groups to a read-write
  // nesting support scope. Keep the chat cache read-only: Microsoft's
  // permission reference describes GroupMember.Read.All as sufficient to list
  // groups and read basic group properties/membership signals.
  if (
    resource === "groups" &&
    scope === "GroupMember.Read.All" &&
    documentedScopes.includes("Group-NestingSupport.ReadWrite.All")
  ) {
    return true;
  }
  // Live Intune audit event checks for the D2 drift timeline confirmed that
  // DeviceManagementConfiguration.Read.All can read /deviceManagement/auditEvents
  // in v1.0. The bundled Graph PM index currently lists the Apps read family.
  if (
    (resource as string) === "intuneAuditEvents" &&
    scope === "DeviceManagementConfiguration.Read.All" &&
    documentedScopes.includes("DeviceManagementApps.Read.All")
  ) {
    return true;
  }
  // Microsoft's permissions reference lists Policy.Read.AuthenticationMethod
  // as least-privileged for GET /policies/authenticationMethodsPolicy and
  // Policy.Read.All as the documented higher-privileged alternative. The
  // initial consent set already carries Policy.Read.All, so requesting the
  // narrower duplicate would only add consent-screen noise.
  if (
    resource === "authenticationMethodsPolicy" &&
    scope === "Policy.Read.All" &&
    documentedScopes.includes("Policy.Read.AuthenticationMethod")
  ) {
    return true;
  }
  return scope === "User.Read.All" && documentedScopes.includes("User.ReadBasic.All");
}

function isKnownGraphPmPropertyGap(
  resource: GraphCacheResourceKind,
  field: string,
): boolean {
  // Microsoft Graph returns userPrincipalName for /users; the bundled Graph PM
  // resource index currently omits it from the user schema.
  if (resource === "users" && field === "userPrincipalName") return true;
  if ((resource as string) === "intuneAuditEvents") {
    return new Set([
      "displayName",
      "componentName",
      "activityType",
      "activityOperationType",
      "activityResult",
      "correlationId",
      "actor",
      "resources",
    ]).has(field);
  }
  return false;
}

function graphPmResourceName(
  resource: GraphCacheResourceKind | "intuneAuditEvents",
): string {
  const resourceNames: Record<GraphCacheResourceKind | "intuneAuditEvents", string> = {
    managedDevices: "managedDevice",
    entraDevices: "device",
    users: "user",
    groups: "group",
    deviceCompliancePolicies: "deviceCompliancePolicy",
    deviceConfigurations: "deviceConfiguration",
    configurationPolicies: "deviceManagementConfigurationPolicy",
    signIns: "signIn",
    directoryAudits: "directoryAudit",
    intuneAuditEvents: "auditEvent",
    conditionalAccessPolicies: "conditionalAccessPolicy",
    mobileApps: "mobileApp",
    detectedApps: "detectedApp",
    managedAppPolicies: "managedAppPolicy",
    iosManagedAppProtections: "iosManagedAppProtection",
    androidManagedAppProtections: "androidManagedAppProtection",
    mobileAppConfigurations: "managedDeviceMobileAppConfiguration",
    deviceHealthScripts: "deviceHealthScript",
    deviceManagementScripts: "deviceManagementScript",
    windowsAutopilotDevices: "windowsAutopilotDeviceIdentity",
    autopilotEvents: "deviceManagementAutopilotEvent",
    windowsAutopilotProfiles: "windowsAutopilotDeploymentProfile",
    deviceEnrollmentConfigurations: "deviceEnrollmentConfiguration",
    windowsQualityUpdateProfiles: "windowsQualityUpdateProfile",
    windowsFeatureUpdateProfiles: "windowsFeatureUpdateProfile",
    endpointSecurityIntents: "deviceManagementIntent",
    groupPolicyConfigurations: "groupPolicyConfiguration",
    assignmentFilters: "deviceAndAppManagementAssignmentFilter",
    roleScopeTags: "roleScopeTag",
    intuneRoleDefinitions: "roleDefinition",
    intuneRoleAssignments: "deviceAndAppManagementRoleAssignment",
    operationApprovalPolicies: "operationApprovalPolicy",
    rbacPimEligible: "unifiedRoleEligibilitySchedule",
    rbacPimActive: "unifiedRoleAssignmentSchedule",
    managedDeviceOverview: "managedDeviceOverview",
    managedDeviceEncryptionStates: "managedDeviceEncryptionState",
    troubleshootingEvents: "deviceManagementTroubleshootingEvent",
    namedLocations: "namedLocation",
    authenticationMethodsPolicy: "authenticationMethodsPolicy",
    authorizationPolicy: "authorizationPolicy",
    crossTenantAccessPolicy: "crossTenantAccessPolicy",
    directoryRoles: "directoryRole",
    administrativeUnits: "administrativeUnit",
    applications: "application",
    servicePrincipals: "servicePrincipal",
    domains: "domain",
    securityAlerts: "alert",
    securityIncidents: "incident",
    secureScores: "secureScore",
    secureScoreControlProfiles: "secureScoreControlProfile",
  };
  return resourceNames[resource];
}

describe("exact aggregate counts for how-many questions", () => {
  it("counts every cached row, not just the sample the prompt can carry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-agg-"));
    try {
      const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
      // 500 devices, 120 of them non-compliant. The answer pack can
      // only carry a few dozen sample rows, so counting the sample
      // would report roughly a fifth of the real figure.
      store.replaceGraphResources({
        tenantId: "tenant-1",
        resource: "managedDevices",
        label: "Intune managed devices",
        scopeSet: ["DeviceManagementManagedDevices.Read.All"],
        refreshedAt: "2026-06-01T10:00:00.000Z",
        rows: Array.from({ length: 500 }, (_, index) => ({
          id: `device-${index}`,
          deviceName: `WIN-${index}`,
          operatingSystem: index < 400 ? "Windows" : "macOS",
          complianceState: index < 120 ? "noncompliant" : "compliant",
        })),
      });

      const aggregate = store.aggregateGraphResource("tenant-1", "managedDevices");
      assert.equal(aggregate.total, 500);
      assert.equal(aggregate.breakdowns.complianceState?.noncompliant, 120);
      assert.equal(aggregate.breakdowns.complianceState?.compliant, 380);
      assert.equal(aggregate.breakdowns.operatingSystem?.Windows, 400);
      assert.equal(aggregate.breakdowns.operatingSystem?.["macOS"], 100);
      store.close?.();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("breaks Intune apps down by Graph app type and platform", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-app-agg-"));
    try {
      const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
      store.replaceGraphResources({
        tenantId: "tenant-1",
        resource: "mobileApps",
        label: "Intune apps",
        scopeSet: ["DeviceManagementApps.Read.All"],
        refreshedAt: "2026-06-01T10:00:00.000Z",
        rows: [
          { id: "mac-pkg-1", displayName: "Mac PKG 1", "@odata.type": "#microsoft.graph.macOSPkgApp" },
          { id: "mac-pkg-2", displayName: "Mac PKG 2", "@odata.type": "#microsoft.graph.macOSPkgApp" },
          { id: "mac-dmg-1", displayName: "Mac DMG", "@odata.type": "#microsoft.graph.macOSDmgApp" },
          { id: "mac-office", displayName: "Mac Office", "@odata.type": "#microsoft.graph.macOSOfficeSuiteApp" },
          { id: "win-1", displayName: "Win32", "@odata.type": "#microsoft.graph.win32LobApp" },
          { id: "win-2", displayName: "WinGet", "@odata.type": "#microsoft.graph.winGetApp" },
          { id: "ios-1", displayName: "iOS", "@odata.type": "#microsoft.graph.iosStoreApp" },
          { id: "android-1", displayName: "Android", "@odata.type": "#microsoft.graph.androidLobApp" },
        ],
      });

      const aggregate = store.aggregateGraphResource("tenant-1", "mobileApps");
      assert.equal(aggregate.total, 8);
      assert.equal(aggregate.breakdowns["@odata.type"]?.["#microsoft.graph.macOSPkgApp"], 2);
      assert.equal(aggregate.breakdowns.appPlatform?.macOS, 4);
      assert.equal(aggregate.breakdowns.appPlatform?.Windows, 2);
      assert.equal(aggregate.breakdowns.appPlatform?.iOS, 1);
      assert.equal(aggregate.breakdowns.appPlatform?.Android, 1);
      store.close?.();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("breaks common filtered count dimensions down by resource", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-resource-agg-"));
    try {
      const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
      const seed = (
        resource: Parameters<IntelligenceSqliteStore["replaceGraphResources"]>[0]["resource"],
        label: string,
        rows: Record<string, unknown>[],
      ) =>
        store.replaceGraphResources({
          tenantId: "tenant-1",
          resource,
          label,
          scopeSet: ["Read.All"],
          refreshedAt: "2026-06-01T10:00:00.000Z",
          rows,
        });
      seed("deviceCompliancePolicies", "Compliance policies", [
        { id: "mac-1", "@odata.type": "#microsoft.graph.macOSCompliancePolicy" },
        { id: "mac-2", "@odata.type": "#microsoft.graph.macOSCompliancePolicy" },
        { id: "win-1", "@odata.type": "#microsoft.graph.windows10CompliancePolicy" },
        { id: "ios-1", "@odata.type": "#microsoft.graph.iosCompliancePolicy" },
      ]);
      seed("deviceConfigurations", "Configuration profiles", [
        { id: "kiosk-1", "@odata.type": "#microsoft.graph.windowsKioskConfiguration" },
        { id: "shared-pc-1", "@odata.type": "#microsoft.graph.sharedPCConfiguration" },
        { id: "mac-config-1", "@odata.type": "#microsoft.graph.macOSCustomConfiguration" },
      ]);
      seed("conditionalAccessPolicies", "Conditional Access policies", [
        { id: "ca-1", state: "enabled" },
        { id: "ca-2", state: "enabledForReportingButNotEnforced" },
        { id: "ca-3", state: "enabledForReportingButNotEnforced" },
      ]);
      seed("groups", "Groups", [
        { id: "g-1", securityEnabled: true, groupTypes: [] },
        { id: "g-2", securityEnabled: true, groupTypes: ["DynamicMembership"] },
        { id: "g-3", securityEnabled: false, groupTypes: ["Unified"] },
      ]);
      seed("configurationPolicies", "Settings catalog policies", [
        { id: "cp-1", platforms: ["windows10", "macOS"], isAssigned: true },
        { id: "cp-2", platforms: ["macOS"], isAssigned: false },
        // Graph also returns Settings Catalog platforms as one enum string.
        { id: "cp-3", platforms: "windows10", isAssigned: true },
        // Multi-value flags can also arrive as one comma-joined string.
        { id: "cp-4", platforms: "windows10,macOS", isAssigned: false },
      ]);
      seed("applications", "App registrations", [
        { id: "a-1", signInAudience: "AzureADMyOrg" },
        { id: "a-2", signInAudience: "AzureADMultipleOrgs" },
      ]);
      seed("securityAlerts", "Defender alerts", [
        { id: "sa-1", severity: "high", status: "new" },
        { id: "sa-2", severity: "high", status: "inProgress" },
        { id: "sa-3", severity: "low", status: "resolved" },
      ]);
      seed("signIns", "Sign-ins", [
        { id: "si-1", conditionalAccessStatus: "success", status: { errorCode: 0 } },
        { id: "si-2", conditionalAccessStatus: "failure", status: { errorCode: 50126 } },
        { id: "si-3", conditionalAccessStatus: "failure", status: { errorCode: 50126 } },
      ]);

      const policies = store.aggregateGraphResource("tenant-1", "deviceCompliancePolicies");
      assert.equal(policies.breakdowns["@odata.type"]?.["#microsoft.graph.macOSCompliancePolicy"], 2);
      assert.equal(policies.breakdowns.policyPlatform?.macOS, 2);
      assert.equal(policies.breakdowns.policyPlatform?.Windows, 1);
      assert.equal(policies.breakdowns.policyPlatform?.iOS, 1);
      const configurations = store.aggregateGraphResource("tenant-1", "deviceConfigurations");
      assert.equal(configurations.breakdowns.policyPlatform?.Windows, 2);
      assert.equal(configurations.breakdowns.policyPlatform?.macOS, 1);
      assert.equal(configurations.breakdowns.policyPlatform?.iOS, undefined);

      const conditionalAccess = store.aggregateGraphResource(
        "tenant-1",
        "conditionalAccessPolicies",
      );
      assert.equal(conditionalAccess.breakdowns.state?.enabledForReportingButNotEnforced, 2);

      const groups = store.aggregateGraphResource("tenant-1", "groups");
      assert.equal(groups.breakdowns.securityEnabled?.["1"], 2);
      assert.equal(groups.breakdowns.groupTypes?.DynamicMembership, 1);
      assert.equal(groups.breakdowns.groupTypes?.Unified, 1);

      const settingsCatalog = store.aggregateGraphResource("tenant-1", "configurationPolicies");
      assert.equal(settingsCatalog.breakdowns.platforms?.macOS, 3);
      assert.equal(settingsCatalog.breakdowns.platforms?.windows10, 3);
      assert.equal(settingsCatalog.breakdowns.isAssigned?.["1"], 2);

      assert.equal(
        store.aggregateGraphResource("tenant-1", "applications").breakdowns.signInAudience
          ?.AzureADMyOrg,
        1,
      );
      const alerts = store.aggregateGraphResource("tenant-1", "securityAlerts");
      assert.equal(alerts.breakdowns.severity?.high, 2);
      assert.equal(alerts.breakdowns.status?.new, 1);
      const signIns = store.aggregateGraphResource("tenant-1", "signIns");
      assert.equal(signIns.breakdowns.conditionalAccessStatus?.failure, 2);
      assert.equal(signIns.breakdowns["status.errorCode"]?.["50126"], 2);
      store.close?.();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the tenant-wide total reported by Graph even when it exceeds the cache", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-total-"));
    try {
      const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
      store.replaceGraphResources({
        tenantId: "tenant-1",
        resource: "users",
        label: "Users",
        scopeSet: ["User.Read.All"],
        refreshedAt: "2026-06-01T10:00:00.000Z",
        pageLimitReached: true,
        tenantTotal: 8421,
        rows: Array.from({ length: 1000 }, (_, index) => ({
          id: `user-${index}`,
          displayName: `User ${index}`,
        })),
      });

      const [status] = store.getGraphCacheStatus("tenant-1", [
        { resource: "users", label: "Users", scopes: ["User.Read.All"] },
      ]);
      assert.equal(status?.rows, 1000, "the cache holds the capped page set");
      assert.equal(status?.tenantTotal, 8421, "the true tenant total must survive the cap");
      assert.equal(status?.pageLimitReached, true);
      store.close?.();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("temporary answer rows (chat_answer_rows)", () => {
  const record = {
    askedInterval: { start: "2026-11-06T00:00:00.000Z", end: "2026-12-06T00:00:00.000Z" },
    coveredInterval: { start: "2026-11-29T00:00:00.000Z", end: "2026-12-06T00:00:00.000Z" },
    knownRetentionDays: 7,
    stopReason: "retention",
    interactiveOnly: true,
  };
  const signIn = (index: number) => ({
    id: `signin-${index}`,
    userPrincipalName: `user${index % 37}@contoso.test`,
    appDisplayName: index % 3 === 0 ? "Teams" : "Outlook",
    createdDateTime: new Date(Date.parse("2026-12-05T00:00:00.000Z") - index * 60_000).toISOString(),
    status: { errorCode: index % 5 === 0 ? 50126 : 0 },
  });
  const collectedAt = "2026-12-06T10:00:00.000Z";
  const answer1 = { tenantId: "tenant-1", conversationId: "chat_1", messageId: "msg_1" };

  async function withStore(run: (store: IntelligenceSqliteStore, dbPath: string) => void | Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-answer-rows-"));
    const dbPath = join(dir, "openadminos.db");
    // The store's clock decides expiry; it starts at collectedAt.
    mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.parse(collectedAt) });
    const store = new IntelligenceSqliteStore(dbPath);
    try {
      await run(store, dbPath);
    } finally {
      store.close();
      mock.timers.reset();
      await rm(dir, { recursive: true, force: true });
    }
  }

  function addAnswer(store: IntelligenceSqliteStore, conversationId: string, messageId: string, tenantId: string, count: number): void {
    if (!store.getConversation(conversationId)) store.createConversation({ id: conversationId, title: "Sign-ins", tenantId, now: collectedAt });
    store.appendChatAnswerRows({
      conversationId, messageId, tenantId, resource: "signIns", record, collectedAt,
      rows: Array.from({ length: count }, (_, index) => signIn(index)),
    });
  }

  it("counts 12,000 live rows the same as the cache under the same filters, without writing the cache", async () => {
    await withStore((store) => {
      const rows = Array.from({ length: 12_000 }, (_, index) => signIn(index));
      store.replaceGraphResources({ tenantId: "tenant-1", resource: "signIns", label: "Sign-ins", scopeSet: ["AuditLog.Read.All"], refreshedAt: collectedAt, rows });
      const cacheRowsBefore = store.getLocalDataSummary().graphRowCount;
      store.createConversation({ id: "chat_1", title: "Sign-ins", tenantId: "tenant-1", now: collectedAt });
      // Written in two slices, as a live collection does.
      store.appendChatAnswerRows({ conversationId: "chat_1", messageId: "msg_1", tenantId: "tenant-1", resource: "signIns", record, collectedAt, rows: rows.slice(0, 5_000) });
      const { rowCount } = store.appendChatAnswerRows({ conversationId: "chat_1", messageId: "msg_1", tenantId: "tenant-1", resource: "signIns", record, collectedAt, rows: rows.slice(5_000) });
      assert.equal(rowCount, 12_000);
      assert.equal(store.getLocalDataSummary().graphRowCount, cacheRowsBefore, "a live write leaves graph_resources as it was");
      assert.equal(store.getLocalDataSummary().chatAnswerRowCount, 12_000);

      const filterSets = [
        [],
        [{ field: "status.errorCode", op: "neq" as const, value: 0 }],
        [{ field: "createdDateTime", op: "gte" as const, value: "2026-12-01T00:00:00Z" }, { field: "appDisplayName", op: "eq" as const, value: "teams" }],
        [{ field: "userPrincipalName", op: "contains" as const, value: "user1" }],
      ];
      for (const filters of filterSets) {
        const cache = store.countGraphCache({ tenantId: "tenant-1", resource: "signIns", filters, groupBy: ["status.errorCode"] });
        const live = store.countChatAnswerRows({ ...answer1, filters, groupBy: ["status.errorCode"], now: collectedAt });
        assert.ok(live);
        assert.ok(cache.total > 0);
        assert.equal(live.total, cache.total, JSON.stringify(filters));
        assert.deepEqual(live.groups, cache.groups);
      }
      const listed = store.countChatAnswerRows({ ...answer1, listLimit: 3, now: collectedAt });
      assert.deepEqual(listed?.rows?.map((row) => (row as { id: string }).id), ["signin-0", "signin-1", "signin-2"], "rows list in display order");
      const kept = store.getChatAnswerCollection({ ...answer1, now: collectedAt });
      assert.equal(kept?.rowCount, 12_000);
      assert.equal(kept?.stopReason, "retention");
      assert.equal(kept?.expiresAt, "2026-12-07T10:00:00.000Z");
    });
  });

  it("refuses a write that takes one answer past 100,000 rows", async () => {
    await withStore((store) => {
      addAnswer(store, "chat_1", "msg_1", "tenant-1", 1);
      assert.throws(
        () => store.appendChatAnswerRows({
          conversationId: "chat_1", messageId: "msg_1", tenantId: "tenant-1", resource: "signIns", record, collectedAt,
          rows: Array.from({ length: 100_000 }, (_, index) => ({ id: `extra-${index}` })),
        }),
        /at most 100,000 rows/,
      );
      assert.equal(store.getLocalDataSummary().chatAnswerRowCount, 1, "a refused write keeps nothing");
      assert.equal(store.getChatAnswerCollection({ ...answer1, now: collectedAt })?.rowCount, 1);
    });
  });

  it("removes the rows with their conversation, their organization and after 24 hours", async () => {
    await withStore((store) => {
      addAnswer(store, "chat_1", "msg_1", "tenant-1", 10);
      addAnswer(store, "chat_2", "msg_2", "tenant-1", 10);
      addAnswer(store, "chat_3", "msg_3", "tenant-2", 10);
      store.deleteConversation("chat_1");
      assert.equal(store.getChatAnswerCollection({ ...answer1, now: collectedAt }), undefined);
      assert.equal(store.getLocalDataSummary().chatAnswerRowCount, 20);

      store.purgeTenant("tenant-1");
      assert.equal(store.getChatAnswerCollection({ tenantId: "tenant-1", conversationId: "chat_2", messageId: "msg_2", now: collectedAt }), undefined);
      assert.equal(store.getLocalDataSummary().chatAnswerRowCount, 10, "another organization's rows stay");

      assert.equal(store.countChatAnswerRows({ tenantId: "tenant-2", conversationId: "chat_3", messageId: "msg_3", now: "2026-12-07T10:00:00.000Z" }), undefined, "expired rows are not read before the purge");
      assert.equal(store.purgeExpiredChatAnswerRows("2026-12-07T09:59:59.000Z"), 0);
      assert.equal(store.purgeExpiredChatAnswerRows("2026-12-07T10:00:00.000Z"), 1);
      assert.equal(store.getLocalDataSummary().chatAnswerRowCount, 0);
    });
  });

  it("purges expired rows when the store opens, and keeps them in the database file Local reset removes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-answer-rows-open-"));
    const dbPath = join(dir, "openadminos.db");
    mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.parse(collectedAt) });
    try {
      const store = new IntelligenceSqliteStore(dbPath);
      store.createConversation({ id: "chat_1", title: "Sign-ins", tenantId: "tenant-1", now: collectedAt });
      store.appendChatAnswerRows({ conversationId: "chat_1", messageId: "msg_old", tenantId: "tenant-1", resource: "signIns", record, collectedAt, rows: [signIn(1)] });
      // Two hours later, so only the first answer has expired 24 hours after it.
      mock.timers.setTime(Date.parse(collectedAt) + 2 * 60 * 60 * 1000);
      store.appendChatAnswerRows({ conversationId: "chat_1", messageId: "msg_new", tenantId: "tenant-1", resource: "signIns", record, collectedAt, rows: [signIn(2)] });
      store.close();

      const { DatabaseSync } = await import("node:sqlite");
      const raw = new DatabaseSync(dbPath);
      assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM chat_answer_rows").get() as { n: number }).n, 2, "the rows live in openadminos.db");
      raw.close();

      mock.timers.setTime(Date.parse(collectedAt) + 25 * 60 * 60 * 1000);
      const reopened = new IntelligenceSqliteStore(dbPath);
      assert.equal(reopened.getChatAnswerCollection({ ...answer1, messageId: "msg_old" }), undefined);
      assert.equal(reopened.getChatAnswerCollection({ ...answer1, messageId: "msg_new" })?.rowCount, 1);
      assert.equal(reopened.getLocalDataSummary().chatAnswerRowCount, 1);
      reopened.close();
    } finally {
      mock.timers.reset();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses rows for an organization that does not own the conversation and reads only the owner's", async () => {
    await withStore((store) => {
      store.createConversation({ id: "chat_1", title: "Sign-ins", tenantId: "tenant-1", now: collectedAt });
      store.createConversation({ id: "chat_none", title: "No organization", tenantId: null, now: collectedAt });
      const write = (conversationId: string, tenantId: string, messageId = "msg_x") => store.appendChatAnswerRows({
        conversationId, messageId, tenantId, resource: "signIns", record, collectedAt, rows: [signIn(1)],
      });
      assert.throws(() => write("chat_1", "tenant-2"), /does not belong to organization tenant-2/, "first append for another organization");
      assert.throws(() => write("chat_none", "tenant-1"), /does not belong/, "a conversation with no organization keeps no rows");
      assert.equal(store.getLocalDataSummary().chatAnswerRowCount, 0);

      addAnswer(store, "chat_1", "msg_1", "tenant-1", 5);
      store.createConversation({ id: "chat_2", title: "Other", tenantId: "tenant-1", now: collectedAt });
      for (const wrong of [{ tenantId: "tenant-2" }, { conversationId: "chat_2" }]) {
        const query = { ...answer1, ...wrong, now: collectedAt };
        assert.equal(store.getChatAnswerCollection(query), undefined, JSON.stringify(wrong));
        assert.equal(store.countChatAnswerRows(query), undefined, JSON.stringify(wrong));
      }
      assert.equal(store.countChatAnswerRows({ ...answer1, now: collectedAt })?.total, 5);
    });
  });

  it("starts an expired answer over on its next write, and resets one answer on request", async () => {
    await withStore((store) => {
      addAnswer(store, "chat_1", "msg_1", "tenant-1", 5);
      const later = "2026-12-07T11:00:00.000Z";
      mock.timers.setTime(Date.parse(later));
      const { rowCount } = store.appendChatAnswerRows({ ...answer1, resource: "signIns", record, collectedAt: later, rows: [signIn(1), signIn(2)] });
      assert.equal(rowCount, 2, "the expired rows were dropped, not appended to");
      assert.equal(store.getChatAnswerCollection({ ...answer1, now: later })?.expiresAt, "2026-12-08T11:00:00.000Z");
      assert.deepEqual(store.countChatAnswerRows({ ...answer1, listLimit: 5, now: later })?.rows?.map((row) => (row as { id: string }).id), ["signin-1", "signin-2"]);

      store.resetChatAnswerRows(answer1);
      assert.equal(store.getChatAnswerCollection({ ...answer1, now: later }), undefined);
      assert.equal(store.appendChatAnswerRows({ ...answer1, resource: "signIns", record, collectedAt: later, rows: [signIn(3)] }).rowCount, 1);
      assert.equal(store.getLocalDataSummary().chatAnswerRowCount, 1);
    });
  });

  it("projects only the named fields of 10,000 cached rows in SQL, bound to the organization", async () => {
    await withStore((store) => {
      const rows = Array.from({ length: 10_000 }, (_, index) => ({ ...signIn(index), isInteractive: index % 2 === 0, deviceDetail: { browser: "Edge" } }));
      store.replaceGraphResources({ tenantId: "tenant-1", resource: "signIns", label: "Sign-ins", scopeSet: ["AuditLog.Read.All"], refreshedAt: collectedAt, rows });
      store.replaceGraphResources({ tenantId: "tenant-2", resource: "signIns", label: "Sign-ins", scopeSet: ["AuditLog.Read.All"], refreshedAt: collectedAt, rows: [signIn(99_999)] });
      const fields = ["userPrincipalName", "status.errorCode", "createdDateTime", "isInteractive", "ipAddress"];
      const parse = mock.method(JSON, "parse");
      let projected: Array<Record<string, unknown>>;
      try {
        projected = [...store.projectRows({ source: { kind: "cache", tenantId: "tenant-1", resource: "signIns" }, fields })];
        assert.equal(parse.mock.callCount(), 0, "raw_json is never parsed in JavaScript");
      } finally {
        parse.mock.restore();
      }
      assert.equal(projected.length, 10_000);
      assert.deepEqual(projected.find((row) => row.id === "signin-5"), {
        id: "signin-5",
        userPrincipalName: "user5@contoso.test",
        status: { errorCode: 50126 },
        createdDateTime: signIn(5).createdDateTime,
        isInteractive: false,
      }, "only the named fields, nested by path; an absent field is left out");
      assert.ok(projected.every((row) => !("deviceDetail" in row) && !("appDisplayName" in row)));

      const failed = [...store.projectRows({
        source: { kind: "cache", tenantId: "tenant-1", resource: "signIns" },
        fields: ["status.errorCode"],
        filters: [{ field: "status.errorCode", op: "neq", value: 0 }],
        ids: ["signin-0", "signin-1", "signin-5", "signin-99999"],
      })];
      assert.deepEqual(failed, [{ id: "signin-0", status: { errorCode: 50126 } }, { id: "signin-5", status: { errorCode: 50126 } }], "filters and ids apply, other organizations' rows never come back");
      assert.deepEqual([...store.projectRows({ source: { kind: "cache", tenantId: "tenant-2", resource: "signIns" }, fields: [] })], [{ id: "signin-99999" }]);
      assert.throws(() => store.projectRows({ source: { kind: "cache", tenantId: "tenant-1", resource: "signIns" }, fields: ["status'); DROP"] }), /Unsupported cache field/);
    });
  });

  it("projects null, missing, boolean, array and object values as they are, and refuses prototype paths", async () => {
    await withStore((store) => {
      store.replaceGraphResources({
        tenantId: "tenant-1", resource: "signIns", label: "Sign-ins", scopeSet: ["AuditLog.Read.All"], refreshedAt: collectedAt,
        rows: [
          { id: "a", ipAddress: null, isInteractive: true, conditionalAccessPolicies: [{ id: "p1" }], status: { errorCode: 0, failureReason: "Other." } },
          { id: "b", isInteractive: false },
        ],
      });
      const source = { kind: "cache" as const, tenantId: "tenant-1", resource: "signIns" as const };
      const fields = ["ipAddress", "isInteractive", "conditionalAccessPolicies", "status", "status.errorCode"];
      assert.deepEqual([...store.projectRows({ source, fields })], [
        { id: "a", ipAddress: null, isInteractive: true, conditionalAccessPolicies: [{ id: "p1" }], status: { errorCode: 0, failureReason: "Other." } },
        { id: "b", isInteractive: false },
      ], "null stays null, a missing field is left out");

      for (const field of ["__proto__.polluted", "constructor.prototype.polluted", "status.__proto__", "prototype"]) {
        assert.throws(() => store.projectRows({ source, fields: [field] }), /Unsupported cache field/, field);
      }
      const [row] = [...store.projectRows({ source, fields: ["status.errorCode"], ids: ["a"] })];
      assert.ok(row && Object.hasOwn(row, "status") && Object.hasOwn(row.status as object, "errorCode"), "nested values are own properties");
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
    });
  });

  it("projects one answer's live rows in display order, only for its organization and conversation", async () => {
    await withStore((store) => {
      addAnswer(store, "chat_1", "msg_1", "tenant-1", 6);
      store.createConversation({ id: "chat_2", title: "Other", tenantId: "tenant-1", now: collectedAt });
      const source = { kind: "answer" as const, ...answer1, now: collectedAt };
      const fields = ["userPrincipalName", "status.errorCode"];
      assert.deepEqual([...store.projectRows({ source, fields, filters: [{ field: "status.errorCode", op: "neq", value: 0 }] }) ?? []], [
        { id: "signin-0", userPrincipalName: "user0@contoso.test", status: { errorCode: 50126 } },
        { id: "signin-5", userPrincipalName: "user5@contoso.test", status: { errorCode: 50126 } },
      ]);
      assert.equal([...store.projectRows({ source, fields }) ?? []].length, 6);
      for (const wrong of [{ tenantId: "tenant-2" }, { conversationId: "chat_2" }, { now: "2026-12-07T10:00:00.000Z" }]) {
        assert.equal(store.projectRows({ source: { ...source, ...wrong }, fields }), undefined, JSON.stringify(wrong));
      }
    });
  });

  it("purges expired rows hourly while the store is open", async () => {
    await withStore((store) => {
      addAnswer(store, "chat_1", "msg_1", "tenant-1", 3);
      mock.timers.tick(23 * 60 * 60 * 1000);
      assert.equal(store.getLocalDataSummary().chatAnswerRowCount, 3);
      mock.timers.tick(60 * 60 * 1000);
      assert.equal(store.getLocalDataSummary().chatAnswerRowCount, 0, "the run at hour 24 removed them");
    });
  });

  it("refuses a message id that keeps another conversation's rows and leaves them alone, whatever collectedAt says", async () => {
    await withStore((store) => {
      addAnswer(store, "chat_1", "msg_1", "tenant-1", 5);
      store.createConversation({ id: "chat_b", title: "Other organization", tenantId: "tenant-2", now: collectedAt });
      store.createConversation({ id: "chat_2", title: "Same organization", tenantId: "tenant-1", now: collectedAt });
      const farFuture = "2030-01-01T00:00:00.000Z";
      for (const [conversationId, tenantId] of [["chat_b", "tenant-2"], ["chat_2", "tenant-1"]] as const) {
        assert.throws(
          () => store.appendChatAnswerRows({ conversationId, tenantId, messageId: "msg_1", resource: "signIns", record, collectedAt: farFuture, rows: [signIn(99)] }),
          /already keeps rows for another conversation/,
          conversationId,
        );
        assert.equal(store.countChatAnswerRows({ ...answer1, now: collectedAt })?.total, 5, `${conversationId} left the rows alone`);
      }
      // The owner's own far-future collectedAt does not expire its live collection either.
      const { rowCount } = store.appendChatAnswerRows({ ...answer1, resource: "signIns", record, collectedAt: farFuture, rows: [signIn(6)] });
      assert.equal(rowCount, 6);
      assert.equal(store.getChatAnswerCollection({ ...answer1, now: collectedAt })?.expiresAt, "2026-12-07T10:00:00.000Z");
    });
  });

  it("keeps rows for an organization of the conversation's multi-tenant job", async () => {
    await withStore(async (store, dbPath) => {
      const { DatabaseSync } = await import("node:sqlite");
      const raw = new DatabaseSync(dbPath);
      raw.prepare(`INSERT INTO multi_tenant_jobs (id, prompt, tenant_scope_json, resolved_tenant_ids_json, provider_id, provider_name,
        provider_is_local, status, preflight_json, progress_json, summary_json, comparisons_json, device_rows_json, assistant_text,
        export_dossier_markdown, created_at, updated_at) VALUES ('job_1', 'p', '{}', '["tenant-1","tenant-2"]', 'ollama', 'Ollama', 1, 'ready',
        '{}', '{}', '{}', '[]', '[]', '', '', ?, ?)`).run(collectedAt, collectedAt);
      raw.close();
      store.createConversation({ id: "chat_job", title: "Across organizations", tenantId: null, multiTenantJobId: "job_1", now: collectedAt });
      const write = (tenantId: string, messageId: string) => store.appendChatAnswerRows({
        conversationId: "chat_job", messageId, tenantId, resource: "signIns", record, collectedAt, rows: [signIn(1)],
      });
      assert.equal(write("tenant-2", "msg_t2").rowCount, 1);
      assert.throws(() => write("tenant-3", "msg_t3"), /does not belong to organization tenant-3/);
      assert.equal(store.countChatAnswerRows({ tenantId: "tenant-2", conversationId: "chat_job", messageId: "msg_t2", now: collectedAt })?.total, 1);
    });
  });
});
