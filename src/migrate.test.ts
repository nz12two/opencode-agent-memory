import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { migrateMemoryStore } from "./migrate";

async function mk() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mem-mig-"));
  const globalDir = path.join(root, "global-memory");
  const projectDir = path.join(root, "project");
  await fs.mkdir(globalDir, { recursive: true });
  await fs.mkdir(path.join(projectDir, ".opencode", "memory"), { recursive: true });
  return { root, globalDir, projectDir };
}

describe("migrate v1", () => {
  test("dry-run does not write", async () => {
    const { globalDir, projectDir } = await mk();
    const f = path.join(globalDir, "human.md");
    await fs.writeFile(f, "---\nlabel: human\ndescription: old\nlimit: 2000\nread_only: false\n---\n\nhello\n", "utf-8");
    const before = await fs.readFile(f, "utf-8");
    const report = await migrateMemoryStore({ globalDir, projectDir, dryRun: true, backupRoot: path.join(globalDir, ".bk") });
    const after = await fs.readFile(f, "utf-8");
    expect(after).toBe(before);
    expect(report.dryRun).toBe(true);
    expect(report.changed).toBeGreaterThan(0);
    expect(report.actions.find(a => a.label === "human")?.status).toBe("would-change");
  });

  test("apply writes backup + manifest and is idempotent", async () => {
    const { globalDir, projectDir } = await mk();
    const f = path.join(projectDir, ".opencode", "memory", "project.md");
    await fs.writeFile(f, "---\nlabel: project\ndescription: \"\"\nlimit: 2000\nread_only: false\ninject: false\n---\n\nold\n", "utf-8");
    const backupRoot = path.join(projectDir, ".bk");
    const r1 = await migrateMemoryStore({ globalDir, projectDir, dryRun: false, backupRoot });
    expect(r1.dryRun).toBe(false);
    expect(r1.changed).toBeGreaterThan(0);
    expect(r1.backupDir).toBeTruthy();
    const changed = await fs.readFile(f, "utf-8");
    expect(changed).toContain("schema_version:");
    expect(changed).toContain("type:");
    expect(changed).toContain("TODO: descreva este bloco"); // inject:false sem descrição

    const r2 = await migrateMemoryStore({ globalDir, projectDir, dryRun: false, backupRoot });
    expect(r2.changed).toBe(0); // idempotente
    const after2 = await fs.readFile(f, "utf-8");
    expect(after2).toBe(changed);
  });
});
