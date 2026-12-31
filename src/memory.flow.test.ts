import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createMemoryStore } from "./memory";

async function mk() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mem-flow-"));
  const projectDirectory = path.join(root, "project");
  await fs.mkdir(projectDirectory, { recursive: true });
  return createMemoryStore(projectDirectory);
}

describe("memory flow (ida de dados)", () => {
  test("set -> get -> replace -> list preserva dados e metadados", async () => {
    const store = await mk();
    await store.setBlock("project", "area.motion-studio", "[stated 2026-12-29] usa Three.js", {
      description: "Estado do projeto motion-studio",
      inject: false,
      type: "area",
      tags: ["motion", "threejs"],
      statedOnly: true,
    });

    const got = await store.getBlock("project", "area.motion-studio");
    expect(got?.value).toContain("Three.js");
    expect(got?.type).toBe("area");
    expect(got?.inject).toBe(false);
    expect(got?.tags).toEqual(["motion", "threejs"]);

    await store.replaceInBlock("project", "area.motion-studio", "Three.js", "Three.js + GSAP");
    const got2 = await store.getBlock("project", "area.motion-studio");
    expect(got2?.value).toContain("Three.js + GSAP");
    expect(got2?.type).toBe("area");
    expect(got2?.tags).toEqual(["motion", "threejs"]);

    const list = await store.listBlocks("project");
    const item = list.find(b => b.label === "area.motion-studio");
    expect(item?.description).toContain("motion-studio");
    expect(item?.inject).toBe(false);
  });
});
