import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import * as yaml from "js-yaml";
import { z } from "zod";

import { atomicWriteFile, buildFrontmatterDocument, createKeyedLock, splitFrontmatter } from "./frontmatter";
import { getDefaultDescription } from "./letta";

export type MemoryScope = "global" | "project";
export type MemoryBlockState = "active" | "archived" | "superseded";
export type MemoryBlockType = "profile" | "preferences" | "project" | "area" | "topic" | "person" | "custom";
export type MemorySensitivity = "normal" | "sensitive" | "restricted";
export type MemoryConsent = "explicit" | "none";

export type MemoryBlock = {
  scope: MemoryScope;
  label: string;
  description: string;
  limit: number;
  readOnly: boolean;
  inject: boolean;
  // Frontmatter keys we do not own (e.g. Vault metadata): preserved verbatim
  // on rewrite so a memory_set/replace never silently drops them.
  extraFrontmatter?: Record<string, unknown>;
  value: string;
  filePath: string;
  lastModified: Date;
  // 0.6.0 lifecycle metadata (backward-compatible: defaults on read)
  state: MemoryBlockState;
  createdAt?: string;
  updatedAt?: string;
  source?: string;
  confidence?: number;
  useCount: number;
  lastUsedAt?: string;
  supersededBy?: string;
  stateReason?: string;
  links?: string[];
  // 1.0.0 schema v1 (backward-compatible: inferred when absent)
  schemaVersion?: number;
  type?: MemoryBlockType;
  sensitivity?: MemorySensitivity;
  consent?: MemoryConsent;
  statedOnly?: boolean;
  tags?: string[];
};


function assertSafeMemoryText(value: string, label: string): void {
  // Reject NUL and C0 controls except tab/newline/CR (keeps memory inert and diffable).
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0) throw new Error(`Memory block ${label} contains NUL byte (index ${i})`);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) {
      throw new Error(`Memory block ${label} contains control char 0x${code.toString(16).padStart(2, "0")} (index ${i})`);
    }
    if (code === 0x7f) throw new Error(`Memory block ${label} contains DEL control char (index ${i})`);
  }
}

const MemoryBlockStateSchema = z.enum(["active", "archived", "superseded"]);
const MemoryBlockTypeSchema = z.enum(["profile", "preferences", "project", "area", "topic", "person", "custom"]);
const MemorySensitivitySchema = z.enum(["normal", "sensitive", "restricted"]);
const MemoryConsentSchema = z.enum(["explicit", "none"]);

const FrontmatterSchema = z.looseObject({
  label: z.string().min(1).optional(),
  description: z.string().optional(),
  limit: z.number().int().positive().optional(),
  read_only: z.boolean().optional(),
  inject: z.boolean().optional(),
  // 0.6.0 lifecycle metadata
  state: MemoryBlockStateSchema.optional(),
  created: z.string().optional(),
  updated_at: z.string().optional(),
  source: z.string().optional(),
  confidence: z.number().min(0).max(1).optional(),
  use_count: z.number().int().nonnegative().optional(),
  last_used: z.string().optional(),
  superseded_by: z.string().optional(),
  state_reason: z.string().optional(),
  links: z.array(z.string()).optional(),
  // 1.0.0 schema v1
  schema_version: z.number().int().positive().optional(),
  type: MemoryBlockTypeSchema.optional(),
  sensitivity: MemorySensitivitySchema.optional(),
  consent: MemoryConsentSchema.optional(),
  stated_only: z.boolean().optional(),
  tags: z.array(z.string()).optional(),
});

type ParsedFrontmatter = z.infer<typeof FrontmatterSchema>;

function parseFrontmatter(frontmatterText: string | undefined): ParsedFrontmatter {
  if (!frontmatterText) {
    return {};
  }

  const loaded = yaml.load(frontmatterText);
  const parsed = FrontmatterSchema.safeParse(loaded);
  if (!parsed.success) {
    throw new Error(`Invalid frontmatter: ${parsed.error.message}`);
  }

  return parsed.data;
}

const DEFAULT_LIMIT = 5000;

function inferMemoryType(label: string, scope: MemoryScope): MemoryBlockType {
  const l = label.toLowerCase();
  if (l === "persona" || l === "profile" || l === "human") return "profile";
  if (l === "preferences" || l === "preference") return "preferences";
  if (l === "project") return "project";
  if (l.startsWith("area.") || l.startsWith("area-") || l.startsWith("proj-")) return "area";
  if (l.startsWith("topic.") || l.startsWith("topic-")) return "topic";
  if (l.startsWith("person.") || l.startsWith("person-") || l.startsWith("people.")) return "person";
  return scope === "project" ? "project" : "custom";
}

function normalizeTags(tags: unknown): string[] | undefined {
  if (!Array.isArray(tags)) return undefined;
  const out = tags.map((t) => String(t).trim()).filter(Boolean);
  return out.length > 0 ? Array.from(new Set(out)) : undefined;
}

async function readBlockFile(
  scope: MemoryScope,
  filePath: string,
): Promise<MemoryBlock> {
  const [raw, stats] = await Promise.all([
    fs.readFile(filePath, "utf-8"),
    fs.stat(filePath),
  ]);
  const { frontmatterText, body } = splitFrontmatter(raw);
  const fm = parseFrontmatter(frontmatterText);
  const knownKeys = new Set([
    "label", "description", "limit", "read_only", "inject",
    "state", "created", "updated_at", "source", "confidence",
    "use_count", "last_used", "superseded_by", "state_reason", "links",
    "schema_version", "type", "sensitivity", "consent", "stated_only", "tags",
  ]);
  const extraFrontmatter: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(fm)) {
    if (!knownKeys.has(key)) extraFrontmatter[key] = entry;
  }

  const label = (fm.label ?? path.basename(filePath, path.extname(filePath))).trim();
  const description = (fm.description && fm.description.trim().length > 0
    ? fm.description
    : getDefaultDescription(label)).trim();
  const limit = fm.limit ?? DEFAULT_LIMIT;
  const readOnly = (fm.read_only ?? false) === true;
  const inject = (fm.inject ?? true) === true;
  const state = fm.state ?? "active";

  return {
    scope,
    label,
    description,
    limit,
    readOnly,
    inject,
    extraFrontmatter,
    value: body.trim(),
    filePath,
    lastModified: stats.mtime,
    state,
    createdAt: fm.created,
    updatedAt: fm.updated_at,
    source: fm.source,
    confidence: fm.confidence,
    useCount: fm.use_count ?? 0,
    lastUsedAt: fm.last_used,
    supersededBy: fm.superseded_by,
    stateReason: fm.state_reason,
    schemaVersion: fm.schema_version ?? 1,
    type: fm.type ?? inferMemoryType(label, scope),
    sensitivity: fm.sensitivity ?? "normal",
    consent: fm.consent ?? "none",
    statedOnly: fm.stated_only ?? false,
    tags: normalizeTags(fm.tags),
  };
}

