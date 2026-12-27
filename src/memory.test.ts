import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { createMemoryStore, resolveProjectRoot } from "./memory";

async function mkTmpDir(): Promise<string> {
  const root = await fs.mkdtemp(path.join("/tmp/", "opencode-memory-"));
  return root;
}

describe("store", () => {
  let home: string;
  let dir: string;
  let homedirSpy: { mockRestore(): void };

  beforeEach(async () => {
    home = await mkTmpDir();
    homedirSpy = spyOn(os, "homedir").mockReturnValue(home);
    dir = path.join(home, "project");
  });

  afterEach(async () => {
    homedirSpy.mockRestore();
    await fs.rm(home, { recursive: true, force: true });
  });

  test("seeds and writes blocks", async () => {
    const store = createMemoryStore(dir);
    await store.ensureSeed();

    const blocks = await store.listBlocks("all");
    const labels = blocks.map((b) => `${b.scope}:${b.label}`);

    expect(labels).toContain("global:persona");
    expect(labels).toContain("global:human");
    expect(labels).toContain("project:project");

    await store.setBlock("project", "project", "hello");
    const b = await store.getBlock("project", "project");
    expect(b.value).toBe("hello");
  });

  test("resolveProjectRoot uses the nearest ancestor that owns a memory dir", async () => {
    const project = path.join(home, "proj");
    const nested = path.join(project, "src", "deep");
    await fs.mkdir(path.join(project, ".opencode", "memory"), { recursive: true });
    await fs.mkdir(nested, { recursive: true });
    expect(await resolveProjectRoot(nested)).toBe(project);
    expect(await resolveProjectRoot(project)).toBe(project);

    const lonely = path.join(home, "lonely");
    await fs.mkdir(lonely, { recursive: true });
    expect(await resolveProjectRoot(lonely)).toBe(lonely);
  });

  test("setBlock with ifMtime refuses a stale write", async () => {
    const store = createMemoryStore(dir);
    await store.setBlock("project", "cas", "first");
    const seen = await store.getBlock("project", "cas");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await store.setBlock("project", "cas", "second");

    await expect(
      store.setBlock("project", "cas", "third", { ifMtime: seen.lastModified.getTime() }),
    ).rejects.toThrow(/changed since it was read/);
    expect((await store.getBlock("project", "cas")).value).toBe("second");

    const fresh = await store.getBlock("project", "cas");
    await store.setBlock("project", "cas", "fourth", { ifMtime: fresh.lastModified.getTime() });
    expect((await store.getBlock("project", "cas")).value).toBe("fourth");
  });

  test("project-only seeding never creates global memory", async () => {
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();

    expect((await store.listBlocks("all")).map((b) => `${b.scope}:${b.label}`))
      .toEqual(["project:project"]);
    await expect(fs.access(path.join(home, ".config", "opencode", "memory")))
      .rejects.toThrow();
    expect(await fs.readFile(path.join(dir, ".opencode", "memory", ".gitignore"), "utf-8"))
      .toBe("*\n");
  });

  test("disabled global access preserves files for re-enabling", async () => {
    const enabled = createMemoryStore(dir);
    await enabled.ensureSeed();
    await enabled.setBlock("global", "human", "Shared preferences");
    await enabled.setBlock("project", "human", "Project preferences");
    const globalBlocks = await enabled.listBlocks("global");
    const originals = await Promise.all(globalBlocks.map((b) => fs.readFile(b.filePath, "utf-8")));

    const disabled = createMemoryStore(dir, { disableGlobal: true });
    await disabled.ensureSeed();
    expect(await disabled.listBlocks("global")).toEqual([]);
    expect((await disabled.listBlocks("all")).map((b) => `${b.scope}:${b.label}`))
      .toEqual(["project:project", "project:human"]);
    await expect(disabled.getBlock("global", "human")).rejects.toThrow("Global memory scope is disabled");
    await expect(disabled.setBlock("global", "human", "wrong")).rejects.toThrow("Global memory scope is disabled");
    await expect(disabled.setBlock("global", "new-block", "wrong")).rejects.toThrow("Global memory scope is disabled");
    await expect(disabled.replaceInBlock("global", "human", "Shared", "wrong"))
      .rejects.toThrow("Global memory scope is disabled");
    await disabled.replaceInBlock("project", "human", "Project", "Updated");
    expect((await disabled.getBlock("project", "human")).value).toBe("Updated preferences");

    const restored = createMemoryStore(dir, { disableGlobal: false });
    await restored.ensureSeed();
    expect((await restored.listBlocks("global")).map((b) => b.label))
      .toEqual(["persona", "human"]);
    expect((await restored.getBlock("global", "human")).value).toBe("Shared preferences");
    expect(await Promise.all(globalBlocks.map((b) => fs.readFile(b.filePath, "utf-8"))))
      .toEqual(originals);
  });

  test("soft limits report overage without rejecting writes", async () => {
    const dir = await mkTmpDir();
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();

    const set = await store.setBlock("project", "project", "abcdef", { limit: 3 });
    expect(set).toMatchObject({ chars: 6, limit: 3, overage: 3 });
    const replace = await store.replaceInBlock("project", "project", "f", "fghi");
    expect(replace).toMatchObject({ chars: 9, limit: 3, overage: 6 });
    expect((await store.getBlock("project", "project")).value).toBe("abcdefghi");
  });

  test("batch replace is atomic and reports the current value on mismatch", async () => {
    const dir = await mkTmpDir();
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();
    await store.setBlock("project", "project", "alpha\nbeta\ngamma");

    await store.replaceManyInBlock("project", "project", [
      { oldText: "beta", newText: "BETA" },
      { oldText: "gamma", newText: "GAMMA" },
    ]);
    expect((await store.getBlock("project", "project")).value).toBe("alpha\nBETA\nGAMMA");

    await expect(store.replaceManyInBlock("project", "project", [
      { oldText: "alpha", newText: "ALPHA" },
      { oldText: "missing", newText: "value" },
    ])).rejects.toThrow(/Current value of project:project[\s\S]*ALPHA/);
    expect((await store.getBlock("project", "project")).value).toBe("alpha\nBETA\nGAMMA");
  });

  test("replace treats $ patterns in newText literally", async () => {
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();
    await store.setBlock("project", "project", "price: X");
    await store.replaceInBlock("project", "project", "X", "R$& $1 $$ $` $'");
    expect((await store.getBlock("project", "project")).value).toBe("price: R$& $1 $$ $` $'");
  });

  test("replace rejects ambiguous oldText occurring more than once", async () => {
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();
    await store.setBlock("project", "project", "alpha alpha");
    await expect(store.replaceInBlock("project", "project", "alpha", "beta"))
      .rejects.toThrow(/occurs 2 times/);
    expect((await store.getBlock("project", "project")).value).toBe("alpha alpha");
  });

  test("concurrent replaces both apply instead of clobbering", async () => {
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();
    await store.setBlock("project", "project", "one two");
    await Promise.all([
      store.replaceInBlock("project", "project", "one", "ONE"),
      store.replaceInBlock("project", "project", "two", "TWO"),
    ]);
    expect((await store.getBlock("project", "project")).value).toBe("ONE TWO");
  });

  test("invalid block files are reported instead of silently skipped", async () => {
    const invalid: string[] = [];
    const store = createMemoryStore(dir, {
      disableGlobal: true,
      onInvalidBlock: (filePath) => { invalid.push(filePath); },
    });
    await store.ensureSeed();
    const memoryDir = path.join(dir, ".opencode", "memory");
    await fs.writeFile(path.join(memoryDir, "broken.md"), "---\nlabel: [unclosed\n---\nbody\n", "utf-8");
    const blocks = await store.listBlocks("project");
    expect(blocks.map((b) => b.label)).not.toContain("broken");
    expect(invalid.some((p) => p.endsWith("broken.md"))).toBe(true);
  });

  test("set and replace can toggle inject without losing the value", async () => {
    const dir = await mkTmpDir();
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();

    await store.setBlock("project", "project", "on demand", { inject: false });
    let block = await store.getBlock("project", "project");
    expect(block.inject).toBe(false);
    expect(block.value).toBe("on demand");

    await store.replaceInBlock("project", "project", "on demand", "back inline", { inject: true });
    block = await store.getBlock("project", "project");
    expect(block.inject).toBe(true);
    expect(block.value).toBe("back inline");
  });

  test("archive moves a block out of the active set but keeps the file", async () => {
    const dir = await mkTmpDir();
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();
    await store.setBlock("project", "project", "keep me safe");

    const archived = await store.archiveBlock("project", "project");

    expect(archived.label).toBe("project");
    expect(archived.archivedPath).toContain(".archive");
    expect(await fs.readFile(archived.archivedPath, "utf-8")).toContain("keep me safe");
    expect((await store.listBlocks("project")).map((b) => b.label)).not.toContain("project");
    await expect(store.getBlock("project", "project")).rejects.toThrow("Memory block not found");
  });

  test("rewrites preserve unknown frontmatter keys", async () => {
    const dir = await mkTmpDir();
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();
    await store.setBlock("project", "project", "hello world");
    const block = await store.getBlock("project", "project");
    const raw = await fs.readFile(block.filePath, "utf-8");
    await fs.writeFile(block.filePath, raw.replace("---\n", "---\nowner: x\n"), "utf-8");

    await store.replaceInBlock("project", "project", "hello", "goodbye");
    let after = await fs.readFile(block.filePath, "utf-8");
    expect(after).toContain("owner: x");
    expect(after).toContain("goodbye world");

    await store.setBlock("project", "project", "new value");
    after = await fs.readFile(block.filePath, "utf-8");
    expect(after).toContain("owner: x");
    expect(after).toContain("new value");
  });

  test("scanIntegrity reports corrupt block frontmatter and orphan temp files", async () => {
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();
    await store.setBlock("project", "project", "ok");

    const projectDir = path.join(dir, ".opencode", "memory");
    await fs.writeFile(path.join(projectDir, "broken.md"), "---\n: bad\n---\n\nbody\n", "utf-8");
    await fs.writeFile(path.join(projectDir, "leftover.tmp"), "partial", "utf-8");

    const issues = await store.scanIntegrity("all");
    expect(issues.some((i) => i.includes("invalid block") && i.includes("broken.md"))).toBe(true);
    expect(issues.some((i) => i.includes("orphan temp file") && i.includes("leftover.tmp"))).toBe(true);
    // valid block still readable (no silent drop)
    const project = await store.getBlock("project", "project");
    expect(project.value).toBe("ok");
  });

  test("concurrent setBlock writes do not corrupt the block file", async () => {
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.setBlock("project", "project", `value-${i}`),
      ),
    );
    const block = await store.getBlock("project", "project");
    expect(block.value).toMatch(/^value-\d+$/);
    const raw = await fs.readFile(block.filePath, "utf-8");
    expect(raw).toContain("label: project");
    expect(raw).toContain(block.value);
  });

  test("backup and restore round-trip memory blocks (reversible)", async () => {
    const store = createMemoryStore(dir, { disableGlobal: true });
    await store.ensureSeed();
    await store.setBlock("project", "project", "original");
    const backupDir = path.join(home, "mem-backup");
    const bak = await store.backup(backupDir);
    expect(bak.files).toBeGreaterThan(0);

    await store.setBlock("project", "project", "mutated");
    expect((await store.getBlock("project", "project")).value).toBe("mutated");

    const restored = await store.restore(backupDir);
    expect(restored.files).toBeGreaterThan(0);
    expect((await store.getBlock("project", "project")).value).toBe("original");
  });

  test("loads legacy/minimal block format and keeps it readable after write", async () => {
    const store = createMemoryStore(dir, { disableGlobal: true });
    const projectDir = path.join(dir, ".opencode", "memory");
    await fs.mkdir(projectDir, { recursive: true });
    // minimal/old-style block: only required fields
    const legacy = [
      "---",
      "label: legacy",
      "description: old block",
      "limit: 2000",
      "read_only: false",
      "scope: project",
      "updated: 2024-01-01",
      "---",
      "",
      "legacy value",
      "",
    ].join("\n");
    await fs.writeFile(path.join(projectDir, "legacy.md"), legacy, "utf-8");

    const block = await store.getBlock("project", "legacy");
    expect(block.value).toBe("legacy value");
    expect(block.inject).toBe(true); // default when missing

    await store.setBlock("project", "legacy", "updated value");
    const after = await store.getBlock("project", "legacy");
    expect(after.value).toBe("updated value");
  });
});
