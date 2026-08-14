import type { AuthType, ProviderProfile } from "../types.js";

/**
 * Declarative provider profiles — inspired by hermes-agent's
 * `providers/base.py::ProviderProfile`. A profile describes a provider's
 * identity, auth, endpoints, and quirks; the runtime client stays generic.
 *
 * Combined with openCode's multi-provider factory (openai / anthropic /
 * azure / bedrock / vertexai / gemini / copilot / groq / local / xAI /
 * openrouter), so users can BYOK any endpoint.
 */
const OPENAI_COMPAT_QUIRKS = {
  reasoning: true,
  nativeTools: true,
  streamToolCalls: true,
};

const PROFILES: Record<string, ProviderProfile> = {
  openai: {
    name: "openai",
    baseUrl: "https://api.openai.com/v1",
    authType: "api_key",
    models: ["gpt-5.4", "gpt-5.3", "gpt-5.2", "gpt-5.1", "gpt-5", "gpt-4.1", "o4-mini", "o3"],
    apiMode: "responses",
    quirks: { ...OPENAI_COMPAT_QUIRKS, inputEnvelope: true },
  },
  anthropic: {
    name: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    authType: "api_key",
    models: ["claude-sonnet-4-5", "claude-opus-4.5", "claude-haiku-4.5"],
    apiMode: "chat_completions",
    quirks: { reasoning: true, nativeTools: true, streamToolCalls: true },
  },
  openrouter: {
    name: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    authType: "api_key",
    models: ["nousresearch/hermes-3.5:free", "nousresearch/hermes-3.1-70b", "anthropic/claude-sonnet-4.5", "openai/gpt-5", "qwen/qwen3-coder:free"],
    apiMode: "chat_completions",
    quirks: OPENAI_COMPAT_QUIRKS,
  },
  groq: {
    name: "groq",
    baseUrl: "https://api.groq.com/openai/v1",
    authType: "api_key",
    models: ["llama-3.3-70b-versatile", "mixtral-8x7b-32768", "gemma2-9b-it"],
    apiMode: "chat_completions",
    quirks: OPENAI_COMPAT_QUIRKS,
  },
  ollama: {
    name: "ollama",
    baseUrl: "http://localhost:11434/v1",
    authType: "none",
    models: ["qwen3", "llama3.1", "hermes3"],
    apiMode: "chat_completions",
    quirks: { reasoning: true, nativeTools: true, streamToolCalls: true },
  },
  lmstudio: {
    name: "lmstudio",
    baseUrl: "http://localhost:1234/v1",
    authType: "none",
    apiMode: "chat_completions",
    quirks: OPENAI_COMPAT_QUIRKS,
  },
  xai: {
    name: "xai",
    baseUrl: "https://api.x.ai/v1",
    authType: "api_key",
    models: ["grok-3", "grok-3-mini"],
    apiMode: "chat_completions",
    quirks: OPENAI_COMPAT_QUIRKS,
  },
  fireworks: {
    name: "fireworks",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    authType: "api_key",
    apiMode: "chat_completions",
    quirks: OPENAI_COMPAT_QUIRKS,
  },
  /** Generic OpenAI-compatible endpoint (vLLM, LiteLLM, together, local servers…). */
  compatible: {
    name: "compatible",
    baseUrl: "",
    authType: "api_key",
    apiMode: "chat_completions",
    quirks: OPENAI_COMPAT_QUIRKS,
  },
};

export function getProfile(providerName: string): ProviderProfile {
  const profile = PROFILES[providerName];
  if (!profile) throw new Error(`Unknown provider "${providerName}". Known providers: ${Object.keys(PROFILES).join(", ")}. Use "compatible" with baseUrl for custom endpoints.`);
  return profile;
}

export function listProviders(): string[] {
  return Object.keys(PROFILES);
}

/** Parse "provider:model" (default provider = openai). */
export function parseModelRef(ref: string): { provider: string; model: string } {
  const idx = ref.indexOf(":");
  if (idx === -1) return { provider: "openai", model: ref };
  return { provider: ref.slice(0, idx), model: ref.slice(idx + 1) };
}

export function registerCustomProvider(profile: ProviderProfile): void {
  if (!profile.name) throw new Error("Custom provider must have a name");
  PROFILES[profile.name] = profile;
}
