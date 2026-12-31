import * as fs from "node:fs/promises";
import * as path from "node:path";
import os from "node:os";
import { atomicWriteFile, buildFrontmatterDocument, splitFrontmatter } from "./frontmatter";
import { createHash } from "node:crypto";
import * as yaml from "js-yaml";

export type MigrateAction = {
  file: string;
  scope: "global" | "project" | "unknown";
  label: string;
  status: "ok" | "would-change" | "changed" | "skipped" | "error";
  reasons: string[];
  beforeHash?: string;
  afterHash?: string;
};

export type MigrateReport = {
  version: 1;
  dryRun: boolean;
  scanned: number;
  changed: number;
  errors: number;
  actions: MigrateAction[];
  backupDir?: string;
  manifestPath?: string;
};

function sha(s: string): string { return createHash("sha256").update(s).digest("hex"); }

function inferType(label: string): string {
  const l = label.toLowerCase();
  if (l === "persona" || l === "profile" || l === "human") return "profile";
  if (l === "preferences" || l === "preference") return "preferences";
  if (l === "project") return "project";
  if (l.startsWith("area.") || l.startsWith("area-") || l.startsWith("proj-")) return "area";
  if (l.startsWith("topic.") || l.startsWith("topic-")) return "topic";
  if (l.startsWith("person.") || l.startsWith("person-") || l.startsWith("people.")) return "person";
  return "custom";
}

function normalizeFrontmatter(fm: Record<string, unknown>, label: string): { next: Record<string, unknown>; reasons: string[] } {
  const next = { ...fm };
  const reasons: string[] = [];
  if (next.schema_version == null) { next.schema_version = 1; reasons.push("add schema_version"); }
  if (!next.type) { next.type = inferType(String(next.label ?? label)); reasons.push("add type"); }
  if (next.sensitivity == null) { next.sensitivity = "normal"; reasons.push("add sensitivity"); }
  if (next.consent == null) { next.consent = "none"; reasons.push("add consent"); }
  if (next.stated_only == null) { next.stated_only = false; reasons.push("add stated_only"); }
  if (next.tags == null) { next.tags = []; reasons.push("add tags"); }
  const inject = next.inject !== false;
  const desc = typeof next.description === "string" ? next.description.trim() : "";
  if (!inject && !desc) {
    next.description = `TODO: descreva este bloco para o catálogo (tipo=${String(next.type)}).`;
    reasons.push("add missing description for inject:false");
  }
  const t = String(next.type);
  if ((t === "profile" || t === "preferences") && next.inject === undefined) { next.inject = true; reasons.push("default inject:true for profile/preferences"); }
  if (!next.label) { next.label = label; reasons.push("add label"); }
  return { next, reasons };
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    let entries: any[] = [];
    try { entries = await fs.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if ([".history", ".archive", "node_modules", ".git"].includes(e.name)) continue;
        await walk(p);
      } else if (e.isFile() && p.endsWith(".md")) out.push(p);
    }
  };
  await walk(dir);
  return out.sort();
}

export async function migrateMemoryStore(opts: {
  globalDir?: string | null;
  projectDir?: string;
  dryRun?: boolean;
  backupRoot?: string;
}): Promise<MigrateReport> {
  const dryRun = opts.dryRun !== false;
  const resolvedGlobalDir = opts.globalDir === null
    ? null
    : (opts.globalDir ?? path.join(os.homedir(), ".config", "opencode", "memory"));
  const projectDir = opts.projectDir;
  const targets: Array<{ scope: "global" | "project"; dir: string }> = [];
  if (resolvedGlobalDir) targets.push({ scope: "global", dir: resolvedGlobalDir });
  if (projectDir) targets.push({ scope: "project", dir: path.join(projectDir, ".opencode", "memory") });

  const actions: MigrateAction[] = [];
  const backupBase = opts.backupRoot ?? path.join(os.homedir(), ".local", "share", "opencode", "agent-memory", "migration-backups");
  let backupDir: string | undefined;
  const ensureBackupDir = async () => {
    if (dryRun || backupDir) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backupDir = path.join(backupBase, stamp);
    await fs.mkdir(backupDir, { recursive: true });
  };

  for (const t of targets) {
    const files = await listMarkdownFiles(t.dir);
    for (const file of files) {
      try {
        const raw = await fs.readFile(file, "utf-8");
        const label = path.basename(file, ".md");
        const { frontmatterText, body } = splitFrontmatter(raw);
        const fm = (frontmatterText ? (yaml.load(frontmatterText) as Record<string, unknown>) : {}) ?? {};
        const { next, reasons } = normalizeFrontmatter(fm, label);
        const nextRaw = buildFrontmatterDocument(next, (body ?? "").trim());
        const beforeHash = sha(raw);
        const afterHash = sha(nextRaw);
        if (raw === nextRaw || reasons.length === 0) {
          actions.push({ file, scope: t.scope, label, status: "ok", reasons: [], beforeHash, afterHash });
          continue;
        }
        if (dryRun) {
          actions.push({ file, scope: t.scope, label, status: "would-change", reasons, beforeHash, afterHash });
        } else {
          await ensureBackupDir();
          const bpath = path.join(backupDir!, `${t.scope}__${path.basename(file)}.bak`);
          await fs.copyFile(file, bpath);
          await atomicWriteFile(file, nextRaw);
          actions.push({ file, scope: t.scope, label, status: "changed", reasons, beforeHash, afterHash });
        }
      } catch (e: any) {
        actions.push({ file, scope: t.scope, label: path.basename(file, ".md"), status: "error", reasons: [String(e?.message ?? e)] });
      }
    }
  }

  const report: MigrateReport = {
    version: 1,
    dryRun,
    scanned: actions.length,
    changed: actions.filter((a) => a.status === "changed" || a.status === "would-change").length,
    errors: actions.filter((a) => a.status === "error").length,
    actions,
    backupDir,
  };
  const shouldWriteManifest = dryRun || report.changed > 0 || report.errors > 0;
  if (shouldWriteManifest) {
    const manifestPath = path.join(backupBase, `manifest-${Date.now()}-${dryRun ? "dryrun" : "apply"}.json`);
    await fs.mkdir(path.dirname(manifestPath), { recursive: true });
    await atomicWriteFile(manifestPath, JSON.stringify(report, null, 2));
    report.manifestPath = manifestPath;
  }
  return report;
}

