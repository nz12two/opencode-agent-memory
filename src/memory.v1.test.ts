import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createMemoryStore } from "./memory";

async function mk() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mem-v1-"));
  const projectDirectory = path.join(root, "project");
  await fs.mkdir(projectDirectory, { recursive: true });
  const store = createMemoryStore(projectDirectory, { disableGlobal: false });
  return { root, projectDirectory, store };
}

describe("schema v1", () => {
  test("legacy project block infers type/schema and keeps value", async () => {
    const { store, projectDirectory } = await mk();
    const p = path.join(projectDirectory, ".opencode", "memory", "project.md");
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, "---\nlabel: project\ndescription: old\nlimit: 2000\nread_only: false\n---\n\n[stated 2026-01-01] usa bun\n", "utf-8");

    const block = await store.getBlock("project", "project");
    expect(block).not.toBeNull();
    expect(block!.type).toBe("project");
    expect(block!.schemaVersion).toBe(1);
    expect(block!.sensitivity).toBe("normal");
    expect(block!.statedOnly).toBe(false);
    expect(block!.value).toContain("usa bun");
  });

  test("setBlock preserves v1 metadata and inject:false", async () => {
    const { store } = await mk();
    await store.setBlock("project", "topic.rotina", "dorme tarde", {
      description: "Rotina do NZ",
      inject: false,
    });
    const block = await store.getBlock("project", "topic.rotina");
    expect(block).not.toBeNull();
    expect(block!.inject).toBe(false);
    expect(block!.type).toBe("topic");
    expect(block!.description).toBe("Rotina do NZ");
    expect(block!.schemaVersion).toBe(1);
  });

  test("replace preserves v1 metadata", async () => {
    const { store } = await mk();
    await store.setBlock("project", "person.irmao", "mora em SP", {
      description: "Irmão do NZ",
      inject: false,
    });
    await store.replaceInBlock("project", "person.irmao", "mora em SP", "mora no RJ");
    const block = await store.getBlock("project", "person.irmao");
    expect(block!.value).toBe("mora no RJ");
    expect(block!.type).toBe("person");
    expect(block!.inject).toBe(false);
  });
});
