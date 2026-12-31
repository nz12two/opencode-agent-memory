# Changelog

> Nota da linha 0.9.x: as seções de versões que ainda não existem no npm (incluindo 0.5.2, 0.8.x, 0.9.1 e 1.0.0–1.4.0) são notas de desenvolvimento, não releases publicadas. A história publicada no npm vai de 0.0.0-stage a 0.9.0; a reconciliação completa do changelog sai na 1.0.0.

## 0.9.5

- **Fix do aviso de atualização (relato: "atualizar perde tudo")**: a mensagem de nova versão e a de pós-update agora carregam os fatos de segurança dos dados — atualizar só substitui o código do plugin; blocos (`~/.config/opencode/memory/`, `.opencode/memory/`), journal (`~/.config/opencode/journal/`) e config (`~/.config/opencode/agent-memory.json`) ficam fora do pacote e são preservados; archive/transição de estado são reversíveis. O agente é instruído a responder que NÃO perde dados e fica proibido de afirmar perda/limpeza sem base explícita no CHANGELOG da versão de destino.
- **`CHANGELOG.md` passa a embarcar no pacote npm**: `files` era só `dist`; o runtime lê `../CHANGELOG.md` para o resumo pós-update e o arquivo não era publicado (aviso sem notas em installs npm). Agora embarca (`dist` + `CHANGELOG.md`).
- **README**: seção Update com garantia explícita de que atualização não apaga memória.
- Testes novos cobrindo o texto de segurança; suíte verde.
- Patch cirúrgico sobre a `0.9.0` — não inclui o trabalho da linha `1.0.0` (schema v1, migração, policy).

## 1.4.0

- **Dry-run de escrita**: memory_set, memory_replace e memory_promote aceitam dry_run:true (nao grava; mostra o que mudaria: chars antes/depois, over_limit, acao create/update/append).

## 1.3.0

- **Policy enforcement minima (declarativa)**: config memory.policy (mode: off|warn|block, equireSource, denyPatterns). Aplicada em memory_set, memory_replace (denyPatterns no conteudo novo) e memory_promote; bloqueia ou avisa sem DSL.

## 1.2.0

- **Export/Import de memoria**: memory_export (JSON versionado v1, blocos + metadados) e memory_import (seguro por padrao: dry_run:true, on_conflict=skip; sobrescreve so com overwrite). Sem sobrescrita silenciosa.

## 1.1.0

- **Context Simulator / Inspector (read-only)**: memory_simulate mostra o que entraria no recall para uma query (blocos injetados + hits de memory_search com score/budget + hits de journal_search com trace/why/score/origin). Sem mutacao.

## 1.0.1

- **Fix retrieval trace**: fallback sem embedding agora usa score coerente com match exato (0.9) em vez de 0.5 com reason de "0.90 floor".
- **Fix lifecycle restore**: `memory_transition` para `active` volta `inject:true` (bloco restaurado fica visível); `superseded` segue oculto.
- **Safe editing**: history append-only com `beforeValue/afterValue` (capado), rotação do `.history/*.jsonl`, `replace` passa a registrar history, e nova tool `memory_rollback` (snapshot anterior por `steps`).
- **Usage telemetry real**: `memory_get` registra uso via `touchBlock` (throttled 1h, sem alterar `updatedAt`).
- **Doctor noise**: near-duplicate ignora blocos `superseded` além de `archived`.

## 1.0.0

- **Stable contract (1.0.0)**: contrato de memória estabilizado (blocos + journal + tools), migração backward-compatible de blocos legados, lifecycle/doctor/history/dedup/conflict/decay/report-only por padrão.
- **Segurança/integridade**: sem auto-delete destrutivo; archive/transition explícitos e reversíveis; gate (typecheck+test+build+smoke) obrigatório antes de release.

## 0.9.1

- **Optimization/observability**: budget de contexto no `memory_search` (`max_chars`) e ranking por metadados para reduzir ruído; benchmark simples em `scratchpad/opencode-agent-memory/bench.ts`.

## 0.9.0

- **Experience/learning (mínimo explícito)**: tool `memory_promote` para promover lição comprovada para bloco com proveniência/confiança (sem promoção automática).

## 0.8.1

- **Memory graph (optional/rebuildable)**: tool `memory_related` para lookup de blocos relacionados por overlap de conteúdo (sem auto-link destrutivo).

## 0.8.0

- **Context engine (memory_search)**: ranking por overlap de tokens + metadados (scope project/recência/confiança/estado) e budget por `max_chars` (default 4000); saída mantém `scope:label:line`.

## 0.7.1

- **Memory decay (report-only)**: doctor emite `DECAY_CANDIDATE` para blocos ativos velhos/sem uso/baixa confiança (sugestão de review/archive; nunca auto-archive).

## 0.7.0

- **Memory usage policy (default)**: policy minima injetada no prompt (search antes de escrever, sem segredos/derivaveis, corrige in place, nao narrar).
- **Update notice (fix)**: pos-update so notifica em upgrade semver real (downgrade silencioso, sem regredir baseline).
- **Change history**: log append-only por bloco (`.history/<label>.jsonl`) em set/transition/archive (who/when/why/op, hashes/chars). Nova tool `memory_history`.
- **Stale/conflict candidates (heurístico, report-only)**: doctor marca `CONFLICT_CANDIDATE` para overlap médio (mesmo escopo, conteúdo diferente) e mantém stale por idade; resolução é explícita via `memory_transition superseded` com reason/superseded_by.
- **Sem auto-resolução**: nada é deletado/mesclado automaticamente.

