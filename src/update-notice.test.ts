import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildAvailableUpdateMessage,
  buildUpdateNoticeMessage,
  extractChangelogForVersion,
  isNewerVersion,
  readUpdateNoticeState,
  resolveAvailableUpdateNotice,
  resolveUpdateNotice,
  shouldCheckForUpdate,
  writeUpdateNoticeState,
} from "./update-notice";

async function mkTmp() {
  return fs.mkdtemp(path.join(os.tmpdir(), "mem-update-notice-"));
}

const CHANGELOG = `# Changelog

## 1.0.1

### Fixed

- Bug A

## 0.5.3

### Added

- Journal history/rollback

### Changed

- Better ranking
`;

describe("extractChangelogForVersion", () => {
  test("extracts section for version", () => {
    const out = extractChangelogForVersion(CHANGELOG, "0.5.3");
    expect(out).toContain("Journal history/rollback");
    expect(out).toContain("Better ranking");
    expect(out).not.toContain("Bug A");
  });

  test("returns empty for unknown version", () => {
    expect(extractChangelogForVersion(CHANGELOG, "9.9.9")).toBe("");
  });
});

describe("buildUpdateNoticeMessage", () => {
  test("includes versions and changelog", () => {
    const msg = buildUpdateNoticeMessage({
      fromVersion: "0.5.2",
      toVersion: "0.5.3",
      changelog: "- coisa",
    });
    expect(msg).toContain("0.5.2 → 0.5.3");
    expect(msg).toContain("- coisa");
    expect(msg).toContain("Avise o usuário UMA VEZ");
  });
});

describe("resolveUpdateNotice anti-spam", () => {
  test("no state => baseline silently (no spam on fresh install)", async () => {
    const dir = await mkTmp();
    const statePath = path.join(dir, "update-notice.json");
    const res = await resolveUpdateNotice({
      statePath,
      currentVersion: "1.0.1",
      changelogMarkdown: CHANGELOG,
      now: () => "2026-12-27T00:00:00Z",
    });
    expect(res).toBeNull();
    const state = await readUpdateNoticeState(statePath);
    expect(state?.lastSeenVersion).toBe("1.0.1");
  });

  test("same version => no notice", async () => {
    const dir = await mkTmp();
    const statePath = path.join(dir, "update-notice.json");
    await writeUpdateNoticeState(statePath, { lastSeenVersion: "1.0.1", notifiedAt: "x" });
    const res = await resolveUpdateNotice({
      statePath,
      currentVersion: "1.0.1",
      changelogMarkdown: CHANGELOG,
    });
    expect(res).toBeNull();
  });

  test("version changed => notice once and persists new version", async () => {
    const dir = await mkTmp();
    const statePath = path.join(dir, "update-notice.json");
    await writeUpdateNoticeState(statePath, { lastSeenVersion: "0.5.2", notifiedAt: "old" });

    const res = await resolveUpdateNotice({
      statePath,
      currentVersion: "0.5.3",
      changelogMarkdown: CHANGELOG,
      now: () => "2026-12-27T12:00:00Z",
    });
    expect(res).not.toBeNull();
    expect(res?.fromVersion).toBe("0.5.2");
    expect(res?.toVersion).toBe("0.5.3");
    expect(res?.changelog).toContain("Journal history/rollback");
    expect(res?.message).toContain("0.5.2 → 0.5.3");

    // second call: no spam
    const res2 = await resolveUpdateNotice({
      statePath,
      currentVersion: "0.5.3",
      changelogMarkdown: CHANGELOG,
      now: () => "2026-12-27T12:05:00Z",
    });
    expect(res2).toBeNull();

    const state = await readUpdateNoticeState(statePath);
    expect(state?.lastSeenVersion).toBe("0.5.3");
    expect(state?.notifiedAt).toBe("2026-12-27T12:00:00Z");
  });

  test("missing changelog entry => notice still returned (no spam loop), body says missing", async () => {
    const dir = await mkTmp();
    const statePath = path.join(dir, "update-notice.json");
    await writeUpdateNoticeState(statePath, { lastSeenVersion: "1.0.0", notifiedAt: "old" });
    const res = await resolveUpdateNotice({
      statePath,
      currentVersion: "2.0.0",
      changelogMarkdown: CHANGELOG,
      now: () => "2026-12-27T12:00:00Z",
    });
    expect(res).not.toBeNull();
    expect(res?.message).toContain("sem entrada de changelog");
    // persisted, so no repeat
    const res2 = await resolveUpdateNotice({
      statePath,
      currentVersion: "2.0.0",
      changelogMarkdown: CHANGELOG,
    });
    expect(res2).toBeNull();
  });

  test("invalid current version => no notice, no state write", async () => {
    const dir = await mkTmp();
    const statePath = path.join(dir, "update-notice.json");
    const res = await resolveUpdateNotice({
      statePath,
      currentVersion: "  ",
      changelogMarkdown: CHANGELOG,
    });
    expect(res).toBeNull();
    await expect(fs.stat(statePath)).rejects.toBeTruthy();
  });

  test("downgrade => no notice, no regress", async () => {
    const dir = await mkTmp();
    const statePath = path.join(dir, "update-notice.json");
    await fs.writeFile(statePath, JSON.stringify({ lastSeenVersion: "1.0.1", notifiedAt: "2026-12-27T00:00:00Z" }) + "\n", "utf8");
    const res = await resolveUpdateNotice({
      statePath,
      currentVersion: "1.0.0",
      changelogMarkdown: CHANGELOG,
      now: () => "2026-12-28T00:00:00Z",
    });
    expect(res).toBeNull();
    const state = JSON.parse(await fs.readFile(statePath, "utf8"));
    expect(state.lastSeenVersion).toBe("1.0.1"); // no regress
  });
});


