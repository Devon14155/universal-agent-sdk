/**
 * CheckpointStore — hermes-style filesystem snapshots.
 *
 * Before mutating tools (write_file, shell) touch files, the loop asks the
 * store to snapshot the affected paths. Later the model (or the host) can
 * list checkpoints and roll back any one of them — a cheap, transparent
 * undo that does not require git.
 */
export interface Checkpoint {
  id: string;
  label?: string;
  files: string[];
  createdAt: number;
}

export interface CheckpointOptions {
  /** Root dir for snapshots. Default: .omni/checkpoints. */
  dir?: string;
  /** Prune checkpoints older than this many hours. */
  maxAgeHours?: number;
}

export class CheckpointStore {
  private readonly root: string;
  private readonly maxAgeHours?: number;
  private seq = 0;

  constructor(options: CheckpointOptions = {}) {
    this.root = options.dir ?? ".omni/checkpoints";
    this.maxAgeHours = options.maxAgeHours;
  }

  getRoot(): string {
    return this.root;
  }

  /** Snapshot `files` into a timestamped snapshot directory. */
  async snapshot(files: string[], label?: string): Promise<Checkpoint> {
    const fs = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const now = Date.now();
    const id = `${now}-${String(this.seq++).padStart(4, "0")}`;
    const snapDir = pathMod.join(this.root, id);
    await fs.mkdir(snapDir, { recursive: true });
    const copied: string[] = [];
    for (const f of files) {
      try {
        // Files inside the repo get their relative layout; files elsewhere
        // (e.g. /tmp test fixtures) are stashed under _abs so rollback finds them.
        const rel = pathMod.relative(process.cwd(), f);
        const safe = rel.startsWith("..") ? `_abs${pathMod.sep}${Buffer.from(f).toString("base64url")}` : rel;
        const dest = pathMod.join(snapDir, safe);
        await fs.mkdir(pathMod.dirname(dest), { recursive: true });
        await fs.copyFile(f, dest);
        copied.push(safe);
      } catch {
        // File disappeared or was unreadable — skip, not fatal.
      }
    }
    const cp: Checkpoint = { id, label, files: copied, createdAt: now };
    try {
      await fs.writeFile(pathMod.join(snapDir, ".meta.json"), JSON.stringify(cp));
    } catch {
      // Meta write failure is non-fatal.
    }
    return cp;
  }

  async list(): Promise<Checkpoint[]> {
    const fs = await import("node:fs/promises");
    const pathMod = await import("node:path");
    try {
      const entries = await fs.readdir(this.root);
      const cps: Checkpoint[] = [];
      for (const e of entries) {
        try {
          const meta = await fs.readFile(pathMod.join(this.root, e, ".meta.json"), "utf-8");
          cps.push(JSON.parse(meta) as Checkpoint);
        } catch {
          cps.push({ id: e, files: [], createdAt: Number(e.split("-")[0]) || 0 });
        }
      }
      cps.sort((a, b) => a.createdAt - b.createdAt);
      return cps;
    } catch {
      return [];
    }
  }

  /** Restore every file captured by checkpoint `id` to its snapshot state. */
  async rollback(id: string): Promise<{ restored: string[]; errors: string[] }> {
    const fs = await import("node:fs/promises");
    const pathMod = await import("node:path");
    const snapDir = pathMod.join(this.root, id);
    const restored: string[] = [];
    const errors: string[] = [];
    try {
      await fs.access(snapDir);
    } catch {
      return { restored, errors: [`Checkpoint not found: ${id}`] };
    }
    const rels = (await this.list()).find((c) => c.id === id)?.files ?? [];
    for (const rel of rels) {
      try {
        const dest = rel.startsWith("_abs" + pathMod.sep)
          ? pathMod.resolve(process.cwd(), Buffer.from(rel.slice(5), "base64url").toString())
          : pathMod.resolve(process.cwd(), rel);
        await fs.mkdir(pathMod.dirname(dest), { recursive: true });
        await fs.copyFile(pathMod.join(snapDir, rel), dest);
        restored.push(rel);
      } catch (err) {
        errors.push(`${rel}: ${(err as Error).message}`);
      }
    }
    return { restored, errors };
  }

  /** Delete checkpoints older than maxAgeHours (falls back to ctor option). */
  async prune(maxAgeHours?: number): Promise<number> {
    const hours = maxAgeHours ?? this.maxAgeHours;
    if (hours == null) return 0;
    const fs = await import("node:fs/promises");
    const pathMod = await import("node:path");
    let removed = 0;
    const cutoff = Date.now() - hours * 3_600_000;
    for (const cp of await this.list()) {
      if (cp.createdAt < cutoff) {
        try {
          await fs.rm(pathMod.join(this.root, cp.id), { recursive: true });
          removed++;
        } catch {
          // ignore
        }
      }
    }
    return removed;
  }
}
