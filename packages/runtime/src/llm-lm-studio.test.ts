import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import {
  classifyLmStudioEndpoint,
  createLmStudioLlm,
  parseLmStudioContextOverflow,
  probeLmStudioLlm,
  readLmStudioLoadedContextWindow,
} from "./llm-lm-studio.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSummary } from "@openadminos/agent-sdk";
import { createQueuedRun, executeRun } from "./index.js";

describe("classifyLmStudioEndpoint", () => {
  it("treats loopback endpoints as local", () => {
    for (const endpoint of [
      "http://localhost:1234/v1",
      "http://localhost.:1234/v1",
      "http://127.0.0.1:1234/v1",
      "http://127.42.0.9:1234/v1",
      "http://[::1]:1234/v1",
      "http://[0:0:0:0:0:0:0:1]:1234/v1",
      "http://[::ffff:127.0.0.1]:1234/v1",
    ]) {
      assert.equal(classifyLmStudioEndpoint(endpoint).isLocal, true, endpoint);
    }
  });

  it("treats LAN, internet, wildcard, and invalid endpoints as external", () => {
    for (const endpoint of [
      "http://192.168.1.10:1234/v1",
      "http://10.0.0.5:1234/v1",
      "https://lmstudio.example.com/v1",
      "http://0.0.0.0:1234/v1",
      "notaurl",
      "",
    ]) {
      assert.equal(classifyLmStudioEndpoint(endpoint).isLocal, false, endpoint);
    }
  });
});

describe("probeLmStudioLlm", () => {
  it("reads OpenAI-compatible model ids from /models", async () => {
    await withFetch(async (input) => {
      assert.equal(String(input), "http://127.0.0.1:1234/v1/models");
      return jsonResponse({
        data: [{ id: "local-model-a" }, { id: "local-model-b" }],
      });
    }, async () => {
      const probe = await probeLmStudioLlm();

      assert.equal(probe.ready, true);
      assert.equal(probe.status, "connected");
      assert.deepEqual(probe.models, ["local-model-a", "local-model-b"]);
      assert.equal(probe.defaultModel, "local-model-a");
      assert.equal(probe.isLocal, true);
    });
  });
});

describe("probeLmStudioLlm reads an unexpected list as a failed check", () => {
  it("does not read a non-array data field as an empty server", async () => {
    await withFetch(async () => jsonResponse({ data: { id: "x" } }), async () => {
      const probe = await probeLmStudioLlm();
      assert.equal(probe.status, "error");
      assert.equal(probe.detail, "LM Studio on http://127.0.0.1:1234/v1 answered with a response OpenAdminOS could not read (HTTP 200). Check that the endpoint serves the LM Studio model list, then try again.");
    });
  });
});

