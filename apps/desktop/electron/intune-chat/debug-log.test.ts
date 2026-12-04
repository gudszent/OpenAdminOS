import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { writeChatDebugEntry } from "./debug-log.js";

describe("chat debug log", () => {
  it("appends one JSON line per entry and writes nothing without a path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chat-debug-"));
    try {
      const path = join(dir, "trace.jsonl");
      writeChatDebugEntry({ kind: "model-call", reply: "a" }, undefined);
      await assert.rejects(readFile(path, "utf8"));
      writeChatDebugEntry({ kind: "model-call", reply: "a" }, path);
      writeChatDebugEntry({ kind: "loop-end", capReason: "iteration-cap" }, path);
      const lines = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(lines.map(line => line.kind), ["model-call", "loop-end"]);
      assert.equal(lines[0].reply, "a");
      assert.ok(typeof lines[0].at === "string");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
