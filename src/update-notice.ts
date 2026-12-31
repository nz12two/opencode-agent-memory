import fs from "node:fs/promises";
import path from "node:path";

export type UpdateNoticeState = {
  lastSeenVersion: string;
  notifiedAt: string;
  lastUpdateCheckAt?: string;
  lastNotifiedAvailableVersion?: string;
};

export type UpdateNoticeResult = {
  fromVersion: string;
  toVersion: string;
  changelog: string;
  message: string;
};

export type AvailableUpdateResult = {
  currentVersion: string;
  latestVersion: string;
  message: string;
};

function normalizeVersion(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function parseSemver(v: string): [number, number, number] | null {
  const m = normalizeVersion(v).match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!m || m[1] === undefined || m[2] === undefined || m[3] === undefined) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function isNewerVersion(latest: string, current: string): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    const av = a[i]!;
    const bv = b[i]!;
    if (av > bv) return true;
    if (av < bv) return false;
  }
  return false;
}

export function extractChangelogForVersion(markdown: string, version: string): string {
  const ver = normalizeVersion(version);
  if (!ver) return "";
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const heading = `## ${ver}`;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === heading) {
      start = i + 1;
      break;
    }
  }
  if (start === -1) return "";
  const out: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^##\s+/.test(line)) break;
    out.push(line);
  }
  return out.join("\n").trim();
}

export function buildUpdateNoticeMessage(args: {
  fromVersion: string;
  toVersion: string;
  changelog: string;
}): string {
  const from = args.fromVersion || "desconhecida";
  const to = args.toVersion || "desconhecida";
  const body = args.changelog ? args.changelog : "- (sem entrada de changelog para esta versão)";
  return [
    "<plugin_update_notice>",
    `O plugin de memória (@nz12two/opencode-agent-memory) foi atualizado: ${from} → ${to}.`,
    "Avise o usuário UMA VEZ, de forma curta e natural, nesta primeira resposta. Não repita esse aviso depois.",
    "Resuma o que mudou com base no changelog abaixo (fiel, sem inventar):",
    body,
    "Segurança dos dados: esta atualização só substitui o código do plugin; memórias, journal e config do usuário ficam fora do pacote e são preservados. Se o changelog mencionar migração/remoção, leia o trecho antes de resumir e não afirme perda de dados sem base explícita no texto.",
    "</plugin_update_notice>",
  ].join("\n");
}

/**
 * Fatos de segurança de dados injetados no aviso de update.
 * Caminhos conferidos no código: memory.ts (~/.config/opencode/memory,
 * .opencode/memory), journal.ts (~/.config/opencode/journal),
 * plugin.ts (~/.config/opencode/agent-memory/update-notice.json).
 * O pacote npm publica só o código (files: dist + CHANGELOG); os dados
 * do usuário nunca vivem dentro do pacote.
 */
export const UPDATE_DATA_SAFETY_LINES = [
  "SEGURANÇA DOS DADOS — FATO OBRIGATÓRIO (transmita quando o usuário perguntar se vai perder algo):",
  "- Atualizar o plugin NÃO apaga memórias, journal, blocos, configuração nem qualquer dado do usuário. A atualização substitui apenas o código do plugin (a pasta dist do pacote npm, ou o clone/vendor do repositório).",
  "- Os dados do usuário ficam FORA do código do plugin: memória global em ~/.config/opencode/memory/, memória do projeto em .opencode/memory/, journal em ~/.config/opencode/journal/ e configuração em ~/.config/opencode/agent-memory.json. Atualizar o pacote não toca nesses caminhos.",
  "- O plugin não deleta memória automaticamente: archive e transição de estado são reversíveis; a migração de schema que roda no startup é idempotente e copia cada bloco para um diretório de backup antes de reescrevê-lo (dá para restaurar).",
  "- Se o usuário perguntar se vai \"perder tudo\" ao atualizar: responda com clareza que NÃO perde, que só o código do plugin é substituído e que os dados ficam nos caminhos acima. É PROIBIDO afirmar que a atualização apaga/perde dados sem que o CHANGELOG da versão de destino diga isso explicitamente; se o CHANGELOG mencionar migração ou remoção, leia o trecho e explique o backup/procedimento — nunca generalize.",
];

export function buildAvailableUpdateMessage(args: {
  currentVersion: string;
  latestVersion: string;
  packageName: string;
}): string {
  return [
    "<plugin_update_available>",
    `AÇÃO OBRIGATÓRIA (não ignore): há nova versão do plugin de memória no npm: ${args.currentVersion} → ${args.latestVersion} (${args.packageName}).`,
    "Na SUA PRÓXIMA RESPOSTA ao usuário, comece avisando isso em 1 linha curta e natural (ex.: \"ei, saiu atualização do plugin de memória: 0.6.0 → 0.7.1\").",
    "Se a mensagem do usuário for uma pergunta sobre a versão instalada, responda a versão atual e a mais nova na mesma resposta, junto do aviso.",
    "Depois pergunte se ele quer atualizar agora. Não atualize sozinho.",
    "Se ele pedir para atualizar: explique o comando adequado ao setup dele (npm/bun install do pacote, ou atualizar o vendor local) e só execute com confirmação.",
    ...UPDATE_DATA_SAFETY_LINES,
    "Não repita o aviso nas respostas seguintes.",
    "</plugin_update_available>",
  ].join("\n");
}

