# Changelog

> **Numeração real (audit 2026-12-30, npm + git tags):**
> - Publicadas no npm: `0.0.0-stage`, `0.5.0`, `0.5.1`, `0.5.3`, `0.6.0`, `0.6.1`, `0.7.0`, `0.7.1`, `0.7.5`, `0.9.0`, `0.9.5` (`latest`).
> - `0.4.0`/`0.4.1` = fork por nz12two a partir do upstream `0.3.1` (histórico do fork; sem release npm desta linha).
> - `0.5.2` tem tag git, mas **não** foi publicada no npm.
> - `0.8.0`, `0.8.1`, `0.9.1` e `1.0.0–1.4.1` existem como entradas/commits da fila de release do CI, mas **não** foram publicadas separadamente. O conteúdo de `1.0.1`/`1.1.0`–`1.4.0` está consolidado na release `1.0.0`.
> - Notas detalhadas por versão publicada: [`docs/releases/`](https://github.com/nz12two/opencode-agent-memory/tree/main/docs/releases).

## 1.0.0

Release maior da linha de memória. Consolida o trabalho de desenvolvimento que o CHANGELOG antigo espalhava por `1.0.1`/`1.1.0`–`1.4.0` (números de fila de CI nunca publicados).

- **Schema v1 (backward-compatible)**: blocos ganham `schema_version`, `type`, `sensitivity`, `consent`, `stated_only`, `tags`; inferência de tipo legado por label/scope (blocos antigos continuam funcionando).
- **Tipos de memória**: `profile`, `preferences`, `project`, `area.*`, `topic.*`, `person.*`, `custom` (label aceita namespace com ponto). Seeds padrão com descrição/tipo/limite.
- **Seleção por relevância**: `profile`/`preferences` são injetados; blocos `inject:false` aparecem só no catálogo (com type/updated/descrição) e são carregados sob demanda via `memory_get` quando relevantes.
- **Policy e gates**: policy declarativa `memory.policy` (`mode: off|warn|block`, `requireSource`, `denyPatterns`) aplicada a `memory_set`/`memory_replace`/`memory_promote`; hard-block para segredos/IDs/dados sensíveis proibidos; consent gate para categorias sensíveis declaradas; `inject:false` exige descrição; validação de label atualizada.
- **Edição segura e histórico**: history append-only com `beforeValue/afterValue` (capado), rotação do `.history/*.jsonl`, `replace` passa a registrar history, e nova tool `memory_rollback` (snapshot anterior por `steps`).
- **Ciclo de vida**: fix no restore — `memory_transition` para `active` volta `inject:true` (bloco restaurado fica visível); `superseded` permanece oculto. Telemetria real em `memory_get` via `touchBlock` (throttled 1h, sem alterar `updatedAt`).
- **Doctor/ruído**: near-duplicate passa a ignorar blocos `superseded` além de `archived`.
- **Retrieval**: fallback sem embedding usa score coerente com match exato (`0.9`) em vez de `0.5` com reason de "0.90 floor".
- **Context Simulator (read-only)**: nova tool `memory_simulate` mostra o que entraria no recall para uma query — blocos injetados, hits de `memory_search` com score/budget e hits de `journal_search` com trace/why/score/origin — sem mutar nada.
- **Export/Import**: `memory_export` (JSON versionado v1, blocos + metadados) e `memory_import` (seguro por padrão: `dry_run:true`, `on_conflict=skip`; sobrescreve só com `overwrite`). Sem sobrescrita silenciosa.
- **Dry-run de escrita**: `memory_set`, `memory_replace` e `memory_promote` aceitam `dry_run:true` (não grava; mostra chars antes/depois, `over_limit` e ação `create/update/append`).
- **Migração de schema v1**: no install npm, o plugin aplica a migração automaticamente no startup (`dryRun:false`, idempotente); antes de reescrever cada bloco, copia o original para `~/.local/share/opencode/agent-memory/migration-backups/<timestamp>/` e grava manifesto JSON — falha de migração é não-fatal. Para operadores de clone do repo, o CLI `scripts/migrate-memory-v1.ts` roda em dry-run por padrão (`--apply` aplica com o mesmo backup).
- **Restart seguro do OpenCode**: `scripts/restart-opencode.ps1` (dry-run por padrão; mira desktop/cli; `-IncludeHelpers` opcional).
- **Update notice com garantia de dados** (fix do relato "atualizar perde tudo"): o aviso de nova versão e o pós-update injetam os fatos de segurança — atualizar só troca o código do plugin; blocos (`~/.config/opencode/memory/`, `.opencode/memory/`), journal (`~/.config/opencode/journal/`) e config (`agent-memory.json`) ficam fora do pacote e são preservados; archive/transição são reversíveis e a migração automática é idempotente com backup de cada bloco antes da escrita. O agente é instruído a responder "não perde" e fica proibido de afirmar perda de dados sem base explícita no CHANGELOG da versão de destino. Testes novos cobrem o texto.
- **Pacote npm inclui `CHANGELOG.md`**: `files` era só `dist`; o runtime lê `../CHANGELOG.md` para o resumo pós-update e o arquivo não embarcava (aviso sem notas em installs npm). Agora embarca (`dist` + `CHANGELOG.md`).
- **Documentação de releases por versão**: `docs/releases/v<versão>.md` para cada versão publicada no npm, README limpo de pins futuros contraditórios (links absolutos do GitHub, pois `docs/releases/` não embarca no tarball) e CHANGELOG com entradas `0.5.0`/`0.7.5`/`0.9.5` que faltavam. README de versões npm já publicadas é imutável; a correção completa passa a valer a partir desta release.
- **Testes**: schema v1, fluxo de ida de dados, migração dry-run/apply/idempotente, update-notice. Suíte medida em 2026-12-30: **169 pass / 0 fail em 12 arquivos**, typecheck limpo, build OK.

## 0.9.5

- **Patch da linha 0.9.x — publicado no npm em 2026-12-31 UTC (30/12 à noite no Brasil; `latest`), tag `v0.9.5` (branch `release/0.9.5`, commit `69d5a3b`)**:
  - Fix do aviso de update após relato de agente dizer que atualizar "perde tudo": as mensagens de *update available* e de pós-update agora declaram que atualizar só substitui código; blocos/journal/config ficam fora do pacote e são preservados; archive/transição são reversíveis; formato backward-compatible, sem migração destrutiva automática. O agente é proibido de afirmar perda de dados sem base explícita no CHANGELOG da versão de destino.
  - `CHANGELOG.md` passa a embarcar no tarball npm (`files` era só `dist`; o runtime lê `../CHANGELOG.md`).
  - README da linha 0.9 com nota explícita de que update não apaga memória.
  - Patch cirúrgico sobre `v0.9.0`; não inclui o trabalho 1.0.0 (schema v1, migração, policy). Notas completas: `docs/releases/v0.9.5.md`.

## 0.9.1 — _desenvolvimento; não publicada no npm_

- **Optimization/observability**: budget de contexto no `memory_search` (`max_chars`) e ranking por metadados para reduzir ruído; benchmark simples em `scratchpad/opencode-agent-memory/bench.ts`.

## 0.9.0

- **Experience/learning (mínimo explícito)**: tool `memory_promote` para promover lição comprovada para bloco com proveniência/confiança (sem promoção automática).

## 0.8.1 — _desenvolvimento; não publicada no npm_

- **Memory graph (optional/rebuildable)**: tool `memory_related` para lookup de blocos relacionados por overlap de conteúdo (sem auto-link destrutivo).

## 0.8.0 — _desenvolvimento; não publicada no npm_

- **Context engine (`memory_search`)**: ranking por overlap de tokens + metadados (scope project/recência/confiança/estado) e budget por `max_chars` (default 4000); saída mantém `scope:label:line`.

## 0.7.5

- **Update notice imperativo**: aviso de atualização mais direto/acionável no startup.
- Fila de release compactada (`scripts/release-queue.md`).
- Nota: versão publicada no npm (2026-12-30 UTC) mas esta entrada faltava no changelog; adicionada em 2026-12-30.

## 0.7.1

- **Memory decay (report-only)**: doctor emite `DECAY_CANDIDATE` para blocos ativos velhos/sem uso/baixa confiança (sugestão de review/archive; nunca auto-archive).

## 0.7.0

- **Memory usage policy (default)**: policy mínima injetada no prompt (search antes de escrever, sem segredos/deriváveis, corrige in place, não narra).
- **Update notice (fix)**: pós-update só notifica em upgrade semver real (downgrade silencioso, sem regredir baseline).
- **Change history**: log append-only por bloco (`.history/<label>.jsonl`) em set/transition/archive (who/when/why/op, hashes/chars). Nova tool `memory_history`.
- **Stale/conflict candidates (heurístico, report-only)**: doctor marca `CONFLICT_CANDIDATE` para overlap médio (mesmo escopo, conteúdo diferente) e mantém stale por idade; resolução explícita via `memory_transition superseded` com reason/superseded_by.
- **Sem auto-resolução**: nada é deletado/mesclado automaticamente.

## 0.6.1

- **Near-duplicate detection**: `similarityScore` + `findDuplicateBlocks` (token Jaccard) para sugerir blocos com alto overlap.
- **Doctor**: reporta `DUP_CANDIDATE` (report-only, nunca auto-delete) com score e razão.
- **Consolidation flow**: sugestões apenas; merge/arquivamento fica em ação explícita (`memory_set`/`replace`/`transition`), preservando proveniência.

## 0.6.0

- **Update notice/check**: aviso one-shot após bump de versão (changelog da release) + check de update no npm 1x/24h (default on; `updateCheck:false` desliga), sem auto-update.
- **Memory lifecycle metadata**: blocos ganham `state`, `created/updated_at`, `source`, `confidence`, `use_count`, `last_used`, `superseded_by`, `state_reason` (backward-compatible: defaults na leitura; sem migration destrutiva).
- **Explicit transitions**: nova tool `memory_transition` (`active|archived|superseded`). `superseded` fica no lugar (não injetado); `archived` move para `.archive/` com metadata gravada (reversível); `active` restaura bloco arquivado.
- **Archive policy**: `memory_archive` marca estado antes de mover; archive/restore nunca destrutivo.
- **Tools**: `memory_set` aceita `source/confidence`; `memory_get/list/doctor` expõem metadata/contagem de estados.

## 0.5.3

- **Observability (opt-in)**: `src/observability.ts` adiciona logger estruturado (`createLogger({ logs, level })`), desligado por default.
- **Journal diagnostics**: métricas de retrieval (`origin/trace/stats/cacheStats`) e contagem de sidecars/órfãos para suporte ao doctor.
- **`memory_doctor` mais explícito**: report-first com contadores por escopo (`stale/over_limit/empty_injected/on_demand`), estado do cache do journal e stats de sidecars; aceita `full?`.
- **README**: instrução de instalação via npm (`@nz12two/opencode-agent-memory`).
- **Fix**: wiring do logger em `src/plugin.ts` alinhado com a API real de `observability.ts`.

## 0.5.2 — _tag git; não publicada no npm_

- **Config validation is strict**: invalid/unreadable `agent-memory.json` now fails with an actionable error (path + cause) instead of silently falling back to defaults. Missing config (`ENOENT`) still uses defaults.
- **Memory integrity scan (report-only)**: `memoryStore.scanIntegrity()` reports invalid/unreadable block files and orphan `.tmp` files; `memory_doctor` surfaces `[integrity]` findings (memory + journal). Never auto-repairs destructively.
- **Journal integrity scan (report-only)**: `journalStore.scanIntegrity()` reports invalid/unreadable journal entries and orphan `.tmp` files.
- **Local backup/restore (reversible)**: `memoryStore.backup/restore` and `journalStore.backup/restore` copy memory/journal state to/from a local directory; restore makes destination match the backup (removes `.md` files not present in backup) so rollback is exact.
- **Regression tests**: corrupt frontmatter/orphan temp detection, concurrent block/journal writes, backup/restore round-trips, legacy/minimal on-disk format reads.
- 133 tests passing, typecheck clean, build ok.

## 0.5.1

- Consolidation markers ignore `auto-capture` entries: raw captured turns no longer keep the dreaming marker pending forever.
- With no marker yet, every entry's frontmatter is read once instead of trusting the filename count, so the auto-capture filter applies there too.
- `journal_search` hides `auto-capture` entries by default; `includeAutoCapture: true` shows them.
- Journal metadata is cached on disk, so the session-start digest does not re-read every entry's frontmatter in each new process.
- `memory_set` accepts an optional `ifMtime` guard (from `memory_get`) and refuses the write when the block changed since it was read.
- Project scope resolves to the nearest ancestor owning `.opencode/memory`, so a session started inside a project shares that project's blocks and journal key.
- 125 tests passing, typecheck clean.

## 0.5.0

- Digest de memória com escopo por projeto/sessão e dedupe durável.
- Consolidação por projeto.
- Fast path para reduzir custo de atualização de memória.
- Tag `v0.5.0`; entrada adicionada retroativamente em 2026-12-30 para alinhar o changelog ao que foi publicado.

## 0.4.1 — fork por nz12two (base upstream 0.3.1)

- Journal auto-capture is now an independent opt-in (`journal.auto_capture`, default `false`); previously the undocumented capture ran whenever the journal was enabled.
- Auto-captured text is scrubbed before writing (API keys, GitHub/Slack/AWS/Google/Stripe tokens, JWTs, bearer/basic headers, private key blocks, `key=value` credential pairs).
- Auto-captured entries expire after `journal.auto_capture_ttl_days` (default 30) and are purged at startup; manual `journal_write` entries are never touched.

## 0.4.0 — base upstream 0.3.1

- Hybrid BM25 memory search
- Multilingual e5-small embeddings with query/passage prefixes + versioned sidecars (optional peer dep)
- Journal consolidation markers (stingy dreaming)
- `memory_archive`, `memory_doctor` tools
- Keyed locks for concurrent writes
- 103 tests passing, typecheck clean
