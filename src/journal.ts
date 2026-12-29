import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import * as yaml from "js-yaml";
import { z } from "zod";

import { cosineSimilarity, EMBEDDING_MODEL, generateEmbedding } from "./embeddings";
import { atomicWriteFile, buildFrontmatterDocument, splitFrontmatter } from "./frontmatter";

const JOURNAL_LOAD_CONCURRENCY = 16;

const TagSchema = z.looseObject({
  name: z.string().min(1),
  description: z.string().min(1),
});

const ConfigSchema = z.looseObject({
  journal: z
    .looseObject({
      enabled: z.boolean().optional(),
      // Auto-capture of completed turns is opt-in (default false).
      auto_capture: z.boolean().optional(),
      // Age at which auto-captured entries are purged (default 30 days).
      auto_capture_ttl_days: z.number().int().positive().optional(),
      tags: z.array(TagSchema).optional(),
    })
    .optional(),
  memory: z
    .looseObject({
      enabled: z.boolean().optional(),
      disable_global: z.boolean().optional(),
      policy: z
        .looseObject({
          mode: z.enum(["off", "warn", "block"]).optional(),
          requireSource: z.boolean().optional(),
          denyPatterns: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  observability: z
    .looseObject({
      logs: z.boolean().optional(),
      level: z.enum(["debug", "info", "warn", "error"]).optional(),
    })
    .optional(),
  // Check npm for newer plugin version once per day (default: true). Disable to silence.
  updateCheck: z.boolean().optional(),
});

export type AgentMemoryConfig = z.infer<typeof ConfigSchema>;

export type RetrievalOrigin = "hybrid" | "embedding" | "bm25" | "exact" | "title" | "chronological";

export type RecallTrace = {
  id: string;
  origin: RetrievalOrigin;
  score: number;
  bm25?: number;
  cosine?: number;
  exact: boolean;
  title: boolean;
  importance?: number;
  recency?: number;
  embeddingBackfilled?: boolean;
  reason: string;
};

export type SearchMetrics = {
  durationMs: number;
  candidates: number;
  matched: number;
  embeddingUsed: boolean;
  path: "fast" | "chronological" | "hybrid" | "text";
  origins: Record<RetrievalOrigin, number>;
  traces?: RecallTrace[];
};

function emptyOrigins(): Record<RetrievalOrigin, number> {
  return { hybrid: 0, embedding: 0, bm25: 0, exact: 0, title: 0, chronological: 0 };
}

export async function loadConfig(
  configDir?: string,
  warn?: (message: string) => void,
): Promise<AgentMemoryConfig> {
  const dir = configDir ?? path.join(os.homedir(), ".config", "opencode");
  const configPath = path.join(dir, "agent-memory.json");
  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    const msg = `Cannot read config at ${configPath}: ${(error as Error).message}`;
    if (warn) warn(msg);
    throw new Error(msg, { cause: error });
  }

  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    const msg = `Invalid JSON in config ${configPath}: ${(error as Error).message}`;
    if (warn) warn(msg);
    throw new Error(msg, { cause: error });
  }
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    const msg = `Invalid config at ${configPath}: expected a JSON object`;
    if (warn) warn(msg);
    throw new Error(msg);
  }

  const parsed = ConfigSchema.safeParse(config);
  if (!parsed.success) {
    const msg = `Invalid config at ${configPath}: ${parsed.error.message}`;
    if (warn) warn(msg);
    throw new Error(msg, { cause: parsed.error });
  }
  return parsed.data;
}

export type JournalTag = {
  name: string;
  description: string;
};

const EntryFrontmatterSchema = z.looseObject({
  title: z.string().min(1),
  project: z.string().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  agent: z.string().optional(),
  session_id: z.string().optional(),
  // js-yaml parses unquoted ISO timestamps into Date objects; accept both.
  created: z.union([z.string(), z.date()]).optional(),
  importance: z.number().int().min(1).max(5).optional(),
  tags: z.array(z.string().min(1)).optional(),
});

export type JournalEntry = {
  id: string;
  title: string;
  project: string;
  model: string;
  provider: string;
  agent: string;
  sessionId: string;
  created: Date;
  importance: number;
  tags: string[];
  body: string;
  filePath: string;
};

// Parse the creation instant from an entry filename (YYYYMMDD-HHMMSS-mmm.md).
function entryCreatedMs(file: string): number | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})\.md$/.exec(file);
  if (!match) return undefined;
  const [, y, mo, d, h, mi, s, ms] = match;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s), Number(ms));
}

function entryFilename(date: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return [
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`,
    "-",
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`,
    "-",
    `${pad(date.getUTCMilliseconds(), 3)}`,
    ".md",
  ].join("");
}

function embeddingPath(entryPath: string): string {
  return entryPath.replace(/\.md$/, ".embedding");
}

// Accent/case folding for the text fallbacks: "decisao" must find "decisão".
function foldText(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function parseDateBound(value: string | undefined, endOfDay: boolean, label: string): Date | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const invalid = () =>
    new Error(`Invalid journal ${label} date: "${value}" (expected ISO date, e.g. 2026-12-10).`);
  // A date-only bound (YYYY-MM-DD) is a LOCAL calendar day: the user thinks
  // in local dates, while entries store UTC ISO timestamps. Treating it as
  // UTC cut the day 3h short in UTC-3 and hid exactly the evening's work.
  // Full ISO strings (with offset/Z) are honored as written.
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const date = endOfDay
      ? new Date(year, month - 1, day, 23, 59, 59, 999)
      : new Date(year, month - 1, day);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
      throw invalid();
    }
    return date;
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw invalid();
  }
  return date;
}

export function titleMatches(queryText: string, title: string): boolean {
  const query = foldText(queryText).trim();
  if (!query) return false;
  const normalizedTitle = foldText(title).trim();
  // Only title-contains-query. The inverted direction let a short title
  // ("memoria") force the 0.9 title override on any query mentioning it.
  return normalizedTitle.includes(query);
}

