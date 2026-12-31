import * as fs from "node:fs/promises";
import * as path from "node:path";

import type { Info as ToolInfo } from "@opencode/plugin/promise/tool";

import type { JournalStore } from "./journal";
import { similarityScore } from "./memory";
import type {
  MemoryBlock,
  MemoryBlockState,
  MemoryEdit,
  MemoryScope,
  MemoryStore,
  MemoryWriteResult,
} from "./memory";
import { markMigrationReviewDone, readMigrationReviewState } from "./migrate";

export type MemoryPolicy = {
  mode: "off" | "warn" | "block";
  requireSource?: boolean;
  denyPatterns?: string[];
  consentGate?: boolean; // quando true, categorias sensíveis exigem consent explícito
};

export type MemoryToolOptions = {
  disableGlobal?: boolean;
  scanJournalIntegrity?: () => Promise<string[]>;
  journalCacheStats?: () => Promise<{ loaded: boolean; dirty: boolean; entries: number; cacheFile: string; cacheFileExists: boolean }>;
  journalStats?: () => Promise<{ entries: number; sidecars: number }>;
  policy?: MemoryPolicy;
};

const HARD_BLOCK_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "secret/token", re: /\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._\-]{20,})\b/ },
  { label: "private-key", re: /-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { label: "password/secret assignment", re: /\b(password|passwd|senha|secret|api[_-]?key|token)\s*[:=]\s*\S{4,}/i },
  { label: "credit-card-like", re: /\b(?:\d[ -]*?){13,19}\b/ },
  { label: "cpf", re: /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/ },
  { label: "rg/cnh/passport-generic", re: /\b(RG|CNH|passaporte|passport)\s*[:#]?\s*[A-Z0-9-]{4,}\b/i },
  { label: "bank-account", re: /\b(ag[eê]ncia|conta\s*(corrente|poupan[cç]a)?|iban)\s*[:#]?\s*[0-9\-\.]{4,}\b/i },
];

const SENSITIVE_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "saúde", re: /\b(diagn[oó]stico|transtorno|depress[aã]o|ansiedade|autismo|tdah|c[aâ]ncer|hiv|aids|diabete|rem[eé]dio controlado|laudo m[eé]dico|exame\s+m[eé]dico)\b/i },
  { label: "religião/etnia/orientação", re: /\b(religi[aã]o|mu[cç]ulmano|crist[aã]o|judeu|ateu|umbanda|candombl[eé]|etnia|ra[cç]a|orienta[cç][aã]o sexual|gay|l[eé]sbica|bissexual|transg[eê]nero|identidade de g[eê]nero|defici[eê]ncia)\b/i },
  { label: "política/filiação", re: /\b(filia[cç][aã]o sindical|sindicato|partido pol[ií]tico|voto em|militante)\b/i },
  { label: "financeiro pessoal", re: /\b(sal[aá]rio|renda mensal|d[ií]vida|saldo banc[aá]rio|fatura do cart[aã]o)\b/i },
];

export type PolicyCheck = { ok: boolean; warnings: string[]; blocked?: string; needsConsent?: string };

function checkSensitiveContent(value: string, consent?: string): PolicyCheck {
  const warnings: string[] = [];
  for (const p of HARD_BLOCK_PATTERNS) {
    if (p.re.test(value)) {
      return { ok: false, warnings, blocked: `policy: conteúdo bloqueado (${p.label}). Dado sensível/segredo não deve ser salvo em memória.` };
    }
  }
  for (const p of SENSITIVE_PATTERNS) {
    if (p.re.test(value)) {
      if (consent === "explicit") {
        warnings.push(`policy: conteúdo sensível (${p.label}) salvo com consent=explicit`);
      } else {
        return { ok: false, warnings, blocked: `policy: conteúdo sensível (${p.label}) exige declaração explícita do NZ + consent='explicit'.`, needsConsent: p.label };
      }
    }
  }
  return { ok: true, warnings };
}

function checkMemoryPolicy(policy: MemoryPolicy | undefined, value: string, source: string | undefined, consent?: string): PolicyCheck {
  if (!policy || policy.mode === "off") {
    // Mesmo com policy off, hard-block e consent gate continuam ativos (segurança).
    return checkSensitiveContent(value, consent);
  }
  const warnings: string[] = [];
  if (policy.requireSource && !(source ?? "").trim()) {
    const msg = "policy: source is required";
    if (policy.mode === "block") return { ok: false, warnings, blocked: msg };
    warnings.push(msg);
  }
  for (const pat of policy.denyPatterns ?? []) {
    let re: RegExp;
    try { re = new RegExp(pat, "i"); } catch { continue; }
    if (re.test(value)) {
      const msg = `policy: value matches denyPatterns (${pat})`;
      if (policy.mode === "block") return { ok: false, warnings, blocked: msg };
      warnings.push(msg);
    }
  }
  const sensitive = checkSensitiveContent(value, consent);
  warnings.push(...sensitive.warnings);
  if (!sensitive.ok) return { ...sensitive, warnings };
  return { ok: true, warnings };
}

const labelSchema = {
  type: "string",
  pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]{1,60}$",
  minLength: 2,
  maxLength: 61,
} as const;

// Search folding: strip accents and case so "memoria" finds "memória" and
// "decisao" finds "decisão" (PT-BR text is the common case here).
function foldText(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function formatWriteResult(verb: string, result: MemoryWriteResult): { content: string } {
  const base = `${verb} memory block ${result.scope}:${result.label} (chars=${result.chars}/${result.limit}).`;
  const warning = result.overage > 0
    ? ` OVER LIMIT by ${result.overage} chars — compact it or raise its limit before the next snapshot.`
    : "";
  const snapshotNote = " Injected blocks refresh on next session/compaction; memory_get reads the fresh value.";
  return { content: base + warning + snapshotNote };
}

export function MemoryList(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal
    ? (["all", "project"] as const)
    : (["all", "global", "project"] as const);

  return {
    name: "memory_list",
    description: "List available memory blocks (labels, descriptions, sizes).",
    input: {
      type: "object",
      properties: {
        scope: { type: "string", enum: [...scopeValues] },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { scope?: MemoryScope | "all" };
      // Default to "all" for list (show everything)
      const scope = (args.scope ?? "all") as MemoryScope | "all";
      const blocks = await store.listBlocks(scope);
      if (blocks.length === 0) {
        return { content: "No memory blocks found." };
      }

      const ageDays = (b: MemoryBlock) =>
        Math.max(0, Math.floor((Date.now() - b.lastModified.getTime()) / 86400000));
      const stalest = blocks.reduce((oldest, b) => (ageDays(b) > ageDays(oldest) ? b : oldest), blocks[0] as MemoryBlock);
      const listing = blocks
        .map((b) => {
          const state = b.state && b.state !== "active" ? ` state=${b.state}` : "";
          const src = b.source ? ` source=${b.source}` : "";
          const conf = typeof b.confidence === "number" ? ` confidence=${b.confidence}` : "";
          const used = b.useCount > 0 ? ` use_count=${b.useCount}` : "";
          return `${b.scope}:${b.label}\n  read_only=${b.readOnly} inject=${b.inject}${state} chars=${b.value.length}/${b.limit} updated=${b.lastModified.toISOString()} age=${ageDays(b)}d${src}${conf}${used}\n  ${b.description}`;
        })
        .join("\n\n");
      return {
        content: `${listing}\n\nStalest block: ${stalest.scope}:${stalest.label} (age=${ageDays(stalest)}d, updated=${stalest.lastModified.toISOString()}).`,
      };
    },
  };
}

export function MemorySet(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal
    ? (["project"] as const)
    : (["global", "project"] as const);

  return {
    name: "memory_set",
    description:
      "Create or update a memory block (full overwrite). The optional limit is a soft " +
      "in-context budget: exceeding it succeeds but marks the block over_limit. Prefer " +
      "memory_replace for small edits because rewriting a block costs more output tokens.",
    input: {
      type: "object",
      properties: {
        label: labelSchema,
        scope: { type: "string", enum: [...scopeValues] },
        value: { type: "string" },
        description: { type: "string" },
        limit: { type: "integer", minimum: 1 },
        inject: { type: "boolean" },
        ifMtime: {
          type: "integer",
          description:
            "Compare-and-swap guard: the block's modification time (epoch ms) from memory_get. " +
            "The write fails if the block changed since then, instead of silently overwriting another session's edit.",
        },
        source: { type: "string", description: "Provenance/source (e.g. user, agent, import, consolidation)." },
        confidence: { type: "number", minimum: 0, maximum: 1, description: "Confidence 0..1 (optional)." },
        dry_run: { type: "boolean", description: "Se true, nao grava; retorna o que mudaria." },
        type: { type: "string", enum: ["profile","preferences","project","area","topic","person","custom"], description: "Tipo de memória (schema v1)." },
        sensitivity: { type: "string", enum: ["normal","sensitive","restricted"], description: "Sensibilidade do conteúdo." },
        consent: { type: "string", enum: ["explicit","none"], description: "Consentimento explícito do NZ para conteúdo sensível." },
        statedOnly: { type: "boolean", description: "True quando o conteúdo foi declarado pelo NZ (não inferido)." },
        tags: { type: "array", items: { type: "string" }, description: "Tags livres." },
      },
      required: ["label", "value"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as {
        label: string;
        scope?: MemoryScope;
        value: string;
        description?: string;
        limit?: number;
        inject?: boolean;
        ifMtime?: number;
        source?: string;
        confidence?: number;
        dry_run?: boolean;
        type?: "profile" | "preferences" | "project" | "area" | "topic" | "person" | "custom";
        sensitivity?: "normal" | "sensitive" | "restricted";
        consent?: "explicit" | "none";
        statedOnly?: boolean;
        tags?: string[];
      };
      // Default to "project" for mutations (safer default)
      const scope = (args.scope ?? "project") as MemoryScope;
      const existing = await store.getBlock(scope, args.label).catch(() => null);
      const effectiveInject = args.inject ?? existing?.inject ?? true;
      const effectiveDescription = (args.description ?? existing?.description ?? "").trim();
      if (effectiveInject === false && !effectiveDescription) {
        return { content: "BLOCKED: bloco com inject:false precisa de description (1 frase) para servir de índice no catálogo." };
      }
      const policy = checkMemoryPolicy(opts?.policy, args.value, args.source, args.consent);
      if (!policy.ok) return { content: `BLOCKED: ${policy.blocked}` };
      const policyWarn = policy.warnings.length ? `\npolicy_warnings: ${policy.warnings.join("; ")}` : "";
      if (args.dry_run) {
        const limit = args.limit ?? existing?.limit ?? 2000;
        const over = args.value.length > limit;
        return {
          content: [
            `DRY-RUN (no write): ${existing ? "update" : "create"} ${scope}:${args.label}`,
            `chars=${args.value.length}/${limit} over_limit=${over}`,
            `inject=${effectiveInject} description=${effectiveDescription ? "ok" : "MISSING"}`,
            existing ? `previous_chars=${existing.value.length}` : "previous_chars=0 (new block)",
            args.ifMtime !== undefined ? `ifMtime=${args.ifMtime}` : "ifMtime=(none)",
            ...(policy.warnings.length ? [`policy_warnings: ${policy.warnings.join("; ")}`] : []),
          ].join("\n"),
        };
      }
      const result = await store.setBlock(scope, args.label, args.value, {
        description: args.description,
        limit: args.limit,
        inject: args.inject,
        ifMtime: args.ifMtime,
        source: args.source,
        confidence: args.confidence,
        type: args.type,
        sensitivity: args.sensitivity,
        consent: args.consent,
        statedOnly: args.statedOnly,
        tags: args.tags,
      } as any);
      const out = formatWriteResult("Updated", result);
      if (policyWarn) return { content: out.content + policyWarn };
      return out;
    },
  };
}

export function MemoryGet(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal
    ? (["project"] as const)
    : (["global", "project"] as const);

  return {
    name: "memory_get",
    description:
      "Read a memory block's current on-disk value and modification time. Unlike the " +
      "cache-stable session snapshot, this is always fresh. Use it before memory_replace " +
      "when exact oldText is uncertain. Without scope, project is tried before global.",
    input: {
      type: "object",
      properties: {
        label: labelSchema,
        scope: { type: "string", enum: [...scopeValues] },
      },
      required: ["label"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { label: string; scope?: MemoryScope };
      const scopes: MemoryScope[] = args.scope
        ? [args.scope]
        : disableGlobal
          ? ["project"]
          : ["project", "global"];

      let block: MemoryBlock | undefined;
      for (const scope of scopes) {
        try {
          block = await store.getBlock(scope, args.label);
          break;
        } catch (error) {
          if (args.scope) throw error;
        }
      }

      if (!block) {
        throw new Error(`Memory block not found: ${args.label} (scopes tried: ${scopes.join(", ")}).`);
      }
      // Record explicit read as usage (throttled inside store).
      try { block = await store.touchBlock(block.scope, block.label); } catch { /* best-effort */ }

      const meta = [
        `chars=${block.value.length}/${block.limit} read_only=${block.readOnly} state=${block.state}`,
        `last_modified=${block.lastModified.toISOString()}`,
        block.createdAt ? `created=${block.createdAt}` : null,
        block.updatedAt ? `updated_at=${block.updatedAt}` : null,
        block.source ? `source=${block.source}` : null,
        typeof block.confidence === "number" ? `confidence=${block.confidence}` : null,
        `use_count=${block.useCount}`,
        block.lastUsedAt ? `last_used=${block.lastUsedAt}` : null,
        block.supersededBy ? `superseded_by=${block.supersededBy}` : null,
        block.stateReason ? `state_reason=${block.stateReason}` : null,
      ].filter(Boolean).join(" ");

      return {
        content: [
          `${block.scope}:${block.label}`,
          meta,
          block.description,
          "",
          block.value,
        ].join("\n"),
      };
    },
  };
}

export function MemoryReplace(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal
    ? (["project"] as const)
    : (["global", "project"] as const);

  return {
    name: "memory_replace",
    description:
      "Replace text within a memory block. Pass oldText/newText for one edit or edits " +
      "for several replacements applied atomically in order. Use memory_get first when " +
      "exact text is uncertain. The optional limit updates the block's soft budget.",
    input: {
      type: "object",
      properties: {
        label: labelSchema,
        scope: { type: "string", enum: [...scopeValues] },
        oldText: { type: "string" },
        newText: { type: "string" },
        edits: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              oldText: { type: "string", minLength: 1 },
              newText: { type: "string" },
            },
            required: ["oldText", "newText"],
            additionalProperties: false,
          },
        },
        limit: { type: "integer", minimum: 1 },
        inject: { type: "boolean" },
        dry_run: { type: "boolean", description: "Se true, nao grava; valida/aplica as edicoes em memoria e mostra o resultado." },
      },
      required: ["label"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as {
        label: string;
        scope?: MemoryScope;
        oldText?: string;
        newText?: string;
        edits?: MemoryEdit[];
        limit?: number;
        inject?: boolean;
        dry_run?: boolean;
      };
      // Default to "project" for mutations (safer default)
      const scope = (args.scope ?? "project") as MemoryScope;
      const edits = args.edits?.length
        ? args.edits
        : args.oldText !== undefined && args.newText !== undefined
          ? [{ oldText: args.oldText, newText: args.newText }]
          : undefined;
      if (!edits) {
        throw new Error("memory_replace requires oldText/newText or a non-empty edits array.");
      }
      if (args.dry_run) {
        const block = await store.getBlock(scope, args.label);
        let next = block.value;
        for (let i = 0; i < edits.length; i++) {
          const e = edits[i]!;
          if (!e.oldText) throw new Error(`edits[${i}].oldText must not be empty.`);
          if (!next.includes(e.oldText)) throw new Error(`oldText not found in ${scope}:${args.label} (edit ${i}).`);
          next = next.replace(e.oldText, e.newText);
        }
        const limit = args.limit ?? block.limit;
        const policy = checkMemoryPolicy(opts?.policy ? { ...opts.policy, requireSource: false } : undefined, next, undefined);
        if (!policy.ok) return { content: `BLOCKED: ${policy.blocked}` };
        return {
          content: [
            `DRY-RUN (no write): would update ${scope}:${args.label}`,
            `edits=${edits.length} chars_before=${block.value.length} chars_after=${next.length}/${limit} over_limit=${next.length > limit}`,
            ...(policy.warnings.length ? [`policy_warnings: ${policy.warnings.join("; ")}`] : []),
          ].join("\n"),
        };
      }
      // denyPatterns check on newText payload (best-effort; full post-replace check happens in dry_run)
      for (const e of edits) {
        const p = checkMemoryPolicy(opts?.policy ? { ...opts.policy, requireSource: false } : undefined, e.newText, undefined);
        if (!p.ok) return { content: `BLOCKED: ${p.blocked}` };
      }
      const result = await store.replaceManyInBlock(scope, args.label, edits, {
        limit: args.limit,
        inject: args.inject,
      });
      return formatWriteResult("Updated", result);
    },
  };
}

export function MemoryOversized(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal
    ? (["all", "project"] as const)
    : (["all", "global", "project"] as const);

  return {
    name: "memory_oversized",
    description:
      "List memory blocks close to or over their soft character limit, worst first. " +
      "Returns metadata only, never block contents. Use memory_get and batch memory_replace " +
      "to compact matching blocks.",
    input: {
      type: "object",
      properties: {
        threshold: { type: "number", minimum: 0, maximum: 100 },
        scope: { type: "string", enum: [...scopeValues] },
        name: { type: "string" },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as {
        threshold?: number;
        scope?: MemoryScope | "all";
        name?: string;
      };
      const threshold = args.threshold ?? 90;
      const scope = args.scope ?? "all";
      const needle = args.name?.trim().toLowerCase();
      let blocks = await store.listBlocks(scope);
      if (needle) blocks = blocks.filter((block) => block.label.toLowerCase().includes(needle));

      const rows = blocks
        .map((block) => ({
          block,
          percent: block.limit > 0 ? (block.value.length / block.limit) * 100 : 0,
          free: Math.max(0, block.limit - block.value.length),
          over: Math.max(0, block.value.length - block.limit),
        }))
        .filter((row) => row.percent >= threshold)
        .sort((a, b) => b.percent - a.percent);

      if (rows.length === 0) {
        return {
          content: `No memory blocks at or above ${threshold}% of their limit (checked ${blocks.length}, scope=${scope}).`,
        };
      }

      const lines = rows.map((row, index) => {
        const block = row.block;
        return [
          `${index + 1}. ${block.scope}:${block.label} — ${row.percent.toFixed(1)}% ` +
            `(chars=${block.value.length}/${block.limit}, free=${row.free}, over=${row.over}) ` +
            `read_only=${block.readOnly}`,
          block.description ? `   ${block.description}` : "",
        ].filter(Boolean).join("\n");
      });
      const overCount = rows.filter((row) => row.over > 0).length;
      return {
        content: [
          `Oversized memory blocks (>= ${threshold}%): ${rows.length} of ${blocks.length}, worst first.`,
          "",
          lines.join("\n"),
          "",
          `Summary: ${overCount} over limit, ${rows.length} at/above threshold.`,
        ].join("\n"),
      };
    },
  };
}

export function MemorySearch(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal
    ? (["all", "project"] as const)
    : (["all", "global", "project"] as const);

  return {
    name: "memory_search",
    description:
      "Search memory blocks by keyword (case/accent-insensitive). " +
      "Ranks by token overlap + metadata (project/recency/confidence/state) and respects a char budget. " +
      "Returns scope:label:line so you can jump to memory_get.",
    input: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1 },
        scope: { type: "string", enum: [...scopeValues] },
        limit: { type: "integer", minimum: 1 },
        max_chars: { type: "integer", minimum: 200, maximum: 20000, description: "Context budget in chars (default 4000)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as {
        query: string;
        scope?: MemoryScope | "all";
        limit?: number;
        max_chars?: number;
      };
      const needle = foldText(args.query);
      const qTokens = needle.split(/\s+/).filter((t) => t.length >= 2);
      const limit = args.limit ?? 20;
      const maxChars = args.max_chars ?? 4000;
      const blocks = await store.listBlocks(args.scope ?? "all");
      const scored: Array<{ score: number; text: string }> = [];
      let total = 0;
      const now = Date.now();

      for (const block of blocks) {
        if (block.state === "archived") continue;
        const lines = block.value.split("\n");
        const ageDays = Math.max(0, (now - block.lastModified.getTime()) / 86400000);
        const recency = Math.max(0, 1 - ageDays / 180);
        const conf = typeof block.confidence === "number" ? block.confidence : 0.5;
        const scopeBoost = block.scope === "project" ? 0.15 : 0;
        const stateBoost = block.state === "active" ? 0.1 : 0;
        const metaBoost = scopeBoost + stateBoost + recency * 0.1 + conf * 0.05;
        for (const [index, line] of lines.entries()) {
          const hay = foldText(line);
          if (!hay.includes(needle) && !qTokens.some((t) => hay.includes(t))) continue;
          const hitCount = qTokens.length > 0 ? qTokens.filter((t) => hay.includes(t)).length : 1;
          const overlap = qTokens.length > 0 ? hitCount / qTokens.length : 1;
          const exact = hay.includes(needle) ? 0.5 : 0;
          const score = exact + overlap + metaBoost;
          total++;
          scored.push({ score, text: `${block.scope}:${block.label}:${index + 1}\n  ${line.trim()}` });
        }
      }

      if (total === 0) {
        return { content: `No matches for "${args.query}" (searched ${blocks.length} blocks).` };
      }

      scored.sort((a, b) => b.score - a.score);
      const picked: string[] = [];
      let used = 0;
      for (const m of scored) {
        if (picked.length >= limit) break;
        if (used + m.text.length > maxChars && picked.length > 0) break;
        picked.push(m.text);
        used += m.text.length;
      }
      const rest = total - picked.length;
      return {
        content: [
          `${total} match(es) for "${args.query}" (ranked, budget=${maxChars} chars):`,
          "",
          picked.join("\n"),
          ...(rest > 0 ? ["", `... ${rest} more match(es); raise limit/max_chars or narrow scope.`] : []),
        ].join("\n"),
      };
    },
  };
}

export function MemorySimulate(store: MemoryStore, journal: JournalStore | undefined | (() => JournalStore | undefined), opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal ? (["project"] as const) : (["global", "project"] as const);
  return {
    name: "memory_simulate",
    description:
      "Dry-run do recall: mostra quais blocos seriam injetados e quais hits memory/journal uma query traria " +
      "(com score/why/budget). Read-only; nao grava nada. Use para debugar por que uma memoria entrou/nao entrou.",
    input: {
      type: "object",
      properties: {
        query: { type: "string", description: "Texto da consulta a simular." },
        scope: { type: "string", enum: [...scopeValues, "all"], description: "Escopo (default: all)." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max hits por fonte (default 10)." },
        max_chars: { type: "integer", minimum: 100, maximum: 50000, description: "Budget de chars para memory_search (default 4000)." },
        journal_limit: { type: "integer", minimum: 1, maximum: 20, description: "Max hits do journal (default 5)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async execute(args) {
      const input = args as { query: string; scope?: MemoryScope | "all"; limit?: number; max_chars?: number; journal_limit?: number };
      const query = (input.query ?? "").trim();
      if (!query) throw new Error("query is required");
      const scope = input.scope ?? "all";
      const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);
      const maxChars = Math.min(Math.max(input.max_chars ?? 4000, 100), 50000);
      const journalLimit = Math.min(Math.max(input.journal_limit ?? 5, 1), 20);
      const scopes: MemoryScope[] = scope === "all" ? (disableGlobal ? ["project"] : ["project", "global"]) : [scope as MemoryScope];

      const injected: Array<Record<string, unknown>> = [];
      let injectedChars = 0;
      for (const s of scopes) {
        let blocks: MemoryBlock[] = [];
        try { blocks = await store.listBlocks(s); } catch { blocks = []; }
        for (const b of blocks) {
          if (b.inject === false) continue;
          injected.push({ scope: b.scope, label: b.label, chars: b.value.length, limit: b.limit, state: b.state ?? "active", over: b.value.length > b.limit });
          injectedChars += b.value.length;
        }
      }

      let memoryHits: Array<Record<string, unknown>> = [];
      try {
        const needle = foldText(query);
        const qTokens = needle.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
        const blocks = await store.listBlocks(scope === "all" ? "all" : (scope as MemoryScope));
        const scored: Array<{ score: number; scope: string; label: string; index: number; line: string; state: string; chars: number }> = [];
        const now = Date.now();
        for (const block of blocks) {
          if (block.state === "archived") continue;
          const lines = block.value.split("\n");
          const ageDays = Math.max(0, (now - block.lastModified.getTime()) / 86400000);
          const recency = Math.max(0, 1 - ageDays / 180);
          const conf = typeof block.confidence === "number" ? block.confidence : 0.5;
          const metaBoost = (block.scope === "project" ? 0.15 : 0) + (block.state === "active" ? 0.1 : 0) + recency * 0.1 + conf * 0.05;
          for (const [index, line] of lines.entries()) {
            const hay = foldText(line);
            if (!hay.includes(needle) && !qTokens.some((t) => hay.includes(t))) continue;
            const hitCount = qTokens.length > 0 ? qTokens.filter((t) => hay.includes(t)).length : 1;
            const overlap = qTokens.length > 0 ? hitCount / qTokens.length : 1;
            const exact = hay.includes(needle) ? 0.5 : 0;
            scored.push({ score: exact + overlap + metaBoost, scope: block.scope, label: block.label, index: index + 1, line: line.trim().slice(0, 200), state: block.state ?? "active", chars: line.length });
          }
        }
        scored.sort((a, b) => b.score - a.score);
        let used = 0;
        for (const m of scored) {
          if (memoryHits.length >= limit) break;
          const cost = m.line.length + 40;
          if (used + cost > maxChars && memoryHits.length > 0) { memoryHits.push({ budget_cut: true, remaining: scored.length - memoryHits.length }); break; }
          memoryHits.push({ score: Number(m.score.toFixed(3)), scope: m.scope, label: m.label, line: m.index, state: m.state, snippet: m.line });
          used += cost;
        }
        if (memoryHits.length === 0) memoryHits = [{ matches: 0 }];
      } catch (e: any) {
        memoryHits = [{ error: e?.message ?? String(e) }];
      }

      let journalHits: Array<Record<string, unknown>> = [];
      try {
        const j = typeof journal === "function" ? journal() : journal;
        if (!j) {
          journalHits = [{ disabled: true, note: "journal disabled (config journal.enabled=false)" }];
        } else {
        const jScope = scope === "all" ? undefined : (scope as "global" | "project");
        const res = await (j as any).search({ text: query, scope: jScope, limit: journalLimit, trace: true });
        const entries = (res.entries ?? []) as any[];
        const traces = (res.trace ?? []) as any[];
        const traceById = new Map(traces.map((t: any) => [t.id, t]));
        journalHits = entries.map((e: any) => {
          const t = traceById.get(e.id) ?? {};
          return { id: e.id, scope: e.scope, project: e.project, title: e.title, created: e.created, why: t.reason ?? null, score: t.score ?? null, origin: t.origin ?? null, bm25: t.bm25 ?? null, cosine: t.cosine ?? null };
        });
        }
      } catch (e: any) {
        journalHits = [{ error: e?.message ?? String(e) }];
      }

      const out = {
        query,
        scope,
        injected: { count: injected.length, chars: injectedChars, blocks: injected },
        memory_search: { count: memoryHits.filter((h) => !h.budget_cut && !h.error && h.matches !== 0).length, budget_chars: maxChars, hits: memoryHits },
        journal_search: { count: journalHits.filter((h) => !h.error).length, trace: true, hits: journalHits },
        note: "Read-only. 'injected' = blocos inject:true carregados no prompt. 'memory_search/journal_search' = hits que a query traria agora.",
      };
      return { content: JSON.stringify(out, null, 2) };
    },
  };
}

export function MemoryArchive(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal
    ? (["project"] as const)
    : (["global", "project"] as const);

  return {
    name: "memory_archive",
    description:
      "Archive a memory block: it leaves the active set (no longer listed or injected) " +
      "but its file is kept under .archive/ for recovery. Without scope, project is " +
      "tried before global.",
    input: {
      type: "object",
      properties: {
        label: labelSchema,
        scope: { type: "string", enum: [...scopeValues] },
      },
      required: ["label"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { label: string; scope?: MemoryScope };
      const scopes: MemoryScope[] = args.scope
        ? [args.scope]
        : disableGlobal
          ? ["project"]
          : ["project", "global"];

      let lastError: unknown;
      for (const scope of scopes) {
        try {
          const result = await store.archiveBlock(scope, args.label);
          return {
            content: `Archived memory block ${result.scope}:${result.label} -> ${result.archivedPath}`,
          };
        } catch (error) {
          lastError = error;
          if (args.scope) throw error;
        }
      }
      throw lastError;
    },
  };
}

export function MemoryPromote(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal ? (["project"] as const) : (["global", "project"] as const);
  return {
    name: "memory_promote",
    description:
      "Promote a proven lesson into a memory block (explicit, evidence-backed). " +
      "Writes/updates a block with source/confidence provenance. No automatic promotion.",
    input: {
      type: "object",
      properties: {
        label: labelSchema,
        scope: { type: "string", enum: [...scopeValues] },
        value: { type: "string" },
        source: { type: "string", description: "Provenance (e.g. journal:..., user, agent)." },
        confidence: { type: "number", minimum: 0, maximum: 1 },
        reason: { type: "string", description: "Why this lesson is durable." },
        dry_run: { type: "boolean", description: "Se true, nao grava; mostra o destino e o tamanho final." },
      },
      required: ["label", "value", "source"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { label: string; scope?: MemoryScope; value: string; source: string; confidence?: number; reason?: string; dry_run?: boolean };
      const scope = (args.scope ?? "project") as MemoryScope;
      const existing = await store.getBlock(scope, args.label).catch(() => null);
      const next = existing ? (existing.value + "\n\n- " + args.value) : ("- " + args.value);
      const policy = checkMemoryPolicy(opts?.policy, next, args.source);
      if (!policy.ok) return { content: `BLOCKED: ${policy.blocked}` };
      const policyWarn = policy.warnings.length ? ` policy_warnings=${policy.warnings.join("; ")}` : "";
      if (args.dry_run) {
        const limit = existing?.limit ?? 2000;
        return { content: `DRY-RUN (no write): would promote into ${scope}:${args.label} action=${existing ? "append" : "create"} chars=${next.length}/${limit} source=${args.source}${args.reason ? ` reason=${args.reason}` : ""}${policyWarn}` };
      }
      const res = await store.setBlock(scope, args.label, next, { source: args.source, confidence: args.confidence, state: "active" });
      const msg = args.reason ? ` reason=${args.reason}` : "";
      return { content: `Promoted lesson into ${res.scope}:${res.label} (chars=${res.chars}/${res.limit}, source=${args.source}${msg}).${policyWarn}` };
    },
  };
}

export function MemoryRelated(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal ? (["all", "project"] as const) : (["all", "global", "project"] as const);
  return {
    name: "memory_related",
    description: "Find blocks related to a label (rebuildable lookup). Uses content overlap; report-only.",
    input: {
      type: "object",
      properties: {
        label: labelSchema,
        scope: { type: "string", enum: [...scopeValues] },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["label"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { label: string; scope?: MemoryScope | "all"; limit?: number };
      const scope = args.scope ?? "all";
      const blocks = await store.listBlocks(scope);
      const target = blocks.find((b) => b.label === args.label);
      if (!target) return { content: `Block not found: ${args.label}` };
      const scored = blocks
        .filter((b) => !(b.scope === target.scope && b.label === target.label))
        .map((b) => ({ b, score: similarityScore(target.value, b.value) }))
        .filter((x) => x.score >= 0.2)
        .sort((a,b)=>b.score-a.score)
        .slice(0, args.limit ?? 10);
      if (scored.length === 0) return { content: `No related blocks for ${target.scope}:${target.label}` };
      return { content: scored.map((x)=>`${x.b.scope}:${x.b.label} score=${x.score.toFixed(3)}`).join("\n") };
    },
  };
}

export function MemoryHistory(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal ? (["project"] as const) : (["global", "project"] as const);
  return {
    name: "memory_history",
    description: "Show append-only change history for a memory block (who/when/why/op). Report-only.",
    input: {
      type: "object",
      properties: {
        label: labelSchema,
        scope: { type: "string", enum: [...scopeValues] },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      required: ["label"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { label: string; scope?: MemoryScope; limit?: number };
      const scope = (args.scope ?? "project") as MemoryScope;
      const events = await store.getHistory(scope, args.label, args.limit ?? 20);
      if (events.length === 0) return { content: `No history for ${scope}:${args.label}` };
      return { content: events.map((e) => JSON.stringify(e)).join("\n") };
    },
  };
}

export function MemoryRollback(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal ? (["project"] as const) : (["global", "project"] as const);
  return {
    name: "memory_rollback",
    description:
      "Rollback a memory block to a previous snapshot from .history (safe editing). " +
      "Uses the most recent history event that contains a beforeValue snapshot. " +
      "steps=1 rolls back the last change; steps=2 the one before, etc.",
    input: {
      type: "object",
      properties: {
        label: labelSchema,
        scope: { type: "string", enum: [...scopeValues] },
        steps: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["label"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { label: string; scope?: MemoryScope; steps?: number };
      const scope = (args.scope ?? "project") as MemoryScope;
      const block = await store.rollbackBlock(scope, args.label, args.steps ?? 1);
      return {
        content: [
          `Rolled back ${block.scope}:${block.label}`,
          `state=${block.state} chars=${block.value.length}/${block.limit}`,
          block.stateReason ? `reason=${block.stateReason}` : null,
        ].filter(Boolean).join("\n"),
      };
    },
  };
}

export function MemoryTransition(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal
    ? (["project"] as const)
    : (["global", "project"] as const);

  return {
    name: "memory_transition",
    description:
      "Explicit memory lifecycle transition (0.6.0). States: active, archived, superseded. " +
      "Never destructive by default: archived moves the file to .archive/ (recoverable); " +
      "active restores an archived block back to the live dir. " +
      "superseded stays in place but is marked non-injected. Use superseded_by/reason to " +
      "record provenance of the transition. Without scope, project is tried before global.",
    input: {
      type: "object",
      properties: {
        label: labelSchema,
        scope: { type: "string", enum: [...scopeValues] },
        state: { type: "string", enum: ["active", "archived", "superseded"] },
        superseded_by: { type: "string", description: "Label/ref that replaces this block (for superseded)." },
        reason: { type: "string", description: "Short reason for the transition." },
        source: { type: "string", description: "Provenance/source of this transition." },
      },
      required: ["label", "state"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as {
        label: string;
        scope?: MemoryScope;
        state: MemoryBlockState;
        superseded_by?: string;
        reason?: string;
        source?: string;
      };
      const scopes: MemoryScope[] = args.scope
        ? [args.scope]
        : disableGlobal
          ? ["project"]
          : ["project", "global"];

      let lastError: unknown;
      for (const scope of scopes) {
        try {
          const result = await store.transitionBlock(scope, args.label, args.state, {
            supersededBy: args.superseded_by,
            reason: args.reason,
            source: args.source,
          });
          const extra = result.archivedPath ? ` -> ${result.archivedPath}` : "";
          return { content: `Transitioned memory block ${result.scope}:${result.label} -> ${result.state}${extra}` };
        } catch (error) {
          lastError = error;
          if (args.scope) throw error;
        }
      }
      throw lastError;
    },
  };
}

export type JournalContext = {
  directory: string;
  getModel(sessionID: string): { model: string; provider: string } | undefined;
};

export function MemoryExport(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal ? (["project"] as const) : (["global", "project"] as const);
  return {
    name: "memory_export",
    description:
      "Exporta blocos de memoria para JSON versionado (backup/migracao). Read-only. " +
      "Formato estavel (v1) com metadados; use memory_import para restaurar.",
    input: {
      type: "object",
      properties: {
        scope: { type: "string", enum: [...scopeValues, "all"], description: "Escopo (default: all)." },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { scope?: MemoryScope | "all" };
      const scope = args.scope ?? "all";
      const scopes: MemoryScope[] = scope === "all" ? (disableGlobal ? ["project"] : ["project", "global"]) : [scope as MemoryScope];
      const blocks: Array<Record<string, unknown>> = [];
      for (const s of scopes) {
        let list: MemoryBlock[] = [];
        try { list = await store.listBlocks(s); } catch { list = []; }
        for (const b of list) {
          blocks.push({
            scope: b.scope, label: b.label, value: b.value,
            description: b.description, limit: b.limit, inject: b.inject,
            state: b.state ?? "active", source: b.source ?? null,
            confidence: typeof b.confidence === "number" ? b.confidence : null,
            created_at: b.createdAt ?? null,
            updated_at: b.updatedAt ?? null,
            last_modified: b.lastModified?.toISOString?.() ?? null,
            use_count: b.useCount ?? 0,
            last_used_at: b.lastUsedAt ?? null,
            superseded_by: b.supersededBy ?? null,
            state_reason: b.stateReason ?? null,
          });
        }
      }
      const payload = {
        format: "opencode-agent-memory-export",
        version: 1,
        exported_at: new Date().toISOString(),
        scope,
        count: blocks.length,
        blocks,
      };
      return { content: JSON.stringify(payload, null, 2) };
    },
  };
}

export function MemoryImport(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  const scopeValues = disableGlobal ? (["project"] as const) : (["global", "project"] as const);
  return {
    name: "memory_import",
    description:
      "Importa blocos de memoria de um export JSON (v1). Seguro por padrao: dry_run=true (nao grava). " +
      "Conflitos nao sobrescrevem sem on_conflict='overwrite'.",
    input: {
      type: "object",
      properties: {
        data: { type: "string", description: "JSON do export (conteudo)." },
        path: { type: "string", description: "Caminho para arquivo JSON de export (alternativa a data)." },
        dry_run: { type: "boolean", description: "Default true. Se true, nao grava; so reporta." },
        on_conflict: { type: "string", enum: ["skip", "overwrite"], description: "O que fazer se bloco ja existe (default: skip)." },
        scope: { type: "string", enum: [...scopeValues, "all"], description: "Filtra escopo importado (default: all)." },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { data?: string; path?: string; dry_run?: boolean; on_conflict?: "skip" | "overwrite"; scope?: MemoryScope | "all" };
      const dryRun = args.dry_run !== false; // default true
      const onConflict = args.on_conflict ?? "skip";
      const scopeFilter = args.scope ?? "all";
      let raw = args.data;
      if (!raw && args.path) {
        raw = await fs.readFile(args.path, "utf8");
      }
      if (!raw || !raw.trim()) throw new Error("memory_import requires data or path");
      let payload: any;
      try { payload = JSON.parse(raw); } catch (e: any) { throw new Error(`invalid JSON: ${e?.message ?? e}`); }
      if (payload?.format !== "opencode-agent-memory-export" || !Array.isArray(payload?.blocks)) {
        throw new Error("invalid export format (expected opencode-agent-memory-export v1 with blocks[])");
      }
      const report: Array<Record<string, unknown>> = [];
      let created = 0, updated = 0, skipped = 0, errors = 0;
      for (const b of payload.blocks) {
        const scope = b?.scope as MemoryScope;
        const label = String(b?.label ?? "").trim();
        if ((scope !== "global" && scope !== "project") || !label) { report.push({ action: "error", reason: "invalid scope/label", item: b }); errors++; continue; }
        if (disableGlobal && scope === "global") { report.push({ action: "skip", scope, label, reason: "global disabled" }); skipped++; continue; }
        if (scopeFilter !== "all" && scope !== scopeFilter) { report.push({ action: "skip", scope, label, reason: "scope filtered" }); skipped++; continue; }
        const exists = await store.getBlock(scope, label).then(() => true).catch(() => false);
        if (exists && onConflict === "skip") { report.push({ action: "skip", scope, label, reason: "exists" }); skipped++; continue; }
        const action = exists ? "overwrite" : "create";
        if (dryRun) {
          report.push({ action: `dry_run:${action}`, scope, label, chars: String(b?.value ?? "").length });
          if (exists) updated++; else created++;
          continue;
        }
        try {
          await store.setBlock(scope, label, String(b?.value ?? ""), {
            description: typeof b?.description === "string" ? b.description : undefined,
            limit: typeof b?.limit === "number" ? b.limit : undefined,
            inject: typeof b?.inject === "boolean" ? b.inject : undefined,
            source: typeof b?.source === "string" ? b.source : "import",
            confidence: typeof b?.confidence === "number" ? b.confidence : undefined,
          });
          report.push({ action, scope, label });
          if (exists) updated++; else created++;
        } catch (e: any) {
          report.push({ action: "error", scope, label, reason: e?.message ?? String(e) });
          errors++;
        }
      }
      return {
        content: JSON.stringify({
          dry_run: dryRun,
          on_conflict: onConflict,
          total: payload.blocks.length,
          created, updated, skipped, errors,
          note: dryRun ? "No write performed. Re-run with dry_run:false to apply." : "Import applied.",
          items: report.slice(0, 200),
          truncated: report.length > 200 ? report.length - 200 : 0,
        }, null, 2),
      };
    },
  };
}

export function MemoryDoctor(store: MemoryStore, opts?: MemoryToolOptions): ToolInfo {
  const disableGlobal = opts?.disableGlobal === true;
  return {
    name: "memory_doctor",
    description:
      "Report-only health check of memory blocks: stale (untouched >30d), over-limit, " +
      "empty injected blocks, duplicated lines, integrity issues (including orphan sidecars), " +
      "and journal cache state. Never writes anything.",
    input: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: disableGlobal ? ["all", "project"] : ["all", "global", "project"],
        },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { scope?: MemoryScope | "all" };
      const scope = (args.scope ?? "all") as MemoryScope | "all";
      const blocks = await store.listBlocks(scope);
      const findings: string[] = [];
      const now = Date.now();
      const lineOwners = new Map<string, Set<string>>();
      let stale = 0;
      let overLimit = 0;
      let emptyInjected = 0;
      let archivedState = 0;
      let supersededState = 0;
      let activeState = 0;

      for (const block of blocks) {
        const id = `${block.scope}:${block.label}`;
        const ageDays = Math.max(0, Math.floor((now - block.lastModified.getTime()) / 86400000));
        if (block.state === "archived") archivedState++;
        else if (block.state === "superseded") supersededState++;
        else activeState++;
        if (block.state === "superseded" && block.inject) {
          findings.push(`LIFECYCLE ${id} is superseded but inject=true (should be false)`);
        }
        // 0.7.1 decay suggestion (report-only, never auto-archive)
        if (block.state === "active" && !block.readOnly) {
          const use = block.useCount ?? 0;
          const conf = typeof block.confidence === "number" ? block.confidence : 0.5;
          const decay = Math.min(1, (ageDays / 90) * 0.6 + (use === 0 ? 0.25 : 0) + ((1 - conf) * 0.15));
          if (ageDays >= 30 && decay >= 0.45 && use === 0) {
            findings.push(`DECAY_CANDIDATE ${id} age=${ageDays}d use=${use} confidence=${conf} decay=${decay.toFixed(2)} (suggest review/archive; no auto action)`);
          }
        }
        if (block.value.length > block.limit) {
          overLimit++;
          findings.push(
            `OVER-LIMIT ${id} chars=${block.value.length}/${block.limit} (over by ${block.value.length - block.limit})`,
          );
        }
        if (ageDays > 30) {
          stale++;
          findings.push(`STALE ${id} age=${ageDays}d updated=${block.lastModified.toISOString().slice(0, 10)}`);
        }
        if (block.inject && block.value.trim().length === 0) {
          emptyInjected++;
          findings.push(`EMPTY ${id} is injected but has no content`);
        }
        for (const rawLine of block.value.split("\n")) {
          const normalized = foldText(rawLine).trim().replace(/\s+/g, " ");
          if (normalized.length < 40 || normalized.startsWith("#")) continue;
          const owners = lineOwners.get(normalized) ?? new Set<string>();
          owners.add(id);
          lineOwners.set(normalized, owners);
        }
      }

      const duplicates = [...lineOwners.entries()].filter(([, owners]) => owners.size > 1);
      for (const [line, owners] of duplicates.slice(0, 10)) {
        findings.push(`DUPLICATE in ${[...owners].join(", ")}: "${line.slice(0, 80)}..."`);
      }
      if (duplicates.length > 10) {
        findings.push(`... and ${duplicates.length - 10} more duplicated lines`);
      }

      const onDemand = blocks.filter((block) => !block.inject).length;
      // --- integrity: broken/unreadable block files and orphan temp files ---
      let integrityIssues: string[] = [];
      try {
        integrityIssues = await store.scanIntegrity(scope);
      } catch (err) {
        integrityIssues = [`integrity scan failed: ${(err as Error).message}`];
      }
      if (opts?.scanJournalIntegrity) {
        try {
          const journalIssues = await opts.scanJournalIntegrity();
          integrityIssues.push(...journalIssues);
        } catch (err) {
          integrityIssues.push(`journal integrity scan failed: ${(err as Error).message}`);
        }
      }
      for (const issue of integrityIssues) {
        findings.push(`[integrity] ${issue}`);
      }

      let journalCacheLine = "journal cache: unavailable";
      if (opts?.journalCacheStats) {
        try {
          const c = await opts.journalCacheStats();
          journalCacheLine = `journal cache: loaded=${c.loaded} dirty=${c.dirty} entries=${c.entries} file=${c.cacheFileExists ? "present" : "missing"} (${c.cacheFile})`;
        } catch (err) {
          journalCacheLine = `journal cache: error (${(err as Error).message})`;
        }
      }

      let journalStatsLine = "journal stats: unavailable";
      if (opts?.journalStats) {
        try {
          const s = await opts.journalStats();
          journalStatsLine = `journal stats: entries=${s.entries} sidecars=${s.sidecars}`;
        } catch (err) {
          journalStatsLine = `journal stats: error (${(err as Error).message})`;
        }
      }

      let dupCandidates: Array<{a:any,b:any,score:number,reason:string}> = [];
      let conflictCandidates: Array<{a:any,b:any,score:number,reason:string}> = [];
      try {
        dupCandidates = await store.findDuplicateBlocks(scope, { threshold: 0.82 });
        for (const c of dupCandidates.slice(0, 10)) {
          findings.push(`DUP_CANDIDATE ${c.a.scope}:${c.a.label} <-> ${c.b.scope}:${c.b.label} score=${c.score} (${c.reason})`);
        }
        if (dupCandidates.length > 10) findings.push(`... and ${dupCandidates.length - 10} more duplicate candidates`);
        // 0.7.0: conflict/stale candidates (heuristic, report-only)
        const mid = await store.findDuplicateBlocks(scope, { threshold: 0.55 });
        conflictCandidates = mid.filter((c) => c.score < 0.82 && c.a.scope === c.b.scope);
        for (const c of conflictCandidates.slice(0, 10)) {
          findings.push(`CONFLICT_CANDIDATE ${c.a.scope}:${c.a.label} <-> ${c.b.scope}:${c.b.label} score=${c.score} (similar topic, different content; resolve with memory_transition superseded + reason/superseded_by)`);
        }
      } catch (err) {
        findings.push(`DUP_SCAN error (${(err as Error).message})`);
      }

      const header =
        `memory_doctor: ${blocks.length} blocks checked ` +
        `(active=${activeState}, archived=${archivedState}, superseded=${supersededState}, stale=${stale}, over_limit=${overLimit}, empty_injected=${emptyInjected}, duplicates=${duplicates.length}, dup_candidates=${dupCandidates.length}, conflict_candidates=${conflictCandidates.length}, ` +
        `on_demand=${onDemand}, integrity_issues=${integrityIssues.length}). Report-only, nothing written.`;
      const details = [journalStatsLine, journalCacheLine];
      return {
        content: findings.length > 0
          ? `${header}\n${details.join("\n")}\n\n${findings.join("\n")}`
          : `${header}\n${details.join("\n")}\n\nNo findings: nothing stale, over-limit, empty, duplicated, or corrupt.`,
      };
    },
  };
}

export function JournalMarkConsolidated(store: JournalStore, ctx?: JournalContext): ToolInfo {
  return {
    name: "journal_mark_consolidated",
    description:
      "Mark all journal entries up to now as consolidated into memory blocks. Call only after " +
      "folding pending entries (or deciding nothing durable needs folding) when a " +
      "<consolidation_due> marker asked for it.",
    input: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      // Per-project marker: consolidating in project A must not hide
      // project B's pending entries.
      const project = ctx?.directory;
      await store.markConsolidated(project);
      const status = await store.consolidationStatus(project);
      return { content: `Journal consolidation marked (pending=${status.pending}).` };
    },
  };
}

export function JournalWrite(
  store: JournalStore,
  ctx: JournalContext,
): ToolInfo {
  return {
    name: "journal_write",
    description:
      "Write a new journal entry. Use this to capture insights, technical discoveries, " +
      "design decisions, observations, or reflections. Entries are append-only and cannot be edited. " +
      "Tags are optional comma-separated names, e.g. \"perf, debugging\". " +
      "Optional importance 1-5 (default 3) weights search ranking: reserve 5 for decisions/facts future sessions must not miss.",
    input: {
      type: "object",
      properties: {
        title: { type: "string" },
        body: { type: "string" },
        tags: { type: "string" },
        importance: { type: "integer", minimum: 1, maximum: 5 },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
    async execute(input, toolCtx) {
      const args = input as { title: string; body: string; tags?: string; importance?: number };
      const model = ctx.getModel(String(toolCtx.sessionID));
      const tags = args.tags
        ? args.tags
            .split(",")
            .map((t: string) => t.trim())
            .filter(Boolean)
        : undefined;

      const entry = await store.write({
        title: args.title,
        body: args.body,
        project: ctx.directory,
        model: model?.model ?? "",
        provider: model?.provider ?? "",
        agent: toolCtx.agent,
        sessionId: toolCtx.sessionID,
        importance: args.importance,
        tags,
      });

      return {
        content: `Journal entry created: ${entry.id}\n  title: ${entry.title}\n  created: ${entry.created.toISOString()}`,
      };
    },
  };
}

export function JournalRead(store: JournalStore): ToolInfo {
  return {
    name: "journal_read",
    description:
      "Read a specific journal entry by its ID. Returns the full entry " +
      "including metadata and body.",
    input: {
      type: "object",
      properties: {
        id: { type: "string" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { id: string };
      const entry = await store.read(args.id);

      const meta = [
        `title: ${entry.title}`,
        `created: ${entry.created.toISOString()}`,
        `importance: ${entry.importance}`,
        entry.project ? `project: ${entry.project}` : null,
        entry.model ? `model: ${entry.model}` : null,
        entry.provider ? `provider: ${entry.provider}` : null,
        entry.agent ? `agent: ${entry.agent}` : null,
        entry.sessionId ? `session: ${entry.sessionId}` : null,
        entry.tags.length > 0
          ? `tags: ${entry.tags.join(", ")}`
          : null,
      ]
        .filter(Boolean)
        .join("\n");

      return { content: `${meta}\n\n${entry.body}` };
    },
  };
}

export function JournalSearch(store: JournalStore): ToolInfo {
  return {
    name: "journal_search",
    description:
      "Search journal entries using semantic similarity. Returns matching entries " +
      "sorted by relevance. All filters are optional and combined with AND logic. " +
      "Use with no arguments to list recent entries. Use offset to paginate. " +
      "since/until take ISO dates (YYYY-MM-DD = local calendar day, or full ISO) and filter by entry date. " +
      "Set trace=true to include per-hit recall reasons and retrieval metrics.",
    input: {
      type: "object",
      properties: {
        text: { type: "string" },
        project: { type: "string" },
        session: { type: "string", description: "Only entries captured by this session id." },
        tags: { type: "string" },
        since: { type: "string" },
        until: { type: "string" },
        limit: { type: "integer", minimum: 1 },
        offset: { type: "integer", minimum: 0 },
        includeAutoCapture: {
          type: "boolean",
          description:
            "Include auto-captured turns (raw transcript written automatically). Hidden by default to keep results readable.",
        },
        trace: {
          type: "boolean",
          description:
            "Include retrieval diagnostics (hit source/origin, scores, timing) and why each entry was recalled.",
        },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as {
        text?: string;
        project?: string;
        session?: string;
        tags?: string;
        since?: string;
        until?: string;
        limit?: number;
        offset?: number;
        includeAutoCapture?: boolean;
        trace?: boolean;
      };
      const tags = args.tags
        ? args.tags
            .split(",")
            .map((t: string) => t.trim())
            .filter(Boolean)
        : undefined;

      const result = await store.search({
        text: args.text,
        project: args.project,
        session: args.session,
        tags,
        excludeTags: args.includeAutoCapture ? undefined : ["auto-capture"],
        since: args.since,
        until: args.until,
        limit: args.limit,
        offset: args.offset,
        trace: args.trace === true,
      });

      const metricsLine = result.metrics
        ? `\nRetrieval: ${result.metrics.durationMs}ms path=${result.metrics.path} candidates=${result.metrics.candidates} matched=${result.metrics.matched} embedding=${result.metrics.embeddingUsed ? "on" : "off"} origins=${Object.entries(result.metrics.origins).filter(([, v]) => v > 0).map(([k, v]) => `${k}:${v}`).join(",") || "none"}`
        : "";

      if (result.entries.length === 0) {
        const tagsLine =
          result.allTags.length > 0
            ? `\nTags in use: ${result.allTags.join(", ")}`
            : "";
        return { content: `No journal entries found.${metricsLine}${tagsLine}` };
      }

      const offset = args.offset ?? 0;
      const header = `Found ${result.total} entries (showing ${offset + 1}–${offset + result.entries.length}):`;
      const tagsLine =
        result.allTags.length > 0
          ? `\nTags in use: ${result.allTags.join(", ")}`
          : "";

      const traceById = new Map((result.metrics?.traces ?? []).map((t) => [t.id, t]));
      const lines = result.entries.map((e) => {
        const tagStr =
          e.tags.length > 0
            ? ` [${e.tags.join(", ")}]`
            : "";
        const project = e.project ? path.basename(e.project) : "?";
        const session = e.sessionId ? e.sessionId.slice(0, 8) : "?";
        const trace = traceById.get(e.id);
        const traceLine = trace
          ? `\n  recall=${trace.origin} score=${trace.score}${trace.bm25 !== undefined ? ` bm25=${trace.bm25}` : ""}${trace.cosine !== undefined ? ` cosine=${trace.cosine}` : ""}${trace.embeddingBackfilled ? " backfilled=1" : ""}\n  why=${trace.reason}`
          : "";
        return `${e.id}\n  ${e.title}${tagStr}\n  ${e.created.toISOString()}\n  from=${project} session=${session}${traceLine}`;
      });

      return { content: `${header}${metricsLine}${tagsLine}\n\n${lines.join("\n\n")}` };
    },
  };
}

// AUTO-MIGRATE v1 / Protocolo Ascedente (one-shot). Remover após adoção da 1.x.
export function MemoryMigrationReview(getStateDir: () => string | null): ToolInfo {
  return {
    name: "memory_migration_review",
    description:
      "Protocolo Ascedente: one-shot post-migration memory review. " +
      "Use action='status' to see pending review state, or action='complete' after the user has confirmed/corrected/deleted the migrated memories.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "complete"] },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(input) {
      const args = input as { action: "status" | "complete" };
      const stateDir = getStateDir();
      if (!stateDir) return { content: "Migration review unavailable (no state dir)." };
      if (args.action === "complete") {
        const next = await markMigrationReviewDone(stateDir);
        return { content: `Protocolo Ascedente concluído. Review marcado como done (${next.completedAt ?? "now"}). Não repetir este review.` };
      }
      const state = await readMigrationReviewState(stateDir);
      if (!state) return { content: "No migration review state found." };
      if (state.status === "done") return { content: `Protocolo Ascedente já concluído em ${state.completedAt ?? "unknown"}.` };
      const lines = state.blocks.map((b, i) => `${i + 1}. [${b.scope}/${b.type}] ${b.label} — ${b.description || "(no description)"} | preview: ${b.preview}`);
      return { content: `Protocolo Ascedente pending (${state.blocks.length} block(s), created ${state.createdAt}):\n${lines.join("\n")}` };
    },
  };
}

