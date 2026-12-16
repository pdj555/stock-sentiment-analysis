import assert from "node:assert/strict";
import { test } from "node:test";

import { isFallbackEligible, resolveProviders } from "./providers";

function envFrom(values: Record<string, string>) {
  return (name: string) => values[name] ?? "";
}

test("a bare model id routes to cheap Ollama Cloud", () => {
  const [primary] = resolveProviders(
    envFrom({ AI_MODEL: "gpt-oss:20b", OLLAMA_API_KEY: "k" }),
  );
  assert.ok(primary.name === "ollama");
  assert.equal(primary.baseUrl, "https://ollama.com/v1");
  assert.equal(primary.model, "gpt-oss:20b");
});

test("a provider/model id routes to the Vercel gateway", () => {
  const [primary] = resolveProviders(
    envFrom({ AI_MODEL: "anthropic/claude-sonnet-5", AI_GATEWAY_API_KEY: "k" }),
  );
  assert.equal(primary.name, "gateway");
  assert.equal(primary.model, "anthropic/claude-sonnet-5");
});

test("on Vercel the gateway route needs no key", () => {
  for (const env of [{ VERCEL_OIDC_TOKEN: "oidc" }, { VERCEL: "1" }] as Record<string, string>[]) {
    const [primary] = resolveProviders(envFrom({ AI_MODEL: "openai/gpt-5.6-luna", ...env }));
    assert.equal(primary.name, "gateway");
    assert.equal(primary.model, "openai/gpt-5.6-luna");
  }
});

test("on Vercel an Ollama primary falls back to the gateway default", () => {
  const providers = resolveProviders(
    envFrom({ AI_MODEL: "gpt-oss:120b", OLLAMA_API_KEY: "k", VERCEL: "1" }),
  );
  assert.deepEqual(
    providers.map((p) => [p.name, p.model]),
    [
      ["ollama", "gpt-oss:120b"],
      ["gateway", "openai/gpt-oss-120b"],
    ],
  );
});

test("off Vercel without a gateway key, Ollama stands alone", () => {
  const providers = resolveProviders(envFrom({ AI_MODEL: "gpt-oss:120b", OLLAMA_API_KEY: "k" }));
  assert.deepEqual(
    providers.map((p) => p.name),
    ["ollama"],
  );
});

test("AI_FALLBACK_MODEL comes right after the primary", () => {
  const providers = resolveProviders(
    envFrom({
      AI_MODEL: "gpt-oss:120b",
      AI_FALLBACK_MODEL: "anthropic/claude-sonnet-5",
      OLLAMA_API_KEY: "k1",
      AI_GATEWAY_API_KEY: "k2",
    }),
  );
  assert.deepEqual(
    providers.map((p) => [p.name, p.model]),
    [
      ["ollama", "gpt-oss:120b"],
      ["gateway", "anthropic/claude-sonnet-5"],
      ["gateway", "openai/gpt-oss-120b"],
    ],
  );
});

test("an unpaid Ollama model falls back to the Ollama default, then the gateway", () => {
  const providers = resolveProviders(
    envFrom({ AI_MODEL: "glm-5.2", OLLAMA_API_KEY: "k", VERCEL: "1" }),
  );
  assert.deepEqual(
    providers.map((p) => [p.name, p.model]),
    [
      ["ollama", "glm-5.2"],
      ["ollama", "gpt-oss:120b"],
      ["gateway", "openai/gpt-oss-120b"],
    ],
  );
});

test("older OLLAMA_MODEL / OPENAI_MODEL still work when AI_MODEL is unset", () => {
  const [primary] = resolveProviders(
    envFrom({ OLLAMA_MODEL: "gpt-oss:120b", OLLAMA_API_KEY: "k" }),
  );
  assert.equal(primary.name, "ollama");
  assert.equal(primary.model, "gpt-oss:120b");
});

test("a route with no key is dropped", () => {
  assert.deepEqual(resolveProviders(envFrom({ AI_MODEL: "gpt-oss:120b" })), []);
});

test("unset model env defaults to openai/gpt-oss-120b on the gateway", () => {
  const [primary] = resolveProviders(envFrom({ VERCEL_OIDC_TOKEN: "oidc" }));
  assert.equal(primary.name, "gateway");
  assert.equal(primary.model, "openai/gpt-oss-120b");
});

test("an Ollama key alone runs the Ollama default", () => {
  const providers = resolveProviders(envFrom({ OLLAMA_API_KEY: "k" }));
  assert.deepEqual(
    providers.map((p) => [p.name, p.model]),
    [["ollama", "gpt-oss:120b"]],
  );
});

test("fallback eligibility covers auth, billing, quota, not-found, and 5xx but not 400", () => {
  for (const status of [401, 402, 403, 404, 429, 500, 502, 503]) {
    assert.equal(isFallbackEligible(status), true, `expected ${status} eligible`);
  }
  for (const status of [400, 200]) {
    assert.equal(isFallbackEligible(status), false, `expected ${status} not eligible`);
  }
});