describe("isNewerVersion", () => {
  test("detects newer semver", () => {
    expect(isNewerVersion("1.0.2", "1.0.1")).toBe(true);
    expect(isNewerVersion("1.1.0", "1.0.9")).toBe(true);
    expect(isNewerVersion("2.0.0", "1.9.9")).toBe(true);
  });
  test("rejects same or older", () => {
    expect(isNewerVersion("1.0.1", "1.0.1")).toBe(false);
    expect(isNewerVersion("1.0.0", "1.0.1")).toBe(false);
  });
  test("rejects invalid versions", () => {
    expect(isNewerVersion("latest", "1.0.1")).toBe(false);
    expect(isNewerVersion("1.0.1", "dev")).toBe(false);
  });
});

describe("shouldCheckForUpdate", () => {
  test("true when never checked", () => {
    expect(shouldCheckForUpdate(undefined, Date.parse("2026-12-27T00:00:00Z"), 86400000)).toBe(true);
  });
  test("false when checked recently", () => {
    expect(shouldCheckForUpdate("2026-12-27T00:00:00Z", Date.parse("2026-12-27T12:00:00Z"), 86400000)).toBe(false);
  });
  test("true when interval passed", () => {
    expect(shouldCheckForUpdate("2026-12-26T00:00:00Z", Date.parse("2026-12-27T00:00:01Z"), 86400000)).toBe(true);
  });
});

describe("buildAvailableUpdateMessage", () => {
  test("is clear and asks user before updating", () => {
    const msg = buildAvailableUpdateMessage({ currentVersion: "1.0.1", latestVersion: "1.0.2", packageName: "@nz12two/opencode-agent-memory" });
    expect(msg).toContain("1.0.1 → 1.0.2");
    expect(msg).toContain("AÇÃO OBRIGATÓRIA");
    expect(msg).toContain("pergunte se ele quer atualizar agora");
    expect(msg).toContain("Não atualize sozinho");
    expect(msg).not.toContain("NZ");
  });

  test("carrega garantia de dados e proíbe inventar perda ao atualizar", () => {
    const msg = buildAvailableUpdateMessage({ currentVersion: "0.7.5", latestVersion: "0.9.0", packageName: "@nz12two/opencode-agent-memory" });
    // Fatos de segurança: dados ficam fora do pacote.
    expect(msg).toContain("NÃO apaga");
    expect(msg).toContain("~/.config/opencode/memory/");
    expect(msg).toContain("~/.config/opencode/journal/");
    expect(msg).toContain("agent-memory.json");
    // Trava contra o relato real: agente disse que atualizar "perde tudo".
    expect(msg).toContain("perder tudo");
    expect(msg).toMatch(/PROIBIDO afirmar que a atualiza[cç][aã]o apaga\/perde dados/);
    // Caminho de saída honesta: changelog de destino manda.
    expect(msg).toContain("CHANGELOG da versão de destino");
  });

  test("mensagem pós-update também não deixa afirmar perda sem base", () => {
    const msg = buildUpdateNoticeMessage({ fromVersion: "0.9.0", toVersion: "1.0.0", changelog: "## 1.0.0\n- Migração de schema com backup." });
    expect(msg).toContain("são preservados");
    expect(msg).toMatch(/n[aã]o afirme perda de dados sem base/);
  });
});

