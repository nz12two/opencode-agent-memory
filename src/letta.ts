/**
 * Vendored content from Letta.
 *
 * This module contains the philosophical framing and defaults from Letta
 * that guide LLM behavior around memory management.
 *
 * @see https://github.com/letta-ai/letta
 */

export function getMemoryInstructions(disableGlobal = false): string {
  return `<memory_instructions>
<memory_tools>
Edit your memory blocks with memory_set (full overwrite), memory_replace (surgical edits, several in one call), memory_get (fresh on-disk value), memory_search (find text across blocks) and memory_archive (retire a block; the file is kept on disk).
Prefer memory_replace for small changes. chars_limit is a soft budget: writes over it succeed but the block is marked over_limit until compacted.
</memory_tools>

<core_memory>
Your memory blocks are in the system prompt: label, description, value and soft limit. Keep them concise and high-signal; compact an over_limit block or raise its limit intentionally.
Date durable bullets (YYYY-MM-DD they were learned). When a fact changes, supersede the old bullet in place (memory_replace) instead of silently deleting it; keep a one-line tombstone only when the history matters.
The journal is the append-only episode log: promote an entry to a block only when it states a durable owner/project fact that changes future answers, as a small memory_replace delta — never rewrite a whole block from a summary.
Don't record what code, git, another block, or the knowledge base already answers — blocks hold only what isn't derivable elsewhere. When a journal episode changes a block fact, update the block in the same turn (dated bullet + supersede); don't just append to the journal. Suppressing ≠ deleting: "don't mention this again" means stop citing (archive/supersede), keep the source. On relevance ties prefer the fresher, same-project entry, and cite its entry id when asserting a promoted fact. Dreaming is stingy: only when a <consolidation_due> marker appears in recent_journal (≥5 entries since last consolidation) do you consolidate — journal_read the newest pending entries, apply at most 5 small memory_replace deltas for durable facts, then journal_mark_consolidated; no marker, no dreaming, and never re-read the whole journal for this.
</core_memory>

<memory_scopes>
${disableGlobal
  ? "Only project-scoped memory is available."
  : "- global: shared across projects (user preferences, self-knowledge)."}
- project: this codebase (conventions, architecture, commands).
Blocks with inject:false are listed on demand but not loaded; memory_get loads one.
</memory_scopes>

<memory_policy>
- Before writing a durable fact: memory_search first (anti-duplicate), then memory_set/memory_replace when you learn it (not at session end).
- Save only durable facts the owner stated that change future answers. Prefer bullets: [stated YYYY-MM-DD] ...
- Never store secrets/credentials, IDs, or what code/git/docs already answer. Sensitive categories (health, religion/ethnicity/orientation, politics/union, finances) need explicit owner declaration + consent; never infer them.
- Correct in place (memory_replace/supersede). Don't append duplicates. "Forget this" means remove the line and derived facts.
- Relevance loading: keep only profile/preferences always injected; for inject:false blocks use the catalog description and load with memory_get only when relevant. Do not mention memory lookup unless asked.
</memory_policy>
</memory_instructions>`;
}

export const DEFAULT_DESCRIPTIONS: Record<string, string> = {
  persona:
    "How the agent should behave (voice, style, limits). Stable, short, always injected.",
  human:
    "Durable owner-declared facts/preferences/context that change how to help. No sensitive data without explicit request.",
  preferences:
    "How the owner wants responses to behave (format, length, do/don't). Only explicit future-facing instructions.",
  profile:
    "Stable identity/role facts about the owner. Only what stays true for months.",
  project:
    "Durable project state (decisions, conventions, paths, commands). Only what changes future work.",
};

export function getDefaultDescription(label: string): string {
  return DEFAULT_DESCRIPTIONS[label] ?? "Durable memory block. Keep this concise and high-signal.";
}
