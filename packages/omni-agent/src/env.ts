/**
 * Platform abstraction layer.
 *
 * All Node-only builtins (crypto, fs, path, child_process) are funneled
 * through this single module so host environments without them
 * (browsers) can keep the rest of the SDK working — the only modules
 * that actually call these functions at runtime are threads, memory,
 * the MCP bridge, and the shell/code exec tools, which hosts simply
 * don't use in the browser.
 */

const hasWebCrypto = typeof globalThis !== "undefined" && globalThis.crypto;

export function uuid(): string {
  if (hasWebCrypto) return globalThis.crypto.randomUUID();
  throw new Error("No crypto available. Provide a UUID function via setUuid().");
}

// customUuid is reserved for future host-injected ID generators (nanoid etc.)
let customUuid: (() => string) | undefined;
void customUuid;

/** Let a host inject its own ID generator (e.g. nanoid in the browser). */
export function setUuid(fn: () => string): void {
  customUuid = fn;
}

/** fs/path access — only used by thread.ts and memory/memory.ts. */
export async function readTextFile(path: string): Promise<string> {
  const fs = await import("node:fs/promises");
  return fs.readFile(path, "utf-8");
}

export async function writeTextFile(path: string, content: string): Promise<void> {
  const fs = await import("node:fs/promises");
  await fs.mkdir(await (await import("node:path")).dirname(path), { recursive: true });
  await fs.writeFile(path, content, "utf-8");
}

export async function listFiles(dir: string): Promise<string[]> {
  const fs = await import("node:fs/promises");
  return fs.readdir(dir);
}

export async function ensureDir(path: string): Promise<void> {
  const fs = await import("node:fs/promises");
  const pathMod = await import("node:path");
  await fs.mkdir(pathMod.dirname(path), { recursive: true });
}

export async function shellExec(command: string): Promise<{ stdout: string; stderr: string; code: number }> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile("sh", ["-c", command], { timeout: 60_000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
        code: err ? (err as { code?: number }).code ?? 1 : 0,
      });
    });
  });
}

export async function spawnProcess(command: string, args: string[], options?: { cwd?: string; env?: Record<string, string> }): Promise<{ stdout: string; stderr: string; code: number }> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve) => {
    const proc = spawn(command, args, { ...options, shell: false });
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (d) => (stdout += String(d)));
    proc.stderr?.on("data", (d) => (stderr += String(d)));
    proc.on("close", (code) => resolve({ stdout, stderr, code: code ?? 1 }));
    proc.on("error", () => resolve({ stdout, stderr, code: 1 }));
  });
}
