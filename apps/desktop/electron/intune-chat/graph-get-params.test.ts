import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { DEFAULT_GRAPH_READ_SCOPE_NAMES, type GraphRequestInput } from "@openadminos/agent-sdk";

import { IntelligenceSqliteStore } from "./sqlite-store.js";
import { executeIntuneChatTool, type IntuneChatToolContext } from "./tools.js";

/**
 * graph_get sends the query the model wrote or none at all: a dropped key
 * or a cut value would send Graph a different query and return its rows as
 * the answer to this one.
 */
describe("graph_get query parameters", () => {
  async function withContext(run: (ctx: IntuneChatToolContext, sent: GraphRequestInput[]) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "openadminos-graph-get-params-"));
    const store = new IntelligenceSqliteStore(join(dir, "openadminos.db"));
    const sent: GraphRequestInput[] = [];
    try {
      const ctx = {
        tenantId: "tenant-1",
        store,
        grantedScopes: new Set(DEFAULT_GRAPH_READ_SCOPE_NAMES),
        graphForScopes: async () => ({
          async listManagedDevices() { return []; },
          async retireManagedDevice() { throw new Error("write should not run"); },
          async request(input: GraphRequestInput) {
            sent.push(input);
            return { value: [{ id: "user-1", displayName: "User 1" }] };
          },
        }),
        refreshResource: async () => { throw new Error("no refresh expected"); },
        getDriftTimeline: async () => { throw new Error("no drift read expected"); },
      } as unknown as IntuneChatToolContext;
      await run(ctx, sent);
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("refuses an unsupported key and names it with the supported ones", async () => {
    await withContext(async (ctx, sent) => {
      const execution = await executeIntuneChatTool(ctx, "graph_get", { path: "/users", query: { $select: "id,displayName", $expand: "manager" } });
      assert.equal(sent.length, 0, "nothing reaches Graph");
      const error = execution.trace.error ?? "";
      assert.match(error, /\$expand/);
      assert.match(error, /\$select, \$top, \$filter, \$orderby, \$count, \$search/);
      assert.match(error, /nothing was sent to Microsoft Graph/);
    });
  });

  it("refuses a $filter longer than its limit instead of cutting it", async () => {
    await withContext(async (ctx, sent) => {
      const clause = "startsWith(displayName,'A')";
      const filter = Array.from({ length: 40 }, () => clause).join(" or ");
      assert.ok(filter.length > 600);
      const execution = await executeIntuneChatTool(ctx, "graph_get", { path: "/users", query: { $filter: filter } });
      assert.equal(sent.length, 0, "nothing reaches Graph");
      const error = execution.trace.error ?? "";
      assert.match(error, /\$filter/);
      assert.match(error, new RegExp(`${filter.length} characters`));
      assert.match(error, /limit is 600/);
    });
  });

  it("refuses another query value longer than its limit", async () => {
    await withContext(async (ctx, sent) => {
      const select = Array.from({ length: 40 }, (_, index) => `extensionAttribute${index}`).join(",");
      assert.ok(select.length > 300);
      const execution = await executeIntuneChatTool(ctx, "graph_get", { path: "/users", query: { $select: select } });
      assert.equal(sent.length, 0, "nothing reaches Graph");
      assert.match(execution.trace.error ?? "", /\$select is \d+ characters; the limit is 300/);
    });
  });

  it("sends supported keys within their limits unchanged and still caps $top", async () => {
    await withContext(async (ctx, sent) => {
      const filter = "x".repeat(590);
      const execution = await executeIntuneChatTool(ctx, "graph_get", { path: "/users", query: { $filter: filter, $top: 500, $count: true } });
      assert.equal(execution.trace.error, undefined);
      assert.equal(sent[0]?.query?.$filter, filter);
      assert.equal(sent[0]?.query?.$top, "50");
      assert.equal(sent[0]?.query?.$count, "true");
    });
  });
});
