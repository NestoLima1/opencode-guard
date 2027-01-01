# Guia de Instalação do `opencode-guard` (para Agentes de IA)

Este arquivo instrui **agentes de IA** (OpenCode, Claude Code, Codex, etc.) a instalar e configurar o plugin **`opencode-guard`** na máquina do usuário que clonou este repositório.

O `opencode-guard` é um plugin de **Auto Mode** para o **OpenCode v2 (`>= 2.4.0`)**. Ele avalia pedidos de permissão (`ask`) com modelos de decisão compatíveis com o System One do Ollama Cloud ou com a Decisions API do OpenRouter.

---

## Regras de Segurança Antes de Começar

- **Nunca** leia em voz alta, imprima no terminal, grave em logs ou commite chaves reais de API (`.env`, `OLLAMA_API_KEY` ou `OPENROUTER_API_KEY`).
- **Nunca** sobrescreva o `~/.config/opencode/opencode.jsonc` inteiro do usuário — sempre leia o arquivo atual e faça edição cirúrgica preservando comentários, plugins e regras existentes.
- **Nunca** altere as regras `"permissions"` existentes do usuário sem perguntar antes.

---

## Passo a Passo de Instalação

### 1. Verificar pré-requisitos

Execute os comandos abaixo para confirmar o ambiente:

```bash
node -v            # requer Node.js >= 22 (fetch nativo + node:test)
opencode --version # requer OpenCode v2.4.0+
pwd                # anote o caminho absoluto deste repositório
```

Se `node` for `< 22` ou o `opencode` não for v2.4+, avise o usuário antes de prosseguir.

### 2. Instalar dependências e compilar

Na raiz deste repositório:

```bash
npm install
npm run build
npm test
```

Confirme que `dist/index.js` foi gerado e que todos os testes unitários passaram.

### 3. Escolher o provedor e configurar a chave da API (`.env`)

Confira qual provedor e modelo de decisão o usuário quer usar.

| Provedor | Opção `"provider"` | Chave | Onde gerar |
| --- | --- | --- | --- |
| Ollama Cloud (System One, padrão `clef:27b`) | `"ollama"` (ou omitir) | `OLLAMA_API_KEY` | <https://ollama.com/settings/keys> |
| OpenRouter (Decisions API, padrão `cloudflare/clef`) | `"openrouter"` | `OPENROUTER_API_KEY` | <https://openrouter.ai/settings/keys> |

O plugin procura a chave automaticamente nesta ordem:
1. `.env` na raiz deste repositório (recomendado)
2. `~/.config/opencode/.env`
3. Variável de ambiente (`OLLAMA_API_KEY` / `OPENROUTER_API_KEY`) no shell

Procedimento:
1. Verifique apenas se `.env` já existe (sem imprimir seu conteúdo):
   ```bash
   test -f .env && echo "existe" || echo "ausente"
   ```
2. Se `.env` não existir, crie a partir do modelo:
   ```bash
   cp .env.example .env
   ```
3. Peça ao usuário para gerar a chave do provedor escolhido e colar em `.env` no formato:
   ```env
   OLLAMA_API_KEY=sua_chave_aqui
   # ou, para o OpenRouter:
   OPENROUTER_API_KEY=sua_chave_aqui
   ```
   > Use um ID compatível com a API de decisão do provedor. No OpenRouter, a opção 4 de `./setup.sh modelo` consulta o catálogo público sem enviar a chave. O plugin precisa das respostas `choice` com probabilidades e confiança, `score` e `noul`. Se faltar algum dos 3 sinais base (`choice` com probabilidades, `score`, `noul`), a resposta é recusada e cai no fail-safe (`ask`, ou segurança suave no `auto`). Se faltar só alguma das 6 perguntas extras do modo `auto`, o plugin busca só as que faltaram e mantém a política do `auto` (não volta a perguntar por `risk > 1.9`). No Ollama, o alias `clef:cloud` exige um daemon local.

### 4. Registrar o plugin no OpenCode (`~/.config/opencode/opencode.jsonc`)

1. Procure o plugin em `~/.config/opencode/opencode.jsonc` e `~/.config/opencode/opencode.json`. Se já houver um registro pelo nome do pacote ou por outra pasta, evite duplicá-lo. O comando `./setup.sh install` mostra o registro anterior e a pasta atual. O usuário pode confirmar a substituição com `s` no terminal ou pressionar Enter para cancelar. A troca preserva as opções e cria um backup. A pasta anterior e seu `.env` ficam intactos.
2. Se ainda não houver registro, adicione a entrada abaixo dentro do array `"plugins"` (criando `"plugins": [...]` se ainda não existir), substituindo `<CAMINHO_ABSOLUTO_DO_REPO>` pela saída de `pwd` do Passo 1:

```jsonc
{
  "plugins": [
    {
      "package": "<CAMINHO_ABSOLUTO_DO_REPO>",
      "options": {
        "model": "clef:27b",
        "mode": "balanced"
      }
    }
  ]
}
```

   Em `options`, use o `provider` e o `model` escolhidos. Por exemplo, para o OpenRouter, use `"provider": "openrouter"` e `"model": "liquid/d1.3"`.

3. **Atenção às regras `"permissions"`**:
   - O `opencode-guard` **só avalia ações que caem em `"ask"`**. Ele respeita estritamente o que já está configurado como `"allow"` ou `"deny"`.
   - Se o usuário ainda não tiver regras de permissão (ou quiser o comportamento recomendado de Auto Mode), **pergunte** se ele quer adicionar um bloco base em `"permissions"` deixando ferramentas de leitura (`read`, `glob`, `grep`, `webfetch`, `websearch`, `ls *`, `git status *`, etc.) em `"allow"` e `"edit"` / `"shell"` em `"ask"` para serem avaliadas pelo modelo escolhido.