## 0.6.1

- **Near-duplicate detection**: `similarityScore` + `findDuplicateBlocks` (token Jaccard) para sugerir blocos com alto overlap.
- **Doctor**: reporta `DUP_CANDIDATE` (report-only, nunca auto-delete) com score e razão.
- **Consolidation flow**: sugestões apenas; merge/arquivamento fica em ação explícita (memory_set/replace/transition), preservando proveniência.

## 0.6.0

- **Update notice/check**: aviso one-shot apos bump de versao (changelog da release) + check de update no npm 1x/24h (default on, updateCheck:false desliga), sem auto-update.
- **Memory lifecycle metadata**: blocos ganham `state`, `created/updated_at`, `source`, `confidence`, `use_count`, `last_used`, `superseded_by`, `state_reason` (backward-compatible: defaults na leitura; sem migration destrutiva).
- **Explicit transitions**: nova tool `memory_transition` (`active|archived|superseded`). `superseded` fica no lugar (não injetado); `archived` move para `.archive/` com metadata gravada (reversível); `active` restaura bloco arquivado.
- **Archive policy**: `memory_archive` marca estado antes de mover; archive/restore nunca destrutivo.
- **Tools**: `memory_set` aceita `source/confidence`; `memory_get/list/doctor` expõem metadata/contagem de estados.

## 0.5.3

- **Observability (opt-in)**: `src/observability.ts` adiciona logger estruturado (`createLogger({ logs, level })`), desligado por default.
- **Journal diagnostics**: métricas de retrieval (`origin/trace/stats/cacheStats`) e contagem de sidecars/órfãos para suporte ao doctor.
- **memory_doctor mais explícito**: report-first com contadores por escopo (`stale/over_limit/empty_injected/on_demand`), estado do cache do journal e stats de sidecars; aceita `full?`.
- **README**: instrução de instalação via npm (`@nz12two/opencode-agent-memory`).
- **Fix**: wiring do logger em `src/plugin.ts` alinhado com a API real de `observability.ts`.

## 0.5.2

- **Config validation is strict**: invalid/unreadable `agent-memory.json` now fails with an
  actionable error (path + cause) instead of silently falling back to defaults. Missing config
  (`ENOENT`) still uses defaults.
- **Memory integrity scan (report-only)**: `memoryStore.scanIntegrity()` reports invalid/unreadable
  block files and orphan `.tmp` files; `memory_doctor` surfaces `[integrity]` findings (memory + journal).
  Never auto-repairs destructively.
- **Journal integrity scan (report-only)**: `journalStore.scanIntegrity()` reports invalid/unreadable
  journal entries and orphan `.tmp` files.
- **Local backup/restore (reversible)**: `memoryStore.backup/restore` and `journalStore.backup/restore`
  copy memory/journal state to/from a local directory; restore makes destination match the backup
  (removes .md files not present in backup) so rollback is exact.
- **Regression tests**: corrupt frontmatter/orphan temp detection, concurrent block/journal writes,
  backup/restore round-trips, legacy/minimal on-disk format reads.
- 133 tests passing, typecheck clean, build ok.

## 0.5.1

- Consolidation markers ignore `auto-capture` entries: raw captured turns no longer
  keep the dreaming marker pending forever.
- With no marker yet, every entry's frontmatter is read once instead of trusting the
  filename count, so the auto-capture filter applies there too.
- `journal_search` hides `auto-capture` entries by default; `includeAutoCapture: true`
  shows them.
- Journal metadata is cached on disk, so the session-start digest does not re-read
  every entry's frontmatter in each new process.
- `memory_set` accepts an optional `ifMtime` guard (from `memory_get`) and refuses the
  write when the block changed since it was read.
- Project scope resolves to the nearest ancestor owning `.opencode/memory`, so a
  session started inside a project shares that project's blocks and journal key.
- 125 tests passing, typecheck clean.

## 0.4.1 - fork by nz12two (based on upstream 0.3.1)

- Journal auto-capture is now an independent opt-in (`journal.auto_capture`, default `false`);
  previously the undocumented capture ran whenever the journal was enabled.
- Auto-captured text is scrubbed before writing (API keys, GitHub/Slack/AWS/Google/Stripe
  tokens, JWTs, bearer/basic headers, private key blocks, `key=value` credential pairs).
- Auto-captured entries expire after `journal.auto_capture_ttl_days` (default 30) and are
  purged at startup; manual `journal_write` entries are never touched.

## 0.4.0 (based on upstream 0.3.1)

- Hybrid BM25 memory search
- Multilingual e5-small embeddings with query/passage prefixes + versioned sidecars (optional peer dep)
- Journal consolidation markers (stingy dreaming)
- memory_archive, memory_doctor tools
- Keyed locks for concurrent writes
- 103 tests passing, typecheck clean

