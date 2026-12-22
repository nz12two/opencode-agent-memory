# Changelog

## 0.5.1 - fork by nz12two

- Consolidation markers ignore `auto-capture` entries: raw captured turns no longer
  keep the dreaming marker firing forever (measured 2026-12-22: 75 of 75 pending
  entries were auto-capture, so marking consolidated buried nothing durable).
- With no marker yet, every entry's frontmatter is read once instead of trusting the
  filename count, so the auto-capture filter applies there too.
- 120 tests passing, typecheck clean.

## 0.4.1 - fork by nz12two (based on upstream 0.3.1)

- Journal auto-capture is now an independent opt-in (`journal.auto_capture`, default `false`);
  previously the undocumented capture ran whenever the journal was enabled.
- Auto-captured text is scrubbed before writing (API keys, GitHub/Slack/AWS/Google/Stripe
  tokens, JWTs, bearer/basic headers, private key blocks, `key=value` credential pairs).
- Auto-captured entries expire after `journal.auto_capture_ttl_days` (default 30) and are
  purged at startup; manual `journal_write` entries are never touched.

## 0.4.0 - fork by nz12two (based on upstream 0.3.1)

- Hybrid BM25 memory search
- Multilingual e5-small embeddings with query/passage prefixes + versioned sidecars (optional peer dep)
- Journal consolidation markers (stingy dreaming)
- memory_archive, memory_doctor tools
- Keyed locks for concurrent writes
- 103 tests passing, typecheck clean
