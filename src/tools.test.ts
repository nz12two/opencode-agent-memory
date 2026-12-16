import { afterEach, describe, expect, test } from "bun:test";
import type { ToolContext } from "@opencode/plugin/promise/tool";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { createMemoryStore } from "./memory";
import { MemoryArchive, MemoryDoctor, MemoryGet, MemoryList, MemoryOversized, MemoryReplace, MemorySearch } from "./tools";

const context = {} as ToolContext;
const directories: string[] = [];

async function setup() {
  const directory = await fs.mkdtemp(path.join("/tmp/", "memory-tools-"));
  directories.push(directory);
  const store = createMemoryStore(directory, { disableGlobal: true });
  await store.ensureSeed();
  return store;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) =>
    fs.rm(directory, { recursive: true, force: true }),
  ));
});

describe("memory tools", () => {
  test("memory_get returns fresh content and modification metadata", async () => {
    const store = await setup();
    await store.setBlock("project", "project", "fresh value");

    const result = await MemoryGet(store, { disableGlobal: true }).execute(
      { label: "project" },
      context,
    );
    expect(result.content).toContain("fresh value");
    expect(result.content).toContain("last_modified=");
  });

  test("memory_replace applies batch edits", async () => {
    const store = await setup();
    await store.setBlock("project", "project", "alpha\nbeta");

    await MemoryReplace(store, { disableGlobal: true }).execute({
      label: "project",
      edits: [
        { oldText: "alpha", newText: "ALPHA" },
        { oldText: "beta", newText: "BETA" },
      ],
    }, context);
    expect((await store.getBlock("project", "project")).value).toBe("ALPHA\nBETA");
  });

  test("memory_replace can toggle inject", async () => {
    const store = await setup();
    await store.setBlock("project", "project", "alpha");

    await MemoryReplace(store, { disableGlobal: true }).execute({
      label: "project",
      oldText: "alpha",
      newText: "beta",
      inject: false,
    }, context);

    const block = await store.getBlock("project", "project");
    expect(block.value).toBe("beta");
    expect(block.inject).toBe(false);
  });

  test("memory_search returns matching lines with scope:label:line", async () => {
    const store = await setup();
    await store.setBlock("project", "project", "alpha\nneedle here\nomega");
    await store.setBlock("project", "other", "nothing to see");

    const result = await MemorySearch(store, { disableGlobal: true }).execute(
      { query: "needle" },
      context,
    );

    expect(result.content).toContain("project:project:2");
    expect(result.content).toContain("needle here");
    expect(result.content).not.toContain("project:other");
  });

  test("memory_search is accent-insensitive", async () => {
    const store = await setup();
    await store.setBlock("project", "project", "memória útil aqui");
    const result = await MemorySearch(store, { disableGlobal: true }).execute(
      { query: "memoria util" },
      context,
    );
    expect(result.content).toContain("memória útil aqui");
  });

  test("memory_list shows age and the stalest block", async () => {
    const store = await setup();
    await store.setBlock("project", "project", "old");
    const result = await MemoryList(store, { disableGlobal: true }).execute(
      { scope: "project" },
      context,
    );
    expect(result.content).toContain("age=");
    expect(result.content).toContain("Stalest block:");
  });

  test("memory_archive removes the block from listings", async () => {
    const store = await setup();
    await store.setBlock("project", "project", "to archive");

    const result = await MemoryArchive(store, { disableGlobal: true }).execute(
      { label: "project" },
      context,
    );

    expect(result.content).toContain("Archived memory block project:project");
    expect((await store.listBlocks("project")).map((b) => b.label)).not.toContain("project");
  });

  test("memory_oversized reports worst blocks without exposing values", async () => {
    const store = await setup();
    const secret = `SECRET-${"x".repeat(95)}`;
    await store.setBlock("project", "project", secret, { limit: 100 });
    await store.setBlock("project", "small", "small", { limit: 100 });

    const result = await MemoryOversized(store, { disableGlobal: true }).execute(
      { scope: "project", threshold: 90 },
      context,
    );
    expect(result.content).toContain("project:project");
    expect(result.content).not.toContain("project:small");
    expect(result.content).not.toContain(secret);
  });

  test("tool label schemas match store validation", async () => {
    const store = await setup();
    const schema = MemoryReplace(store).input as {
      properties: { label: { pattern: string; minLength: number; maxLength: number } };
    };
    expect(schema.properties.label).toEqual(expect.objectContaining({
      pattern: "^[a-zA-Z0-9][a-zA-Z0-9-_]{1,60}$",
      minLength: 2,
      maxLength: 61,
    }));
  });

  test("memory_doctor reports over-limit and duplicates, report-only", async () => {
    const store = await setup();
    const sharedLine = "- a sufficiently long shared line for duplicate detection here";
    await store.setBlock("project", "alpha", sharedLine, { limit: 10 });
    await store.setBlock("project", "beta", sharedLine, { inject: false });

    const result = await MemoryDoctor(store, { disableGlobal: true }).execute(
      { scope: "project" },
      context,
    );
    expect(result.content).toContain("OVER-LIMIT project:alpha");
    expect(result.content).toMatch(/DUPLICATE in project:(alpha|beta), project:(alpha|beta)/);
    expect(result.content).toContain("1 on-demand inject=false");
    expect(result.content).toContain("Report-only, nothing written");
    // Report-only: blocks untouched.
    expect((await store.getBlock("project", "alpha")).value).toBe(sharedLine);
  });
});
