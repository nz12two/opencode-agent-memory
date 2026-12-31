# Progress — organização de releases/README + fix de update-notice

Data: 2026-12-30. Sessão do Banzinho. Repo: `~/.config/opencode/vendor/opencode-agent-memory` (git `nz12two/opencode-agent-memory`).

## Objetivo

1. Corrigir o README do npm (todas as versões publicadas tinham README genérico idêntico, com pins futuros contraditórios: `@0.5.3`, `@1.0.1`, "Development baseline 1.0.1").
2. Organizar notas por versão (`docs/releases/v<x>.md`) + CHANGELOG progressivo.
3. Fix do relato de usuário: agente avisou que atualizar o plugin "perde tudo".

## Feito e verificado

### Patch 0.9.5 — PUBLICADO e fechado no git

- Causa do "perde tudo": o texto injetado pelo plugin **não** afirma perda (string inexistente no código); o agente inferiu risco no vácuo. O aviso de update não trazia garantia de dados, e o CHANGELOG público do repo já exibia no topo versões futuras 1.0.0–1.4.0 com "schema/migração/policy".
- Fix em `src/update-notice.ts`: `UPDATE_DATA_SAFETY_LINES` (caminhos reais conferidos no código: `~/.config/opencode/memory/`, `.opencode/memory/`, `~/.config/opencode/journal/`, `~/.config/opencode/agent-memory.json`); injetado no aviso *update available* e no pós-update; trava contra afirmar perda sem base no CHANGELOG da versão de destino; resposta obrigatória de versão atual+nova quando a pergunta é sobre versão.
- `package.json > files`: `["dist"]` → `["dist","CHANGELOG.md"]` (o runtime lê `../CHANGELOG.md`; ele não embarcava no npm e o read falhava em silêncio).
- README da linha 0.9 com parágrafo "Updating never deletes your memory".
- Testes +2 (`update-notice.test.ts`); suíte na tag: **163 pass / 0 fail**; typecheck 0; tarball conferido (5 arquivos).
- Release: **0.9.5 publicado no npm** (dist-tag `latest`, confirmado via `npm view`), tag anotada `v0.9.5` → commit `69d5a3b`, branch `release/0.9.5` (worktree em `%TEMP%\opencode\mem-095`), tag e branch pushados para `origin`.
- Nota: o patch é base cirúrgica em `v0.9.0`; NÃO inclui o WIP 1.0.0.

### Linha 1.0.0 (working tree da `main`, NÃO commitado)

- O mesmo fix de update-notice + testes está aplicado no working tree principal (versão 1.0.0; lá a linha sobre migração dry-run é verdadeira porque o migrador 1.0.0 existe como WIP).
- `CHANGELOG.md`: entradas 0.5.0 e 0.7.5 que faltavam; bullets do fix na seção 1.0.0; seção `0.9.5` adicionada.
- `README.md`: pins futuros removidos; exemplo de pin genérico `<version>`; links de CHANGELOG/releases convertidos para URLs absolutas do GitHub (links relativos quebram no npm e `docs/releases/` não embarca no tarball); lista de versões atualizada com 0.9.5; contagem de testes 169/0 em 12 arquivos.
- `docs/releases/`: 11 notas — `v0.0.0-stage`, `v0.5.0`, `v0.5.1`, `v0.5.3`, `v0.6.0`, `v0.6.1`, `v0.7.0`, `v0.7.1`, `v0.7.5`, `v0.9.0`, `v0.9.5`.
- Suíte da main medida em 2026-12-30: **169 pass / 0 fail** (`bun test`), typecheck 0, build OK.
- Encoding: README LF puro sem BOM; CHANGELOG/docs majoritariamente LF com resíduo de CRLF; `core.autocrlf=true` normaliza no commit (numstat limpo: CHANGELOG +31/-2, README +9/-4).

## O que falta (próxima sessão)

