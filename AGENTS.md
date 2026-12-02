# AGENTS.md — `opencode-clef-guard`

Este repositório contém o plugin **`opencode-clef-guard`** para o **OpenCode v2** (`@opencode/plugin@^2.4.0`), que implementa um **Auto Mode** de avaliação de permissões usando o modelo de decisão **Clef (`clef:27b`)** da Cloudflare no **Ollama Cloud** (`POST https://ollama.com/v1/systemone`).

## Arquitetura do Projeto

| Arquivo | Responsabilidade |
| --- | --- |
| `src/index.ts` | Entrypoint do plugin (`Plugin.define({ id: "clef-guard" })`). Registra `permission.hook("evaluate")`, `session.hook("prompt")` e o comando `/clef`. |
| `src/config.ts` | Resolução de opções (`ctx.options` + env vars + `.env`), presets (`strict` / `balanced` / `permissive`) e filtragem de ações. |
| `src/prefilter.ts` | Guardrails determinísticos locais (latência zero) antes de chamar o Clef + análise de fronteira do workspace (`analyzeWorkspaceBoundary`). |
| `src/clef-client.ts` | Cliente HTTP para `POST https://ollama.com/v1/systemone` com 3 perguntas estruturadas (`decision`, `risk_level`, `boundary_or_secret_risk`), truncamento seguro (< 64 KiB) e redação de segredos. |
| `src/policy.ts` | Motor puro de decisão em 3 níveis (`allow` / `ask` / `deny`) com fallback *fail-safe* para `ask`. |
| `src/audit.ts` | Redação de segredos (`redactSecrets`), log JSONL em `~/.config/opencode/clef-guard.audit.jsonl` e ring buffer/contadores de sessão. |
| `src/cache.ts` | Cache TTL em memória apenas para vereditos `allow` idênticos dentro da mesma sessão e workspace. |
| `src/smoke.ts` | Smoke test ao vivo contra `https://ollama.com/v1/systemone` (`clef:27b`) para validar calibração e latência. |
| `src/test/*.test.ts` | Testes unitários e de integração usando `node:test` nativo do Node 22. |

## Comandos Essenciais

```bash
npm run typecheck   # tsc --noEmit (valida contra @opencode/plugin@2.4.3)
npm run build       # compila src/ -> dist/
npm test            # compila e executa node --test dist/test/*.test.js
npm run smoke       # executa smoke test real contra Ollama Cloud (usa .env)
opencode plugin list
opencode reload     # recarrega o plugin no serviço em background do OpenCode
```

## Invariantes Críticos e Armadilhas Conhecidas

1. **OpenCode v2 (`@opencode/plugin`) — NÃO migrar para `@opencode-ai/plugin` (v1):**
   - O plugin alvo é **OpenCode v2.4+** (`Plugin.define` + `ctx.permission.hook("evaluate", ...)`).
   - `@opencode/plugin` e `effect` devem permanecer em `peerDependencies` e `devDependencies`, **nunca** empacotados/bundled em runtime (o host do OpenCode injeta a instância compartilhada de `effect`).
   - Mantenha zero dependências externas de runtime (usar apenas APIs nativas do Node 22: `fetch`, `node:fs`, `node:path`, `node:crypto`, `node:os`).

2. **NUNCA sobrescrever `evalCtx.message` quando `effect === "ask"`:**
   - Na UI do OpenCode v2.4.3, preencher `evalCtx.message` em um pedido `ask` substitui o card nativo do comando por *"Nenhum detalhe adicional disponível"*, escondendo o comando que o usuário precisa revisar.
   - Só defina `evalCtx.message` quando `effect === "deny"` (motivo do bloqueio devolvido à IA). Para inspecionar o motivo de um `ask`, use `/clef log` ou `~/.config/opencode/clef-guard.audit.jsonl`.

3. **Sempre fail-safe para `"ask"`:**
   - Nunca lance exceção não tratada dentro de `permission.hook("evaluate")`.
   - Qualquer erro de rede, HTTP 4xx/5xx, timeout, chave ausente, resposta malformada ou baixa confiança deve manter `effect = "ask"`.
   - Respeite rigorosamente decisões estáticas anteriores: se `evalCtx.effect !== "ask"` (já resolvido como `"allow"` ou `"deny"` pelo `opencode.jsonc`), retorne imediatamente sem interferir.

4. **Modelo e Autenticação no Ollama Cloud:**
   - Chamando `https://ollama.com/v1/systemone` diretamente, o ID do modelo é **`clef:27b`** (confirmado via `/api/tags`). O alias `clef:cloud` é usado apenas ao passar por um daemon local do Ollama.
   - A resolução da chave em `src/config.ts` prioriza `.env` (raiz do plugin ou `~/.config/opencode/.env`) antes de `process.env.OLLAMA_API_KEY`, permitindo sobrescrever chaves antigas do shell.
   - **Nunca** leia, imprima ou commite o conteúdo de `.env` nem chaves reais; qualquer texto enviado ao Clef ou gravado no audit log deve passar por `redactSecrets()`.

5. **Isolamento de testes:**
   - Em testes unitários que chamam `queryClef` passando `deps.env`, o carregamento de `.env` é desabilitado automaticamente (`disableDotEnv: deps.env !== undefined`) para que a chave real do usuário em `.env` nunca interfira nos testes.

## Fluxo de Alterações

Sempre que alterar código em `src/`:
1. Rode `npm run typecheck && npm test` (todos os testes devem passar).
2. Se alterar critérios em `SYSTEM_ONE_QUESTIONS` ou limiares em `MODE_PRESETS`, rode `npm run smoke` para verificar a calibração real no `clef:27b`.
3. Rode `opencode reload` para aplicar o `dist/` atualizado no OpenCode em execução.