export async function readUpdateNoticeState(statePath: string): Promise<UpdateNoticeState | null> {
  try {
    const raw = await fs.readFile(statePath, "utf8");
    const data = JSON.parse(raw) as Partial<UpdateNoticeState>;
    const lastSeenVersion = normalizeVersion(data.lastSeenVersion);
    if (!lastSeenVersion) return null;
    return {
      lastSeenVersion,
      notifiedAt: typeof data.notifiedAt === "string" ? data.notifiedAt : "",
      lastUpdateCheckAt: typeof data.lastUpdateCheckAt === "string" ? data.lastUpdateCheckAt : undefined,
      lastNotifiedAvailableVersion: typeof data.lastNotifiedAvailableVersion === "string" ? data.lastNotifiedAvailableVersion : undefined,
    };
  } catch {
    return null;
  }
}

export async function writeUpdateNoticeState(statePath: string, state: UpdateNoticeState): Promise<void> {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  await fs.rename(tmp, statePath);
}

export async function resolveUpdateNotice(args: {
  statePath: string;
  currentVersion: string;
  changelogMarkdown: string;
  now?: () => string;
}): Promise<UpdateNoticeResult | null> {
  const currentVersion = normalizeVersion(args.currentVersion);
  if (!currentVersion) return null;
  const now = args.now ?? (() => new Date().toISOString());
  const prev = await readUpdateNoticeState(args.statePath);

  if (!prev) {
    // Baseline silencioso: primeira vez que o recurso roda.
    await writeUpdateNoticeState(args.statePath, {
      lastSeenVersion: currentVersion,
      notifiedAt: now(),
    });
    return null;
  }

  if (prev.lastSeenVersion === currentVersion) return null;
  const comparable = Boolean(parseSemver(currentVersion) && parseSemver(prev.lastSeenVersion));
  const isUpgrade = comparable
    ? isNewerVersion(currentVersion, prev.lastSeenVersion)
    : prev.lastSeenVersion !== currentVersion; // fallback sem semver: mantém comportamento antigo
  if (!isUpgrade) {
    // downgrade (ou igual não-semver): silencioso, sem regredir baseline
    return null;
  }

  const changelog = extractChangelogForVersion(args.changelogMarkdown, currentVersion);
  const message = buildUpdateNoticeMessage({
    fromVersion: prev.lastSeenVersion,
    toVersion: currentVersion,
    changelog,
  });

  // Marca como visto (commit do aviso). Anti-spam: não repetir mesmo se o caller falhar depois.
  await writeUpdateNoticeState(args.statePath, {
    ...prev,
    lastSeenVersion: currentVersion,
    notifiedAt: now(),
  });

  return {
    fromVersion: prev.lastSeenVersion,
    toVersion: currentVersion,
    changelog,
    message,
  };
}

export function shouldCheckForUpdate(lastCheckAt: string | undefined, nowMs: number, intervalMs: number): boolean {
  if (!lastCheckAt) return true;
  const t = Date.parse(lastCheckAt);
  if (!Number.isFinite(t)) return true;
  return nowMs - t >= intervalMs;
}

export async function fetchLatestNpmVersion(packageName: string, timeoutMs = 2500): Promise<string | null> {
  // Scoped package: @scope/name -> @scope%2Fname
  const encoded = packageName.startsWith("@")
    ? `@${packageName.slice(1).replace("/", "%2F")}`
    : encodeURIComponent(packageName);
  const url = `https://registry.npmjs.org/${encoded}/latest`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { "accept": "application/json" } });
    if (!res.ok) return null;
    const data = (await res.json()) as { version?: unknown };
    const v = normalizeVersion(data.version);
    return v || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check npm registry for a newer version. Anti-spam:
 * - only checks once per interval (default 24h)
 * - only notifies once per latest version
 * - never throws (network failure => silent)
 * - does NOT auto-update
 */
export async function resolveAvailableUpdateNotice(args: {
  statePath: string;
  currentVersion: string;
  packageName: string;
  now?: () => string;
  intervalMs?: number;
  fetchLatest?: (packageName: string) => Promise<string | null>;
}): Promise<AvailableUpdateResult | null> {
  const currentVersion = normalizeVersion(args.currentVersion);
  if (!currentVersion) return null;
  const now = args.now ?? (() => new Date().toISOString());
  const nowMs = Date.parse(now());
  const intervalMs = args.intervalMs ?? 24 * 60 * 60 * 1000;
  const prev = await readUpdateNoticeState(args.statePath);
  if (!prev) return null; // no baseline yet; let resolveUpdateNotice establish it first

  if (!shouldCheckForUpdate(prev.lastUpdateCheckAt, nowMs, intervalMs)) return null;

  const fetchLatest = args.fetchLatest ?? ((name: string) => fetchLatestNpmVersion(name));
  const latestVersion = normalizeVersion(await fetchLatest(args.packageName));

  // Always record check time to avoid hammering registry on every boot when offline.
  const baseState: UpdateNoticeState = { ...prev, lastUpdateCheckAt: now() };

  if (!latestVersion) {
    await writeUpdateNoticeState(args.statePath, baseState);
    return null;
  }

  if (!isNewerVersion(latestVersion, currentVersion)) {
    await writeUpdateNoticeState(args.statePath, baseState);
    return null;
  }

  if (prev.lastNotifiedAvailableVersion === latestVersion) {
    await writeUpdateNoticeState(args.statePath, baseState);
    return null;
  }

  const message = buildAvailableUpdateMessage({
    currentVersion,
    latestVersion,
    packageName: args.packageName,
  });

  await writeUpdateNoticeState(args.statePath, {
    ...baseState,
    lastNotifiedAvailableVersion: latestVersion,
  });

  return { currentVersion, latestVersion, message };
}
