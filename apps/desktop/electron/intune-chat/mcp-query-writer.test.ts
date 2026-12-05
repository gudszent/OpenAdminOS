import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildMcpQueryWriterPrompt, MCP_QUERY_WRITER_SYSTEM } from "./mcp-query-writer.js";
import { MCP_ARG_STRING_LIMIT, MCP_ARGS_LIMIT, type McpChatTool } from "./tools.js";

function tool(properties: Record<string, unknown>, serverName = "Microsoft Learn"): McpChatTool {
  return {
    name: "mcp_learn_search" as McpChatTool["name"],
    serverId: "learn",
    serverName,
    host: "learn.example",
    tool: "search",
    description: "Search the documentation.",
    inputSchema: { type: "object", properties },
  };
}

const result = (serverName: string, index: number) => ({ serverName, title: `${serverName} result ${index}`, url: `https://${serverName.toLowerCase().replace(/\s+/g, "-")}.example/${index}` });

describe("The MCP query writer prompt", () => {
  it("shows the newest results of the tool's own server when more arrived than fit", () => {
    // Three calls of ten results each: two of another server, then one of this tool's server.
    const earlierResults = [
      ...Array.from({ length: 20 }, (_, index) => result("Roadmap", index)),
      ...Array.from({ length: 10 }, (_, index) => result("Microsoft Learn", index)),
    ];
    const prompt = buildMcpQueryWriterPrompt({ question: "How does the grace period work?", tool: tool({ url: { type: "string" } }), earlierResults, sentQueries: [] });
    for (let index = 0; index < 10; index += 1) assert.ok(prompt.includes(`https://microsoft-learn.example/${index}"`), `own result ${index} is listed`);
    // The room left goes to the newest results of other servers.
    assert.ok(prompt.includes("https://roadmap.example/19") && !prompt.includes('https://roadmap.example/9"'));
    assert.equal(prompt.match(/"url":"https/g)?.length, 20);
    // Arrival order is kept.
    assert.ok(prompt.indexOf("https://roadmap.example/19") < prompt.indexOf("https://microsoft-learn.example/0"));
  });

  it("keeps the newest results when one server returned more than fit", () => {
    const earlierResults = Array.from({ length: 30 }, (_, index) => result("Microsoft Learn", index));
    const prompt = buildMcpQueryWriterPrompt({ question: "Read the article.", tool: tool({ url: { type: "string" } }), earlierResults, sentQueries: [] });
    assert.ok(prompt.includes("https://microsoft-learn.example/29") && prompt.includes('https://microsoft-learn.example/10"'));
    assert.ok(!prompt.includes('https://microsoft-learn.example/9"'));
  });

  it("states the limits OpenAdminOS enforces on the params", () => {
    const prompt = buildMcpQueryWriterPrompt({ question: "How does the grace period work?", tool: tool({ query: { type: "string" } }), earlierResults: [], sentQueries: [] });
    assert.ok(prompt.includes(`longer than ${MCP_ARG_STRING_LIMIT} characters`));
    assert.ok(prompt.includes("more than 20 values"));
    assert.ok(prompt.includes(`exceed ${MCP_ARGS_LIMIT.toLocaleString("en-US")} characters`));
  });

  it("gives the query example only to a tool that takes a query", () => {
    const example = '{"query":"Intune compliance policy grace period"}';
    assert.ok(!MCP_QUERY_WRITER_SYSTEM.includes('"query"'));
    assert.ok(buildMcpQueryWriterPrompt({ question: "How does it work?", tool: tool({ query: { type: "string" } }), earlierResults: [], sentQueries: [] }).endsWith(`Params JSON, for example ${example}:`));
    const byId = buildMcpQueryWriterPrompt({ question: "Read KB5031234.", tool: tool({ kb_id: { type: "string" } }), earlierResults: [], sentQueries: [] });
    assert.ok(byId.endsWith("Params JSON:") && !byId.includes(example));
  });
});