1. **Consolidar o CHANGELOG da 1.0.0** (decisão de numeração já dada pelo NZ: a major é 1.0.0; package.json já está 1.0.0). O CHANGELOG tem seções fantasmas/desenvolvimento no topo: `1.0.1`, `1.1.0`, `1.2.0`, `1.3.0`, `1.4.0` (e o git tem commits `v1.4.0`/`v1.4.1` sem tag npm), além de `0.5.2`, `0.8.0`, `0.8.1`, `0.9.1` que existem no CHANGELOG/git mas **nunca foram publicadas no npm** (lista real: 0.0.0-stage, 0.5.0, 0.5.1, 0.5.3, 0.6.0, 0.6.1, 0.7.0, 0.7.1, 0.7.5, 0.9.0, 0.9.5). Recomendação: fundir o conteúdo de 1.0.1/1.1–1.4 na seção `1.0.0` (são features reais do WIP não commitado: schema v1, policy, export/import, simulate, dry-run, graph, update safety) e marcar 0.5.2/0.8.x/0.9.1 como "desenvolvimento, não publicada" ou movê-las para o histórico da 1.0.0. Não preservar números de release que não existiram no npm como se existissem.
2. **Fact-check das notas inferidas** contra as tags: `docs/releases/v0.7.0.md` e `v0.9.0.md` foram escritas a partir de CHANGELOG/commits; conferir com `git show v0.7.0` / `git show v0.9.0`. Idem para as retroativas 0.5.0/0.7.5.
3. **Commit na main com cuidado**: a main local (`dd117e0`) está **1 commit atrás de `origin/main` (`501ca40`, "mark 0.9.0 published")**. Fazer `git fetch` + `pull --rebase` antes. Separar em commits lógicos: (a) docs/releases/CHANGELOG/README (organização), (b) código 1.0.0 (WIP de outra frente: `src/memory.ts`, `tools.ts`, `plugin.ts`, `prompt.ts`, `letta.ts`, `migrate.ts`, testes, `scripts/`). **Não commitar sem ordem do NZ**; há WIP grande que não é da frente de docs.
4. **Publish 1.0.0** quando o NZ aprovar: `npm run typecheck && bun test && npm pack` (conferir tarball: dist + CHANGELOG + README + LICENSE + package; `docs/releases/` fica de fora por design — README usa links absolutos), `npm publish`, criar tag `v1.0.0`, push.
5. **Usuário que relatou o "perde tudo"**: o patch não alcança quem está em ≤0.9.0 (paradoxo: o aviso é gerado pela versão instalada). Enviar a mensagem tranquilizadora (PT/EN) registrada no chat da sessão de 2026-12-30; se for via Discord, usar MCP discord com confirmação do NZ.
6. Melhoria futura opcional: o endpoint `registry.npmjs.org/<pkg>/latest` já retorna o README da versão nova; uma versão futura pode extrair uma nota de segurança remota do README latest para o aviso, reduzindo o paradoxo do bootstrap.

## Comandos de prova úteis

- `npm view @nz12two/opencode-agent-memory versions --json` / `dist-tags`
- `bun test` (main: 169/0; tag 0.9.5: 163/0) · `bun run typecheck` · `npm pack --dry-run`
- `git tag -l "v0.9*"` · `git log --oneline -3 release/0.9.5`

---

## Fechamento (2026-12-31 UTC)

- **CHANGELOG consolidado**: `1.0.1`/`1.1.0`–`1.4.0` fundidas na `1.0.0`; `0.5.2`/`0.8.x`/`0.9.1` marcadas como não-publicadas; nota de numeração real no topo; ordem de `0.5.x` corrigida; caracteres corrompidos limpos.
- **Fact-check**: `docs/releases/v0.7.0.md` e `v0.9.0.md` reescritas fiéis ao CHANGELOG da tag (as versões reais foram policy/history/conflict-candidate e `memory_promote`, não o que as notas inferidas diziam). Datas de todas as notas corrigidas para o `npm time` (UTC).
- **Migração verificada**: o plugin auto-migra no startup (`plugin.ts`, `dryRun:false`), mas `migrate.ts` copia cada bloco para `~/.local/share/opencode/agent-memory/migration-backups/<ts>/<scope>__<file>.bak` antes da escrita atômica; falha é não-fatal. Texto de segurança do update-notice e CHANGELOG ajustados para essa verdade (CLI `scripts/migrate-memory-v1.ts` é dry-run e fica no repo; não embarca no tarball).
- **Commits na `main`** (rebaseados sobre `origin/main` `501ca40`, pushados): `c49e09d` feat 1.0.0 (código), `2d5a8bd` docs (CHANGELOG/notas/README/audit), `59fd2e7` precisão da migração. Tag anotada **`v1.0.0`** em `59fd2e7` criada e pushada.
- **Prova final**: `bun test` = 169 pass / 0 fail no HEAD; typecheck 0; `npm pack` 1.0.0 = 5 arquivos (LICENSE, README, CHANGELOG, package.json, dist/index.js), versão 1.0.0, trava de segurança presente no bundle.
- **ÚNICO item pendente — publish npm da 1.0.0**: `npm publish` falhou com **EOTP** (2FA da conta `nz12two`); o pacote NÃO foi publicado (confirmado: `npm view @nz12two/opencode-agent-memory@1.0.0` → E404). Quem tem o OTP: rodar `npm publish` no diretório do repo (ou `npm publish --otp=<código>`), depois confirmar `npm view @nz12two/opencode-agent-memory dist-tags` (`latest: 1.0.0`).
- O `release-queue.json` local compactado e não commitado foi descartado (backup em `%TEMP%\release-queue.local-backup.json`); a versão canônica do `origin/main` (com a 0.9.0 marcada publicada) foi preservada pelo rebase.
