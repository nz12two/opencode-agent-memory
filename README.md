# opencode-agent-memory

[![Discord: NZ Studios](https://img.shields.io/badge/Discord-NZ%20Studios-5865F2?logo=discord&logoColor=white)](https://discord.gg/nYD6A2mpVm)

Letta-style editable memory blocks + append-only journal for [OpenCode](https://opencode.ai).
Your agent keeps small, human-editable markdown blocks in context on every session, and can
search past episodes (journal) on demand.

Maintained by **nz12two**.

## Authorship / Credits

- **Original base (MIT):** [joshuadavidthomas/opencode-agent-memory](https://github.com/joshuadavidthomas/opencode-agent-memory) — Copyright (c) 2025 Josh Thomas.
- **This fork / current work:** [nz12two/opencode-agent-memory](https://github.com/nz12two/opencode-agent-memory) — Copyright (c) 2026 nz12two. Substantial modifications, new behavior, and ongoing maintenance by nz12two; original MIT license and copyright notice are preserved.

## For AI agents - read this first

You are probably an agent installing or operating this for a human. The
human path is below; this section is the contract you actually need.

### Install checklist (in order)

**Install via npm - do NOT git clone for a normal install:**

1. In `~/.config/opencode/opencode.jsonc`, add
   `"@nz12two/opencode-agent-memory@latest"` to the `"plugin"` array.
   To pin a version, use `"@nz12two/opencode-agent-memory@<version>"` (`CHANGELOG.md` ships inside the package; per-version notes live in the repo at https://github.com/nz12two/opencode-agent-memory/tree/main/docs/releases ).
2. Restart OpenCode - plugins load at boot only, and OpenCode resolves the
   npm package on restart.
3. Smoke test: `memory_list` answers; write a throwaway block with
   `memory_set`, read it back with `memory_get`, retire it with
   `memory_archive`; `journal_write` + `journal_read` round-trip (journal is
   **opt-in**: needs `journal.enabled` in config, see below);
   `memory_doctor` reports no errors.

Only use the local clone workflow under "Install (dev / local clone)" when
developing this plugin itself. Embeddings are an optional peer dependency:
search falling back to BM25 is **expected behavior, not a defect** - do not
"fix" it unless the human asked for semantic search.

### Operating contract

- **Durable fact about the owner/project** → `memory_search` first
  (anti-duplicate), then `memory_set` / `memory_replace`, at the moment you
  learn it — not at session end.
- **Dated episode** (decision, bug, lesson, correction) →
  `journal_write`; recall with `journal_search` / `journal_read`.
- **`inject: true` blocks** arrive in context automatically; keep them tiny
  (they cost tokens every turn). **`inject: false` blocks** are catalog-only
  (label + description) — load with `memory_get(label, scope)` when the
  topic or active project matches.
- **Scopes**: global blocks live in `~/.config/opencode/memory/`; project
  blocks in `.opencode/memory/` (auto-gitignored). A `proj-*` block on-demand
  is loaded only when that project is active — do not assume it is in
  context.
- **Consolidation (journal dreaming, stingy)**: only when a consolidation
  marker says ≥5 journal entries are pending. Then read the pending entries,
  promote at most the durable facts into blocks with small
  `memory_replace` deltas, and call `journal_mark_consolidated`. No marker,
  no dreaming.
- Correct in place with `memory_replace`; never append duplicates; never
  delete a block because it "looks stale" — archive it or record what you
  observed.
- Only durable, owner-stated facts that change future answers. No logs, no
  loose inferences, nothing the code/git already answers.
- Sensitive personal data only with the owner's explicit consent, minimum
  necessary.
- **Never narrate what you stored.** Just use it.

Paste-ready policy for your `AGENTS.md`: see "Teach your agent the rules"
below — that block is written to be copied verbatim.

### Where things live

| What | Where |
|---|---|
| Global blocks | `~/.config/opencode/memory/` |
| Project blocks | `<project>/.opencode/memory/` |
| Config | `~/.config/opencode/agent-memory.json` (copy `agent-memory.example.json`) |
| Key switches | `memory.enabled`, `memory.disable_global`, `journal.enabled`, `journal.auto_capture`, `journal.auto_capture_ttl_days`, `journal.tags` |

### Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Block never reaches context | `inject: false` (catalog-only by design) or broken frontmatter | Load via `memory_get(label, scope)`; run `memory_doctor` |
| Journal tools missing | Journal is opt-in | Set `journal.enabled` in `agent-memory.json`, restart |
| "Oversized" warnings | Block over its `chars_limit` | `memory_oversized` lists them; compact with `memory_replace` or raise the limit intentionally |
| Weak search ranking | Embeddings not installed — BM25 fallback is active | Expected. Enable embeddings only if the human wants semantic search |
| Duplicate blocks about the same fact | Wrote without searching first | `memory_search` before every write; merge with `memory_replace`, retire the spare with `memory_archive` |

## Features

- **Hybrid memory search** - BM25 ranking blended with the base score (tokenized, accent-aware),
  instead of plain overlap.
- **Multilingual embeddings** — `Xenova/multilingual-e5-small` (100 languages, PT included) with
  asymmetric `query:`/`passage:` prefixes and versioned sidecars. Optional: see below.
- **Journal dreaming, stingy mode** — consolidation markers (`journal_mark_consolidated`); the agent
  only consolidates when the journal says there's pending material worth promoting.
- **`memory_archive`** — retire a block without deleting history.
- **`memory_doctor`** — health check for your blocks (oversized, missing descriptions, bad frontmatter).
- **Keyed locks** - concurrent writes to the same block/journal file are serialized.
- **Project scope follows the nearest `.opencode/memory` ancestor** - a session started inside a
  project subtree shares that project's blocks and journal key instead of the working directory's.
- **Persisted journal metadata cache** - the session-start digest no longer re-reads every entry's
  frontmatter in each new process.
- **`journal_search` hides auto-captured turns by default** - pass `includeAutoCapture: true` to
  see raw transcript entries.
- **Consolidation ignores auto-capture** - raw captured turns never keep the dreaming marker
  pending forever.
- **Optimistic write guard** - `memory_set` accepts `ifMtime` (taken from `memory_get`) and refuses
  to overwrite a block that changed since it was read, instead of losing the other session's edit.
- **Opt-in journal auto-capture with redaction and expiry** — `journal.auto_capture` (default
  `false`) stores a short summary of each completed turn (user/assistant text, no tool output)
  with the `auto-capture` tag; known token/secret shapes are redacted before writing; entries
  older than `journal.auto_capture_ttl_days` (default `30`) are purged at startup. Manual
  `journal_write` entries are never auto-deleted.

## Tools

Memory blocks: `memory_list`, `memory_get`, `memory_set`, `memory_replace`, `memory_search`,
`memory_archive`, `memory_doctor`, `memory_oversized`.

Journal (opt-in): `journal_write`, `journal_read`, `journal_search`, `journal_mark_consolidated`.

## How memory reaches your agent: auto-inject vs on-demand

This is the core mechanism — two delivery modes per block:

### Auto-inject (`inject: true`, the default)

The block's full text is rendered into the agent's context on every session (and re-injected
after compaction). Use it for tiny, always-relevant facts: who the owner is, standing preferences,
current project state. It costs tokens on every turn, so keep these blocks small.

### On-demand (`inject: false`)

Only the block's `label`, `description` and `limit` appear in a catalog at the top of the prompt.
The full text is **not** in context until the agent loads it with `memory_get(label, scope)` when
the topic actually comes up. Use it for large, reference or project-specific blocks.

```markdown
---
label: owner-prefs
description: Standing preferences of the owner. Always relevant, keep tiny.
limit: 1000
inject: true
---
- Prefers dense, functional panels over marketing pages.
```

```markdown
---
label: proj-old-system
description: Reference for the legacy billing system. Load only when working on billing.
limit: 20000
inject: false
---
(much more text here — it does not cost context until loaded)
```

### Teach your agent the rules (recommended)

The plugin injects a minimal usage policy by default. If you want stricter or project-specific
rules, paste something like this into your `AGENTS.md` / agent instructions:

```text
Memory:
- Durable fact about the owner or this project -> memory_search first (anti-duplicate),
  then memory_set / memory_replace, at the moment you learn it — not at session end.
- Dated episode (decision, bug, lesson, correction) -> journal_write; recall with
  journal_search / journal_read.
- inject:true blocks arrive in context automatically; inject:false blocks are catalog-only —
  load with memory_get(label, scope) when the topic or active project matches.
- Correct in place with memory_replace. Don't append duplicates, don't delete history
  because it "looks stale" — record what you observed.
- Only durable, owner-stated facts that change future answers. No logs, no inferences,
  nothing the code/git already answers.
- Sensitive personal data only with the owner's explicit consent, minimum necessary.
- Never narrate what you stored. Just use it.
```

## Install (user, via npm)

Ask your agent to do this (or do it manually):

1. Open `~/.config/opencode/opencode.jsonc`
2. In `"plugin"`, add:
   `"@nz12two/opencode-agent-memory@latest"`
   (with the scoped npm package name, not a GitHub URL or local clone path)
3. Save and restart OpenCode.

OpenCode resolves the npm package on restart. To pin a version, use
`"@nz12two/opencode-agent-memory@<version>"` (the exact version you validated) instead of `@latest`. The package includes `CHANGELOG.md`; per-version notes: https://github.com/nz12two/opencode-agent-memory/tree/main/docs/releases .

### Update

- **Updating never deletes your memory.** The npm package ships only plugin code (`dist/` + `CHANGELOG.md`); your data lives outside the package — global blocks in `~/.config/opencode/memory/`, project blocks in `.opencode/memory/`, the journal in `~/.config/opencode/journal/`, and config in `~/.config/opencode/agent-memory.json`. A package update replaces code only. Schema migrations are dry-run by default and back up before applying.
- On `@latest`: restart OpenCode (re-resolves). If it sticks on an old version, clear the bun/OpenCode package cache and reopen.
- On a pinned version: bump the version number and restart.
- Publishing to npm makes the version available; users only get it when their client resolves again (not an instant push).

## Install (dev / local clone)

```bash
git clone https://github.com/nz12two/opencode-agent-memory.git
cd opencode-agent-memory
bun install
bun run build
```

Then register it as a local plugin in your OpenCode config (`~/.config/opencode/opencode.jsonc`):

```jsonc
{
  "plugin": ["<absolute-path-to>/opencode-agent-memory"]
}
```

Restart OpenCode. Blocks live in `~/.config/opencode/memory/` (global) and `.opencode/memory/`
(per project, auto-gitignored).

## Configuration

Copy `agent-memory.example.json` to `~/.config/opencode/agent-memory.json` and tweak.
Key switches: `memory.enabled`, `memory.disable_global` (project-only memory),
`journal.enabled` (journal is opt-in), `journal.tags` (free-form classification hints),
`journal.auto_capture` (opt-in; default `false` — store a summary of every completed turn in
the journal), `journal.auto_capture_ttl_days` (default `30` — auto-captured entries older than
this are purged on startup; manual entries are kept).

### Journal data handling

The journal is plain Markdown under `~/.config/opencode/journal/` — it never leaves your
machine unless you commit or sync it yourself.

- Auto-capture is **off unless you set `journal.auto_capture: true`**. When on, it stores the
  user and assistant text of each completed turn (clipped, tool output excluded), tagged
  `auto-capture`.
- Secret scrubbing is **best-effort, not a guarantee**: known token shapes (API keys, JWTs,
  bearer headers, private-key blocks, `key=value` credential pairs) are replaced with
  `[REDACTED]` before writing. Treat the journal as sensitive anyway.
- `journal.auto_capture_ttl_days` deletes old auto-captured entries (and their embedding
  sidecars) at startup. Entries you wrote yourself with `journal_write` are never auto-deleted.

## Embeddings are optional

`@huggingface/transformers` is an **optional peer dependency** — a plain `bun install` does not
download it or the embedding model. Without it, search falls back to BM25. To enable semantic
journal search:

```bash
bun add @huggingface/transformers
```

First use downloads `Xenova/multilingual-e5-small` (~120 MB, q8). Failures are caught and
search degrades gracefully.

## Block format

Each block is a markdown file with YAML frontmatter:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `label` | string | filename | Unique identifier for the block |
| `description` | string | generic | Tells the agent how to use this block |
| `limit` | integer | 5000 | Soft in-context character budget |
| `read_only` | boolean | false | Prevent agent from modifying |
| `inject` | boolean | true | `false` = on-demand: catalog entry only, full text loaded via `memory_get` |

Writes above `limit` succeed; the block is flagged `over_limit` next session so the agent can
compact it with `memory_replace` or raise the limit deliberately.

## Development baseline (repo head, measured)

> README do repo (estado atual do código). Não é README específico de cada versão publicada no npm.
> Para ver o que mudou por versão: [CHANGELOG.md](https://github.com/nz12two/opencode-agent-memory/blob/main/CHANGELOG.md) e as [notas por versão em docs/releases/](https://github.com/nz12two/opencode-agent-memory/tree/main/docs/releases).
> Versões publicadas no npm (audit 2026-12-30): 0.0.0-stage, 0.5.0, 0.5.1, 0.5.3, 0.6.0, 0.6.1, 0.7.0, 0.7.1, 0.7.5, 0.9.0, 0.9.5 (latest). Até a 0.9.0, todas saíram com README genérico idêntico e sem CHANGELOG no pacote. A 0.9.5 (patch da linha 0.9) passou a incluir o CHANGELOG e o aviso de update com garantia de preservação de dados; a reorganização completa de README + notas por versão entra na 1.0.0.

- Runtime/build: Bun (`bun run typecheck`, `bun run build`), TypeScript `tsc --noEmit`.
- Tests: `bun test` (169 pass / 0 fail, 12 files) covering memory/journal/tools, integrity scan, backup/restore round-trip, concurrent writes, and legacy/minimal format reads.
- Local-first: memory/journal stored as local markdown/JSON sidecars; no required external service.

## Community

Questions about memory setup, feedback, or bug reports? Join **NZ Studios**, the community hub for nz12two's projects — OpenCode tooling, Minecraft/AntiXray, dev and creation:

- Discord: **<https://discord.gg/nYD6A2mpVm>**
- Inside the server: `#❓-ajuda-opencode` (help forum) and `#🚀-atualizações` (release announcements).

## License

MIT - see `LICENSE`.