describe("createLmStudioLlm", () => {
  it("sends a response schema as json_schema response_format", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    await withFetch(async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({ model: "local-model-a", choices: [{ message: { content: "{}" } }] });
    }, async () => {
      const schema = { type: "object", properties: { final: { const: true } } };
      await createLmStudioLlm({ defaultModel: "local-model-a" }).complete({ prompt: "p", responseSchema: schema });
      assert.deepEqual(capturedBody?.response_format, { type: "json_schema", json_schema: { name: "reply", strict: true, schema } });
    });
  });

  it("asks a reasoning model to answer without reasoning first", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    await withFetch(async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({ model: "local-model-a", choices: [{ message: { content: "6" } }] });
    }, async () => {
      await createLmStudioLlm({ defaultModel: "local-model-a" }).complete({ prompt: "p" });
      assert.deepEqual(capturedBody?.chat_template_kwargs, { enable_thinking: false });
      // Not with reasoning_effort: Qwen4's template refuses the pair.
      assert.equal(capturedBody?.reasoning_effort, undefined);
    });
  });

  it("sends the request again without the reasoning fields when the server refuses them, and leaves them out after", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    await withFetch(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if ("chat_template_kwargs" in body) return new Response(JSON.stringify({ error: { message: "Unrecognized request argument supplied: chat_template_kwargs" } }), { status: 400, headers: { "content-type": "application/json" } });
      return jsonResponse({ model: "m", choices: [{ message: { content: "OK" } }] });
    }, async () => {
      const llm = createLmStudioLlm({ endpoint: "http://127.0.0.1:1299/v1", defaultModel: "m" });
      assert.equal((await llm.complete({ prompt: "p" })).text, "OK");
      assert.equal((await llm.complete({ prompt: "p" })).text, "OK");
      assert.deepEqual(bodies.map(body => "chat_template_kwargs" in body), [true, false, false]);
    });
  });

  it("sends the request again without the reasoning field when the chat template fails on it", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    await withFetch(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if ("chat_template_kwargs" in body) return new Response(JSON.stringify({ error: { code: 500, message: "Jinja Exception: Conflicting thinking settings", type: "server_error" } }), { status: 500, headers: { "content-type": "application/json" } });
      return jsonResponse({ model: "m", choices: [{ message: { content: "OK" } }] });
    }, async () => {
      assert.equal((await createLmStudioLlm({ endpoint: "http://127.0.0.1:1298/v1", defaultModel: "m" }).complete({ prompt: "p" })).text, "OK");
      assert.deepEqual(bodies.map(body => "chat_template_kwargs" in body), [true, false]);
    });
  });

  it("keeps reasoning out of the answer, and fails with its own cause when there is no answer", async () => {
    const llm = createLmStudioLlm({ defaultModel: "local-model-a" });
    await withFetch(async () => jsonResponse({ model: "local-model-a", choices: [{ message: { content: "<think>count the sides</think>6" } }] }), async () => {
      assert.equal((await llm.complete({ prompt: "p" })).text, "6");
    });
    await withFetch(async () => jsonResponse({ model: "local-model-a", choices: [{ message: { content: "", reasoning_content: "still thinking" }, finish_reason: "length" }] }), async () => {
      await assert.rejects(llm.complete({ prompt: "p" }), (error: Error) => error.name === "ReasoningWithoutAnswerError" && /at the token limit while it was still reasoning/.test(error.message));
    });
    await withFetch(async () => {
      const encoder = new TextEncoder();
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"hmm"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } });
    }, async () => {
      await assert.rejects(async () => { for await (const _chunk of llm.stream({ prompt: "p" })) { /* drain */ } }, (error: Error) => error.name === "ReasoningWithoutAnswerError");
    });
  });

  it("posts chat completions with system and user messages", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    await withFetch(async (_input, init) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        model: "local-model-a",
        choices: [{ message: { content: "OK" } }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      });
    }, async () => {
      const llm = createLmStudioLlm({ defaultModel: "local-model-a" });
      const completion = await llm.complete({
        system: "System text",
        prompt: "User text",
        maxTokens: 12,
      });

      assert.equal(completion.text, "OK");
      assert.equal(completion.model, "local-model-a");
      assert.deepEqual(completion.tokenUsage, {
        promptTokens: 2,
        completionTokens: 1,
        totalTokens: 3,
      });
      assert.equal(capturedBody?.model, "local-model-a");
      assert.equal(capturedBody?.stream, false);
      assert.equal(capturedBody?.max_tokens, 12);
      assert.deepEqual(capturedBody?.messages, [
        { role: "system", content: "System text" },
        { role: "user", content: "User text" },
      ]);
    });
  });

  it("parses SSE chat-completion chunks", async () => {
    await withFetch(async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"model":"local-model-a","choices":[{"delta":{"content":"O"}}]}\n\n',
            ),
          );
          controller.enqueue(
            encoder.encode(
              'data: {"model":"local-model-a","choices":[{"delta":{"content":"K"}}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\n',
            ),
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }, async () => {
      const llm = createLmStudioLlm({ defaultModel: "local-model-a" });
      const chunks = [];
      for await (const chunk of llm.stream({ prompt: "Reply OK" })) {
        chunks.push(chunk);
      }

      assert.equal(chunks.at(0)?.delta, "O");
      assert.equal(chunks.at(1)?.accumulated, "OK");
      assert.equal(chunks.at(-1)?.done, true);
      assert.deepEqual(chunks.at(-1)?.tokenUsage, {
        promptTokens: 2,
        completionTokens: 1,
        totalTokens: 3,
      });
    });
  });
});

