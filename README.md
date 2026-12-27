# opencode-guard

ATENÇÃO: Este programa foi desenvolvido inteiramente por Inteligência Artificial (IA) para fins utilitários. Use por sua conta e risco.

Plugin para **OpenCode v2** (`@opencode/plugin@^2.4.0`) que avalia pedidos de permissão com um **modelo de decisão**. Você pode escolher um modelo compatível com o System One do Ollama Cloud ou com a [Decisions API do OpenRouter](https://openrouter.ai/docs/guides/features/decisions). O padrão continua sendo o Clef da Cloudflare (`clef:27b` no Ollama Cloud).

> **Já usava a versão com nomes "clef"?** O plugin agora é **OpenCode Guard** (`opencode-guard`) e o comando `/clef` virou `/guard`. Rode `git pull` e depois `./setup.sh`. Seu registro no `opencode.jsonc` continua valendo, e as variáveis `OPENCODE_CLEF_*` ainda são aceitas (se as duas existirem, `OPENCODE_GUARD_*` vale). O histórico novo vai para `opencode-guard.audit.jsonl`; o antigo (`clef-guard.audit.jsonl`) fica onde está. **Clef** continua sendo o nome dos modelos (`clef:27b`, `cloudflare/clef`).

Em vez de aprovar apenas comandos *read-only* ou liberar tudo indiscriminadamente, o `opencode-guard` avalia cada ação em tempo real em uma única passagem (*single forward pass*) para aprovar automaticamente fluxos normais de desenvolvimento/Docker local, pedir confirmação humana apenas quando há impacto externo/irreversível/sensível, e bloquear ações claramente perigosas.

## Como funciona

1. **Respeita suas regras estáticas** em `opencode.jsonc`: o que já resolve para `allow` ou `deny` não é alterado e não gera chamadas de rede.
2. **Explicações nativas + comando completo** (`explainCommands: true`):
   - Via `session.hook("context")`, instrui o modelo do OpenCode a preencher o campo `description` da tool de shell explicando **o que** o comando/script faz e **por quê**.
   - A tool de shell do OpenCode 2.6 não tem o campo `description`. O plugin o acrescenta só na definição que o modelo vê; o OpenCode descarta o campo antes de executar, então a tool em si não muda.
   - Via `tool.hook("execute.before")`, captura o comando completo antes de ser fatiado. A explicação é lida da chamada original em `session.context` e segue para o modelo de decisão como uma alegação a verificar.
   - **Conteúdo de scripts** (`includeScriptContents: true`): em comandos como `bash deploy.sh`, `node x.mjs` ou `./x.sh`, o plugin envia também o conteúdo do arquivo, com segredos redigidos. Arquivos que parecem guardar segredos (`*.env`, `*.pem`, etc.) não são enviados.
   - **Caminhos fora do workspace**: os caminhos literais citados em comandos de shell são informados ao modelo como contexto. Eles não forçam `ask` sozinhos.
3. **Quando uma ação cai em `ask`** (`shell`, `edit`, `mcp`, etc.):
   - **Prefilter determinístico local** (latência zero): bloqueia imediatamente padrões catastróficos (`rm -rf /`, `curl | bash`, `mkfs`, `dd of=/dev/...`, fork bombs) — inclusive em pipelines fatiados via `rawCommand` — e força `ask` para caminhos/comandos sensíveis (`~/.ssh`, `.env`, `sudo`, `git push --force`, `git reset --hard`).
   - **Fronteira de workspace**: edições fora do diretório do projeto nunca são auto-aprovadas.
   - **Cache curto de sessão (TTL)**: reutiliza aprovações (`allow`) idênticas recentes na mesma sessão e workspace.
   - **Avaliação estruturada** via System One (`/v1/systemone`) ou OpenRouter Decisions API (`/api/v1/decisions`). O plugin solicita três sinais em uma única chamada.
     - `decision` (`choice`: `allow` | `ask` | `deny` com probabilidades e confiança)
     - `risk_level` (`score` de `0` a `4`)
     - `boundary_or_secret_risk` (`noul` de `0` a `1`)
   - **Política de 3 níveis com *fail-safe* para `ask`**:
     - **`allow`**: aprovado automaticamente quando todos os sinais atendem aos limiares do preset (incluindo teto explícito de `P(deny)`).
     - **`deny`**: bloqueado automaticamente quando o modelo escolhe `deny` com alta confiança ou com risco crítico (devolve o motivo à IA). Se o modelo prefere `ask`, a nota de risco sozinha não bloqueia: quem decide é você.
     - **Comando incompleto nunca é aprovado sozinho**: se ele passa de 8.000 caracteres ou se um valor redigido pode esconder um comando, o resultado é no máximo `ask`.
     - **`ask`**: qualquer risco moderado/alto, incerteza, erro de rede, chave ausente ou timeout mantém o prompt manual nativo do OpenCode sem esconder o comando.

## Provedores (`ollama` | `openrouter`)

| Provedor | Endpoint padrão | Modelo padrão | Chave | Como avalia |
| --- | --- | --- | --- | --- |
| `ollama` *(padrão)* | `https://ollama.com/v1/systemone` | `clef:27b` | `OLLAMA_API_KEY` | O modelo de decisão recebe o estado e as três perguntas pela API System One. |
| `openrouter` | `https://openrouter.ai/api/v1/decisions` | `cloudflare/clef` | `OPENROUTER_API_KEY` | [Decisions API](https://openrouter.ai/docs/guides/features/decisions) nativa do OpenRouter: mesmo corpo (`model` + `state` + `questions`) e mesmas respostas tipadas do System One, servidas por um modelo de decisão. |

Detalhes do provedor `openrouter`:

- **Modelo de decisão, não modelo de chat**: nada de prompt, `chat/completions` ou parsing de JSON gerado. O plugin envia o `state` e as **mesmas 3 perguntas tipadas** (`choice`, `score`, `noul`) e o modelo responde com probabilidades em um único *forward pass*.
- **Modelos disponíveis** — A opção 4 de `./setup.sh modelo` consulta o [catálogo de modelos de decisão](https://openrouter.ai/api/v1/models?output_modalities=decisions) sem enviar chave ou dados do projeto. A lista inclui os modelos que aceitam texto e geram decisões. O catálogo não garante que cada modelo forneça todos os sinais exigidos pelo plugin.
- **Endpoint `systemone`**: o endpoint compatível com TypeSafe (`https://openrouter.ai/api/v1/systemone`) aceita o mesmo corpo; basta apontar `endpoint` para ele se preferir.
- **Mesma política, mesmo fail-safe**: prefilter, fronteira de workspace, cache e limiares do modo continuam valendo. Pergunta recusada (`type: "refusal"`), resposta `choice` sem `probabilities`/`confidence`, sinal faltando, erro HTTP (`400`/`404` = modelo que não é de decisão, `401` = chave inválida, `402` = sem créditos) ou timeout → `ask`.
- **Roteamento/privacidade opcional**: `openrouterProvider` é repassado como o objeto `provider` da requisição (ex.: `{ "zdr": true }` para só usar endpoints *Zero Data Retention*, ou `{ "data_collection": "deny" }`).
- **Atribuição opcional**: os headers `HTTP-Referer`/`X-OpenRouter-Title` do OpenRouter só são enviados se você configurar `openrouterSiteUrl`/`openrouterAppName`.
- **Custo**: o `usage.cost` devolvido pelo OpenRouter aparece no resumo do `npm run smoke`.

## Juízes que escrevem (modelos de conversa)

Além dos modelos de decisão, o plugin aceita modelos comuns de texto, como `anthropic/claude-haiku-5.5`. Basta usar o ID em `model`, em `/guard model <id>` ou em `./setup.sh modelo <id>`. No `setup.sh`, um ID no formato `organização/modelo` usa o OpenRouter e pede a `OPENROUTER_API_KEY`.

- **Detecção automática** (`judgeType: "auto"`): o plugin tenta a API de decisões. Se ela não conhece o modelo (HTTP 400/404), ele usa `/chat/completions` do mesmo provedor e lembra disso até o plugin recarregar.
- **Mesmos critérios e limiares**: o modelo recebe o mesmo estado e responde com um JSON curto. JSON inválido, incompleto ou cortado → `ask`.
- **Motivo por escrito**: a justificativa do juiz vai para o log e, em um bloqueio, para a IA, que pode tentar um caminho mais seguro.
- **Confiança menos precisa**: a confiança é declarada pelo próprio modelo, não medida como nos modelos de decisão.
- **Outros servidores**: um `endpoint` terminado em `/chat/completions` (formato OpenAI) sempre usa esse modo.

## Modos (`strict` | `balanced` | `permissive` | `auto`)

| Modo | Perfil | O que passa automaticamente |
| --- | --- | --- |
| `strict` | Cauteloso | Leituras, inspeções, testes simples (`risk <= 1.00`, `P(allow) >= 0.85`). |
| `balanced` *(padrão)* | **Auto Mode real** | Fluxo normal de dev e Docker local: edições/backups no workspace (inclusive via scripts inline `python3`/`node`), `docker exec`/`compose`/`pull`, `git commit`, testes/builds e HTTP local (`risk <= 1.50`, `P(allow) >= 0.62`, `P(deny) <= 0.10`). Pede confirmação em `git push`, migrações/writes em DB, `rm -rf src/`, APIs externas mutantes, `env` sem filtro e segredos. |
| `permissive` | Alta autonomia | Maior tolerância para operações locais limítrofes (`risk <= 1.90`, `P(allow) >= 0.52`), mantendo bloqueio de ações perigosas e confirmação em riscos claros/segredos. |
| `auto` | Quase não pergunta | Libera o que é seguro ou foi pedido pelo usuário. O resto volta para o assistente, em vez de virar uma pergunta (veja abaixo). |

### Como o modo `auto` funciona

1. **Seguro ou pedido por você**: passa direto. O juiz lê as suas 6 últimas mensagens, e só elas valem como autorização. O que o assistente afirma, ou o que ele escreve para um subagente, não conta.
2. **Duvidoso**: a ação não roda e o assistente recebe o que mudar (ex.: "renomeie em vez de apagar", "mostre só os nomes"). Ele tenta uma vez um caminho mais seguro.
3. **Ainda duvidoso**: ele deixa para o final e lista tudo o que ficou pendente numa mensagem só. Se você responder "pode", o juiz considera a lista autorizada. Nessa etapa um segundo modelo (`explainerModel`) escreve o motivo em detalhes; ele só explica, nunca libera. Ele vem ligado no OpenRouter e desligado no Ollama.
4. **Perigoso** (vazar senhas, destruir o sistema): bloqueado, mesmo que tenha sido pedido.
5. **Assistente travado** (3 tentativas seguidas ou 20 no total desde a sua última mensagem): aparece a pergunta normal do OpenCode.

Continuam sempre perguntando: `sudo`, mudanças em `~/.config/opencode` e os seus `extraAskPatterns`. Se o juiz falhar, aparece a pergunta do OpenCode. Se ele não responder às perguntas extras, valem as regras normais.

Regras amplas como `cat *` ou `webfetch *` também liberariam a leitura de chaves. No modo `auto`, leituras de arquivos conhecidos de segredo (`.env`, `~/.ssh`, `*.pem`, etc.) e links que parecem levar dados passam pelo juiz mesmo assim. É uma checagem por nome de arquivo e formato do link: não pega todos os casos.

O modo depende de `includeUserIntent: true`. Sem as suas mensagens o juiz não sabe o que foi pedido, e as ações duvidosas viram perguntas.

## Instalação e configuração

> **Instalando via agente de IA?** Basta pedir para o seu agente (OpenCode, Claude Code, Codex, etc.) ler e seguir o guia passo a passo em [`INSTALL.md`](./INSTALL.md).

### Requisitos

- **Node.js 22** ou mais novo, com `npm`
- **OpenCode 2.4** ou mais novo (sem ele, o `setup.sh` prepara e registra o plugin para quando você instalar)
- `bash` e `git`
- Uma chave de API do [Ollama Cloud](https://ollama.com/settings/keys) ou do [OpenRouter](https://openrouter.ai/settings/keys)

### Jeito rápido

```bash
git clone https://github.com/NestoLima1/opencode-guard.git
cd opencode-guard
./setup.sh
```

O OpenCode carrega o plugin direto dessa pasta, então não a apague nem mude de lugar depois de instalar. Se precisar mover, rode `./setup.sh` no lugar novo e confirme com `s` a substituição do registro antigo. Se a pasta antiga tinha um nome diferente de `opencode-guard` (ou `opencode-guard`) e não existe mais, apague a entrada dela na lista `plugins` do `opencode.jsonc`. Para atualizar, rode `git pull` e depois `./setup.sh`. Ao final, abra o OpenCode e digite `/guard status` para conferir.

Escolha o modelo que vai avaliar as permissões. O script pede a chave do provedor escolhido se ela ainda não estiver salva. **Enter** mantém o modelo atual ou usa `clef:27b` na primeira instalação.

| Opção | Modelo | Provedor | Chave |
| --- | --- | --- | --- |
| 1 | `clef:27b` | Ollama Cloud | `OLLAMA_API_KEY` |
| 2 | `cloudflare/clef` | OpenRouter | `OPENROUTER_API_KEY` |
| 3 | `cloudflare/clef-flash` | OpenRouter | `OPENROUTER_API_KEY` |
| 4 | Consultar o catálogo ou digitar um ID | OpenRouter | `OPENROUTER_API_KEY` |
| 5 | Digitar um ID compatível com System One | Ollama Cloud | `OLLAMA_API_KEY` |

Também dá para digitar o ID no menu principal. O formato `organização/modelo` seleciona o OpenRouter e `nome:tag` seleciona o Ollama. Se o ID do Ollama contiver `/`, use a opção 5 ou informe o provedor no comando. A entrada manual funciona mesmo se o catálogo estiver indisponível.

Para trocar depois, rode `./setup.sh modelo`. O script procura a pasta do plugin em `opencode.jsonc` e `opencode.json`. Se não encontrar um registro, oferece a instalação após a escolha do modelo. Confirme com `s` para instalar ou use Enter para cancelar.

**Já instalou por outra pasta ou pelo nome do pacote?** Tanto `./setup.sh install` quanto `./setup.sh modelo` mostram o registro anterior e a pasta atual. Se houver mais de um registro anterior, escolha qual quer substituir pelo número. Confirme com `s` para instalar a cópia atual e substituir apenas o registro escolhido. Pressione Enter ou digite `n` para cancelar sem alterar nada. Sem terminal, o script mantém a instalação anterior.

Ao confirmar, escolha o novo modelo ou pressione Enter para manter o anterior. O script salva um backup `.copia-*` ao lado do arquivo de configuração antes da troca. Ele preserva as demais opções e deixa a pasta antiga e seu `.env` intactos. Se a chave só existia nessa pasta, o script pode pedi-la de novo.

A escolha fica salva em `options.provider` e `options.model` do plugin. O modelo principal do OpenCode, os outros plugins e os comentários do JSONC ficam intactos. Confira a escolha com `/guard status` no OpenCode.

| Comando | O que faz |
| --- | --- |
| `./setup.sh` | Instala ou atualiza o plugin (o mesmo que `./setup.sh instalar`) |
| `./setup.sh instalar cloudflare/clef` | Instala com o modelo indicado pelo ID, sem abrir o menu |
| `./setup.sh modelo` | Abre o menu para trocar o modelo |
| `./setup.sh modelo liquid/d1.3` | Seleciona um modelo do OpenRouter pelo ID, sem consultar o catálogo |
| `./setup.sh modelo ollama clef:27b` | Indica explicitamente o provedor e o ID |
| `./setup.sh chave` | Troca a chave de API: pergunta se é do Ollama ou do OpenRouter e pede a nova sem mostrar na tela. Use `./setup.sh chave openrouter` (ou `chave ollama`) para ir direto. A troca vale na próxima ação avaliada, sem reiniciar o OpenCode |
| `./setup.sh desinstalar` | Tira o plugin da lista do OpenCode (guarda uma cópia do arquivo antes e não mexe em comentários nem em outros plugins), apaga `node_modules`/`dist` e pergunta se você quer apagar também as chaves do `.env` do plugin e o histórico de decisões |
| `./setup.sh ajuda` | Mostra como usar |

Sem terminal, use `./setup.sh instalar [provedor] <ID>` ou `./setup.sh modelo [provedor] <ID>` e defina a variável da chave do provedor caso ela ainda não esteja salva. Por exemplo, com `OPENROUTER_API_KEY` disponível no ambiente, rode `./setup.sh instalar cloudflare/clef`. Sem ID, a instalação mantém o modelo atual ou usa o padrão. As variáveis `OPENCODE_GUARD_PROVIDER` e `OPENCODE_GUARD_MODEL` no ambiente do OpenCode têm prioridade sobre o arquivo.

Se você fixou `endpoint` ou `apiKeyEnv` nas opções do plugin, revise essas opções antes de trocar de provedor. Para usar os dois serviços, guarde as chaves separadamente em `OLLAMA_API_KEY` e `OPENROUTER_API_KEY`. A chave genérica `OPENCODE_GUARD_API_KEY` no `.env` do plugin tem prioridade sobre ambas.

Para trocar só a chave sem terminal, use `OLLAMA_API_KEY=nova_chave ./setup.sh chave` ou `OPENROUTER_API_KEY=nova_chave ./setup.sh chave openrouter`. Nesse modo, `desinstalar` não apaga as chaves nem o histórico.

### 1. Instalar dependências e compilar

```bash
npm install
npm run build
```

### 2. Configurar a chave do provedor

Copie o arquivo de exemplo e adicione a chave do provedor que você vai usar:

```bash
cp .env.example .env
# Ollama Cloud (padrão): preencha OLLAMA_API_KEY=...       (https://ollama.com/settings/keys)
# OpenRouter:            preencha OPENROUTER_API_KEY=...   (https://openrouter.ai/settings/keys)
```

> O plugin lê automaticamente o `.env` da **pasta do plugin** (não o do projeto em que você está trabalhando) ou o `~/.config/opencode/.env`, com prioridade sobre as variáveis de ambiente do shell. Nunca commite `.env`.

### 3. Registrar no OpenCode (`~/.config/opencode/opencode.jsonc`)

```jsonc
{
  "plugins": [
    {
      "package": "/caminho/para/opencode-guard",
      "options": {
        "model": "clef:27b",
        "mode": "balanced"
      }
    }
  ]
}
```

Para usar o **OpenRouter** como juiz:

```jsonc
{
  "plugins": [
    {
      "package": "/caminho/para/opencode-guard",
      "options": {
        "provider": "openrouter",
        "model": "cloudflare/clef", // qualquer modelo de decisão do OpenRouter (ex.: "cloudflare/clef-flash")
        "mode": "balanced"
        // "openrouterProvider": { "zdr": true } // opcional: roteamento/privacidade do OpenRouter
      }
    }
  ]
}
```

Recarregue o OpenCode para aplicar:

```bash
opencode reload
```

## Opções suportadas

| Opção | Padrão | Descrição |
| --- | --- | --- |
| `enabled` | `true` | Ativa/desativa o plugin (`OPENCODE_GUARD_ENABLED`) |
| `mode` | `"balanced"` | Preset de rigor: `"strict"`, `"balanced"`, `"permissive"` ou `"auto"` (`OPENCODE_GUARD_MODE`) |
| `provider` | `"ollama"` | Backend de avaliação: `"ollama"` (System One) ou `"openrouter"` (`OPENCODE_GUARD_PROVIDER`) |
| `model` | *(do provedor)* | ID do modelo de decisão (`OPENCODE_GUARD_MODEL`). O Ollama usa `clef:27b` por padrão e o OpenRouter usa `cloudflare/clef`. O alias `clef:cloud` exige o daemon local do Ollama. |
| `judgeType` | `"auto"` | Tipo de juiz: `"auto"`, `"decision"` (só API de decisões) ou `"chat"` (modelo que escreve) (`OPENCODE_GUARD_JUDGE_TYPE`) |
| `endpoint` | *(do provedor)* | `ollama`: `"https://ollama.com/v1/systemone"`. `openrouter`: `"https://openrouter.ai/api/v1/decisions"` (ou `.../api/v1/systemone`) (`OPENCODE_GUARD_ENDPOINT`) |
| `apiKeyEnv` | *(do provedor)* | Variável com a chave: `"OLLAMA_API_KEY"` ou `"OPENROUTER_API_KEY"` (`OPENCODE_GUARD_API_KEY` sobrescreve qualquer uma) |
| `openrouterSiteUrl` | — | Opcional: enviado como `HTTP-Referer` (atribuição no OpenRouter) |
| `openrouterAppName` | — | Opcional: enviado como `X-OpenRouter-Title` (atribuição no OpenRouter) |
| `openrouterProvider` | — | Opcional: objeto de roteamento do OpenRouter enviado como `provider` (ex.: `{ "zdr": true }` ou `{ "data_collection": "deny" }`) |
| `envFile` | `./.env` (automático) | Caminho opcional de arquivo `.env` |
| `timeoutMs` | `8000` | Timeout por avaliação em ms; se estourar, cai em `ask` (`OPENCODE_GUARD_TIMEOUT_MS`) |
| `actions` | `["*"]` | Ações avaliadas (ex: `["shell", "edit"]` ou `["*"]`) |
| `ignoreActions` | `[]` | Ações sempre mantidas em `ask` |
| `includeUserIntent` | `true` | Inclui o último prompt do usuário (truncado e redigido) no contexto enviado ao modelo de decisão. No modo `auto`, inclui as 6 últimas mensagens e o texto do assistente antes da última |
| `explainCommands` | `true` | Instrui o modelo do OpenCode a explicar o que cada comando faz e por quê na `description` (`OPENCODE_GUARD_EXPLAIN_COMMANDS`) |
| `includeScriptContents` | `true` | Envia ao provedor o conteúdo redigido dos scripts que o comando executa (até 3 arquivos, com início e fim de cada um). Use `false` para enviar só o comando |
| `explainerModel` | `"anthropic/claude-haiku-5.5"` no OpenRouter, `false` no Ollama | Modo `auto`: modelo de conversa que explica uma ação segurada pela segunda vez. Recebe os mesmos dados enviados ao juiz. Use `false` para desativar |
| `cacheTtlMs` | `60000` | TTL do cache de aprovações idênticas na sessão (`0` desativa). Editar um script invalida a aprovação dele |
| `auditLogPath` | `"~/.config/opencode/opencode-guard.audit.jsonl"` | Caminho do log JSONL de auditoria (`false` desativa) |
| `thresholds` | *(do preset)* | Override fino de limiares (`minAllowProbability`, `minAllowConfidence`, `maxAllowRiskScore`, `maxSecretRisk`, `maxAllowDenyProbability`, etc.). No modo `auto`, só os `minDeny*` valem para ações com as respostas extras |
| `extraDenyPatterns` | `[]` | Regex extras que sempre resultam em `deny` |
| `extraAskPatterns` | `[]` | Regex extras que sempre forçam `ask` |

## Comandos em tempo real (`/guard`)

Dentro de qualquer sessão do OpenCode:

- `/guard status` — exibe estado atual, modo, modelo, `explain` e contadores da sessão
- `/guard on` / `/guard off` — liga ou pausa o auto-guard sem reiniciar
- `/guard strict` | `/guard balanced` *(ou `/guard balance`)* | `/guard permissive` | `/guard auto` — troca o modo ao vivo (também aceita `/guard mode <modo>`)
- `/guard explain on` / `/guard explain off` — ativa ou desativa a instrução de explicação de comandos
- `/guard provider <ollama|openrouter> [modelo]` — troca o provedor ao vivo (ex.: `/guard provider openrouter cloudflare/clef-flash`); restaura modelo/endpoint/chave de cada provedor ao alternar
- `/guard model <id>` — troca o modelo de decisão do provedor ativo na sessão atual
- `/guard cache clear` — limpa o cache de aprovações da sessão
- `/guard log [N]` — exibe as últimas decisões registradas na sessão (incluindo `why="..."` quando presente)
- `/guard resumo` — no modo `auto`, mostra o que foi liberado, segurado, bloqueado e perguntado desde a sua última mensagem

## Arquitetura

| Arquivo | Responsabilidade |
| --- | --- |
| `src/index.ts` | Entrypoint (`Plugin.define`), hooks (`permission.evaluate`, `session.prompt`, `session.context`, `tool.execute.before/after`) e comando `/guard` |
| `src/config.ts` | Resolução de opções, presets (`strict`/`balanced`/`permissive`/`auto`) e leitura segura de `.env` |
| `src/prefilter.ts` | Guardrails determinísticos locais e verificação de fronteira do workspace |
| `src/clef-client.ts` | `queryClef` (despacha por provedor), cliente HTTP para `POST /v1/systemone` e montagem do estado com redação/truncamento seguro |
| `src/openrouter-client.ts` | Cliente da Decisions API do OpenRouter (`POST /api/v1/decisions`): mesmo corpo/respostas do System One, tratamento de recusas, respostas sem probabilidades e erros HTTP |
| `src/chat-client.ts` | Juízes de conversa: prompt, chamada a `/chat/completions` e conversão do JSON para o formato das políticas |
| `src/questions.ts` | As 3 perguntas estruturadas (`decision`, `risk_level`, `boundary_or_secret_risk`) compartilhadas pelos provedores, e as 6 perguntas extras do modo `auto` |
| `src/auto.ts` | Modo `auto`: decisão a partir das respostas extras, contagem de tentativas, mensagens ao assistente e leitura das mensagens do usuário |
| `src/shell-context.ts` | Contexto extra de comandos de shell: conteúdo dos scripts executados e caminhos citados fora do workspace |
| `src/policy.ts` | Motor puro de decisão em 3 níveis (`allow` / `ask` / `deny`) |
| `src/audit.ts` | Redação de segredos (`redactSecrets`), log JSONL e estatísticas de sessão |
| `src/cache.ts` | Cache TTL em memória apenas para decisões `allow` na mesma sessão/workspace |
| `src/smoke.ts` | Suíte de calibração ao vivo (Ollama Cloud ou OpenRouter Decisions) com cenários reais de `allow`, `ask` e `deny` |

## Desenvolvimento e testes

```bash
npm run typecheck   # tsc --noEmit
npm run build       # compila src/ -> dist/
npm test            # compila e executa os testes unitários/integração (node:test)
npm run smoke       # calibração ao vivo contra Ollama Cloud (usa .env)
OPENCODE_GUARD_PROVIDER=openrouter npm run smoke  # calibração ao vivo via OpenRouter Decisions API (cloudflare/clef)
OPENCODE_GUARD_PROVIDER=openrouter OPENCODE_GUARD_MODEL=liquid/d1.3 npm run smoke  # avalia outro modelo
npm run smoke -- --metade  # só metade dos cenários, para gastar menos
npm run smoke -- --auto    # cenários usados para calibrar o modo auto
npm run smoke -- --auto --final  # cenários do modo auto que não foram usados nos ajustes
```

## Segurança e privacidade

- **Zero dependências externas de runtime**: usa apenas APIs nativas do Node 22 (`fetch`, `node:fs`, `node:path`, `node:crypto`, `node:os`).
- **Redação de segredos**: tokens (`Bearer`, `sk-...`/`sk-or-...`, `ghp_...`, `AKIA...`, `*_API_KEY=...`, `*_TOKEN=...`, etc.) são redigidos antes de enviar ao provedor (Ollama Cloud ou OpenRouter) e antes de gravar no audit log.
- **Scripts enviados ao provedor**: com `includeScriptContents` ativo, o conteúdo dos scripts executados sai da máquina. A redação cobre formatos conhecidos de segredo, mas não garante encontrar todos. Desative a opção se os seus scripts tiverem senhas em formatos incomuns.
- **Auditoria do contexto**: cada linha do log traz `mode` e `context` (se havia explicação e comando completo, quantos scripts foram lidos e se algo ficou oculto).
- **Fail-safe**: qualquer falha de rede, timeout ou resposta inesperada sempre cai em `ask`.