async function writeBlockFile(
  filePath: string,
  block: Pick<MemoryBlock, "label" | "description" | "limit" | "readOnly" | "inject" | "value"> & {
    extraFrontmatter?: Record<string, unknown>;
    state?: MemoryBlockState;
    createdAt?: string;
    updatedAt?: string;
    source?: string;
    confidence?: number;
    useCount?: number;
    lastUsedAt?: string;
    supersededBy?: string;
    stateReason?: string;
    schemaVersion?: number;
    type?: MemoryBlockType;
    sensitivity?: MemorySensitivity;
    consent?: MemoryConsent;
    statedOnly?: boolean;
    tags?: string[];
  },
): Promise<void> {
  const frontmatter: Record<string, unknown> = {
    // Unknown keys first: the keys below are the plugin's own and always win.
    ...(block.extraFrontmatter ?? {}),
    label: block.label,
    description: block.description,
    limit: block.limit,
    read_only: block.readOnly,
  };
  if (block.inject === false) frontmatter.inject = false;
  // 0.6.0 lifecycle metadata (only persist meaningful values; keeps legacy files clean)
  if (block.state && block.state !== "active") frontmatter.state = block.state;
  if (block.createdAt) frontmatter.created = block.createdAt;
  if (block.updatedAt) frontmatter.updated_at = block.updatedAt;
  if (block.source) frontmatter.source = block.source;
  if (typeof block.confidence === "number" && Number.isFinite(block.confidence)) {
    frontmatter.confidence = block.confidence;
  }
  if (typeof block.useCount === "number" && block.useCount > 0) frontmatter.use_count = block.useCount;
  if (block.lastUsedAt) frontmatter.last_used = block.lastUsedAt;
  if (block.supersededBy) frontmatter.superseded_by = block.supersededBy;
  if (block.stateReason) frontmatter.state_reason = block.stateReason;
  // 1.0.0 schema v1 (persist when meaningful; keeps old blocks readable)
  const schemaVersion = block.schemaVersion ?? 1;
  if (schemaVersion !== 1 || block.type || block.sensitivity || block.consent || block.statedOnly || (block.tags && block.tags.length > 0)) {
    frontmatter.schema_version = schemaVersion;
  }
  if (block.type) frontmatter.type = block.type;
  if (block.sensitivity && block.sensitivity !== "normal") frontmatter.sensitivity = block.sensitivity;
  if (block.consent && block.consent !== "none") frontmatter.consent = block.consent;
  if (block.statedOnly) frontmatter.stated_only = true;
  if (block.tags && block.tags.length > 0) frontmatter.tags = Array.from(new Set(block.tags.map((t) => t.trim()).filter(Boolean)));
  const content = buildFrontmatterDocument(frontmatter, block.value);

  await atomicWriteFile(filePath, content);
}

function validateLabel(label: string): string {
  const trimmed = label.trim();
  if (!/^[a-z0-9][a-z0-9._-]{1,60}$/i.test(trimmed) || trimmed.includes("..") || trimmed.endsWith(".")) {
    throw new Error(
      `Invalid label "${label}". Use letters/numbers/dot/dash/underscore (2-61 chars), sem '..'.`,
    );
  }
  return trimmed;
}

function notFoundError(
  scope: MemoryScope,
  label: string,
  current: string,
  oldText: string,
  editIndex?: number,
): Error {
  const which = editIndex === undefined ? "" : ` (edit #${editIndex + 1})`;
  return new Error(
    `Old text not found in ${scope}:${label}${which}.\n` +
      `Searched for:\n${oldText}\n\n` +
      `Current value of ${scope}:${label} (chars=${current.length}):\n${current}`,
  );
}

export type MemoryWriteResult = {
  scope: MemoryScope;
  label: string;
  chars: number;
  limit: number;
  overage: number;
};

export type MemoryEdit = { oldText: string; newText: string };


type MemoryHistoryEvent = {
  ts: string;
  scope: MemoryScope;
  label: string;
  op: "set" | "replace" | "archive" | "transition" | "rollback";
  fromState?: MemoryBlockState;
  toState?: MemoryBlockState;
  source?: string;
  reason?: string;
  confidence?: number;
  supersededBy?: string;
  beforeChars?: number;
  afterChars?: number;
  beforeHash?: string;
  afterHash?: string;
  // Optional snapshots for safe rollback (capped). Omitted when too large.
  beforeValue?: string;
  afterValue?: string;
};

function hashValue(v: string): string {
  let h = 2166136261;
  for (let i = 0; i < v.length; i++) { h ^= v.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16);
}

const HISTORY_MAX_LINES = 300;
const HISTORY_KEEP_LINES = 200;
const HISTORY_SNAPSHOT_MAX_CHARS = 12000;

function capSnapshot(v: string | undefined): string | undefined {
  if (typeof v !== "string") return undefined;
  if (v.length > HISTORY_SNAPSHOT_MAX_CHARS) return undefined; // too big: keep hashes only
  return v;
}

