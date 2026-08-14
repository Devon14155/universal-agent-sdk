/**
 * Config-file loader.
 *
 * Hosts can ship an agent config as a single JSON (or YAML when the
 * `yaml` package is resolvable) file. `apiKeyEnv` resolves the API key
 * from an environment variable so the secret never lands in the file —
 * the hermes-agent convention for key management.
 */
import type { OmniAgentConfig } from "./types.js";

export interface AgentConfigFile {
  /** "provider:model" — required. */
  model: string;
  apiKey?: string;
  /** Read the API key from this environment variable (takes precedence over `apiKey`). */
  apiKeyEnv?: string;
  baseUrl?: string;
  instructions?: string;
  toolsets?: string[];
  fallbackModels?: string[];
  maxIterations?: number;
  maxContextTokens?: number;
  maxRetries?: number;
  permission?: { default: "auto" | "ask" | "deny"; grants?: Record<string, "auto" | "ask" | "deny"> };
  memory?: { enabled?: boolean; path?: string };
  moa?: { enabled?: boolean; models?: string[] };
  checkpoints?: { enabled?: boolean; dir?: string; maxAgeHours?: number };
  pluginsDirs?: string[];
  shellConfig?: { path?: string; args?: string[] };
  discoverInstructions?: boolean;
  instructionsPaths?: string[];
  todo?: { enabled?: boolean; persistPath?: string };
}

export function resolveApiKey(file: AgentConfigFile): { apiKey?: string; fromEnv: string | null } {
  if (file.apiKeyEnv) {
    const v = process.env[file.apiKeyEnv];
    if (v) return { apiKey: v, fromEnv: file.apiKeyEnv };
  }
  return { apiKey: file.apiKey, fromEnv: null };
}

/** Load an OmniAgent config from a JSON (or YAML) file path. */
export async function loadAgentFromConfig(path: string): Promise<OmniAgentConfig> {
  let raw: string;
  try {
    const fs = await import("node:fs/promises");
    raw = await fs.readFile(path, "utf-8");
  } catch (err) {
    throw new Error(`Could not read config file "${path}": ${(err as Error).message}`);
  }

  let parsed: AgentConfigFile;
  const isYaml = /\.(ya?ml)$/i.test(path);
  if (isYaml) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const yaml: { parse(t: string): unknown } = await (Function(`return import("yaml")`)() as Promise<{ parse(t: string): unknown }>);
      parsed = yaml.parse(raw) as AgentConfigFile;
    } catch (err) {
      throw new Error(`YAML config "${path}" could not be parsed: ${(err as Error).message}`);
    }
  } else {
    try {
      parsed = JSON.parse(raw) as AgentConfigFile;
    } catch (err) {
      throw new Error(`JSON config "${path}" is not valid: ${(err as Error).message}`);
    }
  }

  if (!parsed || typeof parsed !== "object" || !parsed.model) {
    throw new Error(`Config "${path}" is missing the required "model" field.`);
  }

  const { apiKey, fromEnv } = resolveApiKey(parsed);
  const config: OmniAgentConfig = {
    model: parsed.model,
    ...(apiKey ? { apiKey } : {}),
    ...(parsed.baseUrl ? { baseUrl: parsed.baseUrl } : {}),
    ...(parsed.instructions ? { instructions: parsed.instructions } : {}),
    ...(parsed.toolsets ? { toolsets: parsed.toolsets } : {}),
    ...(parsed.fallbackModels ? { fallbackModels: parsed.fallbackModels } : {}),
    ...(parsed.maxIterations != null ? { maxIterations: parsed.maxIterations } : {}),
    ...(parsed.maxContextTokens != null ? { maxContextTokens: parsed.maxContextTokens } : {}),
    ...(parsed.maxRetries != null ? { maxRetries: parsed.maxRetries } : {}),
    ...(parsed.permission ? { permission: parsed.permission } : {}),
    ...(parsed.memory ? { memory: parsed.memory } : {}),
    ...(parsed.moa ? { moa: parsed.moa } : {}),
    ...(parsed.checkpoints ? { checkpoints: parsed.checkpoints } : {}),
    ...(parsed.pluginsDirs ? { pluginsDirs: parsed.pluginsDirs } : {}),
    ...(parsed.shellConfig ? { shellConfig: parsed.shellConfig } : {}),
    ...(parsed.discoverInstructions !== undefined ? { discoverInstructions: parsed.discoverInstructions } : {}),
    ...(parsed.instructionsPaths ? { instructionsPaths: parsed.instructionsPaths } : {}),
    ...(parsed.todo ? { todo: parsed.todo } : {}),
  };
  void fromEnv;
  return config;
}