async function withFetch(
  fetchImpl: typeof fetch,
  run: () => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

interface FakeRequest {
  method: string;
  url: string;
  body: string;
}

interface FakeLmStudio {
  endpoint: string;
  requests: FakeRequest[];
  close: () => Promise<void>;
}

/** A local HTTP server standing in for LM Studio; `handle` answers each request. */
async function fakeLmStudio(
  handle: (req: FakeRequest, res: ServerResponse) => void,
): Promise<FakeLmStudio> {
  const requests: FakeRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    req.on("data", (part) => (body += part));
    req.on("end", () => {
      const entry = { method: req.method ?? "", url: req.url ?? "", body };
      requests.push(entry);
      handle(entry, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const OLD_OVERFLOW =
  "<LM Studio error> Trying to keep the first 15857 tokens when context the overflows. However, the model is loaded with context length of only 4096 tokens, which is not enough. Try to load the model with a larger context length, or provide a shorter input. Error Data: n/a, Additional Data: n/a";
const NEW_OVERFLOW =
  "The number of tokens to keep from the initial prompt is greater than the context length. Try to load the model with a larger context length, or provide a shorter input. Error Data: n/a, Additional Data: n/a";

function v1Models(model: string, loaded: number, max: number) {
  return {
    models: [
      { type: "llm", key: "other/model", loaded_instances: [], max_context_length: 8192 },
      {
        type: "llm",
        key: model,
        loaded_instances: [{ id: model, config: { context_length: loaded, eval_batch_size: 512 } }],
        max_context_length: max,
      },
    ],
  };
}

describe("LM Studio context length too small", () => {
  const collect = async (llm: ReturnType<typeof createLmStudioLlm>, opts: Parameters<typeof llm.complete>[0]) => {
    let text = "";
    for await (const chunk of llm.stream!(opts)) text = chunk.accumulated;
    return text;
  };

  it("sends a request that fits unchanged and makes no other call", async () => {
    const server = await fakeLmStudio((req, res) => {
      const body = JSON.parse(req.body) as { stream: boolean };
      if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"model":"qwen3-8b","choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
        return;
      }
      sendJson(res, 200, { model: "qwen3-8b", choices: [{ message: { content: "OK" } }] });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      assert.equal((await llm.complete({ prompt: "hi", system: "sys", maxTokens: 64 })).text, "OK");
      assert.equal(await collect(llm, { prompt: "hi", maxTokens: 64 }), "OK");
      assert.deepEqual(server.requests.map((r) => `${r.method} ${r.url}`), ["POST /v1/chat/completions", "POST /v1/chat/completions"]);
      assert.deepEqual(JSON.parse(server.requests[0]!.body), {
        model: "qwen3-8b",
        messages: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }],
        stream: false,
        max_tokens: 64,
        chat_template_kwargs: { enable_thinking: false },
      });
    } finally {
      await server.close();
    }
  });

  it("names both token counts and the size to load with, from the 0.3 error", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models("qwen3-8b", 4096, 32768));
      sendJson(res, 400, { error: OLD_OVERFLOW });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), (error: Error) => {
        assert.match(error.message, /^LM Studio context length too small: This request needs 15,857 tokens of context, but qwen3-8b is loaded in LM Studio with a context length of 4,096\./);
        assert.match(error.message, /Raise Context Length to at least 20,480 \(qwen3-8b supports up to 32,768\)/);
        assert.match(error.message, /in the model's load settings in LM Studio \(My Models, or the loaded model in the Developer tab\) and reload it, then re-run\./);
        assert.doesNotMatch(error.message, /lms (un)?load/);
        assert.match(error.message, /LM Studio said: <LM Studio error> Trying to keep the first 15857 tokens/);
        return true;
      });
      // Only reads: OpenAdminOS never loads, unloads or reloads the model.
      assert.deepEqual(server.requests.map((r) => `${r.method} ${r.url}`), ["POST /v1/chat/completions", "GET /api/v1/models"]);
    } finally {
      await server.close();
    }
  });

  it("uses the caller's answer limit for the suggested size, capped at the model's limit", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models("qwen3-8b", 4096, 16384));
      sendJson(res, 400, { error: OLD_OVERFLOW });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big", maxTokens: 512 }), (error: Error) => {
        assert.match(error.message, /Raise Context Length to at least 16,384 \(qwen3-8b supports up to 16,384\)/);
        assert.doesNotMatch(error.message, /tokens for the answer/);
        return true;
      });
      // Without a caller limit, 15,857 plus the 4,096 answer reserve is above the model's limit.
      await assert.rejects(llm.complete({ prompt: "big" }), /Raise Context Length to at least 16,384 .* That leaves 527 tokens for the answer\./);
    } finally {
      await server.close();
    }
  });

  it("reads the loaded size from /api/v1/models when the 0.4 error has no counts", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models("qwen3-8b", 8192, 40960));
      sendJson(res, 400, { error: { message: NEW_OVERFLOW } });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), (error: Error) => {
        assert.match(error.message, /^LM Studio context length too small: This request does not fit in the 8,192 tokens of context qwen3-8b is loaded with in LM Studio\./);
        assert.match(error.message, /Raise Context Length \(qwen3-8b supports up to 40,960\)/);
        assert.doesNotMatch(error.message, /lms (un)?load/);
        return true;
      });
    } finally {
      await server.close();
    }
  });

  it("falls back to /api/v0/models/{model} on a server without the v1 REST API", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 404, { error: "Unexpected endpoint" });
      if (req.url === "/api/v0/models/qwen%2Fqwen3-8b") {
        return sendJson(res, 200, { id: "qwen/qwen3-8b", state: "loaded", loaded_context_length: 4096, max_context_length: 32768 });
      }
      sendJson(res, 400, { error: { message: NEW_OVERFLOW } });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen/qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), /does not fit in the 4,096 tokens of context qwen\/qwen3-8b is loaded with in LM Studio\. Raise Context Length \(qwen\/qwen3-8b supports up to 32,768\)/);
    } finally {
      await server.close();
    }
  });

  it("reads the loaded size of the instance the request named", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") {
        return sendJson(res, 200, {
          models: [{ type: "llm", key: "qwen3-8b", loaded_instances: [{ id: "qwen3-8b", config: { context_length: 32768 } }, { id: "qwen3-8b:2", config: { context_length: 4096 } }], max_context_length: 32768 }],
        });
      }
      sendJson(res, 400, { error: OLD_OVERFLOW });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b:2" });
      await assert.rejects(llm.complete({ prompt: "big" }), (error: Error) => {
        assert.match(error.message, /but qwen3-8b:2 is loaded in LM Studio with a context length of 4,096/);
        assert.doesNotMatch(error.message, /lms (un)?load/);
        return true;
      });
    } finally {
      await server.close();
    }
  });

  it("asks /api/v0 when /api/v1 lists the model without its loaded size", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") {
        return sendJson(res, 200, { models: [{ type: "llm", key: "qwen3-8b", loaded_instances: [{ id: "qwen3-8b", config: {} }], max_context_length: 40960 }] });
      }
      if (req.url === "/api/v0/models/qwen3-8b") return sendJson(res, 200, { id: "qwen3-8b", loaded_context_length: 8192 });
      sendJson(res, 400, { error: { message: NEW_OVERFLOW } });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), /does not fit in the 8,192 tokens of context qwen3-8b is loaded with in LM Studio\. Raise Context Length \(qwen3-8b supports up to 40,960\)/);
    } finally {
      await server.close();
    }
  });

  it("does not guess between several loaded instances of the requested key", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") {
        return sendJson(res, 200, {
          models: [{ type: "llm", key: "qwen3-8b", loaded_instances: [{ id: "qwen3-8b:2", config: { context_length: 4096 } }, { id: "qwen3-8b:3", config: { context_length: 32768 } }], max_context_length: 32768 }],
        });
      }
      // v0 answers for the key, but cannot say which instance failed.
      if (req.url === "/api/v0/models/qwen3-8b") return sendJson(res, 200, { id: "qwen3-8b", state: "loaded", loaded_context_length: 32768, max_context_length: 32768 });
      sendJson(res, 400, { error: { message: NEW_OVERFLOW } });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), /does not fit in the context length qwen3-8b is loaded with in LM Studio\. Raise Context Length \(qwen3-8b supports up to 32,768\)/);
    } finally {
      await server.close();
    }
  });

  it("keeps the model's limit when several instances leave the loaded size unknown", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") {
        return sendJson(res, 200, {
          models: [{ type: "llm", key: "qwen3-8b", loaded_instances: [{ id: "qwen3-8b:2", config: { context_length: 4096 } }, { id: "qwen3-8b:3", config: { context_length: 4096 } }], max_context_length: 8192 }],
        });
      }
      if (req.url?.startsWith("/api/v0/")) return sendJson(res, 404, { error: "Model not found" });
      sendJson(res, 400, { error: OLD_OVERFLOW });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), (error: Error) => {
        assert.match(error.message, /qwen3-8b supports at most 8,192, so narrow the request/);
        assert.doesNotMatch(error.message, /20,480/);
        return true;
      });
    } finally {
      await server.close();
    }
  });

  it("ignores a loaded size /api/v0 reports for a model that is not loaded", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 404, { error: "Unexpected endpoint" });
      if (req.url === "/api/v0/models/qwen3-8b") return sendJson(res, 200, { id: "qwen3-8b", state: "not-loaded", loaded_context_length: 2048, max_context_length: 32768 });
      sendJson(res, 400, { error: { message: NEW_OVERFLOW } });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), (error: Error) => {
        assert.doesNotMatch(error.message, /2,048/);
        assert.match(error.message, /qwen3-8b supports up to 32,768/);
        return true;
      });
    } finally {
      await server.close();
    }
  });

  it("gives only the load settings steps when LM Studio reports no sizes", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url?.startsWith("/api/")) return sendJson(res, 404, { error: "Unexpected endpoint" });
      sendJson(res, 400, { error: OLD_OVERFLOW });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b:2" });
      await assert.rejects(llm.complete({ prompt: "big" }), (error: Error) => {
        assert.match(error.message, /Raise Context Length to at least 20,480 if the model supports that many in the model's load settings in LM Studio \(My Models, or the loaded model in the Developer tab\) and reload it, then re-run\./);
        assert.doesNotMatch(error.message, /lms (un)?load/);
        return true;
      });
    } finally {
      await server.close();
    }
  });

  it("never puts a model identifier into a shell command", async () => {
    for (const id of ["QA model", "qwen;rm -rf ~", "$(id)"]) {
      const server = await fakeLmStudio((req, res) => {
        if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models(id, 4096, 32768));
        sendJson(res, 400, { error: OLD_OVERFLOW });
      });
      try {
        const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: id });
        await assert.rejects(llm.complete({ prompt: "big" }), (error: Error) => {
          assert.match(error.message, /Raise Context Length to at least 20,480/);
          assert.doesNotMatch(error.message, /lms (un)?load/);
          return true;
        });
      } finally {
        await server.close();
      }
    }
  });

  it("keeps the shorter-input fallback when LM Studio refuses or ignores a larger size", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models("qwen3-8b", 4096, 32768));
      sendJson(res, 400, { error: OLD_OVERFLOW });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), /If LM Studio refuses the larger size or keeps the smaller one, narrow the request or pick a model with a larger context window\./);
    } finally {
      await server.close();
    }
  });

  it("keeps the default answer room when the caller sets no answer limit (-1)", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models("qwen3-8b", 4096, 32768));
      sendJson(res, 400, { error: OLD_OVERFLOW.replace("15857", "8193") });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big", maxTokens: -1 }), /This request needs 8,193 tokens of context.* Raise Context Length to at least 13,312 /);
    } finally {
      await server.close();
    }
  });

  it("treats a request equal to the model's limit as not fitting", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models("qwen3-8b", 4096, 8192));
      sendJson(res, 400, { error: { message: "The number of tokens to keep from the initial prompt is greater than the context length (n_keep: 8192 >= n_ctx: 4096)." } });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), (error: Error) => {
        assert.match(error.message, /qwen3-8b supports at most 8,192, so narrow the request/);
        assert.doesNotMatch(error.message, /Raise Context Length/);
        return true;
      });
    } finally {
      await server.close();
    }
  });

  it("says the suggested size is subject to the model's limit when LM Studio does not report it", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url?.startsWith("/api/")) return sendJson(res, 404, { error: "Unexpected endpoint" });
      sendJson(res, 400, { error: OLD_OVERFLOW });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), /Raise Context Length to at least 20,480 if the model supports that many in the model's load settings/);
    } finally {
      await server.close();
    }
  });

  it("reads the sizes for an endpoint on LM Studio's REST v0 base", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 404, { error: "Unexpected endpoint" });
      if (req.url === "/api/v0/models/qwen3-8b") return sendJson(res, 200, { id: "qwen3-8b", state: "loaded", loaded_context_length: 4096, max_context_length: 32768 });
      assert.equal(req.url, "/api/v0/chat/completions");
      sendJson(res, 400, { error: { message: NEW_OVERFLOW } });
    });
    try {
      const endpoint = server.endpoint.replace(/\/v1$/, "/api/v0");
      const llm = createLmStudioLlm({ endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), /does not fit in the 4,096 tokens of context qwen3-8b is loaded with in LM Studio\. Raise Context Length \(qwen3-8b supports up to 32,768\)/);
    } finally {
      await server.close();
    }
  });

  // A synthetic stream: LM Studio issue #2256 shows these counts only in its
  // own log, so this checks the parsing when a server does send them.
  it("reads the counts from an error sent inside the stream", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models("qwen3-8b", 8192, 32768));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ error: { message: "The number of tokens to keep from the initial prompt is greater than the context length (n_keep: 8485 >= n_ctx: 8192). Try to load the model with a larger context length, or provide a shorter input." } })}\n\n`);
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(collect(llm, { prompt: "big" }), /This request needs 8,485 tokens of context, but qwen3-8b is loaded in LM Studio with a context length of 8,192\. Raise Context Length to at least 13,312/);
    } finally {
      await server.close();
    }
  });

  it("reads llama.cpp's own overflow wording sent inside the stream", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models("qwen3-8b", 104192, 131072));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ error: { message: "request (106724 tokens) exceeds the available context size (104192 tokens), try increasing it" } })}\n\n`);
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(collect(llm, { prompt: "big" }), /This request needs 106,724 tokens of context, but qwen3-8b is loaded in LM Studio with a context length of 104,192\. Raise Context Length to at least 111,616 \(qwen3-8b supports up to 131,072\)/);
    } finally {
      await server.close();
    }
  });

  it("reads a streamed request's HTTP 400 overflow", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models("qwen3-8b", 4096, 32768));
      sendJson(res, 400, { error: OLD_OVERFLOW });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(collect(llm, { prompt: "big" }), /This request needs 15,857 tokens of context/);
    } finally {
      await server.close();
    }
  });

  it("says the model's limit is the problem when the request is larger than it", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models("qwen3-8b", 4096, 8192));
      sendJson(res, 400, { error: OLD_OVERFLOW });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), (error: Error) => {
        assert.match(error.message, /qwen3-8b supports at most 8,192, so narrow the request or pick a model with a larger context window\./);
        assert.doesNotMatch(error.message, /Raise Context Length/);
        return true;
      });
    } finally {
      await server.close();
    }
  });

  it("says the model's limit is the problem when it is already loaded at its maximum", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") return sendJson(res, 200, v1Models("qwen3-8b", 8192, 8192));
      sendJson(res, 400, { error: { message: NEW_OVERFLOW } });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), /qwen3-8b supports at most 8,192, so narrow the request/);
    } finally {
      await server.close();
    }
  });

  it("does not follow a redirect from the lookup and still reports the overflow", async () => {
    const elsewhere = await fakeLmStudio((_req, res) => sendJson(res, 200, v1Models("qwen3-8b", 4096, 32768)));
    const server = await fakeLmStudio((req, res) => {
      if (req.url?.startsWith("/api/")) {
        res.writeHead(307, { location: `${elsewhere.endpoint.replace(/\/v1$/, "")}/api/v1/models` });
        res.end();
        return;
      }
      sendJson(res, 400, { error: { message: NEW_OVERFLOW } });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big" }), /LM Studio context length too small: This request does not fit in the context length qwen3-8b is loaded with in LM Studio\./);
      assert.equal(elsewhere.requests.length, 0);
    } finally {
      await server.close();
      await elsewhere.close();
    }
  });

  it("still refuses a redirect from the chat endpoint", async () => {
    const server = await fakeLmStudio((_req, res) => {
      res.writeHead(307, { location: "http://example.com/v1/chat/completions" });
      res.end();
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "hi" }), /answered with a redirect to another address/);
      await assert.rejects(collect(llm, { prompt: "hi" }), /answered with a redirect to another address/);
    } finally {
      await server.close();
    }
  });

  it("reports a stop during the lookup as a stop", async () => {
    const controller = new AbortController();
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/api/v1/models") {
        controller.abort();
        return; // never answers
      }
      sendJson(res, 400, { error: { message: NEW_OVERFLOW } });
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "big", signal: controller.signal }), /LM Studio request stopped by user\./);
    } finally {
      await server.close();
    }
  });

  it("keeps the plain HTTP error for a failure that is not an overflow", async () => {
    const server = await fakeLmStudio((_req, res) => sendJson(res, 400, { error: { message: "Invalid model identifier" } }));
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" });
      await assert.rejects(llm.complete({ prompt: "hi" }), /LM Studio responded with HTTP 400: .*Invalid model identifier/);
      assert.equal(server.requests.length, 1);
    } finally {
      await server.close();
    }
  });
});

