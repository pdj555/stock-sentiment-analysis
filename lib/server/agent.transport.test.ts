import assert from "node:assert/strict";
import test from "node:test";

import { MockLanguageModelV4 } from "ai/test";
import { classifyArticles } from "./agent";
import { ConfigError, UpstreamError } from "./errors";
import type { RawArticle } from "./news";
import { languageModel, type Provider } from "./providers";

const PRIMARY: Provider = {
  name: "ollama",
  model: "gpt-oss:120b",
  apiKey: "primary-key",
  baseUrl: "https://primary.test/v1",
};
const FALLBACK: Provider = { ...PRIMARY, apiKey: "fallback-key", baseUrl: "https://fallback.test/v1" };

const ARTICLES: RawArticle[] = ["a", "b"].map((id) => ({
  articleId: id,
  title: `Title ${id}`,
  description: `Description ${id}`,
  url: `https://example.com/${id}`,
  source: "Example",
  publishedAt: new Date("2026-01-01T00:00:00Z"),
}));

const ROWS = {
  results: [
    { article_id: "a", label: "positive", score: 0.6, confidence: 0.8, reason: "beat" },
    { article_id: "b", label: "negative", score: -0.4, confidence: 0.7, reason: "miss" },
  ],
};

type Call = { url: string; headers: Headers; body: Record<string, unknown> };
type Reply = (call: Call, signal?: AbortSignal) => Response | Promise<Response>;

function completion(content: string, finishReason = "stop"): Response {
  return Response.json({
    id: "chatcmpl-1",
    created: 0,
    model: "gpt-oss:120b",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: finishReason }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  });
}

function status(code: number, body = "{}"): Response {
  // retry-after-ms keeps the SDK's own retries instant under test.
  return new Response(body, { status: code, headers: { "retry-after-ms": "0" } });
}

/** Run `fn` with fetch answered by `reply`, returning every request made. */
async function withFetch(reply: Reply, fn: () => Promise<void>): Promise<Call[]> {
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")),
    };
    calls.push(call);
    return reply(call, init?.signal ?? undefined);
  }) as typeof fetch;
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
  return calls;
}

const classify = (providers: Provider[] = [PRIMARY], deadlineMs?: number) =>
  classifyArticles({ ticker: "TSLA", articles: ARTICLES, providers, deadlineMs });

test("sends one structured Chat Completions request to Ollama", async () => {
  let result: Awaited<ReturnType<typeof classify>> | undefined;
  const calls = await withFetch(
    () => completion(JSON.stringify(ROWS)),
    async () => {
      result = await classify();
    },
  );
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, "https://primary.test/v1/chat/completions");
  assert.equal(call.headers.get("authorization"), "Bearer primary-key");
  assert.equal(call.body.model, "gpt-oss:120b");
  assert.equal(call.body.reasoning_effort, "none");
  assert.equal(call.body.max_tokens, 3200);
  assert.equal((call.body.response_format as { type: string }).type, "json_schema");
  const messages = call.body.messages as { role: string; content: string }[];
  assert.deepEqual(
    messages.map((m) => m.role),
    ["system", "user"],
  );
  assert.match(messages[0].content, /untrusted data/);
  const user = JSON.parse(messages[1].content);
  assert.equal(user.ticker, "TSLA");
  assert.deepEqual(
    user.articles.map((a: { article_id: string }) => a.article_id),
    ["a", "b"],
  );
  assert.deepEqual(
    result?.results.map((r) => [r.articleId, r.label, r.score, r.classified]),
    [
      ["a", "positive", 0.6, true],
      ["b", "negative", -0.4, true],
    ],
  );
  assert.deepEqual(result?.warnings, []);
});

test("retries a transient 503 on the same route", async () => {
  let attempt = 0;
  const calls = await withFetch(
    () => (attempt++ === 0 ? status(503) : completion(JSON.stringify(ROWS))),
    async () => {
      const { results } = await classify([PRIMARY, FALLBACK]);
      assert.equal(results.length, 2);
    },
  );
  assert.deepEqual(
    calls.map((c) => c.url),
    ["https://primary.test/v1/chat/completions", "https://primary.test/v1/chat/completions"],
  );
});

test("falls over from a rate-limited primary to the fallback", async () => {
  const calls = await withFetch(
    (call) => (call.url.startsWith("https://primary") ? status(429) : completion(JSON.stringify(ROWS))),
    async () => {
      const { results } = await classify([PRIMARY, FALLBACK]);
      assert.equal(results.filter((r) => r.classified).length, 2);
    },
  );
  assert.equal(calls.filter((c) => c.url.startsWith("https://primary")).length, 3);
  assert.equal(calls.at(-1)?.headers.get("authorization"), "Bearer fallback-key");
});