async function appendHistory(dir: string, event: MemoryHistoryEvent): Promise<void> {
  try {
    const hdir = path.join(dir, ".history");
    await fs.mkdir(hdir, { recursive: true });
    const file = path.join(hdir, `${normalizeLabelForPath(event.label)}.jsonl`);
    const safe: MemoryHistoryEvent = {
      ...event,
      beforeValue: capSnapshot(event.beforeValue),
      afterValue: capSnapshot(event.afterValue),
    };
    await fs.appendFile(file, JSON.stringify(safe) + "\n", "utf-8");
    // rotation: keep file bounded (best-effort)
    try {
      const raw = await fs.readFile(file, "utf-8");
      const lines = raw.split("\n").filter((l) => l.trim().length > 0);
      if (lines.length > HISTORY_MAX_LINES) {
        await fs.writeFile(file, lines.slice(-HISTORY_KEEP_LINES).join("\n") + "\n", "utf-8");
      }
    } catch { /* ignore */ }
  } catch {
    // history is best-effort; never block the main write
  }
}

function normalizeLabelForPath(label: string): string {
  return label.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "block";
}

function normalizeDedupText(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s_-]+/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3);
}

export function similarityScore(a: string, b: string): number {
  const ta = new Set(normalizeDedupText(a));
  const tb = new Set(normalizeDedupText(b));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  const union = ta.size + tb.size - inter;
  return union === 0 ? 0 : inter / union;
}

export type DuplicateCandidate = {
  a: { scope: MemoryScope; label: string };
  b: { scope: MemoryScope; label: string };
  score: number;
  reason: string;
};

export type MemoryStore = {
  ensureSeed(): Promise<void>;
  listBlocks(scope: MemoryScope | "all"): Promise<MemoryBlock[]>;
  scanIntegrity(scope: MemoryScope | "all"): Promise<string[]>;
  backup(destDir: string, scope?: MemoryScope | "all"): Promise<{ destDir: string; files: number }>;
  restore(srcDir: string, scope?: MemoryScope | "all"): Promise<{ srcDir: string; files: number }>;
  findDuplicateBlocks(scope: MemoryScope | "all", opts?: { threshold?: number }): Promise<DuplicateCandidate[]>;
  getHistory(scope: MemoryScope, label: string, limit?: number): Promise<MemoryHistoryEvent[]>;
  getBlock(scope: MemoryScope, label: string): Promise<MemoryBlock>;
  touchBlock(scope: MemoryScope, label: string): Promise<MemoryBlock>;
  rollbackBlock(scope: MemoryScope, label: string, steps?: number): Promise<MemoryBlock>;
  setBlock(
    scope: MemoryScope,
    label: string,
    value: string,
    opts?: {
      description?: string;
      limit?: number;
      inject?: boolean;
      ifMtime?: number;
      source?: string;
      confidence?: number;
      state?: MemoryBlockState;
      supersededBy?: string;
      stateReason?: string;
      type?: MemoryBlockType;
      sensitivity?: MemorySensitivity;
      consent?: MemoryConsent;
      statedOnly?: boolean;
      tags?: string[];
    },
  ): Promise<MemoryWriteResult>;
  replaceInBlock(
    scope: MemoryScope,
    label: string,
    oldText: string,
    newText: string,
    opts?: { limit?: number; inject?: boolean; source?: string; confidence?: number },
  ): Promise<MemoryWriteResult>;
  replaceManyInBlock(
    scope: MemoryScope,
    label: string,
    edits: MemoryEdit[],
    opts?: { limit?: number; inject?: boolean; source?: string; confidence?: number },
  ): Promise<MemoryWriteResult>;
  archiveBlock(
    scope: MemoryScope,
    label: string,
  ): Promise<{ scope: MemoryScope; label: string; archivedPath: string }>;
  transitionBlock(
    scope: MemoryScope,
    label: string,
    state: MemoryBlockState,
    opts?: { supersededBy?: string; reason?: string; source?: string },
  ): Promise<{ scope: MemoryScope; label: string; state: MemoryBlockState; archivedPath?: string }>;
};

type SeedBlock = {
  scope: MemoryScope;
  label: string;
  description: string;
  limit: number;
  inject: boolean;
  type: MemoryBlockType;
  statedOnly: boolean;
};

const SEED_BLOCKS: SeedBlock[] = [
  {
    scope: "global",
    label: "persona",
    description: "Como o agente deve se comportar (voz, estilo, limites). Sempre injetado; mantenha curto.",
    limit: 5000,
    inject: true,
    type: "profile",
    statedOnly: true,
  },
  {
    scope: "global",
    label: "human",
    description: "Fatos duráveis sobre o dono (preferências, contexto). Só o que foi declarado; não sensível sem pedido explícito.",
    limit: 2000,
    inject: true,
    type: "profile",
    statedOnly: true,
  },
  {
    scope: "project",
    label: "project",
    description: "Estado durável do projeto atual (decisões, convenções, caminhos). Só o que muda decisões futuras.",
    limit: 2000,
    inject: true,
    type: "project",
    statedOnly: true,
  },
];

