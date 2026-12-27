import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { bm25Score, createJournalStore, loadConfig, titleMatches, tokenizeForSearch } from "./journal";

// Mock the embeddings module to avoid downloading a real model in tests
mock.module("./embeddings", () => ({
  EMBEDDING_MODEL: "Xenova/multilingual-e5-small",
  generateEmbedding: async (text: string) => {
    // Deterministic fake embedding based on text content
    const hash = Array.from(text).reduce(
      (acc, c) => ((acc << 5) - acc + c.charCodeAt(0)) | 0,
      0,
    );
    return Array.from({ length: 8 }, (_, i) => Math.sin(hash + i));
  },
  cosineSimilarity: (a: number[], b: number[]) => {
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
      const ai = a[i]!;
      const bi = b[i]!;
      dot += ai * bi;
      normA += ai * ai;
      normB += bi * bi;
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom === 0 ? 0 : dot / denom;
  },
}));

async function mkTmpDir(): Promise<string> {
  return fs.mkdtemp(path.join("/tmp/", "opencode-journal-"));
}

describe("loadConfig", () => {
  test("returns empty config when file does not exist", async () => {
    const dir = await mkTmpDir();
    const warn = mock(() => {});
    const config = await loadConfig(dir, warn);
    expect(config).toEqual({});
    expect(warn).not.toHaveBeenCalled();
  });

  test("returns parsed config when file is valid", async () => {
    const dir = await mkTmpDir();
    await fs.writeFile(
      path.join(dir, "agent-memory.json"),
      JSON.stringify({ journal: { enabled: true } }),
    );
    const config = await loadConfig(dir);
    expect(config.journal?.enabled).toBe(true);
  });

  test.each([
    "not json{{{",
    '{"memory": {"disable_global": true}',
    "null",
    "[]",
    '"not an object"',
  ])("rejects malformed or non-object config: %s", async (raw) => {
    const dir = await mkTmpDir();
    try {
      await fs.writeFile(path.join(dir, "agent-memory.json"), raw);
      const warn = mock(() => {});
      await expect(loadConfig(dir, warn)).rejects.toThrow("agent-memory.json");
      expect(warn).toHaveBeenCalled();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test.each([
    '{"memory": null}',
    '{"memory": {"disable_global": "true"}}',
    '{"journal": {"enabled": "yes"}, "memory": {"disable_global": "true"}}',
  ])("rejects invalid memory settings in a JSON object: %s", async (raw) => {
    const dir = await mkTmpDir();
    try {
      await fs.writeFile(path.join(dir, "agent-memory.json"), raw);
      await expect(loadConfig(dir)).rejects.toThrow("agent-memory.json");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects unreadable config file (exists but not readable as file)", async () => {
    const dir = await mkTmpDir();
    try {
      await fs.mkdir(path.join(dir, "agent-memory.json"));
      const warn = mock(() => {});
      await expect(loadConfig(dir, warn)).rejects.toThrow("Cannot read config");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot read config"));
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test.each([
    { enabled: "yes" },
    { enabled: true, tags: [{ name: "perf" }] },
  ])("rejects invalid journal config with actionable error: %j", async (journal) => {
    const dir = await mkTmpDir();
    try {
      await fs.writeFile(
        path.join(dir, "agent-memory.json"),
        JSON.stringify({ memory: { disable_global: true }, journal }),
      );
      await expect(loadConfig(dir)).rejects.toThrow("agent-memory.json");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("returns custom tags from config", async () => {
    const dir = await mkTmpDir();
    await fs.writeFile(
      path.join(dir, "agent-memory.json"),
      JSON.stringify({
        journal: {
          enabled: true,
          tags: [
            { name: "perf", description: "Performance optimization work" },
            { name: "debug", description: "Debugging sessions" },
          ],
        },
      }),
    );
    const config = await loadConfig(dir);
    expect(config.journal?.tags).toEqual([
      { name: "perf", description: "Performance optimization work" },
      { name: "debug", description: "Debugging sessions" },
    ]);
  });

  test("rejects invalid schema values with actionable error", async () => {
    const dir = await mkTmpDir();
    await fs.writeFile(
      path.join(dir, "agent-memory.json"),
      JSON.stringify({ journal: { enabled: "yes" } }),
    );
    await expect(loadConfig(dir)).rejects.toThrow("Invalid config");
  });
});

describe("journal store", () => {
  let tmpDir: string;

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("write creates entry file with correct metadata", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    const entry = await store.write({
      title: "Test insight",
      body: "Discovered an interesting pattern.",
      project: "/home/user/project",
      model: "claude-opus-4-6",
      provider: "anthropic",
      tags: ["testing"],
    });

    expect(entry.title).toBe("Test insight");
    expect(entry.project).toBe("/home/user/project");
    expect(entry.model).toBe("claude-opus-4-6");
    expect(entry.provider).toBe("anthropic");
    expect(entry.tags).toEqual(["testing"]);
    expect(entry.body).toBe("Discovered an interesting pattern.");
    expect(entry.id).toMatch(/^\d{8}-\d{6}-\d{3}$/);

    // Verify file exists
    const raw = await fs.readFile(entry.filePath, "utf-8");
    expect(raw).toContain("title: Test insight");
  });

  test("write generates chronological filenames", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    const e1 = await store.write({ title: "First", body: "First entry" });
    // Small delay to ensure different timestamp
    await new Promise((r) => setTimeout(r, 5));
    const e2 = await store.write({ title: "Second", body: "Second entry" });

    expect(e2.id > e1.id).toBe(true);
  });

  test("write saves embedding file alongside entry", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    const entry = await store.write({
      title: "Embedding test",
      body: "This should get an embedding.",
    });

    const embeddingFile = entry.filePath.replace(/\.md$/, ".embedding");
    const raw = await fs.readFile(embeddingFile, "utf-8");
    const embedding = JSON.parse(raw);
    expect(embedding.model).toBe("Xenova/multilingual-e5-small");
    expect(Array.isArray(embedding.data)).toBe(true);
    expect(embedding.data.length).toBeGreaterThan(0);
  });

  test("read returns full entry by id", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    const written = await store.write({
      title: "Read test",
      body: "Read me back.",
      tags: ["test", "read"],
    });

    const read = await store.read(written.id);
    expect(read.title).toBe("Read test");
    expect(read.body).toBe("Read me back.");
    expect(read.tags).toEqual(["test", "read"]);
  });

  test("read throws for nonexistent id", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    expect(store.read("99990101-000000-000")).rejects.toThrow(
      "Journal entry not found",
    );
  });

  test("read rejects path traversal", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    expect(store.read("../../../etc/passwd")).rejects.toThrow(
      "Invalid journal entry ID",
    );
  });

  test("search with no filters returns recent entries", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    await store.write({ title: "Entry 1", body: "First" });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({ title: "Entry 2", body: "Second" });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({ title: "Entry 3", body: "Third" });

    const result = await store.search({});
    expect(result.total).toBe(3);
    expect(result.entries.length).toBe(3);
    // Newest first (by recency score)
    expect(result.entries[0]!.title).toBe("Entry 3");
    expect(result.entries[2]!.title).toBe("Entry 1");
  });

  test("search filters by tags", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    await store.write({
      title: "Tagged",
      body: "...",
      tags: ["rust", "perf"],
    });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({
      title: "Other",
      body: "...",
      tags: ["python"],
    });

    const result = await store.search({ tags: ["rust"] });
    expect(result.total).toBe(1);
    expect(result.entries[0]!.title).toBe("Tagged");
  });

  test("search filters by project", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    await store.write({ title: "Project A", body: "...", project: "/proj/a" });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({ title: "Project B", body: "...", project: "/proj/b" });

    const result = await store.search({ project: "/proj/a" });
    expect(result.total).toBe(1);
    expect(result.entries[0]!.title).toBe("Project A");
  });

  test("search combines filters with AND logic", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    await store.write({
      title: "Match",
      body: "...",
      tags: ["rust"],
      project: "/proj/a",
    });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({
      title: "Wrong tags",
      body: "...",
      tags: ["python"],
      project: "/proj/a",
    });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({
      title: "Wrong project",
      body: "...",
      tags: ["rust"],
      project: "/proj/b",
    });

    const result = await store.search({
      tags: ["rust"],
      project: "/proj/a",
    });
    expect(result.total).toBe(1);
    expect(result.entries[0]!.title).toBe("Match");
  });

  test("search respects limit", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    for (let i = 0; i < 5; i++) {
      await store.write({ title: `Entry ${i}`, body: `Body ${i}` });
      await new Promise((r) => setTimeout(r, 5));
    }

    const result = await store.search({ limit: 2 });
    expect(result.entries.length).toBe(2);
    expect(result.total).toBe(5);
  });

  test("search supports offset pagination", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    for (let i = 0; i < 5; i++) {
      await store.write({ title: `Entry ${i}`, body: `Body ${i}` });
      await new Promise((r) => setTimeout(r, 5));
    }

    const page1 = await store.search({ limit: 2, offset: 0 });
    expect(page1.entries.length).toBe(2);
    expect(page1.total).toBe(5);
    // Newest first
    expect(page1.entries[0]!.title).toBe("Entry 4");
    expect(page1.entries[1]!.title).toBe("Entry 3");

    const page2 = await store.search({ limit: 2, offset: 2 });
    expect(page2.entries.length).toBe(2);
    expect(page2.total).toBe(5);
    expect(page2.entries[0]!.title).toBe("Entry 2");
    expect(page2.entries[1]!.title).toBe("Entry 1");

    const page3 = await store.search({ limit: 2, offset: 4 });
    expect(page3.entries.length).toBe(1);
    expect(page3.entries[0]!.title).toBe("Entry 0");

    // Past the end
    const page4 = await store.search({ limit: 2, offset: 10 });
    expect(page4.entries.length).toBe(0);
    expect(page4.total).toBe(5);
  });

  test("search handles empty journal directory", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    const result = await store.search({});
    expect(result.entries.length).toBe(0);
    expect(result.total).toBe(0);
    expect(result.allTags).toEqual([]);
  });

  test("search returns allTags from all entries regardless of filters", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    await store.write({
      title: "Rust work",
      body: "...",
      tags: ["rust", "perf"],
    });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({
      title: "Python work",
      body: "...",
      tags: ["python", "testing"],
    });

    // Filter to only rust tag — allTags should still include all tags
    const result = await store.search({ tags: ["rust"] });
    expect(result.total).toBe(1);
    expect(result.allTags).toEqual(["perf", "python", "rust", "testing"]);
  });

  test("search allTags deduplicates across entries", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    await store.write({ title: "A", body: "...", tags: ["rust", "perf"] });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({ title: "B", body: "...", tags: ["rust", "debugging"] });

    const result = await store.search({});
    expect(result.allTags).toEqual(["debugging", "perf", "rust"]);
  });

  test("search by text uses semantic matching", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);

    await store.write({
      title: "Rust performance",
      body: "Optimized the hot loop using SIMD instructions.",
    });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({
      title: "Python testing",
      body: "Set up pytest with coverage reporting.",
    });

    // With mock embeddings, text search falls through to semantic matching
    const result = await store.search({ text: "Rust performance" });
    // Should find at least the matching entry
    expect(result.total).toBeGreaterThan(0);
  });

  test("exact title matching survives embedding dilution from a long body", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    await store.write({ title: "Exact title", body: "x".repeat(1000) });

    const result = await store.search({ text: "Exact title" });

    expect(result.entries.map((entry) => entry.title)).toContain("Exact title");
  });

  test("search cache reloads an entry when its embedding sidecar disappears", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    const entry = await store.write({ title: "Cached entry", body: "Cache behavior" });
    await store.search({});
    await fs.rm(entry.filePath.replace(/\.md$/, ".embedding"));

    const result = await store.search({ text: "Cached entry" });

    expect(result.entries[0]?.title).toBe("Cached entry");
  });

  test("journal caches are isolated between stores", async () => {
    const firstDir = await mkTmpDir();
    const secondDir = await mkTmpDir();
    tmpDir = firstDir;
    const first = createJournalStore(firstDir);
    const second = createJournalStore(secondDir);
    await first.write({ title: "First store", body: "one" });
    await second.write({ title: "Second store", body: "two" });

    expect((await first.search({})).entries.map((entry) => entry.title)).toEqual(["First store"]);
    expect((await second.search({})).entries.map((entry) => entry.title)).toEqual(["Second store"]);
    await fs.rm(secondDir, { recursive: true, force: true });
  });

  test("bounds cold journal reads without omitting entries", async () => {
    tmpDir = await mkTmpDir();
    const journalDir = path.join(tmpDir, "journal");
    await fs.mkdir(journalDir);
    for (let index = 0; index < 40; index++) {
      const id = `20260101-000000-${String(index).padStart(3, "0")}`;
      await fs.writeFile(
        path.join(journalDir, `${id}.md`),
        `---\ntitle: Entry ${index}\ntags: [bulk]\n---\nBody ${index}\n`,
      );
      await fs.writeFile(path.join(journalDir, `${id}.embedding`), "[1,0]");
    }

    const realReadFile = fs.readFile;
    let activeReads = 0;
    let maximumReads = 0;
    const readFile = spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
      activeReads++;
      maximumReads = Math.max(maximumReads, activeReads);
      try {
        if (activeReads > 32) {
          const error = new Error("too many open files") as NodeJS.ErrnoException;
          error.code = "EMFILE";
          throw error;
        }
        await Bun.sleep(1);
        return await (realReadFile as (...values: unknown[]) => Promise<unknown>)(...args);
      } finally {
        activeReads--;
      }
    }) as typeof fs.readFile);

    try {
      const result = await createJournalStore(tmpDir).search({});
      expect(result.total).toBe(40);
      expect(result.entries).toHaveLength(20);
      expect(result.allTags).toEqual(["bulk"]);
      expect(maximumReads).toBeLessThanOrEqual(32);
    } finally {
      readFile.mockRestore();
    }
  });

  test("search backfills a missing embedding sidecar", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    const entry = await store.write({ title: "Backfill me", body: "semantic body" });
    const sidecar = entry.filePath.replace(/\.md$/, ".embedding");
    await fs.rm(sidecar);

    const result = await store.search({ text: "Backfill me" });

    expect(result.entries.map((e) => e.title)).toContain("Backfill me");
    expect(JSON.parse(await fs.readFile(sidecar, "utf-8")).data).toHaveLength(8);
  });

  test("search survives a stale embedding dimension", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    const entry = await store.write({ title: "Wrong dims", body: "body" });
    const sidecar = entry.filePath.replace(/\.md$/, ".embedding");
    await fs.writeFile(sidecar, "[1,0]");

    const result = await store.search({ text: "Wrong dims" });

    expect(result.entries.map((e) => e.title)).toContain("Wrong dims");
    expect(JSON.parse(await fs.readFile(sidecar, "utf-8")).data).toHaveLength(8);
  });

  test("concurrent writes in the same millisecond keep distinct ids", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    const [a, b] = await Promise.all([
      store.write({ title: "Race A", body: "a" }),
      store.write({ title: "Race B", body: "b" }),
    ]);
    expect(a.id).not.toBe(b.id);
    expect((await store.read(a.id)).title).toBe("Race A");
    expect((await store.read(b.id)).title).toBe("Race B");
  });

  test("search filters by since/until dates", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    await store.write({ title: "Recent entry", body: "recent" });
    const tomorrow = new Date(Date.now() + 86400000).toISOString();
    const yesterday = new Date(Date.now() - 86400000).toISOString();
    expect((await store.search({ since: tomorrow })).total).toBe(0);
    expect((await store.search({ until: yesterday })).total).toBe(0);
    expect((await store.search({ since: yesterday })).total).toBe(1);
    expect((await store.search({ until: tomorrow.slice(0, 10) })).total).toBe(1);

    // Date-only bounds are LOCAL calendar days, not UTC days: an entry
    // written tonight (already tomorrow in UTC east of Greenwich offsets
    // west) must still match today's bound.
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const localDate = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const today = localDate(new Date());
    expect((await store.search({ since: today })).total).toBe(1);
    expect((await store.search({ until: today })).total).toBe(1);
    expect((await store.search({ since: localDate(new Date(Date.now() + 86400000)) })).total).toBe(0);
  });

  test("handwritten entry with unquoted timestamp still loads", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    const journalDir = path.join(tmpDir, "journal");
    await fs.mkdir(journalDir, { recursive: true });
    // js-yaml parses an unquoted ISO timestamp into a Date, not a string;
    // the entry must load instead of vanishing from search silently.
    await fs.writeFile(
      path.join(journalDir, "20261210-010101-000.md"),
      "---\ntitle: Handwritten\ncreated: 2026-12-10T01:01:01.000Z\n---\nbody text\n",
      "utf-8",
    );
    const result = await store.search({});
    expect(result.entries.map((e) => e.title)).toContain("Handwritten");
    const entry = await store.read("20261210-010101-000");
    expect(Number.isNaN(entry.created.getTime())).toBe(false);
  });

  test("bm25 separates vocabulary overlap and folds accents", () => {
    expect(tokenizeForSearch("decisão final")).toEqual(["decisao", "final"]);
    const relevant = tokenizeForSearch("decisao decisao final do time");
    const other = tokenizeForSearch("receita de bolo simples");
    const df = new Map<string, number>();
    for (const doc of [relevant, other]) {
      for (const term of new Set(doc)) df.set(term, (df.get(term) ?? 0) + 1);
    }
    const avg = (relevant.length + other.length) / 2;
    expect(bm25Score(["decisao", "final"], relevant, df, 2, avg)).toBeGreaterThan(
      bm25Score(["decisao", "final"], other, df, 2, avg),
    );
    expect(bm25Score(["decisao", "final"], other, df, 2, avg)).toBe(0);
  });

  test("titleMatches only matches when the title contains the query", () => {
    expect(titleMatches("revisar a memoria do plugin", "memoria")).toBe(false);
    expect(titleMatches("revisar a memoria do plugin", "revisar a memoria do plugin")).toBe(true);
    expect(titleMatches("memoria", "memoria do plugin")).toBe(true);
  });

  test("entries without created use the filename timestamp and respect date bounds", async () => {
    const dir = await mkTmpDir();
    tmpDir = dir;
    const journalDir = path.join(dir, "journal");
    await fs.mkdir(journalDir);
    await fs.writeFile(path.join(journalDir, "20260101-120000-000.md"), "---\ntitle: no created\n---\nbody\n");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const store = createJournalStore(dir);
      const result = await store.search({});
      expect(result.entries[0]!.created.toISOString()).toBe("2026-01-01T12:00:00.000Z");
      expect((await store.search({ since: "2026-01-02" })).total).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("entries with no parseable timestamp warn once and fall back to now", async () => {
    const dir = await mkTmpDir();
    tmpDir = dir;
    const journalDir = path.join(dir, "journal");
    await fs.mkdir(journalDir);
    await fs.writeFile(path.join(journalDir, "handwritten.md"), "---\ntitle: no dates\n---\nbody\n");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await createJournalStore(dir).search({});
      await createJournalStore(dir).search({});
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("search filters by session", async () => {
    const dir = await mkTmpDir();
    tmpDir = dir;
    const store = createJournalStore(dir);
    await store.write({ title: "Session one", body: "...", sessionId: "session-1" });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({ title: "Session two", body: "...", sessionId: "session-2" });
    const result = await store.search({ session: "session-1" });
    expect(result.total).toBe(1);
    expect(result.entries[0]!.title).toBe("Session one");
  });

  test("consolidation markers are per project and fall back to the legacy marker", async () => {
    const dir = await mkTmpDir();
    tmpDir = dir;
    const store = createJournalStore(dir);
    await store.write({ title: "A entry", body: "a", project: "/proj/a" });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({ title: "B entry", body: "b", project: "/proj/b" });

    expect((await store.consolidationStatus("/proj/a")).pending).toBe(1);
    expect((await store.consolidationStatus("/proj/b")).pending).toBe(1);
    await store.markConsolidated("/proj/a");
    expect((await store.consolidationStatus("/proj/a")).pending).toBe(0);
    expect((await store.consolidationStatus("/proj/b")).pending).toBe(1);
    const markers = JSON.parse(
      await fs.readFile(path.join(dir, "journal", ".consolidation-markers.json"), "utf-8"),
    );
    expect(Object.keys(markers)).toEqual(["/proj/a"]);

    // Legacy marker is the base for a project without its own marker.
    await store.markConsolidated();
    expect((await store.consolidationStatus("/proj/b")).pending).toBe(0);
    expect((await store.consolidationStatus("/proj/a")).pending).toBe(0);
  });

  test("no-text search reads only the requested window", async () => {
    const dir = await mkTmpDir();
    tmpDir = dir;
    const journalDir = path.join(dir, "journal");
    await fs.mkdir(journalDir);
    for (let index = 0; index < 60; index++) {
      const id = `20260101-0000${String(index).padStart(2, "0")}-000`;
      await fs.writeFile(path.join(journalDir, `${id}.md`), `---\ntitle: Entry ${index}\n---\nBody ${index}\n`);
    }
    const realReadFile = fs.readFile;
    const readPaths: string[] = [];
    const readFile = spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
      readPaths.push(String(args[0]));
      return await (realReadFile as (...values: unknown[]) => Promise<unknown>)(...args);
    }) as typeof fs.readFile);
    try {
      const result = await createJournalStore(dir).search({ limit: 5 });
      expect(result.total).toBe(60);
      expect(result.entries.map((entry) => entry.title)).toEqual([
        "Entry 59",
        "Entry 58",
        "Entry 57",
        "Entry 56",
        "Entry 55",
      ]);
      expect(readPaths.filter((file) => file.endsWith(".md"))).toHaveLength(5);
    } finally {
      readFile.mockRestore();
    }
  });

  test("importance breaks ties in text search ranking", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    await store.write({ title: "Same topic", body: "alpha beta gamma delta", importance: 1 });
    await store.write({ title: "Same topic", body: "alpha beta gamma delta", importance: 5 });
    const result = await store.search({ text: "alpha beta" });
    expect(result.entries.map((e) => e.importance)).toEqual([5, 1]);
  });

  test("consolidation status counts entries since marker", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    for (let i = 0; i < 5; i++) {
      await store.write({ title: `E${i}`, body: `body ${i}` });
    }
    expect((await store.consolidationStatus()).pending).toBe(5);
    await store.markConsolidated();
    expect((await store.consolidationStatus()).pending).toBe(0);
    await store.write({ title: "E5", body: "body 5" });
    expect((await store.consolidationStatus()).pending).toBe(1);
  });

  test("search excludes tags and keeps totals consistent", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    await store.write({ title: "Real", body: "alpha" });
    await store.write({ title: "Turn", body: "alpha", tags: ["auto-capture"] });

    const hidden = await store.search({ excludeTags: ["auto-capture"] });
    expect(hidden.total).toBe(1);
    expect(hidden.entries.map((entry) => entry.title)).toEqual(["Real"]);

    const hiddenWithText = await store.search({ text: "alpha", excludeTags: ["auto-capture"] });
    expect(hiddenWithText.total).toBe(1);

    expect((await store.search({})).total).toBe(2);
  });

  test("entry metadata cache persists across store instances", async () => {
    tmpDir = await mkTmpDir();
    const first = createJournalStore(tmpDir);
    await first.write({ title: "A", body: "a" });
    expect((await first.consolidationStatus()).pending).toBe(1);

    const realReadFile = fs.readFile;
    const reads: string[] = [];
    const readFile = spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
      reads.push(String(args[0]));
      return await (realReadFile as (...values: unknown[]) => Promise<unknown>)(...args);
    }) as typeof fs.readFile);
    try {
      const second = createJournalStore(tmpDir);
      expect((await second.consolidationStatus()).pending).toBe(1);
    } finally {
      readFile.mockRestore();
    }
    expect(reads.filter((file) => file.endsWith(".md"))).toHaveLength(0);
  });

  test("marking one project consolidated ignores another project's newer entries", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    await store.write({ title: "A", body: "a", project: "/proj/a" });
    await new Promise((r) => setTimeout(r, 5));
    await store.write({ title: "B", body: "b", project: "/proj/b" });
    await store.markConsolidated("/proj/a");

    const markers = JSON.parse(
      await fs.readFile(path.join(tmpDir, "journal", ".consolidation-markers.json"), "utf-8"),
    ) as Record<string, { upto: number }>;
    const [b] = (await store.search({ project: "/proj/b" })).entries;
    expect(markers["/proj/a"]!.upto).toBeLessThan(b!.created.getTime());
    expect((await store.consolidationStatus("/proj/b")).pending).toBe(1);
  });

  test("auto-captured entries do not count as pending consolidation", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    await store.write({ title: "Real decision", body: "durable" });
    expect((await store.consolidationStatus()).pending).toBe(1);
    await store.write({ title: "Captured turn", body: "raw transcript", tags: ["auto-capture"] });
    expect((await store.consolidationStatus()).pending).toBe(1);
    await store.markConsolidated();
    await store.write({ title: "Another captured turn", body: "raw", tags: ["auto-capture"] });
    expect((await store.consolidationStatus()).pending).toBe(0);
    await store.write({ title: "Another decision", body: "durable" });
    expect((await store.consolidationStatus()).pending).toBe(1);
  });

  test("scanIntegrity reports corrupt journal entries and orphan temp files", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    await store.write({ title: "Good", body: "ok" });
    const journalDir = path.join(tmpDir, "journal");
    await fs.writeFile(path.join(journalDir, "broken.md"), "---\n: bad\n---\n\nbody\n", "utf-8");
    await fs.writeFile(path.join(journalDir, "leftover.tmp"), "partial", "utf-8");

    const issues = await store.scanIntegrity();
    expect(issues.some((i) => i.includes("invalid journal entry") && i.includes("broken.md"))).toBe(true);
    expect(issues.some((i) => i.includes("orphan temp file") && i.includes("leftover.tmp"))).toBe(true);
    // valid entry still readable
    const result = await store.search({});
    expect(result.entries.some((e) => e.title === "Good")).toBe(true);
  });

  test("concurrent journal writes do not lose entries", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    const n = 20;
    await Promise.all(
      Array.from({ length: n }, (_, i) =>
        store.write({ title: `Entry ${i}`, body: `body-${i}`, project: "/p" }),
      ),
    );
    const result = await store.search({ project: "/p", limit: 50 });
    expect(result.total).toBe(n);
    const titles = new Set(result.entries.map((e) => e.title));
    for (let i = 0; i < n; i++) expect(titles.has(`Entry ${i}`)).toBe(true);
  });

  test("backup and restore round-trip journal entries (reversible)", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    await store.write({ title: "Keep", body: "original", project: "/p" });
    const backupDir = path.join(tmpDir, "journal-backup");
    const bak = await store.backup(backupDir);
    expect(bak.files).toBe(1);

    await store.write({ title: "Extra", body: "new", project: "/p" });
    expect((await store.search({ project: "/p", limit: 50 })).total).toBe(2);

    const restored = await store.restore(backupDir);
    expect(restored.files).toBe(1);
    const result = await store.search({ project: "/p", limit: 50 });
    expect(result.total).toBe(1);
    expect(result.entries[0]!.title).toBe("Keep");
  });

  test("reads legacy/minimal journal entry format (optional fields missing)", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    const journalDir = path.join(tmpDir, "journal");
    await fs.mkdir(journalDir, { recursive: true });
    // old/minimal entry: no tags/session/project
    const legacy = [
      "---",
      "id: 20240101-000000-000",
      "created: 2024-01-01T00:00:00.000Z",
      "title: Legacy entry",
      "---",
      "",
      "legacy body",
      "",
    ].join("\n");
    await fs.writeFile(path.join(journalDir, "20240101-000000-000.md"), legacy, "utf-8");

    const read = await store.read("20240101-000000-000");
    expect(read.title).toBe("Legacy entry");
    expect(read.body).toBe("legacy body");
    expect(read.tags).toEqual([]);

    const result = await store.search({ text: "legacy" });
    expect(result.entries.some((e) => e.id === "20240101-000000-000")).toBe(true);
  });

  test("text search folds accents", async () => {
    tmpDir = await mkTmpDir();
    const store = createJournalStore(tmpDir);
    await store.write({ title: "Decisão importante", body: "conteúdo" });
    const result = await store.search({ text: "decisao importante" });
    expect(result.entries.map((e) => e.title)).toContain("Decisão importante");
  });
});