// --- BM25 hybrid recall ---------------------------------------------------
// e5 cosines compress into a narrow band for short PT text (an irrelevant
// passage measured 0.81), so pure cosine ranking is noisy. BM25 over folded
// tokens separates exact vocabulary overlap cleanly; the two are blended in
// search. Exported for unit tests that must not load the embedding model.
const SEARCH_STOPWORDS = new Set([
  "a", "o", "e", "de", "da", "do", "das", "dos", "em", "no", "na", "nos", "nas",
  "um", "uma", "uns", "umas", "para", "com", "sem", "por", "pelo", "pela",
  "que", "se", "como", "mais", "mas", "foi", "ser", "ao", "aos", "ou", "já",
  "the", "of", "and", "in", "to", "is", "was", "for", "on", "with", "as", "by",
]);

export function tokenizeForSearch(text: string): string[] {
  return (foldText(text).match(/[a-z0-9_]+/g) ?? []).filter(
    (token) => token.length >= 2 && !SEARCH_STOPWORDS.has(token),
  );
}

export function bm25Score(
  queryTokens: string[],
  docTokens: string[],
  documentFrequency: Map<string, number>,
  corpusSize: number,
  avgDocLength: number,
): number {
  if (queryTokens.length === 0 || docTokens.length === 0 || corpusSize === 0) return 0;
  const termFrequency = new Map<string, number>();
  for (const token of docTokens) {
    termFrequency.set(token, (termFrequency.get(token) ?? 0) + 1);
  }
  const k1 = 1.5;
  const b = 0.75;
  const docLength = docTokens.length;
  let score = 0;
  for (const term of queryTokens) {
    const tf = termFrequency.get(term) ?? 0;
    if (tf === 0) continue;
    const df = documentFrequency.get(term) ?? 0;
    const idf = Math.log(1 + (corpusSize - df + 0.5) / (df + 0.5));
    const denom = tf + k1 * (1 - b + (b * docLength) / Math.max(avgDocLength, 1));
    score += idf * ((tf * (k1 + 1)) / denom);
  }
  return score;
}

function clampImportance(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 3;
  return Math.min(5, Math.max(1, Math.round(value)));
}

const warnedMissingCreated = new Set<string>();