function scopeDir(projectDirectory: string, scope: MemoryScope): string {
  return scope === "global"
    ? path.join(os.homedir(), ".config", "opencode", "memory")
    : path.join(projectDirectory, ".opencode", "memory");
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

// Project scope is the nearest ancestor that owns a `.opencode/memory`
// directory, so a session started inside a project shares that project's
// blocks and journal key instead of the home directory's. Falls back to the
// starting directory when no ancestor has one.
export async function resolveProjectRoot(start: string): Promise<string> {
  // Keeps the caller's path spelling when nothing matches: journal entries are
  // keyed by this string, so normalizing would orphan the existing history.
  let dir = start;
  for (;;) {
    const parent = path.dirname(dir);
    // Never treat a filesystem root as a project: a stray `.opencode/memory`
    // at the drive root would swallow every directory on that drive.
    if (parent === dir) return start;
    if (await exists(path.join(dir, ".opencode", "memory"))) return dir;
    dir = parent;
  }
}

async function ensureGitignore(projectDirectory: string): Promise<void> {
  const memoryDir = path.join(projectDirectory, ".opencode", "memory");
  const gitignorePath = path.join(memoryDir, ".gitignore");

  await fs.mkdir(memoryDir, { recursive: true });

  if (await exists(gitignorePath)) {
    return;
  }

  await fs.writeFile(gitignorePath, "*\n", "utf-8");
}

function stableSortBlocks(blocks: MemoryBlock[]): MemoryBlock[] {
  // Stable ordering for prompt caching (if provider supported).
  // Prefer a small set of canonical blocks first.
  const priority = (block: MemoryBlock): [number, string] => {
    if (block.scope === "global" && block.label === "persona") return [0, block.label];
    if (block.scope === "global" && block.label === "human") return [1, block.label];
    if (block.scope === "project" && block.label === "project") return [2, block.label];

    const scopeBase = block.scope === "global" ? 10 : 20;
    return [scopeBase, block.label];
  };

  blocks.sort((a, b) => {
    const [pa, la] = priority(a);
    const [pb, lb] = priority(b);
    if (pa !== pb) return pa - pb;
    return la.localeCompare(lb);
  });

  return blocks;
}

export type MemoryStoreOptions = {
  disableGlobal?: boolean;
  // Called when a block file cannot be parsed, instead of the block silently
  // disappearing from listings/injection.
  onInvalidBlock?: (filePath: string, error: unknown) => void;
};

export function createMemoryStore(
  projectDirectory: string,
  storeOpts?: MemoryStoreOptions,
): MemoryStore {
  const disableGlobal = storeOpts?.disableGlobal === true;

  function assertGlobalAllowed(scope: MemoryScope): void {
    if (disableGlobal && scope === "global") {
      throw new Error(
        "Global memory scope is disabled. Only project-scoped memory blocks are available.",
      );
    }
  }

  const onInvalidBlock = storeOpts?.onInvalidBlock;
  // Serializes read-modify-write cycles per block file within this process:
  // without it, two concurrent replaces read the same value and the second
  // write silently clobbers the first edit.
  const writeLock = createKeyedLock();

  return {
    async ensureSeed() {
      await ensureGitignore(projectDirectory);

      for (const seed of SEED_BLOCKS) {
        if (disableGlobal && seed.scope === "global") {
          continue;
        }

        const dir = scopeDir(projectDirectory, seed.scope);
        await fs.mkdir(dir, { recursive: true });

        const filePath = path.join(dir, `${seed.label}.md`);
        if (await exists(filePath)) {
          continue;
        }

        await writeBlockFile(filePath, {
          label: seed.label,
          description: seed.description,
          limit: seed.limit,
          readOnly: false,
          inject: seed.inject,
          value: "",
          schemaVersion: 1,
          type: seed.type,
          sensitivity: "normal",
          consent: "none",
          statedOnly: seed.statedOnly,
          tags: [],
        });
      }
    },

    async scanIntegrity(scope) {
      let scopes: MemoryScope[];
      if (scope === "all") {
        scopes = disableGlobal ? ["project"] : ["global", "project"];
      } else {
        if (disableGlobal && scope === "global") return [];
        scopes = [scope];
      }
      const issues: string[] = [];
      for (const s of scopes) {
        const dir = scopeDir(projectDirectory, s);
        if (!(await exists(dir))) continue;
        let entries: import("node:fs").Dirent[] = [];
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch (err) {
          issues.push(`unreadable dir: ${dir} (${(err as Error).message})`);
          continue;
        }
        const checkFile = async (filePath: string) => {
          if (filePath.endsWith(".tmp")) {
            issues.push(`orphan temp file: ${filePath}`);
            return;
          }
          if (!filePath.endsWith(".md")) return;
          try {
            await readBlockFile(s, filePath);
          } catch (err) {
            issues.push(`invalid block: ${filePath} (${(err as Error).message})`);
          }
        };
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isFile()) {
            await checkFile(full);
            continue;
          }
          if (entry.isDirectory() && !entry.name.startsWith(".")) {
            try {
              const subEntries = await fs.readdir(full, { withFileTypes: true });
              for (const se of subEntries) {
                if (se.isFile()) await checkFile(path.join(full, se.name));
              }
            } catch (err) {
              issues.push(`unreadable dir: ${full} (${(err as Error).message})`);
            }
          }
        }
      }
      return issues;
    },

    async backup(destDir: string, scope: MemoryScope | "all" = "all") {
      let scopes: MemoryScope[];
      if (scope === "all") scopes = disableGlobal ? ["project"] : ["global", "project"];
      else scopes = disableGlobal && scope === "global" ? [] : [scope];
      let files = 0;
      for (const s of scopes) {
        const src = scopeDir(projectDirectory, s);
        if (!(await exists(src))) continue;
        const dst = path.join(destDir, s);
        await fs.mkdir(dst, { recursive: true });
        await fs.cp(src, dst, { recursive: true, force: true, filter: (p) => !p.endsWith(".tmp") });
        // count .md files copied
        const countMd = async (dir: string): Promise<number> => {
          let n = 0;
          let entries: import("node:fs").Dirent[] = [];
          try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return 0; }
          for (const e of entries) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) n += await countMd(full);
            else if (e.isFile() && e.name.endsWith(".md")) n++;
          }
          return n;
        };
        files += await countMd(dst);
      }
      return { destDir, files };
    },

    async restore(srcDir: string, scope: MemoryScope | "all" = "all") {
      let scopes: MemoryScope[];
      if (scope === "all") scopes = disableGlobal ? ["project"] : ["global", "project"];
      else scopes = disableGlobal && scope === "global" ? [] : [scope];
      let files = 0;
      for (const s of scopes) {
        const src = path.join(srcDir, s);
        if (!(await exists(src))) continue;
        const dst = scopeDir(projectDirectory, s);
        await fs.mkdir(dst, { recursive: true });
        // restore exact .md state: remove dst md files not present in backup
        const listMd = async (dir: string, base = dir): Promise<Set<string>> => {
          const out = new Set<string>();
          let entries: import("node:fs").Dirent[] = [];
          try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
          for (const e of entries) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) { for (const x of await listMd(full, base)) out.add(x); }
            else if (e.isFile() && e.name.endsWith(".md")) out.add(path.relative(base, full));
          }
          return out;
        };
        const backupSet = await listMd(src);
        const dstSet = await listMd(dst);
        for (const rel of dstSet) {
          if (!backupSet.has(rel)) await fs.rm(path.join(dst, rel), { force: true });
        }
        await fs.cp(src, dst, { recursive: true, force: true });
        files += backupSet.size;
      }
      return { srcDir, files };
    },

    async listBlocks(scope) {
      let scopes: MemoryScope[];
      if (scope === "all") {
        scopes = disableGlobal ? ["project"] : ["global", "project"];
      } else {
        if (disableGlobal && scope === "global") {
          return [];
        }
        scopes = [scope];
      }
      const blocks: MemoryBlock[] = [];

      for (const s of scopes) {
        const dir = scopeDir(projectDirectory, s);
        if (!(await exists(dir))) {
          continue;
        }

        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile() && entry.name.endsWith(".md")) {
            const filePath = path.join(dir, entry.name);
            try { blocks.push(await readBlockFile(s, filePath)); } catch (err) { onInvalidBlock?.(filePath, err); }
            continue;
          }
          // one-level subdir (e.g. projects/*.md) for on-demand project blocks
          if (entry.isDirectory() && !entry.name.startsWith(".")) {
            const sub = path.join(dir, entry.name);
            try {
              const subEntries = await fs.readdir(sub, { withFileTypes: true });
              for (const se of subEntries) {
                if (!se.isFile() || !se.name.endsWith(".md")) continue;
                const subFilePath = path.join(sub, se.name);
                try { blocks.push(await readBlockFile(s, subFilePath)); } catch (err) { onInvalidBlock?.(subFilePath, err); }
              }
            } catch { /* ignore */ }
          }
        }
      }

      return stableSortBlocks(blocks)
    },

    async getHistory(scope, label, limit = 20) {
      assertGlobalAllowed(scope);
      const safeLabel = validateLabel(label);
      const dir = scopeDir(projectDirectory, scope);
      const file = path.join(dir, ".history", `${normalizeLabelForPath(safeLabel)}.jsonl`);
      try {
        const raw = await fs.readFile(file, "utf-8");
        const lines = raw.trim().split(/\r?\n/).filter(Boolean);
        const events: MemoryHistoryEvent[] = [];
        for (const line of lines.slice(-Math.max(1, limit))) {
          try { events.push(JSON.parse(line) as MemoryHistoryEvent); } catch {}
        }
        return events;
      } catch {
        return [];
      }
    },

    async findDuplicateBlocks(scope, opts) {
      const threshold = typeof opts?.threshold === "number" ? opts.threshold : 0.82;
      const blocks = (await this.listBlocks(scope)).filter(
        (b) => b.state !== "archived" && b.state !== "superseded",
      );
      const out: DuplicateCandidate[] = [];
      for (let i = 0; i < blocks.length; i++) {
        for (let j = i + 1; j < blocks.length; j++) {
          const a = blocks[i];
          const b = blocks[j];
          if (!a || !b) continue;
          // never suggest cross-scope destructive action; still report
          const score = similarityScore(a.value, b.value);
          if (score < threshold) continue;
          const sameScope = a.scope === b.scope;
          const reason = sameScope
            ? "high content overlap in same scope (suggest review/merge; keep provenance)"
            : "high content overlap across scopes (suggest review; do not auto-delete)";
          out.push({
            a: { scope: a.scope, label: a.label },
            b: { scope: b.scope, label: b.label },
            score: Math.round(score * 1000) / 1000,
            reason,
          });
        }
      }
      out.sort((x, y) => y.score - x.score);
      return out;
    },

    async getBlock(scope, label) {
      assertGlobalAllowed(scope);
      const safeLabel = validateLabel(label);
      const dir = scopeDir(projectDirectory, scope);
      const direct = path.join(dir, `${safeLabel}.md`);
      if (await exists(direct)) return readBlockFile(scope, direct);
      // search one-level subdirs
      if (await exists(dir)) {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          const candidate = path.join(dir, entry.name, `${safeLabel}.md`);
          if (await exists(candidate)) return readBlockFile(scope, candidate);
          // fallback: match by frontmatter label
          try {
            const sub = await fs.readdir(path.join(dir, entry.name), { withFileTypes: true });
            for (const se of sub) {
              if (!se.isFile() || !se.name.endsWith(".md")) continue;
              const fp = path.join(dir, entry.name, se.name);
              try {
                const b = await readBlockFile(scope, fp);
                if (b.label === safeLabel) return b;
              } catch { /* ignore */ }
            }
          } catch { /* ignore */ }
        }
      }
      throw new Error(`Memory block not found: ${scope}:${safeLabel}`);
    },

    async touchBlock(scope, label) {
      const b = await this.getBlock(scope, label);
      const last = b.lastUsedAt ? Date.parse(b.lastUsedAt) : 0;
      const now = Date.now();
      // Throttle: at most once per hour to avoid write churn.
      if (last && now - last < 60 * 60 * 1000) return b;
      const nowIso = new Date(now).toISOString();
      const next: MemoryBlock = { ...b, useCount: (b.useCount ?? 0) + 1, lastUsedAt: nowIso };
      try {
        await writeBlockFile(b.filePath, {
          label: b.label,
          description: b.description,
          limit: b.limit,
          readOnly: b.readOnly,
          inject: b.inject,
          extraFrontmatter: b.extraFrontmatter,
          value: b.value,
          state: b.state ?? "active",
          createdAt: b.createdAt,
          updatedAt: b.updatedAt, // usage telemetry must not fake content edits
          source: b.source,
          confidence: b.confidence,
          useCount: next.useCount,
          lastUsedAt: next.lastUsedAt,
          supersededBy: b.supersededBy,
          stateReason: b.stateReason,
          schemaVersion: 1,
          type: b.type ?? inferMemoryType(b.label, b.scope),
          sensitivity: b.sensitivity ?? "normal",
          consent: b.consent ?? "none",
          statedOnly: b.statedOnly ?? false,
          tags: b.tags,
        });
        return next;
      } catch {
        return b; // best-effort
      }
    },

    async rollbackBlock(scope, label, steps = 1) {
      assertGlobalAllowed(scope);
      const safeLabel = validateLabel(label);
      const dir = scopeDir(projectDirectory, scope);
      const history = await this.getHistory(scope, safeLabel, 200);
      const withSnap = history.filter((e) => typeof e.beforeValue === "string");
      const idx = withSnap.length - Math.max(1, Math.floor(steps));
      const target = withSnap[idx];
      if (!target || typeof target.beforeValue !== "string") {
        throw new Error(`No rollback snapshot available for ${scope}:${safeLabel}`);
      }
      const block = await this.getBlock(scope, safeLabel);
      if (block.readOnly) throw new Error(`Block is read-only: ${scope}:${safeLabel}`);
      const nowIso = new Date().toISOString();
      const nextValue = target.beforeValue;
      const nextState = target.fromState ?? block.state ?? "active";
      await writeBlockFile(block.filePath, {
        label: block.label,
        description: block.description,
        limit: block.limit,
        readOnly: block.readOnly,
        inject: nextState === "active" ? true : block.inject,
        extraFrontmatter: block.extraFrontmatter,
        value: nextValue,
        state: nextState,
        createdAt: block.createdAt ?? nowIso,
        updatedAt: nowIso,
        source: block.source,
        confidence: block.confidence,
        useCount: block.useCount ?? 0,
        lastUsedAt: block.lastUsedAt,
        supersededBy: nextState === "superseded" ? block.supersededBy : undefined,
        stateReason: `rollback to ${target.ts}`,
        schemaVersion: 1,
        type: block.type ?? inferMemoryType(block.label, scope),
        sensitivity: block.sensitivity ?? "normal",
        consent: block.consent ?? "none",
        statedOnly: block.statedOnly ?? false,
        tags: block.tags,
      });
      await appendHistory(dir, {
        ts: nowIso,
        scope,
        label: safeLabel,
        op: "rollback",
        fromState: block.state,
        toState: nextState,
        source: "system",
        reason: `rollback to ${target.ts} (${target.op})`,
        beforeChars: block.value.length,
        afterChars: nextValue.length,
        beforeHash: hashValue(block.value),
        afterHash: hashValue(nextValue),
        beforeValue: block.value,
        afterValue: nextValue,
      });
      return readBlockFile(scope, block.filePath);
    },

    async setBlock(scope, label, value, opts) {
      assertGlobalAllowed(scope);
      const safeLabel = validateLabel(label);
      const dir = scopeDir(projectDirectory, scope);
      await fs.mkdir(dir, { recursive: true });

      // Resolve the target path first (an existing block may live in a
      // subdir), then re-read metadata inside the per-file lock so defaults
      // (limit/inject/readOnly) come from the latest on-disk state.
      let filePath = path.join(dir, `${safeLabel}.md`);
      if (!(await exists(filePath))) {
        try { filePath = (await this.getBlock(scope, safeLabel)).filePath; } catch { /* new block at direct path */ }
      }

      return writeLock(path.resolve(filePath), async () => {
        const existing: MemoryBlock | undefined = (await exists(filePath)) ? await readBlockFile(scope, filePath) : undefined;

        if (existing?.readOnly) {
          throw new Error(`Memory block is read-only: ${scope}:${safeLabel}`);
        }

        assertSafeMemoryText(value, `${scope}:${safeLabel}`);

        // Compare-and-swap: two sessions writing the same block used to be
        // last-write-wins and silently drop the other's edit. Callers that
        // read first can pass the mtime they saw and get a conflict instead.
        if (opts?.ifMtime !== undefined) {
          const current = existing?.lastModified.getTime();
          if (current !== opts.ifMtime) {
            throw new Error(
              `Memory block changed since it was read: ${scope}:${safeLabel} is at ${current ?? "absent"}; read it again and retry.`,
            );
          }
        }

        const description = (opts?.description ?? existing?.description ?? "").trim();
        const limit = opts?.limit ?? existing?.limit ?? 5000;
        const nowIso = new Date().toISOString();
        const nextState = opts?.state ?? existing?.state ?? "active";

        await writeBlockFile(filePath, {
          label: safeLabel,
          description,
          limit,
          readOnly: existing?.readOnly ?? false,
          inject: opts?.inject ?? existing?.inject ?? true,
          extraFrontmatter: existing?.extraFrontmatter,
          value,
          state: nextState,
          createdAt: existing?.createdAt ?? nowIso,
          updatedAt: nowIso,
          source: opts?.source ?? existing?.source,
          confidence: opts?.confidence ?? existing?.confidence,
          useCount: existing?.useCount ?? 0,
          lastUsedAt: existing?.lastUsedAt,
          supersededBy: opts?.supersededBy ?? existing?.supersededBy,
          stateReason: opts?.stateReason ?? existing?.stateReason,
          schemaVersion: 1,
          type: (opts as any)?.type ?? existing?.type ?? inferMemoryType(safeLabel, scope),
          sensitivity: (opts as any)?.sensitivity ?? existing?.sensitivity ?? "normal",
          consent: (opts as any)?.consent ?? existing?.consent ?? "none",
          statedOnly: (opts as any)?.statedOnly ?? existing?.statedOnly ?? false,
          tags: (opts as any)?.tags ?? existing?.tags,
        });
        await appendHistory(scopeDir(projectDirectory, scope), {
          ts: nowIso, scope, label: safeLabel, op: "set",
          fromState: existing?.state, toState: nextState,
          source: opts?.source ?? existing?.source,
          confidence: opts?.confidence ?? existing?.confidence,
          beforeChars: existing?.value.length, afterChars: value.length,
          beforeHash: existing ? hashValue(existing.value) : undefined,
          afterHash: hashValue(value),
          beforeValue: existing?.value,
          afterValue: value,
        });

        return {
          scope,
          label: safeLabel,
          chars: value.length,
          limit,
          overage: Math.max(0, value.length - limit),
        };
      });
    },

    async replaceInBlock(scope, label, oldText, newText, opts) {
      return this.replaceManyInBlock(scope, label, [{ oldText, newText }], opts);
    },

    async replaceManyInBlock(scope, label, edits, opts) {
      assertGlobalAllowed(scope);
      const located = await this.getBlock(scope, label);

      // Re-read inside the per-file lock: concurrent replaces must apply to
      // the latest value, not clobber each other from a stale snapshot.
      return writeLock(path.resolve(located.filePath), async () => {
        const block = await this.getBlock(scope, label);
        if (block.readOnly) {
          throw new Error(`Memory block is read-only: ${scope}:${block.label}`);
        }

        if (edits.length === 0) {
          throw new Error(`No edits provided for ${scope}:${block.label}.`);
        }

        let next = block.value;
        for (const [index, edit] of edits.entries()) {
          if (edit.oldText.length === 0) {
            throw new Error(`Edit #${index + 1} has an empty oldText for ${scope}:${block.label}.`);
          }
          const occurrences = next.split(edit.oldText).length - 1;
          if (occurrences === 0) {
            throw notFoundError(scope, block.label, next, edit.oldText, index);
          }
          if (occurrences > 1) {
            throw new Error(
              `Edit #${index + 1} oldText occurs ${occurrences} times in ${scope}:${block.label}; ` +
              `add more context so it matches exactly one place.`,
            );
          }
          // Function replacer: a string replacement would interpret $&, $1,
          // $` and $' in newText as substitution patterns and corrupt it.
          next = next.replace(edit.oldText, () => edit.newText);
        }

        assertSafeMemoryText(next, `${scope}:${block.label}`);

        const limit = opts?.limit ?? block.limit;
        const nowIso = new Date().toISOString();

        await writeBlockFile(block.filePath, {
          label: block.label,
          description: block.description,
          limit,
          readOnly: block.readOnly,
          inject: opts?.inject ?? block.inject,
          extraFrontmatter: block.extraFrontmatter,
          value: next,
          state: block.state ?? "active",
          createdAt: block.createdAt ?? nowIso,
          updatedAt: nowIso,
          source: opts?.source ?? block.source,
          confidence: opts?.confidence ?? block.confidence,
          useCount: block.useCount ?? 0,
          lastUsedAt: block.lastUsedAt,
          supersededBy: block.supersededBy,
          stateReason: block.stateReason,
          schemaVersion: 1,
          type: (opts as any)?.type ?? block.type ?? inferMemoryType(block.label, scope),
          sensitivity: (opts as any)?.sensitivity ?? block.sensitivity ?? "normal",
          consent: (opts as any)?.consent ?? block.consent ?? "none",
          statedOnly: (opts as any)?.statedOnly ?? block.statedOnly ?? false,
          tags: (opts as any)?.tags ?? block.tags,
        });

        const dir = scopeDir(projectDirectory, scope);
        await appendHistory(dir, {
          ts: nowIso,
          scope,
          label: block.label,
          op: "replace",
          fromState: block.state,
          toState: block.state ?? "active",
          source: opts?.source ?? block.source,
          reason: "replace",
          beforeChars: block.value.length,
          afterChars: next.length,
          beforeHash: hashValue(block.value),
          afterHash: hashValue(next),
          beforeValue: block.value,
          afterValue: next,
        });

        return {
          scope,
          label: block.label,
          chars: next.length,
          limit,
          overage: Math.max(0, next.length - limit),
        };
      });
    },

    async archiveBlock(scope, label) {
      assertGlobalAllowed(scope);
      const located = await this.getBlock(scope, label);

      return writeLock(path.resolve(located.filePath), async () => {
        const block = await this.getBlock(scope, label);
        if (block.readOnly) {
          throw new Error(`Memory block is read-only: ${scope}:${block.label}`);
        }

        // Dot-directory so listBlocks/getBlock skip the archived files.
        const archiveDir = path.join(path.dirname(block.filePath), ".archive");
        await fs.mkdir(archiveDir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 17);
        // Mark state=archived before move so the archived file is self-describing (reversible).
        const nowIso = new Date().toISOString();
        await writeBlockFile(block.filePath, {
          label: block.label,
          description: block.description,
          limit: block.limit,
          readOnly: block.readOnly,
          inject: false,
          extraFrontmatter: block.extraFrontmatter,
          value: block.value,
          state: "archived",
          createdAt: block.createdAt ?? nowIso,
          updatedAt: nowIso,
          source: block.source,
          confidence: block.confidence,
          useCount: block.useCount ?? 0,
          lastUsedAt: block.lastUsedAt,
          supersededBy: block.supersededBy,
          stateReason: block.stateReason ?? "archived",
          schemaVersion: 1,
          type: block.type ?? inferMemoryType(block.label, scope),
          sensitivity: block.sensitivity ?? "normal",
          consent: block.consent ?? "none",
          statedOnly: block.statedOnly ?? false,
          tags: block.tags,
        });
        const archivedPath = path.join(archiveDir, `${block.label}-${stamp}.md`);
        await fs.rename(block.filePath, archivedPath);

        return { scope, label: block.label, archivedPath };
      });
    },

    async transitionBlock(scope, label, state, opts) {
      assertGlobalAllowed(scope);
      const safeLabel = validateLabel(label);
      const dir = scopeDir(projectDirectory, scope);
      const livePath = path.join(dir, `${safeLabel}.md`);

      // Locate block: live dir first, then .archive/ (restore case).
      let located: MemoryBlock | null = null;
      let fromArchivePath: string | null = null;
      try {
        located = await this.getBlock(scope, safeLabel);
      } catch {
        // look in .archive for latest archived file matching label
        const archiveDir = path.join(dir, ".archive");
        try {
          const names = (await fs.readdir(archiveDir))
            .filter((n) => n.startsWith(`${safeLabel}-`) && n.endsWith(".md"))
            .sort();
          const last = names[names.length - 1];
          if (last) {
            fromArchivePath = path.join(archiveDir, last);
            located = await readBlockFile(scope, fromArchivePath);
          }
        } catch {
          // no archive dir
        }
      }
      if (!located) {
        throw new Error(`Memory block not found: ${scope}:${safeLabel}`);
      }

      const lockPath = path.resolve(fromArchivePath ?? located.filePath);
      return writeLock(lockPath, async () => {
        // re-read under lock
        let block: MemoryBlock;
        let archivedSource: string | null = fromArchivePath;
        if (archivedSource) {
          block = await readBlockFile(scope, archivedSource);
        } else {
          try {
            block = await this.getBlock(scope, safeLabel);
          } catch {
            // maybe archived between locate and lock
            const archiveDir = path.join(dir, ".archive");
            const names = (await fs.readdir(archiveDir)).filter((n) => n.startsWith(`${safeLabel}-`) && n.endsWith(".md")).sort();
            const last = names[names.length - 1];
            if (!last) throw new Error(`Memory block not found: ${scope}:${safeLabel}`);
            archivedSource = path.join(archiveDir, last);
            block = await readBlockFile(scope, archivedSource);
          }
        }
        if (block.readOnly) {
          throw new Error(`Memory block is read-only: ${scope}:${block.label}`);
        }
        const nowIso = new Date().toISOString();

        // Archive is a physical move (existing behavior) + explicit state.
        if (state === "archived") {
          const archiveDir = path.join(dir, ".archive");
          await fs.mkdir(archiveDir, { recursive: true });
          const stamp = nowIso.replace(/[^0-9]/g, "").slice(0, 17);
          const sourcePath = archivedSource ?? block.filePath;
          const targetPath = path.join(archiveDir, `${block.label}-${stamp}.md`);
          await writeBlockFile(sourcePath, {
            label: block.label,
            description: block.description,
            limit: block.limit,
            readOnly: block.readOnly,
            inject: false,
            extraFrontmatter: block.extraFrontmatter,
            value: block.value,
            state: "archived",
            createdAt: block.createdAt ?? nowIso,
            updatedAt: nowIso,
            source: opts?.source ?? block.source,
            confidence: block.confidence,
            useCount: block.useCount ?? 0,
            lastUsedAt: block.lastUsedAt,
            supersededBy: opts?.supersededBy ?? block.supersededBy,
            stateReason: opts?.reason ?? "archived",
            schemaVersion: 1,
            type: block.type ?? inferMemoryType(block.label, scope),
            sensitivity: block.sensitivity ?? "normal",
            consent: block.consent ?? "none",
            statedOnly: block.statedOnly ?? false,
            tags: block.tags,
          });
          if (path.resolve(sourcePath) !== path.resolve(targetPath)) {
            await fs.rename(sourcePath, targetPath);
          }
          await appendHistory(dir, { ts: nowIso, scope, label: block.label, op: "archive", fromState: block.state, toState: "archived", source: opts?.source ?? block.source, reason: opts?.reason ?? "archived", supersededBy: opts?.supersededBy ?? block.supersededBy, beforeChars: block.value.length, afterChars: block.value.length, beforeHash: hashValue(block.value), afterHash: hashValue(block.value), beforeValue: block.value, afterValue: block.value });
          return { scope, label: block.label, state: "archived" as const, archivedPath: targetPath };
        }

        // Restore from archive (if needed) then write active/superseded in live dir.
        const targetPath = livePath;
        if (archivedSource) {
          await fs.mkdir(dir, { recursive: true });
          if (path.resolve(archivedSource) !== path.resolve(targetPath)) {
            await fs.rename(archivedSource, targetPath);
          }
        }

        // Restoring to active should make the block visible again; superseded
        // blocks stay hidden. Other states preserve the current inject flag.
        const nextInject =
          state === "superseded" ? false
          : state === "active" ? true
          : (block.inject ?? true);
        await writeBlockFile(targetPath, {
          label: block.label,
          description: block.description,
          limit: block.limit,
          readOnly: block.readOnly,
          inject: nextInject,
          extraFrontmatter: block.extraFrontmatter,
          value: block.value,
          state,
          createdAt: block.createdAt ?? nowIso,
          updatedAt: nowIso,
          source: opts?.source ?? block.source,
          confidence: block.confidence,
          useCount: block.useCount ?? 0,
          lastUsedAt: block.lastUsedAt,
          supersededBy: opts?.supersededBy ?? (state === "superseded" ? block.supersededBy : undefined),
          stateReason: opts?.reason ?? (state === "superseded" ? "superseded" : undefined),
          schemaVersion: 1,
          type: block.type ?? inferMemoryType(block.label, scope),
          sensitivity: block.sensitivity ?? "normal",
          consent: block.consent ?? "none",
          statedOnly: block.statedOnly ?? false,
          tags: block.tags,
        });

        await appendHistory(dir, { ts: nowIso, scope, label: block.label, op: "transition", fromState: block.state, toState: state, source: opts?.source ?? block.source, reason: opts?.reason, supersededBy: opts?.supersededBy ?? (state === "superseded" ? block.supersededBy : undefined), beforeChars: block.value.length, afterChars: block.value.length, beforeHash: hashValue(block.value), afterHash: hashValue(block.value), beforeValue: block.value, afterValue: block.value });
        return { scope, label: block.label, state };
      });
    },
  };
}