test("an AI Gateway failure falls over like any HTTP failure", async () => {
  const gateway: Provider = { name: "gateway", model: "openai/gpt-5.6-luna" };
  const failing = new MockLanguageModelV4({
    doGenerate: async () => {
      throw Object.assign(new Error("Insufficient funds"), {
        [Symbol.for("vercel.ai.gateway.error")]: true,
        statusCode: 402,
        isRetryable: false,
      });
    },
  });
  const calls = await withFetch(
    () => completion(JSON.stringify(ROWS)),
    async () => {
      const { results } = await classifyArticles({
        ticker: "TSLA",
        articles: ARTICLES,
        providers: [gateway, PRIMARY],
        modelFor: (provider) => (provider.name === "gateway" ? failing : languageModel(provider)),
      });
      assert.equal(results.filter((r) => r.classified).length, 2);
    },
  );
  assert.equal(calls.length, 1);
});

test("the gateway route classifies with low reasoning", async () => {
  const gateway: Provider = { name: "gateway", model: "openai/gpt-oss-120b" };
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: JSON.stringify(ROWS) }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  });
  const { results } = await classifyArticles({
    ticker: "TSLA",
    articles: ARTICLES,
    providers: [gateway],
    modelFor: () => model,
  });
  assert.equal(results.filter((r) => r.classified).length, 2);
  assert.equal(model.doGenerateCalls[0]?.reasoning, "low");
});

test("a 400 from the primary is fatal and does not fall over", async () => {
  const calls = await withFetch(
    () => status(400),
    async () => {
      await assert.rejects(classify([PRIMARY, FALLBACK]), (error: unknown) => {
        assert.ok(error instanceof UpstreamError);
        assert.equal(error.message, "The AI request failed: ollama: HTTP 400.");
        return true;
      });
    },
  );
  assert.equal(calls.length, 1);
});

test("a single rejected key is a configuration error", async () => {
  await withFetch(
    () => status(401),
    async () => {
      await assert.rejects(classify(), (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /API key was rejected/);
        return true;
      });
    },
  );
});

test("reports every failed route without leaking provider bodies", async () => {
  await withFetch(
    (call) =>
      call.url.startsWith("https://primary")
        ? status(401, '{"error":"secret detail sk-live-123"}')
        : status(500, "internal trace"),
    async () => {
      await assert.rejects(classify([PRIMARY, FALLBACK]), (error: unknown) => {
        assert.ok(error instanceof UpstreamError);
        assert.equal(
          error.message,
          "The AI request failed: ollama: key rejected (HTTP 401); ollama: service error (HTTP 500).",
        );
        assert.doesNotMatch(error.message, /secret|sk-live|trace/);
        return true;
      });
    },
  );
});

test("one deadline covers every retry and fallback", async () => {
  const hang: Reply = (_call, signal) =>
    new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  const started = Date.now();
  // AbortSignal.timeout does not hold the event loop open; a server would.
  const keepAlive = setTimeout(() => {}, 5_000);
  const calls = await withFetch(hang, async () => {
    await assert.rejects(classify([PRIMARY, FALLBACK], 50), (error: unknown) => {
      assert.ok(error instanceof UpstreamError);
      assert.equal(error.message, "The AI request failed: ollama: timed out.");
      return true;
    });
  });
  clearTimeout(keepAlive);
  assert.equal(calls.length, 1);
  assert.ok(Date.now() - started < 2_000);
});

test("an output-length stop is reported, not parsed", async () => {
  await withFetch(
    () => completion('{"results":[{"article_id":"a"', "length"),
    async () => {
      await assert.rejects(classify(), /reached its output limit/);
    },
  );
});

test("a content filter stop is reported as declined", async () => {
  await withFetch(
    () => completion("", "content_filter"),
    async () => {
      await assert.rejects(classify(), /declined to classify/);
    },
  );
});

test("recovers JSON wrapped in reasoning and a code fence", async () => {
  const wrapped = `<think>weighing it</think>\n\`\`\`json\n${JSON.stringify(ROWS)}\n\`\`\``;
  await withFetch(
    () => completion(wrapped),
    async () => {
      const { results } = await classify();
      assert.equal(results.filter((r) => r.classified).length, 2);
    },
  );
});

test("prose with no JSON is an upstream error", async () => {
  await withFetch(
    () => completion("I cannot help with that."),
    async () => {
      await assert.rejects(classify(), /missing its results/);
    },
  );
});

test("skipped articles come back neutral and unclassified", async () => {
  await withFetch(
    () => completion(JSON.stringify({ results: ROWS.results.slice(0, 1) })),
    async () => {
      const { results, warnings } = await classify();
      assert.deepEqual(
        results.map((r) => [r.articleId, r.classified, r.score, r.confidence]),
        [
          ["a", true, 0.6, 0.8],
          ["b", false, 0, 0],
        ],
      );
      assert.deepEqual(warnings, [
        "The model skipped 1 article; they were marked neutral with zero confidence.",
      ]);
    },
  );
});

test("no articles means no request", async () => {
  const calls = await withFetch(
    () => completion("{}"),
    async () => {
      const result = await classifyArticles({ ticker: "TSLA", articles: [], providers: [PRIMARY] });
      assert.deepEqual(result, { results: [], warnings: [] });
    },
  );
  assert.equal(calls.length, 0);
});

test("an empty provider chain is a configuration error", async () => {
  await assert.rejects(classify([]), ConfigError);
});
