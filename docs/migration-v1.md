# Migração para 1.0.0 (schema v1)

Esta versão adiciona schema v1 de memória (tipos, sensibilidade, consentimento, catálogo por relevância) sem quebrar blocos antigos.

## O que muda
- Blocos passam a suportar: `schema_version`, `type`, `sensitivity`, `consent`, `stated_only`, `tags`.
- Tipos: `profile`, `preferences`, `project`, `area.*`, `topic.*`, `person.*`, `custom`.
- `profile` e `preferences` ficam injetados por padrão; os demais ficam `inject:false` e aparecem no catálogo (carregar com `memory_get` quando relevante).
- Blocos `inject:false` precisam de `description` (índice do catálogo).
- Hard-block para segredos/IDs; categorias sensíveis exigem declaração explícita + `consent: "explicit"`.

## Antes de migrar
1. Feche sessões que estejam escrevendo memória (evita corrida).
2. Faça backup do seu diretório de memória (o script também faz backup no apply).

## Dry-run (não escreve)
No repo do plugin:

```bash
bun scripts/migrate-memory-v1.ts
# ou escopo explícito:
bun scripts/migrate-memory-v1.ts --global-dir ~/.config/opencode/memory --project /caminho/do/projeto
```

Saída: JSON com `scanned/changed/errors/actions` e `manifestPath`. Nada é escrito.

## Aplicar (com backup + manifesto)
```bash
bun scripts/migrate-memory-v1.ts --apply
```

- Cria backup em `~/.local/share/opencode/agent-memory/migration-backups/<timestamp>/`.
- Gera manifesto JSON (`manifest-*-apply.json`) com hashes antes/depois.
- Idempotente: rodar de novo não reescreve o que já está normalizado.

## Rollback
- Copie os arquivos `.bak` do backup de volta para o store original (global/projeto).
- O manifesto indica o que foi alterado.

## Notas
- Journal não é reescrito.
- Blocos legados continuam legíveis; a migração só normaliza metadados.
- Se um bloco `inject:false` não tiver descrição, o dry-run/apply marca com `TODO` para você revisar.
