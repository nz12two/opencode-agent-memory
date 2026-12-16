# opencode-agent-memory (fork)

Letta-style editable memory blocks + append-only journal for [OpenCode](https://opencode.ai).
Your agent keeps small, human-editable markdown blocks in context on every session, and can
search past episodes (journal) on demand.

> Fork of [joshuadavidthomas/opencode-agent-memory](https://github.com/joshuadavidthomas/opencode-agent-memory)
> v0.3.1 (MIT, Josh Thomas), maintained by nz12two. Original LICENSE and attribution preserved.

## What this fork adds over upstream 0.3.1

- **Hybrid memory search** — BM25 ranking blended with the upstream score (tokenized, accent-aware),
  instead of plain overlap.
- **Multilingual embeddings** — `Xenova/multilingual-e5-small` (100 languages, PT included) with
  asymmetric `query:`/`passage:` prefixes and versioned sidecars. Optional: see below.
- **Journal dreaming, stingy mode** — consolidation markers (`journal_mark_consolidated`); the agent
  only consolidates when the journal says there's pending material worth promoting.
- **`memory_archive`** — retire a block without deleting history.
- **`memory_doctor`** — health check for your blocks (oversized, missing descriptions, bad frontmatter).
- **Keyed locks** — concurrent writes to the same block/journal file are serialized.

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

The plugin gives the model tools; the *policy* is yours to state. Paste something like this
into your `AGENTS.md` / agent instructions:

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

## Install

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
`journal.enabled` (journal is opt-in), `journal.tags` (free-form classification hints).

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

## License

MIT — see `LICENSE`. Upstream copyright: Josh Thomas. Fork modifications: nz12two.
