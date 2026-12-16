/**
 * Model routing. The model id picks the route: a bare id (`gpt-oss:120b`) runs on
 * Ollama Cloud; a `provider/model` id (`openai/gpt-oss-120b`) runs on the Vercel AI
 * Gateway. The chain is `AI_MODEL`, then `AI_FALLBACK_MODEL`, then each cloud's
 * default, so one unpaid model or exhausted account cannot take the app down. Both
 * defaults are gpt-oss 120b; the gateway one is on its free tier.
 */

import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createGateway, type LanguageModel } from "ai";

export const DEFAULT_MODEL = "openai/gpt-oss-120b";
export const DEFAULT_OLLAMA_MODEL = "gpt-oss:120b";

export type Provider =
  | { name: "ollama"; model: string; apiKey: string; baseUrl: string }
  | { name: "gateway"; model: string };

type Env = (name: string) => string;

function route(model: string, env: Env): Provider | null {
  if (model.includes("/")) {
    // On Vercel the SDK authenticates with the deployment's OIDC token.
    const credentials = env("AI_GATEWAY_API_KEY") || env("VERCEL_OIDC_TOKEN") || env("VERCEL");
    return credentials ? { name: "gateway", model } : null;
  }
  const apiKey = env("OLLAMA_API_KEY");
  const baseUrl = env("OLLAMA_BASE_URL") || "https://ollama.com/v1";
  return apiKey ? { name: "ollama", model, apiKey, baseUrl } : null;
}

/** Ordered routes, primary first; routes without credentials are dropped. */
export function resolveProviders(env: Env): Provider[] {
  const primary = env("AI_MODEL") || env("OLLAMA_MODEL") || env("OPENAI_MODEL") || DEFAULT_MODEL;
  const models = [primary, env("AI_FALLBACK_MODEL"), DEFAULT_OLLAMA_MODEL, DEFAULT_MODEL];
  return [...new Set(models.filter(Boolean))]
    .map((model) => route(model, env))
    .filter((provider): provider is Provider => provider !== null);
}

export function languageModel(provider: Provider): LanguageModel {
  if (provider.name === "gateway") return createGateway()(provider.model);
  return createOpenAICompatible({
    name: "ollama",
    apiKey: provider.apiKey,
    baseURL: provider.baseUrl,
    supportsStructuredOutputs: true,
  })(provider.model);
}

/**
 * Whether an HTTP failure should move on to the next route. Auth, billing, quota,
 * not-found and server errors belong to one provider account; a 400 fails everywhere.
 */
export function isFallbackEligible(status: number): boolean {
  return [401, 402, 403, 404, 429].includes(status) || status >= 500;
}