function parseCreated(value: string | Date | undefined, filePath: string): Date {
  if (!value) {
    // Handwritten entries may lack `created`; the filename timestamp is the
    // write instant, so the entry keeps ageing instead of being pinned to
    // "now" forever (which maxed recency and broke since/until).
    const fromName = entryCreatedMs(path.basename(filePath));
    if (fromName !== undefined) return new Date(fromName);
    if (!warnedMissingCreated.has(filePath)) {
      warnedMissingCreated.add(filePath);
      console.warn(
        `[opencode-agent-memory] Journal entry without created timestamp or parseable filename: ${filePath}; using current time.`,
      );
    }
    return new Date();
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid journal created timestamp in ${filePath}: ${String(value)}`);
  }
  return date;
}

async function readEntryFile(filePath: string): Promise<JournalEntry> {
  const raw = await fs.readFile(filePath, "utf-8");
  const { frontmatterText, body } = splitFrontmatter(raw);

  if (!frontmatterText) {
    throw new Error(`Journal entry missing frontmatter: ${filePath}`);
  }

  const loaded = yaml.load(frontmatterText);
  const parsed = EntryFrontmatterSchema.safeParse(loaded);
  if (!parsed.success) {
    throw new Error(`Invalid journal frontmatter in ${filePath}: ${parsed.error.message}`);
  }

  const fm = parsed.data;
  const id = path.basename(filePath, ".md");

  return {
    id,
    title: fm.title,
    project: fm.project ?? "",
    model: fm.model ?? "",
    provider: fm.provider ?? "",
    agent: fm.agent ?? "",
    sessionId: fm.session_id ?? "",
    created: parseCreated(fm.created, filePath),
    importance: clampImportance(fm.importance),
    tags: fm.tags ?? [],
    body: body.trim(),
    filePath,
  };
}

function serializeEmbedding(embedding: number[]): string {
  return JSON.stringify({ model: EMBEDDING_MODEL, data: embedding });
}

async function loadEmbedding(entryPath: string): Promise<number[] | undefined> {
  const ePath = embeddingPath(entryPath);
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(ePath, "utf-8"));
    // Legacy sidecars are a bare number[] written by the previous embedding
    // model. Same dimension, different vector space: treat them as stale so
    // search backfills with the current model instead of scoring garbage.
    if (Array.isArray(parsed) || !parsed || typeof parsed !== "object") {
      return undefined;
    }
    const record = parsed as { model?: unknown; data?: unknown };
    if (record.model !== EMBEDDING_MODEL) {
      return undefined;
    }
    if (
      !Array.isArray(record.data) ||
      record.data.length === 0 ||
      !record.data.every((value) => typeof value === "number" && Number.isFinite(value))
    ) {
      return undefined;
    }
    return record.data as number[];
  } catch {
    return undefined;
  }
}

type CachedEntry = {
  entryMtimeMs: number;
  entrySize: number;
  embeddingMtimeMs: number;
  embeddingSize: number;
  entry: JournalEntry;
  embedding: number[] | undefined;
};

const SAFE_ID = /^[a-zA-Z0-9_-]+$/;

function validateId(id: string): string {
  const trimmed = id.trim();
  if (!SAFE_ID.test(trimmed)) {
    throw new Error(`Invalid journal entry ID: "${id}"`);
  }
  return trimmed;
}

export type JournalStore = {
  write(entry: {
    title: string;
    body: string;
    project?: string;
    model?: string;
    provider?: string;
    agent?: string;
    sessionId?: string;
    importance?: number;
    tags?: string[];
  }): Promise<JournalEntry>;

  read(id: string): Promise<JournalEntry>;

  // Dreaming trigger (stingy): how many entries exist since the last
  // consolidation marker. The plugin surfaces a note only at >= threshold;
  // `markConsolidated` is called by the agent after folding pending entries
  // into blocks (or deciding there is nothing durable to fold).
  consolidationStatus(project?: string): Promise<{ pending: number; lastConsolidatedAt: string | null }>;
  markConsolidated(project?: string): Promise<void>;
  // Delete auto-captured entries older than maxAgeDays (and their embedding
  // sidecars). Manually written entries are never touched. Returns the count.
  purgeAutoCapture(maxAgeDays: number): Promise<number>;
  // Same purge, at most once per intervalMs (timestamp kept in `.last-purge`),
  // so a long-lived process honours the TTL without purging on every idle.
  purgeAutoCaptureThrottled(maxAgeDays: number, intervalMs?: number): Promise<number | undefined>;

  // Durable auto-capture dedup: hashes persist in `.capture-state.json`
  // (cap 500), so a restarted process does not re-capture the same turn.
  hasCaptureHash(hash: string): Promise<boolean>;
  rememberCaptureHash(hash: string): Promise<void>;

  // Newest entries scoped to one project or session, read lazily until
  // `limit` matches (never filled with entries from another project).
  recentScoped(opts: {
    project: string;
    sessionId: string;
    excludeTags?: string[];
    limit: number;
  }): Promise<JournalEntry[]>;

  search(query: {
    text?: string;
    project?: string;
    session?: string;
    tags?: string[];
    excludeTags?: string[];
    since?: string;
    until?: string;
    limit?: number;
    offset?: number;
    trace?: boolean;
  }): Promise<{ entries: JournalEntry[]; total: number; allTags: string[]; metrics: SearchMetrics }>;

  // Report-only integrity scan: broken/unreadable entries, orphan temp files
  // and orphan embedding sidecars.
  scanIntegrity(): Promise<string[]>;

  // Report-only file counts (journal entries and embedding sidecars).
  stats(): Promise<{ entries: number; sidecars: number }>;

  // Report-only state of the persisted metadata cache (diagnostics).
  cacheStats(): Promise<{
    loaded: boolean;
    dirty: boolean;
    entries: number;
    cacheFile: string;
    cacheFileExists: boolean;
  }>;

  // Local backup/restore (reversible). Copies journal dir to/from destDir.
  backup(destDir: string): Promise<{ destDir: string; files: number }>;
  restore(srcDir: string): Promise<{ srcDir: string; files: number }>;
};

export type JournalStoreOptions = {
  log?: (level: "debug" | "info" | "warn" | "error", event: string, data?: Record<string, unknown>) => void;
};

export function createJournalStore(configDir?: string, opts?: JournalStoreOptions): JournalStore {
  const log = opts?.log ?? (() => {});
  const journalDir = path.join(
    configDir ?? path.join(os.homedir(), ".config", "opencode"),
    "journal",
  );
  const entryCache = new Map<string, CachedEntry>();
  const warnedInvalidEntries = new Set<string>();

  const markersPath = path.join(journalDir, ".consolidation-markers.json");
  const legacyMarkerPath = path.join(journalDir, ".consolidation-marker");
  const metaCache = new Map<string, { createdMs: number; project: string; tags: string[] }>();
  const metaCachePath = path.join(journalDir, ".meta-cache.json");
  let metaCacheLoaded = false;
  let metaCacheDirty = false;

  // Entries are append-only and immutable, so the file name is a safe cache
  // key. Persisting the metadata keeps the session-start digest from
  // re-reading every entry's frontmatter in each new process.
  const loadMetaCache = async (): Promise<void> => {
    if (metaCacheLoaded) return;
    metaCacheLoaded = true;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(metaCachePath, "utf-8"));
      const entries = (parsed as { entries?: Record<string, unknown> } | null)?.entries;
      if (!entries || typeof entries !== "object") return;
      for (const [file, raw] of Object.entries(entries)) {
        const meta = raw as { createdMs?: unknown; project?: unknown; tags?: unknown };
        if (typeof meta.createdMs !== "number" || !Array.isArray(meta.tags)) continue;
        metaCache.set(file, {
          createdMs: meta.createdMs,
          project: typeof meta.project === "string" ? meta.project : "",
          tags: meta.tags.filter((tag): tag is string => typeof tag === "string"),
        });
      }
    } catch {
      // No cache yet, or unreadable: it is rebuilt from the entries.
    }
  };

  const flushMetaCache = async (): Promise<void> => {
    if (!metaCacheDirty) return;
    metaCacheDirty = false;
    try {
      await fs.mkdir(journalDir, { recursive: true });
      await atomicWriteFile(
        metaCachePath,
        JSON.stringify({ version: 1, entries: Object.fromEntries(metaCache) }),
      );
    } catch {
      // Best effort: a lost cache only costs a rebuild.
    }
  };

  const readProjectMarkers = async (): Promise<Record<string, { at?: string; upto?: number }>> => {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(markersPath, "utf-8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return parsed as Record<string, { at?: string; upto?: number }>;
    } catch {
      return {};
    }
  };

  const readLegacyMarker = async (): Promise<{ at: string | null; upto?: number }> => {
    try {
      const raw = (await fs.readFile(legacyMarkerPath, "utf-8")).trim();
      if (raw.startsWith("{")) {
        const parsed = JSON.parse(raw) as { at?: string; upto?: number };
        return { at: parsed.at ?? null, upto: typeof parsed.upto === "number" ? parsed.upto : 0 };
      }
      // Legacy marker: plain ISO timestamp of the consolidation moment.
      return { at: raw || null, upto: Date.parse(raw) };
    } catch {
      return { at: null, upto: undefined };
    }
  };

  const entryMeta = async (file: string): Promise<{ createdMs: number; project: string; tags: string[] }> => {
    await loadMetaCache();
    const cached = metaCache.get(file);
    if (cached) return cached;
    const entry = await readEntryFile(path.join(journalDir, file));
    const meta = { createdMs: entry.created.getTime(), project: entry.project, tags: entry.tags };
    metaCache.set(file, meta);
    metaCacheDirty = true;
    return meta;
  };

  const CAPTURE_HASH_CAP = 500;
  const captureStatePath = path.join(journalDir, ".capture-state.json");
  let captureHashes: string[] | undefined;
  const loadCaptureHashes = async (): Promise<string[]> => {
    if (captureHashes) return captureHashes;
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(captureStatePath, "utf-8"));
      const stored = (parsed as { hashes?: unknown } | null)?.hashes;
      captureHashes = Array.isArray(stored)
        ? stored.filter((hash): hash is string => typeof hash === "string")
        : [];
    } catch {
      captureHashes = [];
    }
    return captureHashes;
  };

  return {
    async write(entry) {
      await fs.mkdir(journalDir, { recursive: true });

      // Reserve the filename with an exclusive create: two writes in the same
      // millisecond would otherwise pick the same id and the second rename
      // would silently overwrite the first entry. Bump 1ms and retry on EEXIST.
      let created = new Date();
      let filePath = path.join(journalDir, entryFilename(created));
      for (;;) {
        try {
          await fs.writeFile(filePath, "", { flag: "wx" });
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          created = new Date(created.getTime() + 1);
          filePath = path.join(journalDir, entryFilename(created));
        }
      }

      try {
        const frontmatter: Record<string, unknown> = {
          title: entry.title,
          created: created.toISOString(),
        };

        if (entry.project) frontmatter.project = entry.project;
        if (entry.model) frontmatter.model = entry.model;
        if (entry.provider) frontmatter.provider = entry.provider;
        if (entry.agent) frontmatter.agent = entry.agent;
        if (entry.sessionId) frontmatter.session_id = entry.sessionId;
        if (entry.tags && entry.tags.length > 0) frontmatter.tags = entry.tags;
        if (entry.importance !== undefined) frontmatter.importance = clampImportance(entry.importance);

        const content = buildFrontmatterDocument(frontmatter, entry.body);
        await atomicWriteFile(filePath, content);

        // Generate and save embedding for semantic search
        const searchableText = `${entry.title}\n${entry.body}`;
        try {
          const embedding = await generateEmbedding(searchableText, "passage");
          await atomicWriteFile(embeddingPath(filePath), serializeEmbedding(embedding));
        } catch {
          // Embedding generation can fail (e.g. model download issue).
          // The entry is still saved; text search remains available.
        }

        return {
          id: path.basename(filePath, ".md"),
          title: entry.title,
          project: entry.project ?? "",
          model: entry.model ?? "",
          provider: entry.provider ?? "",
          agent: entry.agent ?? "",
          sessionId: entry.sessionId ?? "",
          created,
          tags: entry.tags ?? [],
          importance: clampImportance(entry.importance),
          body: entry.body,
          filePath,
        };
      } catch (error) {
        // The wx reservation created this file empty; remove the orphan so a
        // failed write doesn't leave a 0-byte entry (and a burned id) behind.
        await fs.rm(filePath, { force: true }).catch(() => {});
        throw error;
      }
    },

    async read(id) {
      const safeId = validateId(id);
      const filePath = path.join(journalDir, `${safeId}.md`);

      try {
        await fs.access(filePath);
      } catch {
        throw new Error(`Journal entry not found: ${safeId}`);
      }

      return readEntryFile(filePath);
    },

    async consolidationStatus(project) {
      const markers = await readProjectMarkers();
      const legacy = await readLegacyMarker();
      const markerUpToMs = project ? (markers[project]?.upto ?? legacy.upto) : legacy.upto;
      const lastConsolidatedAt = project ? (markers[project]?.at ?? legacy.at) : legacy.at;
      let files: string[] = [];
      try {
        files = (await fs.readdir(journalDir)).filter((name) => name.endsWith(".md"));
      } catch {
        files = [];
      }
      const alive = new Set(files);
      for (const key of metaCache.keys()) {
        if (!alive.has(key)) {
          metaCache.delete(key);
          metaCacheDirty = true;
        }
      }
      // No shortcut when there is no marker: legacies used to count filenames,
      // but excluding auto-capture needs frontmatter, so every file is read
      // once (metaCache) instead of trusting the count.
      // Compare entry IDs (not file mtimes): filesystem mtime granularity can
      // tie an entry with the marker written right before it. Frontmatter is
      // read only for files above the marker; metaCache makes it O(new).
      let pending = 0;
      for (const file of files) {
        const createdMs = entryCreatedMs(file);
        if (createdMs === undefined) continue;
        if (markerUpToMs !== undefined && !Number.isNaN(markerUpToMs) && createdMs <= markerUpToMs) {
          continue;
        }
        let meta;
        try {
          meta = await entryMeta(file);
        } catch {
          continue;
        }
        // Auto-captured turns are raw transcript, not decisions: counting them
        // keeps the dreaming marker firing with nothing durable to consolidate.
        if (meta.tags.includes("auto-capture")) continue;
        if (!project || meta.project === project) pending++;
      }
      await flushMetaCache();
      return { pending, lastConsolidatedAt };
    },

    async markConsolidated(project) {
      await fs.mkdir(journalDir, { recursive: true });
      let files: string[] = [];
      try {
        files = (await fs.readdir(journalDir)).filter((name) => name.endsWith(".md"));
      } catch {
        // No entries yet: upto stays 0 and every future entry is pending.
      }
      if (!project) {
        // Legacy global marker, kept for compatibility with older callers.
        let upto = 0;
        for (const file of files) {
          const createdMs = entryCreatedMs(file);
          if (createdMs !== undefined && createdMs > upto) upto = createdMs;
        }
        await atomicWriteFile(legacyMarkerPath, `${JSON.stringify({ at: new Date().toISOString(), upto })}\n`);
        return;
      }
      const markers = await readProjectMarkers();
      const legacy = await readLegacyMarker();
      let upto = markers[project]?.upto ?? legacy.upto ?? 0;
      for (const file of files) {
        const createdMs = entryCreatedMs(file);
        if (createdMs === undefined || createdMs <= upto) continue;
        let meta;
        try {
          meta = await entryMeta(file);
        } catch {
          continue;
        }
        if (meta.project === project) upto = createdMs;
      }
      markers[project] = { at: new Date().toISOString(), upto };
      await atomicWriteFile(markersPath, `${JSON.stringify(markers, null, 2)}\n`);
    },

    async purgeAutoCapture(maxAgeDays) {
      const cutoffMs = Date.now() - maxAgeDays * 86400000;
      let deleted = 0;
      let files: string[];
      try {
        files = (await fs.readdir(journalDir)).filter((name) => name.endsWith(".md"));
      } catch {
        return 0;
      }
      for (const file of files) {
        const filePath = path.join(journalDir, file);
        let entry: JournalEntry;
        try {
          entry = await readEntryFile(filePath);
        } catch {
          continue; // invalid entries are reported by search; don't delete them here
        }
        if (!entry.tags.includes("auto-capture")) continue;
        if (entry.created.getTime() >= cutoffMs) continue;
        await fs.rm(filePath, { force: true });
        await fs.rm(embeddingPath(filePath), { force: true }).catch(() => {});
        entryCache.delete(file);
        deleted++;
      }
      return deleted;
    },

    async purgeAutoCaptureThrottled(maxAgeDays, intervalMs = 24 * 60 * 60 * 1000) {
      const stampPath = path.join(journalDir, ".last-purge");
      try {
        const last = Date.parse((await fs.readFile(stampPath, "utf-8")).trim());
        if (Number.isFinite(last) && Date.now() - last < intervalMs) return undefined;
      } catch {
        // No stamp yet: purge now.
      }
      const deleted = await this.purgeAutoCapture(maxAgeDays);
      await atomicWriteFile(stampPath, `${new Date().toISOString()}\n`).catch(() => {});
      return deleted;
    },

    async hasCaptureHash(hash) {
      return (await loadCaptureHashes()).includes(hash);
    },

    async rememberCaptureHash(hash) {
      const hashes = await loadCaptureHashes();
      if (hashes.includes(hash)) return;
      hashes.push(hash);
      if (hashes.length > CAPTURE_HASH_CAP) hashes.splice(0, hashes.length - CAPTURE_HASH_CAP);
      try {
        await atomicWriteFile(captureStatePath, `${JSON.stringify({ hashes })}\n`);
      } catch {
        // Best effort: the in-memory list still dedupes this process.
      }
    },

    async recentScoped({ project, sessionId, excludeTags, limit }) {
      let files: string[];
      try {
        files = (await fs.readdir(journalDir, { withFileTypes: true }))
          .filter((e) => e.isFile() && e.name.endsWith(".md"))
          .map((e) => e.name)
          .sort()
          .reverse();
      } catch {
        return [];
      }
      const excluded = new Set((excludeTags ?? []).map((tag) => tag.toLowerCase()));
      const recent: JournalEntry[] = [];
      for (const file of files) {
        if (recent.length >= limit) break;
        let entry: JournalEntry;
        try {
          entry = await readEntryFile(path.join(journalDir, file));
        } catch {
          continue;
        }
        if (excluded.size > 0 && entry.tags.some((tag) => excluded.has(tag.toLowerCase()))) continue;
        if (entry.project !== project && entry.sessionId !== sessionId) continue;
        recent.push(entry);
      }
      await flushMetaCache();
      return recent;
    },

    async search(query) {
      const startedAt = Date.now();
      const originCounts = emptyOrigins();
      const traceByEntry = new Map<JournalEntry, RecallTrace>();
      let candidates = 0;
      const limit = Math.min(Math.max(query.limit ?? 20, 1), 50);
      const offset = Math.max(query.offset ?? 0, 0);
      const sinceDate = parseDateBound(query.since, false, "since");
      const untilDate = parseDateBound(query.until, true, "until");
      const foldedQueryText = query.text ? foldText(query.text) : "";

      let entries: { entry: JournalEntry; score: number }[] = [];

      // Read all entry files
      let files: string[];
      try {
        const dirEntries = await fs.readdir(journalDir, {
          withFileTypes: true,
        });
        files = dirEntries
          .filter((e) => e.isFile() && e.name.endsWith(".md"))
          .map((e) => e.name)
          .sort()
          .reverse(); // Newest first
      } catch {
        return {
          entries: [],
          total: 0,
          allTags: [],
          metrics: {
            durationMs: Date.now() - startedAt,
            candidates: 0,
            matched: 0,
            embeddingUsed: false,
            path: "fast",
            origins: originCounts,
          },
        };
      }

      // If a text query is provided, try semantic search first
      let queryEmbedding: number[] | undefined;
      if (query.text) {
        try {
          queryEmbedding = await generateEmbedding(query.text, "query");
        } catch {
          // Fall back to text search if embedding fails
        }
      }

      // Collect all tags across every entry (before filtering)
      const tagSet = new Set<string>();

      const alive = new Set(files);
      for (const key of entryCache.keys()) {
        if (!alive.has(key)) entryCache.delete(key);
      }

      const loadEntry = async (file: string) => {
        const filePath = path.join(journalDir, file);
        const sidecarPath = embeddingPath(filePath);
        try {
          const [entryStat, embeddingStat] = await Promise.all([
            fs.stat(filePath),
            fs.stat(sidecarPath).catch(() => ({ mtimeMs: -1, size: -1 })),
          ]);
          const cached = entryCache.get(file);
          if (
            cached &&
            cached.entryMtimeMs === entryStat.mtimeMs &&
            cached.entrySize === entryStat.size &&
            cached.embeddingMtimeMs === embeddingStat.mtimeMs &&
            cached.embeddingSize === embeddingStat.size
          ) {
            return cached;
          }
          const [entry, embedding] = await Promise.all([
            readEntryFile(filePath),
            loadEmbedding(filePath),
          ]);
          const loaded = {
            entryMtimeMs: entryStat.mtimeMs,
            entrySize: entryStat.size,
            embeddingMtimeMs: embeddingStat.mtimeMs,
            embeddingSize: embeddingStat.size,
            entry,
            embedding,
          };
          entryCache.set(file, loaded);
          return loaded;
        } catch (error) {
          // Same class as invalid memory blocks: never drop an entry silently.
          // Warn once per file per process instead of on every search.
          if (!warnedInvalidEntries.has(filePath)) {
            warnedInvalidEntries.add(filePath);
            console.warn(
              `[opencode-agent-memory] Skipping invalid journal entry ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          return undefined;
        }
      };

      const excludedTags = new Set((query.excludeTags ?? []).map((tag) => tag.toLowerCase()));
      const isExcluded = async (file: string): Promise<boolean> => {
        if (excludedTags.size === 0) return false;
        try {
          const meta = await entryMeta(file);
          return meta.tags.some((tag) => excludedTags.has(tag.toLowerCase()));
        } catch {
          return false; // invalid entries are warned by loadEntry
        }
      };

      // Fast path (digest / plain listing): no text, project, tags or session
      // filter. Entry ids sort chronologically, so only the newest
      // offset+limit files are read and the rest is counted by filename.
      // allTags then covers that window only (the slow path still collects
      // tags across every entry).
      if (!query.text && !query.project && !query.session && !(query.tags && query.tags.length > 0)) {
        const sinceMs = sinceDate?.getTime();
        const untilMs = untilDate?.getTime();
        let eligible = sinceMs === undefined && untilMs === undefined
          ? files
          : files.filter((file) => {
              const createdMs = entryCreatedMs(file);
              if (createdMs === undefined) return false;
              if (sinceMs !== undefined && createdMs < sinceMs) return false;
              if (untilMs !== undefined && createdMs > untilMs) return false;
              return true;
            });
        // Excluded tags need frontmatter; the persisted meta cache keeps this
        // from re-reading every file per session.
        if (excludedTags.size > 0) {
          const kept: string[] = [];
          for (let start = 0; start < eligible.length; start += JOURNAL_LOAD_CONCURRENCY) {
            const chunk = eligible.slice(start, start + JOURNAL_LOAD_CONCURRENCY);
            const flags = await Promise.all(chunk.map(isExcluded));
            chunk.forEach((file, index) => {
              if (!flags[index]) kept.push(file);
            });
          }
          eligible = kept;
        }
        const window = eligible.slice(offset, offset + limit);
        const fastTags = new Set<string>();
        const fastEntries: JournalEntry[] = [];
        for (const file of window) {
          const loaded = await loadEntry(file);
          if (!loaded) continue;
          fastEntries.push(loaded.entry);
          for (const tag of loaded.entry.tags) fastTags.add(tag);
        }
        await flushMetaCache();
        const origins = emptyOrigins();
        origins.chronological = fastEntries.length;
        return {
          entries: fastEntries,
          total: eligible.length,
          allTags: Array.from(fastTags).sort(),
          metrics: {
            durationMs: Date.now() - startedAt,
            candidates: files.length,
            matched: eligible.length,
            embeddingUsed: false,
            path: "fast",
            origins,
            traces: query.trace
              ? fastEntries.map((entry) => ({
                  id: entry.id,
                  origin: "chronological" as RetrievalOrigin,
                  score: entry.created.getTime(),
                  exact: false,
                  title: false,
                  reason: "chronological listing (no text query)",
                }))
              : undefined,
          },
        };
      }

      const loadedEntries: Awaited<ReturnType<typeof loadEntry>>[] = [];
      for (let start = 0; start < files.length; start += JOURNAL_LOAD_CONCURRENCY) {
        loadedEntries.push(...await Promise.all(
          files.slice(start, start + JOURNAL_LOAD_CONCURRENCY).map(loadEntry),
        ));
      }
      candidates = loadedEntries.filter(Boolean).length;

      // BM25 corpus stats over the metadata-filtered candidates, computed
      // once per search (title tokens counted twice: titles are the
      // strongest relevance signal in short journal entries).
      const queryTokens = query.text ? tokenizeForSearch(foldedQueryText) : [];
      const docTokensByEntry = new Map<JournalEntry, string[]>();
      const documentFrequency = new Map<string, number>();
      let totalDocLength = 0;
      if (query.text && queryTokens.length > 0) {
        for (const loaded of loadedEntries) {
          if (!loaded) continue;
          const candidate = loaded.entry;
          if (query.project && candidate.project !== query.project) continue;
          if (query.session && candidate.sessionId !== query.session) continue;
          if (query.tags && query.tags.length > 0) {
            const entryTagNames = candidate.tags.map((t) => t.toLowerCase());
            if (!query.tags.every((t) => entryTagNames.includes(t.toLowerCase()))) continue;
          }
          if (excludedTags.size > 0 && candidate.tags.some((t) => excludedTags.has(t.toLowerCase()))) continue;
          if (sinceDate && candidate.created < sinceDate) continue;
          if (untilDate && candidate.created > untilDate) continue;
          const tokens = tokenizeForSearch(`${candidate.title}\n${candidate.title}\n${candidate.body}`);
          docTokensByEntry.set(candidate, tokens);
          totalDocLength += tokens.length;
          for (const term of new Set(tokens)) {
            documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
          }
        }
      }
      const corpusSize = docTokensByEntry.size;
      const avgDocLength = corpusSize > 0 ? totalDocLength / corpusSize : 0;

      for (const loaded of loadedEntries) {
        if (!loaded) continue;
        const { entry } = loaded;

        // Collect tags before applying filters
        for (const tag of entry.tags) {
          tagSet.add(tag);
        }

        // Apply metadata filters (AND logic)
        if (query.project && entry.project !== query.project) {
          continue;
        }
        if (query.session && entry.sessionId !== query.session) {
          continue;
        }
        if (query.tags && query.tags.length > 0) {
          const entryTagNames = entry.tags.map((t) => t.toLowerCase());
          const allTagsMatch = query.tags.every((t) =>
            entryTagNames.includes(t.toLowerCase()),
          );
          if (!allTagsMatch) continue;
        }
        if (excludedTags.size > 0 && entry.tags.some((t) => excludedTags.has(t.toLowerCase()))) continue;
        if (sinceDate && entry.created < sinceDate) continue;
        if (untilDate && entry.created > untilDate) continue;

        // Score the entry
        let score = 0;
        let cosine: number | undefined;
        let exactHit = false;
        let backfilled = false;
        const titleHit = Boolean(query.text && titleMatches(query.text, entry.title));

        if (query.text) {
          const bm25 = queryTokens.length > 0 && corpusSize > 0
            ? bm25Score(queryTokens, docTokensByEntry.get(entry) ?? [], documentFrequency, corpusSize, avgDocLength)
            : 0;
          const bm25Norm = bm25 > 0 ? bm25 / (bm25 + 6) : 0;
          const haystack = foldText(`${entry.title}\n${entry.body}`);

          if (queryEmbedding) {
            // Semantic search. Sidecars can be missing (the write-time
            // embedding failed) or stale (written by a different model), so
            // backfill lazily instead of losing the entry forever.
            let entryEmbedding = loaded.embedding;
            if (!entryEmbedding || entryEmbedding.length !== queryEmbedding.length) {
              try {
                entryEmbedding = await generateEmbedding(`${entry.title}\n${entry.body}`, "passage");
                const sidecarPath = embeddingPath(entry.filePath);
                await atomicWriteFile(sidecarPath, serializeEmbedding(entryEmbedding));
                loaded.embedding = entryEmbedding;
                const sidecarStat = await fs.stat(sidecarPath).catch(() => undefined);
                if (sidecarStat) {
                  loaded.embeddingMtimeMs = sidecarStat.mtimeMs;
                  loaded.embeddingSize = sidecarStat.size;
                }
                backfilled = true;
              } catch {
                entryEmbedding = undefined;
              }
            }

            if (entryEmbedding && entryEmbedding.length === queryEmbedding.length) {
              cosine = cosineSimilarity(queryEmbedding, entryEmbedding);
              // Hybrid recall: cosine carries semantics, BM25 carries exact
              // vocabulary overlap — the band where e5 cosines compress.
              // Measured on 15 labeled paraphrase queries over the real
              // journal (2026-12-11): 80/20 MRR 0.917 vs pure cosine 0.880
              // and 65/35 0.883 — at 0.35 weight BM25 stops being a
              // tie-breaker and starts importing its own misrankings.
              score = 0.8 * cosine + 0.2 * bm25Norm;
              // Keyword floor: an exact folded-text hit should not lose to a
              // mediocre cosine score (hybrid semantic + keyword recall).
              // e5 cosines compress into the 0.8-0.9 band (a measured
              // irrelevant PT passage scored 0.81), so a 0.5 floor never
              // fires; 0.9 sits above the band — an exact folded phrase is
              // near-certain relevance.
              exactHit = Boolean(foldedQueryText && haystack.includes(foldedQueryText));
              if (exactHit) score = Math.max(score, 0.9);
            } else {
              // No usable embedding; fall back to text match
              exactHit = Boolean(foldedQueryText && haystack.includes(foldedQueryText));
              score = exactHit ? 0.9 : 0;
            }
          } else {
            // Text search fallback
            exactHit = Boolean(foldedQueryText && haystack.includes(foldedQueryText));
            score = exactHit ? 1 : 0;
          }

          if (titleHit) {
            // Above the e5 cosine band (irrelevant passages measure ~0.8).
            score = Math.max(score, 0.9);
          }

          // Pure keyword overlap must rank even when embeddings are absent
          // or their cosine is uninformative for this query.
          if (bm25Norm > 0) score = Math.max(score, bm25Norm);

          // Composite ranking: relevance × importance × recency. The
          // factors are deliberately narrow (importance 1..5 → 0.90..1.10,
          // unset=3 → 1.00; recency 0.90..1.00 over a 90-day decay) so ties
          // break toward important/recent entries without overriding a
          // clearly more relevant one.
          const importanceFactor = 0.9 + 0.05 * (entry.importance - 1);
          const ageDays = Math.max(0, (Date.now() - entry.created.getTime()) / 86400000);
          const recencyFactor = 0.9 + 0.1 * Math.exp(-ageDays / 90);
          score *= importanceFactor * recencyFactor;

          if (score <= 0) continue;

          // Retrieval observability: classify the dominant signal and build
          // an optional per-hit trace explaining why this entry was recalled.
          let origin: RetrievalOrigin;
          let reason: string;
          if (exactHit) {
            origin = "exact";
            reason = "exact folded phrase in title/body (0.90 floor)";
          } else if (titleHit) {
            origin = "title";
            reason = "title match (0.90 floor)";
          } else if (cosine !== undefined) {
            origin = bm25Norm > 0 ? "hybrid" : "embedding";
            reason = bm25Norm > 0 ? "hybrid 0.8*cosine + 0.2*bm25" : "semantic cosine";
          } else if (bm25Norm > 0) {
            origin = "bm25";
            reason = "BM25 keyword overlap";
          } else {
            origin = "exact";
            reason = "exact substring fallback";
          }
          const parts = [reason];
          if (bm25Norm > 0) parts.push(`bm25=${bm25Norm.toFixed(3)}`);
          if (cosine !== undefined) parts.push(`cosine=${cosine.toFixed(3)}`);
          parts.push(`importance=${importanceFactor.toFixed(2)}`, `recency=${recencyFactor.toFixed(2)}`);
          if (backfilled) parts.push("embedding=backfilled");
          traceByEntry.set(entry, {
            id: entry.id,
            origin,
            score: Number(score.toFixed(4)),
            bm25: bm25Norm > 0 ? Number(bm25Norm.toFixed(4)) : undefined,
            cosine: cosine !== undefined ? Number(cosine.toFixed(4)) : undefined,
            exact: exactHit,
            title: titleHit,
            importance: Number(importanceFactor.toFixed(3)),
            recency: Number(recencyFactor.toFixed(3)),
            embeddingBackfilled: backfilled || undefined,
            reason: parts.join("; "),
          });
          originCounts[origin]++;
        } else {
          // No text query - chronological order (score by recency)
          score = entry.created.getTime();
          originCounts.chronological++;
          traceByEntry.set(entry, {
            id: entry.id,
            origin: "chronological",
            score,
            exact: false,
            title: false,
            reason: "chronological listing (no text query)",
          });
        }

        entries.push({ entry, score });
      }

      const total = entries.length;

      // Sort by score descending
      entries.sort((a, b) => b.score - a.score);

      // Apply offset + limit
      entries = entries.slice(offset, offset + limit);

      await flushMetaCache();
      const metrics: SearchMetrics = {
        durationMs: Date.now() - startedAt,
        candidates,
        matched: total,
        embeddingUsed: Boolean(queryEmbedding),
        path: query.text ? "hybrid" : "chronological",
        origins: originCounts,
        traces: query.trace
          ? entries.map((e) => traceByEntry.get(e.entry)).filter((t): t is RecallTrace => Boolean(t))
          : undefined,
      };
      log("debug", "journal.search", {
        text: query.text ? query.text.slice(0, 120) : undefined,
        total,
        durationMs: metrics.durationMs,
        embeddingUsed: metrics.embeddingUsed,
        path: metrics.path,
        origins: metrics.origins,
      });
      return {
        entries: entries.map((e) => e.entry),
        total,
        allTags: Array.from(tagSet).sort(),
        metrics,
      };
    },

    async scanIntegrity(): Promise<string[]> {
      const issues: string[] = [];
      let dirEntries: import("node:fs").Dirent[] = [];
      try {
        dirEntries = await fs.readdir(journalDir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return issues;
        return [`unreadable journal dir: ${journalDir} (${(err as Error).message})`];
      }
      const mdNames = new Set(dirEntries.filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => e.name));
      for (const entry of dirEntries) {
        if (!entry.isFile()) continue;
        const full = path.join(journalDir, entry.name);
        if (entry.name.endsWith(".tmp")) {
          issues.push(`orphan temp file: ${full}`);
          continue;
        }
        if (entry.name.endsWith(".embedding")) {
          if (!mdNames.has(entry.name.replace(/\.embedding$/, ".md"))) {
            issues.push(`orphan embedding sidecar: ${full}`);
          }
          continue;
        }
        if (!entry.name.endsWith(".md")) continue;
        try {
          await readEntryFile(full);
        } catch (err) {
          issues.push(`invalid journal entry: ${full} (${(err as Error).message})`);
        }
      }
      return issues;
    },

    async stats(): Promise<{ entries: number; sidecars: number }> {
      let names: string[];
      try {
        names = await fs.readdir(journalDir);
      } catch {
        return { entries: 0, sidecars: 0 };
      }
      return {
        entries: names.filter((n) => n.endsWith(".md")).length,
        sidecars: names.filter((n) => n.endsWith(".embedding")).length,
      };
    },

    async cacheStats(): Promise<{ loaded: boolean; dirty: boolean; entries: number; cacheFile: string; cacheFileExists: boolean }> {
      const cacheFileExists = await fs.stat(metaCachePath).then(() => true).catch(() => false);
      return {
        loaded: metaCacheLoaded,
        dirty: metaCacheDirty,
        entries: metaCache.size,
        cacheFile: metaCachePath,
        cacheFileExists,
      };
    },

    async backup(destDir: string): Promise<{ destDir: string; files: number }> {
      const dirExists = await fs.stat(journalDir).then(() => true).catch(() => false);
      if (!dirExists) {
        await fs.mkdir(destDir, { recursive: true });
        return { destDir, files: 0 };
      }
      await fs.mkdir(destDir, { recursive: true });
      await fs.cp(journalDir, destDir, { recursive: true, force: true, filter: (p) => !p.endsWith(".tmp") });
      let files = 0;
      const entries = await fs.readdir(destDir).catch(() => [] as string[]);
      for (const e of entries) if (e.endsWith(".md")) files++;
      return { destDir, files };
    },

    async restore(srcDir: string): Promise<{ srcDir: string; files: number }> {
      const srcExists = await fs.stat(srcDir).then(() => true).catch(() => false);
      if (!srcExists) throw new Error(`Backup source does not exist: ${srcDir}`);
      await fs.mkdir(journalDir, { recursive: true });
      // restore = make destination match backup (reversible): remove md/cache files not in backup
      const backupNames = new Set((await fs.readdir(srcDir).catch(() => [] as string[])).filter((e) => e.endsWith(".md")));
      const current = await fs.readdir(journalDir).catch(() => [] as string[]);
      for (const name of current) {
        if (name.endsWith(".md") && !backupNames.has(name)) {
          await fs.rm(path.join(journalDir, name), { force: true });
        }
        if (name === "meta-cache.json") {
          await fs.rm(path.join(journalDir, name), { force: true });
        }
      }
      await fs.cp(srcDir, journalDir, { recursive: true, force: true });
      // reset in-memory cache so next read reflects restored state
      metaCache.clear();
      metaCacheDirty = false;
      metaCacheLoaded = false;
      let files = 0;
      const entries = await fs.readdir(journalDir).catch(() => [] as string[]);
      for (const e of entries) if (e.endsWith(".md")) files++;
      return { srcDir, files };
    },
  };
}

export function buildJournalSystemNote(
  tags?: readonly JournalTag[],
): string {
  const tagSection =
    tags && tags.length > 0
      ? `\n\nSuggested tags:\n${tags.map((t) => `- ${t.name}: ${t.description}`).join("\n")}`
      : "";

  return `<journal_instructions>
Private append-only journal: write entries, never edit old ones. Before complex tasks, journal_search past context; journal_read opens an entry by id.
Tags are free-form.${tagSection}
The journal is shared across projects; each entry records its project.
</journal_instructions>`;
}