// ---------------------------------------------------------------------------
// AUTO-MIGRATE v1 review (one-shot). Remover após adoção da 1.x.
// ---------------------------------------------------------------------------

export type MigrationReviewItem = {
  scope: "global" | "project" | "unknown";
  label: string;
  type: string;
  description: string;
  inject: boolean;
  sensitive: boolean;
  preview: string;
};

export type MigrationReviewState = {
  version: 1;
  status: "pending" | "done";
  createdAt: string;
  completedAt?: string;
  blocks: MigrationReviewItem[];
};

const SENSITIVE_RE = /\b(diagn[oó]stico|transtorno|depress[aã]o|ansiedade|autismo|tdah|c[aâ]ncer|hiv|aids|diabete|rem[eé]dio controlado|laudo m[eé]dico|exame\s+m[eé]dico|religi[aã]o|mu[cç]ulmano|crist[aã]o|judeu|ateu|umbanda|candombl[eé]|etnia|ra[cç]a|orienta[cç][aã]o sexual|gay|l[eé]sbica|bissexual|transg[eê]nero|identidade de g[eê]nero|defici[eê]ncia|filia[cç][aã]o sindical|sindicato|partido pol[ií]tico|voto em|militante|sal[aá]rio|renda mensal|d[ií]vida|saldo banc[aá]rio|fatura do cart[aã]o|password|passwd|senha|secret|api[_-]?key|token)\b/i;

function firstLinePreview(value: string, sensitive: boolean): string {
  if (sensitive) return "(hidden: sensitive content — confirm keep/delete without exposing it)";
  const line = (value ?? "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? "";
  return line.length > 120 ? line.slice(0, 117) + "..." : line;
}

export function migrationReviewPath(stateDir: string): string {
  return path.join(stateDir, "migration-review-v1.json");
}

export async function readMigrationReviewState(stateDir: string): Promise<MigrationReviewState | null> {
  try {
    const raw = await fs.readFile(migrationReviewPath(stateDir), "utf-8");
    const data = JSON.parse(raw) as MigrationReviewState;
    if (data && data.version === 1 && (data.status === "pending" || data.status === "done")) return data;
    return null;
  } catch {
    return null;
  }
}

export async function writeMigrationReviewState(stateDir: string, state: MigrationReviewState): Promise<void> {
  await fs.mkdir(stateDir, { recursive: true });
  await atomicWriteFile(migrationReviewPath(stateDir), JSON.stringify(state, null, 2));
}

export async function markMigrationReviewDone(stateDir: string): Promise<MigrationReviewState> {
  const prev = await readMigrationReviewState(stateDir);
  const next: MigrationReviewState = prev
    ? { ...prev, status: "done", completedAt: new Date().toISOString() }
    : { version: 1, status: "done", createdAt: new Date().toISOString(), completedAt: new Date().toISOString(), blocks: [] };
  await writeMigrationReviewState(stateDir, next);
  return next;
}

export async function buildMigrationReviewState(report: MigrateReport): Promise<MigrationReviewState> {
  const changed = report.actions.filter((a) => a.status === "changed" || a.status === "would-change");
  const blocks: MigrationReviewItem[] = [];
  for (const a of changed) {
    try {
      const raw = await fs.readFile(a.file, "utf-8");
      const { frontmatterText, body } = splitFrontmatter(raw);
      const fm = (frontmatterText ? (yaml.load(frontmatterText) as Record<string, unknown>) : {}) ?? {};
      const value = (body ?? "").trim();
      const sensitive = a.label === "human" ? false : SENSITIVE_RE.test(value);
      blocks.push({
        scope: a.scope,
        label: a.label,
        type: String(fm.type ?? inferType(a.label)),
        description: typeof fm.description === "string" ? fm.description : "",
        inject: fm.inject !== false,
        sensitive,
        preview: firstLinePreview(value, sensitive),
      });
    } catch {
      blocks.push({ scope: a.scope, label: a.label, type: inferType(a.label), description: "", inject: true, sensitive: false, preview: "(could not read)" });
    }
  }
  return { version: 1, status: "pending", createdAt: new Date().toISOString(), blocks };
}