describe("parseLmStudioContextOverflow", () => {
  it("reads each known wording", () => {
    assert.deepEqual(parseLmStudioContextOverflow(OLD_OVERFLOW), { requested: 15857, loaded: 4096 });
    assert.deepEqual(parseLmStudioContextOverflow(NEW_OVERFLOW), {});
    assert.deepEqual(parseLmStudioContextOverflow("greater than the context length (n_keep: 8485 >= n_ctx: 8192)"), { requested: 8485, loaded: 8192 });
    assert.deepEqual(parseLmStudioContextOverflow("Context size has been exceeded."), {});
    assert.deepEqual(parseLmStudioContextOverflow("Reached context length of 4096 tokens with model (arch: qwen3vlmoe) that does not currently support mid-generation context overflow."), { loaded: 4096 });
    assert.deepEqual(parseLmStudioContextOverflow("request (106724 tokens) exceeds the available context size (104192 tokens), try increasing it"), { requested: 106724, loaded: 104192 });
    assert.equal(parseLmStudioContextOverflow("Invalid model identifier"), undefined);
  });
});

describe("createLmStudioLlm contextWindow", () => {
  const notFound = (res: ServerResponse) => sendJson(res, 404, { error: { message: "File Not Found", type: "not_found_error", code: 404 } });

  it("reads the loaded LM Studio context length", async () => {
    const server = await fakeLmStudio((req, res) => (req.url === "/api/v1/models" ? sendJson(res, 200, v1Models("qwen3-8b", 8192, 32768)) : notFound(res)));
    try {
      assert.equal(await createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "qwen3-8b" }).contextWindow?.(), 8192);
    } finally {
      await server.close();
    }
  });

  it("reads a llama.cpp router's runtime n_ctx, not the model's training limit, and nothing for an unloaded model", async () => {
    // Shape of `llama serve` b12977 (the Llama app), trimmed.
    const listing = {
      data: [
        { id: "qwen-4b", status: { value: "loaded" }, context_length: 262144, meta: { n_ctx: 65536, n_ctx_train: 262144 } },
        { id: "qwen-9b", status: { value: "unloaded" }, context_length: 262144, memory: { max: { n_ctx: 65536 } } },
      ],
    };
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/v1/models") return sendJson(res, 200, listing);
      if (req.url === "/props") return sendJson(res, 200, { role: "router", default_generation_settings: { n_ctx: 0 } });
      notFound(res);
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint });
      assert.equal(await llm.contextWindow?.("qwen-4b"), 65536);
      assert.equal(await llm.contextWindow?.("qwen-9b"), undefined);
      assert.equal(await llm.contextWindow?.("missing"), undefined);
      assert.equal(server.requests.some((r) => r.url === "/props"), false);
    } finally {
      await server.close();
    }
  });

  it("matches a llama.cpp alias, and leaves a loaded router model without meta.n_ctx unknown", async () => {
    const listing = {
      data: [
        { id: "qwen-4b", aliases: ["qwen"], status: { value: "loaded" }, meta: { n_ctx: 32768 } },
        { id: "bare", status: { value: "loaded" }, context_length: 262144, meta: { n_ctx_train: 262144 } },
      ],
    };
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/v1/models") return sendJson(res, 200, listing);
      if (req.url === "/props") return sendJson(res, 200, { default_generation_settings: { n_ctx: 4096 } });
      notFound(res);
    });
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint });
      assert.equal(await llm.contextWindow?.("qwen"), 32768);
      assert.equal(await llm.contextWindow?.("bare"), undefined);
      assert.equal(server.requests.some((r) => r.url === "/props"), false);
    } finally {
      await server.close();
    }
  });

  it("does not follow a redirected llama.cpp model list", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/v1/models") {
        res.writeHead(307, { location: "/elsewhere/models" });
        res.end();
        return;
      }
      if (req.url === "/elsewhere/models") return sendJson(res, 200, { data: [{ id: "m", meta: { n_ctx: 8192 } }] });
      notFound(res);
    });
    try {
      assert.equal(await createLmStudioLlm({ endpoint: server.endpoint }).contextWindow?.("m"), undefined);
      assert.equal(server.requests.some((r) => r.url === "/elsewhere/models"), false);
    } finally {
      await server.close();
    }
  });

  it("gives both lookups one deadline and stops when the caller aborts", async () => {
    // Every request hangs; the LM Studio lookup must not leave the llama.cpp one its own 3 s.
    const server = await fakeLmStudio(() => undefined);
    try {
      const started = Date.now();
      assert.equal(await readLmStudioLoadedContextWindow(server.endpoint, "m"), undefined);
      const elapsed = Date.now() - started;
      assert.ok(elapsed >= 2900 && elapsed < 4500, `took ${elapsed} ms`);
      assert.equal(server.requests.some((r) => r.url === "/v1/models"), false);

      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);
      const aborted = Date.now();
      assert.equal(await readLmStudioLoadedContextWindow(server.endpoint, "m", controller.signal), undefined);
      assert.ok(Date.now() - aborted < 1000);

      // Through the adapter, as Chat asks for it: the caller's signal reaches the lookup.
      const chat = new AbortController();
      setTimeout(() => chat.abort(), 50);
      const stopped = Date.now();
      assert.equal(await createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "m" }).contextWindow?.("m", { signal: chat.signal }), undefined);
      assert.ok(Date.now() - stopped < 1000);
    } finally {
      await server.close();
    }
  });

  it("is not used by the agent-run size check, which stays off for LM Studio", async () => {
    // The loaded window (64) is far below any prompt plus answer room, so a
    // size check would refuse the run before sending it.
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/v1/models") return sendJson(res, 200, { data: [{ id: "m", status: { value: "loaded" }, meta: { n_ctx: 64 } }] });
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"model":"m","choices":[{"delta":{"content":"Report"}}]}\n\ndata: [DONE]\n\n');
        return;
      }
      notFound(res);
    });
    const dir = await mkdtemp(join(tmpdir(), "openadminos-lmstudio-window-"));
    try {
      const llm = createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "m" });
      assert.equal(await llm.contextWindow?.(), 64);
      const agent: AgentSummary = {
        id: "window-run", slug: "window-run", name: "Window run", description: "Fixture.",
        mode: "read", category: "devices", tier: "agent", requiresEntraTier: "free", scopes: [],
        author: { name: "OpenAdminOS", verified: true }, version: "1.0.0", installedAt: new Date().toISOString(), registryPath: dir,
      };
      await writeFile(join(dir, "manifest.yaml"), `descriptor:
  id: window-run
  name: Window run
  description: Fixture.
  version: 1.0.0
  author:
    name: OpenAdminOS
  category: devices
  mode: read
skills:
  - id: first
    format: llm
    label: First pass
    settings:
      prompt: Summarise the managed devices in one paragraph for the administrator.
definition:
  result:
    summary: "{{ first.output.text }}"
`);
      const before = server.requests.length;
      const result = await executeRun({
        run: createQueuedRun({ agent, providerId: "lm-studio", model: "m" }),
        agent, providerId: "lm-studio", model: "m", llm,
        createGraph: () => ({ listManagedDevices: async () => [], retireManagedDevice: async () => undefined, request: async () => { throw new Error("This fixture does not read tenant data."); } }),
        onProgress: () => undefined,
      });
      assert.equal(result.status, "completed", result.error);
      const runRequests = server.requests.slice(before).map((r) => `${r.method} ${r.url}`);
      assert.deepEqual(runRequests.filter((r) => r !== "POST /v1/chat/completions"), []);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await server.close();
    }
  });

  it("reads a single-model llama-server's n_ctx from /props", async () => {
    const server = await fakeLmStudio((req, res) => {
      if (req.url === "/v1/models") return sendJson(res, 200, { data: [{ id: "model.gguf", meta: { n_ctx_train: 131072 } }] });
      if (req.url === "/props") return sendJson(res, 200, { default_generation_settings: { n_ctx: 16384 } });
      notFound(res);
    });
    try {
      assert.equal(await createLmStudioLlm({ endpoint: server.endpoint, defaultModel: "model.gguf" }).contextWindow?.(), 16384);
    } finally {
      await server.close();
    }
  });
});