describe("resolveAvailableUpdateNotice anti-spam", () => {
  test("no state => no notice (baseline belongs to resolveUpdateNotice)", async () => {
    const dir = await mkTmp();
    const statePath = path.join(dir, "update-notice.json");
    const res = await resolveAvailableUpdateNotice({
      statePath,
      currentVersion: "1.0.1",
      packageName: "@nz12two/opencode-agent-memory",
      fetchLatest: async () => "1.0.2",
      now: () => "2026-12-27T00:00:00Z",
    });
    expect(res).toBeNull();
  });

  test("newer version available => notify once, then no spam", async () => {
    const dir = await mkTmp();
    const statePath = path.join(dir, "update-notice.json");
    await writeUpdateNoticeState(statePath, { lastSeenVersion: "1.0.1", notifiedAt: "x" });

    const res = await resolveAvailableUpdateNotice({
      statePath,
      currentVersion: "1.0.1",
      packageName: "@nz12two/opencode-agent-memory",
      fetchLatest: async () => "1.0.2",
      now: () => "2026-12-27T00:00:00Z",
    });
    expect(res?.latestVersion).toBe("1.0.2");
    expect(res?.message).toContain("1.0.1 → 1.0.2");

    // same version notified again later => no spam
    const res2 = await resolveAvailableUpdateNotice({
      statePath,
      currentVersion: "1.0.1",
      packageName: "@nz12two/opencode-agent-memory",
      fetchLatest: async () => "1.0.2",
      now: () => "2026-12-28T01:00:00Z", // >24h, but same latest already notified
    });
    expect(res2).toBeNull();
  });

  test("checked recently => does not fetch", async () => {
    const dir = await mkTmp();
    const statePath = path.join(dir, "update-notice.json");
    await writeUpdateNoticeState(statePath, { lastSeenVersion: "1.0.1", notifiedAt: "x", lastUpdateCheckAt: "2026-12-27T00:00:00Z" });
    let calls = 0;
    const res = await resolveAvailableUpdateNotice({
      statePath,
      currentVersion: "1.0.1",
      packageName: "@nz12two/opencode-agent-memory",
      fetchLatest: async () => { calls++; return "9.9.9"; },
      now: () => "2026-12-27T10:00:00Z",
    });
    expect(res).toBeNull();
    expect(calls).toBe(0);
  });

  test("fetch failure => records check time (no hammer), no notice", async () => {
    const dir = await mkTmp();
    const statePath = path.join(dir, "update-notice.json");
    await writeUpdateNoticeState(statePath, { lastSeenVersion: "1.0.1", notifiedAt: "x" });
    const res = await resolveAvailableUpdateNotice({
      statePath,
      currentVersion: "1.0.1",
      packageName: "@nz12two/opencode-agent-memory",
      fetchLatest: async () => null,
      now: () => "2026-12-27T00:00:00Z",
    });
    expect(res).toBeNull();
    const state = await readUpdateNoticeState(statePath);
    expect(state?.lastUpdateCheckAt).toBe("2026-12-27T00:00:00Z");
    // next call within 24h should not fetch
    let calls = 0;
    await resolveAvailableUpdateNotice({
      statePath,
      currentVersion: "1.0.1",
      packageName: "@nz12two/opencode-agent-memory",
      fetchLatest: async () => { calls++; return "9.9.9"; },
      now: () => "2026-12-27T01:00:00Z",
    });
    expect(calls).toBe(0);
  });

  test("no newer version => no notice", async () => {
    const dir = await mkTmp();
    const statePath = path.join(dir, "update-notice.json");
    await writeUpdateNoticeState(statePath, { lastSeenVersion: "1.0.1", notifiedAt: "x" });
    const res = await resolveAvailableUpdateNotice({
      statePath,
      currentVersion: "1.0.1",
      packageName: "@nz12two/opencode-agent-memory",
      fetchLatest: async () => "1.0.1",
      now: () => "2026-12-27T00:00:00Z",
    });
    expect(res).toBeNull();
  });
});