### 5. Recarregar o OpenCode e validar

Aplique a configuração no serviço em execução:

```bash
opencode reload
```

Se o usuário já tiver preenchido a chave real em `.env`, você pode opcionalmente rodar o teste de calibração ao vivo contra o Ollama Cloud:

```bash
npm run smoke
```

### 6. Orientar o usuário após instalar

Informe ao usuário que ele já pode controlar o plugin ao vivo dentro de qualquer sessão do OpenCode com os comandos:

- `/guard status` — verifica se o plugin está `ON`, o modo ativo, se a API key foi detectada e as estatísticas da sessão
- `/guard strict` | `/guard balanced` | `/guard permissive` | `/guard auto` — alterna o rigor ao vivo e salva no `.env` do plugin (continua valendo após reiniciar; também aceita `/guard balance` ou `/guard mode <modo>`)
- `/guard explain on` / `/guard explain off` — ativa/desativa a instrução para o modelo explicar o que cada comando faz e por quê
- `/guard provider <ollama|openrouter> [modelo]` — troca o provedor de avaliação ao vivo
- `/guard on` / `/guard off` — liga ou pausa o Auto Mode sem reiniciar o OpenCode
- `/guard log` — mostra as últimas decisões (ou inspecionar `~/.config/opencode/opencode-guard.audit.jsonl`)

O `setup.sh` também permite gerenciar a instalação pelo terminal.

- `./setup.sh modelo` — escolhe e salva o modelo de decisão do plugin. Enter mantém a escolha atual.
- `./setup.sh modo <strict|balanced|permissive|auto>` — salva o modo no `.env` (`./setup.sh modo padrao` remove a escolha salva)
- `./setup.sh chave` — troca a chave de API (pergunta se é do Ollama ou do OpenRouter, sem mostrar a chave na tela)
- `./setup.sh desinstalar` — tira o plugin do OpenCode e apaga os arquivos gerados pela instalação

---

## Trocar o modelo, o modo, a chave ou desinstalar (pedido do usuário)

- **Trocar o modelo** — use `./setup.sh modelo <provedor> <ID>`, por exemplo `./setup.sh modelo openrouter liquid/d1.3` ou `./setup.sh modelo ollama clef:27b`. O script salva a escolha nas opções do plugin e tenta recarregar o OpenCode. Na primeira instalação, use `./setup.sh instalar <provedor> <ID>`. Se faltar a chave, peça ao usuário para executar o comando no próprio terminal.
- **Trocar o modo de forma persistente:** rode `./setup.sh modo auto` (ou `strict`, `balanced`, `permissive`, `padrao`). Ele grava `OPENCODE_GUARD_MODE` no `.env` do plugin e recarrega o OpenCode. `/guard auto` dentro do OpenCode faz o mesmo.
- **Trocar a chave:** peça para o **usuário** rodar `./setup.sh chave` no terminal dele (a chave é digitada sem aparecer na tela). Não peça para ele colar a chave no chat. Se o usuário fizer questão de que você rode, use `OLLAMA_API_KEY=nova_chave ./setup.sh chave` ou `OPENROUTER_API_KEY=nova_chave ./setup.sh chave openrouter`, sem imprimir nem registrar a chave.
- **Desinstalar:** rode `./setup.sh desinstalar`. Sem terminal interativo, ele tira o plugin do OpenCode e apaga `node_modules`/`dist`, mas **mantém** o `.env` com as chaves e o histórico de decisões. Pergunte ao usuário antes de apagar esses arquivos.

---

## Troubleshooting Rápido

- **Comando `/guard` não aparece no OpenCode:** confirme que `dist/index.js` existe (`npm run build`), que `"package"` em `~/.config/opencode/opencode.jsonc` aponta para o caminho absoluto da raiz do repo, e rode `opencode reload`.
- **Tudo continua pedindo aprovação manual (`ask`):** rode `/guard status` no OpenCode e confira se `mode=` é o que você espera (sem persistência antiga, o padrão era `balanced`; agora `/guard auto` e `./setup.sh modo auto` persistem em `OPENCODE_GUARD_MODE` no `.env`). Se mostrar `MISSING` na API key, erro `401`/`402` (chave/créditos) ou `errors` crescendo com `ask`, verifique a chave no `.env` e a conectividade com o endpoint do provedor (`https://ollama.com/v1/systemone` ou `https://openrouter.ai/api/v1/decisions`). No modo `auto`, timeouts e HTTP `429`/`5xx` NÃO geram `ask` direto: seguram a ação e avisam uma vez a cada queda; quem insiste em perguntar no `auto` costuma estar em outro modo (confira `/guard status`). Para ver os motivos exatos (`source`, `step` `redo`/`defer`/`prompt`/`block` e `signals`), inspecione `~/.config/opencode/opencode-guard.audit.jsonl`. No OpenRouter, erros HTTP `402` indicam falta de créditos e `400`/`404` costumam indicar que o `model` não é um modelo de decisão (liste com `GET https://openrouter.ai/api/v1/models?output_modalities=decisions`).
- **Quer ajustar o rigor ou padrões específicos:** o usuário pode configurar `mode`, `thresholds`, `extraAskPatterns`, `extraDenyPatterns`, `actions` e `ignoreActions` em `"options"` no `opencode.jsonc` (veja todas as opções no `README.md`).
