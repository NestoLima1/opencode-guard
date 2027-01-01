#!/usr/bin/env bash
#
# Instala, configura ou desinstala o plugin OpenCode Guard no OpenCode.
#
# Como usar (dentro da pasta do plugin):
#   ./setup.sh                    instala ou atualiza o plugin
#   ./setup.sh modelo             escolhe o modelo de decisão do plugin
#   ./setup.sh modelo liquid/d1.3             usa um modelo de decisão do OpenRouter
#   ./setup.sh modelo ollama nome:tag         usa um modelo compatível com System One
#   ./setup.sh modo auto                      salva o modo no .env (vale depois de reiniciar)
#   ./setup.sh chave              troca a chave de API (do Ollama ou do OpenRouter)
#   ./setup.sh chave openrouter   troca direto a chave do OpenRouter (ou: chave ollama)
#   ./setup.sh desinstalar        tira o plugin do OpenCode
#   ./setup.sh ajuda              mostra como usar
#
# Instalar:
#   Se o OpenCode já usa outra instalação, confirme se quer trocar o registro.
#   Escolha o modelo de decisão ou aperte Enter para manter o padrão ou a escolha anterior.
#   1. Confere se o computador tem o Node.js 22 (ou mais novo).
#   2. Instala e prepara o plugin.
#   3. Pede a chave do provedor, só se ela ainda não estiver salva.
#   4. Coloca o plugin na lista do OpenCode (guarda uma cópia do arquivo antes).
#   5. Recarrega o OpenCode.
#
# Trocar a chave:
#   Pergunta de qual serviço é a chave e salva a nova no .env do plugin.
#   Sem terminal para perguntar (ex.: agente de IA), use a variável:
#     OLLAMA_API_KEY=nova_chave ./setup.sh chave
#     OPENROUTER_API_KEY=nova_chave ./setup.sh chave openrouter
#
# Desinstalar:
#   1. Tira o plugin da lista do OpenCode (guarda uma cópia do arquivo antes).
#   2. Apaga os arquivos que a instalação criou (node_modules e dist) e, se você
#      quiser, as chaves salvas e o histórico de decisões.
#   3. Recarrega o OpenCode.
#
# Nenhum modo muda outras configurações suas, e todos podem ser rodados de novo
# quantas vezes você quiser.

if [ -z "${BASH_VERSION:-}" ]; then exec bash "$0" "$@"; fi
set -euo pipefail

NOME="OpenCode Guard"
DICA_FINAL="Abra o OpenCode e digite /guard status para conferir."

PASTA="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PASTA_OPENCODE="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
CHAVE_DO_PLUGIN="$PASTA/.env"
CHAVE_GERAL="$HOME/.config/opencode/.env"
HISTORICO="$HOME/.config/opencode/opencode-guard.audit.jsonl"
# Histórico gravado pelas versões com o nome antigo do plugin.
HISTORICO_ANTIGO="$HOME/.config/opencode/clef-guard.audit.jsonl"

etapa() { printf '\n%s\n' "$1"; }
ok()    { printf '  ✓ %s\n' "$1"; }
aviso() { printf '  ! %s\n' "$1"; }
falha() { printf '\n  ✗ %s\n\n' "$1" >&2; exit 1; }

# Roda um comando sem poluir a tela. Só mostra o que ele escreveu se der errado.
silencioso() {
  local registro
  registro="$(mktemp)"
  if "$@" >"$registro" 2>&1; then
    rm -f "$registro"
    return 0
  fi
  cat "$registro" >&2
  rm -f "$registro"
  return 1
}

# Diz se dá para fazer perguntas para a pessoa (se tem um terminal aberto).
tem_terminal() { { : </dev/tty; } 2>/dev/null; }

# Faz uma pergunta de sim ou não. Só "s" ou "sim" contam como sim.
confirmar() {
  local resposta=""
  printf '%s' "$1"
  IFS= read -r resposta </dev/tty || resposta=""
  case "$(printf '%s' "$resposta" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" in
    s | sim | y | yes) return 0 ;;
  esac
  return 1
}

# Separa o nome do serviço da chave: "ollama" ou "openrouter" (nada, se não conhecer).
provedor_valido() {
  case "$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')" in
    ollama | ollama-cloud | systemone) echo "ollama" ;;
    openrouter | open-router | or) echo "openrouter" ;;
  esac
}

# Preenche VAR_DA_CHAVE, NOME_DO_SERVICO e SITE_DA_CHAVE para o serviço escolhido.
dados_do_provedor() {
  case "$1" in
    openrouter)
      VAR_DA_CHAVE="OPENROUTER_API_KEY"
      NOME_DO_SERVICO="OpenRouter"
      SITE_DA_CHAVE="https://openrouter.ai/settings/keys"
      ;;
    *)
      VAR_DA_CHAVE="OLLAMA_API_KEY"
      NOME_DO_SERVICO="Ollama"
      SITE_DA_CHAVE="https://ollama.com/settings/keys"
      ;;
  esac
}

# Mostra a chave guardada num arquivo .env (nada, se não tiver).
# $1 = arquivo, $2 = nome da variável (OLLAMA_API_KEY, se não disser).
ler_chave() {
  local variavel="${2:-OLLAMA_API_KEY}"
  [ -f "$1" ] || return 0
  grep -E "^[[:space:]]*(export[[:space:]]+)?${variavel}[[:space:]]*=" "$1" 2>/dev/null \
    | tail -n 1 \
    | sed -E -e 's/^[^=]*=//' -e 's/^[[:space:]]+//' -e 's/[[:space:]]+$//' \
             -e 's/^"(.*)"$/\1/' -e "s/^'(.*)'\$/\\1/" \
    || true
}

# Chave própria do plugin, que passa na frente das outras (aceita o nome antigo).
# $1 = arquivo .env. Mostra o nome da variável encontrada (nada, se não tiver).
variavel_da_chave_propria() {
  local nome
  for nome in OPENCODE_GUARD_API_KEY OPENCODE_CLEF_API_KEY; do
    if [ -n "$(ler_chave "$1" "$nome")" ]; then echo "$nome"; return 0; fi
  done
}

# Uma chave vazia, com espaço ou o texto de exemplo não contam como chave.
chave_valida() {
  case "$1" in
    "" | *your_*_api_key_here* | *sua_chave_aqui* | *[[:space:]]*) return 1 ;;
  esac
  return 0
}

# Salva (ou apaga, quando $2 é vazio) uma variável no .env do plugin, mantendo o resto do arquivo.
# $1 = nome da variável, $2 = valor.
salvar_variavel() {
  local variavel="$1" resto=""
  if [ -f "$CHAVE_DO_PLUGIN" ]; then
    chmod 600 "$CHAVE_DO_PLUGIN"
    if [ "$variavel" = "OPENCODE_GUARD_MODE" ]; then
      resto="$(grep -vE "^[[:space:]]*(export[[:space:]]+)?(OPENCODE_GUARD_MODE|OPENCODE_CLEF_MODE)[[:space:]]*=" "$CHAVE_DO_PLUGIN" || true)"
    else
      resto="$(grep -vE "^[[:space:]]*(export[[:space:]]+)?${variavel}[[:space:]]*=" "$CHAVE_DO_PLUGIN" || true)"
    fi
  fi
  (
    umask 077
    {
      if [ -n "$resto" ]; then printf '%s\n' "$resto"; fi
      if [ -n "$2" ]; then printf '%s=%s\n' "$variavel" "$2"; fi
    } >"$CHAVE_DO_PLUGIN"
  )
  chmod 600 "$CHAVE_DO_PLUGIN"
}

salvar_chave() {
  salvar_variavel "$1" "$2"
}

# Pede a chave sem mostrar na tela e deixa a resposta em CHAVE_DIGITADA.
# Com $1 = "pode_cancelar", apertar Enter sem colar nada cancela (CHAVE_DIGITADA fica vazia).
perguntar_chave() {
  local chave=""
  CHAVE_DIGITADA=""
  while :; do
    printf '  Cole a chave aqui e aperte Enter (ela não aparece na tela): '
    IFS= read -rs chave </dev/tty || chave=""
    printf '\n'
    chave="$(printf '%s' "$chave" | tr -d '[:space:]')"
    if chave_valida "$chave"; then
      CHAVE_DIGITADA="$chave"
      return 0
    fi
    if [ "${1:-}" = "pode_cancelar" ]; then
      [ -z "$chave" ] && return 0
      aviso "Não recebi uma chave válida. Tente de novo (ou aperte Enter sem colar nada para cancelar)."
    else
      aviso "Não recebi uma chave válida. Tente de novo (ou aperte Ctrl+C para sair)."
    fi
  done
}

# Recarrega o OpenCode, se ele estiver instalado.
recarregar_opencode() {
  if command -v opencode >/dev/null 2>&1 && opencode reload >/dev/null 2>&1; then
    ok "OpenCode recarregado"
  else
    aviso "Se o OpenCode estiver aberto, feche e abra de novo para a mudança aparecer."
  fi
}

mostrar_ajuda() {
  cat <<AJUDA
Plugin $NOME para o OpenCode

Como usar (dentro da pasta do plugin):
  ./setup.sh                           instala ou atualiza o plugin
  ./setup.sh instalar [provedor] [ID]  instala com o modelo escolhido
  ./setup.sh modo auto                deixa no modo auto também depois de reiniciar o OpenCode
  ./setup.sh modelo [provedor] [ID]    escolhe ou troca o modelo de decisão
  ./setup.sh modo [MODO]              escolhe e salva o modo (strict, balanced, permissive, auto ou padrao)
  ./setup.sh chave [provedor]          troca a chave do Ollama ou do OpenRouter
  ./setup.sh desinstalar               tira o plugin do OpenCode
  ./setup.sh ajuda                     mostra esta ajuda

Modelos de decisão
  OpenRouter   organização/modelo (opção 4 para consultar o catálogo)
  Ollama       nome:tag ou ollama ID (compatível com System One)
  Modelos de conversa também servem (ex.: anthropic/claude-haiku-5.5)
  Enter mantém a escolha atual. Na primeira instalação o padrão é clef:27b.

Instalação anterior
  Se o OpenCode usa outra cópia, confirme com s para usar esta pasta.
  Enter cancela a substituição. A pasta antiga e as chaves dela ficam intactas.

Exemplos sem terminal interativo
  OPENROUTER_API_KEY=sua_chave ./setup.sh instalar cloudflare/clef
  ./setup.sh modelo liquid/d1.3
  ./setup.sh modelo ollama clef:27b
  OLLAMA_API_KEY=nova_chave ./setup.sh chave
  OPENROUTER_API_KEY=nova_chave ./setup.sh chave openrouter
AJUDA
}

# =============================================================================
# Instalar
# =============================================================================
preparar_plugin() {
  printf 'Configurando o plugin %s no OpenCode\n' "$NOME"

  # 1. Conferir o computador ---------------------------------------------------
  etapa "1/5 · Conferindo o computador"
  command -v node >/dev/null 2>&1 \
    || falha "O Node.js não está instalado. Instale a versão 22 ou mais nova (https://nodejs.org) e rode este script de novo."
  command -v npm >/dev/null 2>&1 \
    || falha "O npm não foi encontrado. Ele vem junto com o Node.js: reinstale o Node.js (https://nodejs.org) e rode de novo."
  local versao_node
  versao_node="$(node -p 'process.versions.node')"
  [ "${versao_node%%.*}" -ge 22 ] \
    || falha "Seu Node.js é a versão $versao_node, mas o plugin precisa da 22 ou mais nova. Atualize em https://nodejs.org e rode de novo."
  ok "Node.js $versao_node"

  local versao_oc="" maior menor
  if command -v opencode >/dev/null 2>&1; then
    versao_oc="$(opencode --version 2>/dev/null | grep -Eo '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n 1 || true)"
    if [ -n "$versao_oc" ]; then
      maior="${versao_oc%%.*}"
      menor="${versao_oc#*.}"
      menor="${menor%%.*}"
      if [ "$maior" -lt 2 ] || { [ "$maior" -eq 2 ] && [ "$menor" -lt 4 ]; }; then
        falha "Seu OpenCode é a versão $versao_oc, mas o plugin precisa da 2.4 ou mais nova. Atualize o OpenCode e rode de novo."
      fi
      ok "OpenCode $versao_oc"
    else
      ok "OpenCode encontrado"
    fi
  else
    aviso "Não achei o OpenCode neste computador. Vou deixar tudo pronto para quando você instalar."
  fi

  # 2. Instalar o plugin -------------------------------------------------------
  etapa "2/5 · Instalando o plugin"
  cd "$PASTA"
  local sem_lista_de_versoes=""
  if [ ! -f package-lock.json ]; then sem_lista_de_versoes="--no-package-lock"; fi
  if [ ! -L node_modules ]; then
    silencioso npm install --no-audit --no-fund $sem_lista_de_versoes \
      || falha "Não consegui baixar o que o plugin precisa. Confira sua internet e rode de novo."
  fi
  silencioso npm run build \
    || falha "Não consegui preparar o plugin. O motivo está nas mensagens acima."
  [ -f dist/index.js ] || falha "Não consegui preparar o plugin. Rode o script de novo."
  ok "Plugin instalado"
}

# $1 = provedor escolhido, $2 = provedor anterior (vazio na primeira instalação).
garantir_chave() {
  dados_do_provedor "$1"
  local chave_aqui chave_geral chave_propria
  chave_propria="$(variavel_da_chave_propria "$CHAVE_DO_PLUGIN")"
  if [ -n "$chave_propria" ]; then
    if [ -n "$2" ] && [ "$1" != "$2" ]; then
      falha "$chave_propria em $CHAVE_DO_PLUGIN vale para os dois serviços. Separe as chaves em OLLAMA_API_KEY e OPENROUTER_API_KEY antes de trocar de provedor."
    fi
    aviso "O plugin usa $chave_propria de $CHAVE_DO_PLUGIN. Confira se ela é do $NOME_DO_SERVICO."
    return 0
  fi
  chave_aqui="$(ler_chave "$CHAVE_DO_PLUGIN" "$VAR_DA_CHAVE")"
  chave_geral="$(ler_chave "$CHAVE_GERAL" "$VAR_DA_CHAVE")"
  if chave_valida "$chave_aqui"; then
    ok "Sua chave já estava salva."
  elif [ -z "$chave_aqui" ] && chave_valida "$chave_geral" \
    && [ -z "$(variavel_da_chave_propria "$CHAVE_GERAL")" ]; then
    ok "Sua chave já estava salva em $CHAVE_GERAL."
  elif chave_valida "${!VAR_DA_CHAVE:-}"; then
    salvar_chave "$VAR_DA_CHAVE" "${!VAR_DA_CHAVE}"
    ok "Salvei a chave do $NOME_DO_SERVICO do seu terminal em $CHAVE_DO_PLUGIN."
  else
    tem_terminal \
      || falha "Falta a chave do $NOME_DO_SERVICO. Defina $VAR_DA_CHAVE e rode o mesmo comando de novo."
    echo "  O plugin precisa da sua chave do $NOME_DO_SERVICO para funcionar."
    echo "  Crie ou copie uma em: $SITE_DA_CHAVE"
    perguntar_chave
    salvar_chave "$VAR_DA_CHAVE" "$CHAVE_DIGITADA"
    ok "Chave salva em $CHAVE_DO_PLUGIN (só você consegue abrir esse arquivo)."
  fi
}

# Só consulta o catálogo se a pessoa pedir. Não envia chave nem dados do projeto.
catalogo_openrouter() {
  NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}" node --input-type=module 2>/dev/null <<'JS'
const resposta = await fetch("https://openrouter.ai/api/v1/models?output_modalities=decisions", {
  signal: AbortSignal.timeout(5000), redirect: "error",
});
if (!resposta.ok) process.exit(1);
const { data } = await resposta.json();
const ids = new Set();
for (const { id, architecture } of data) {
  if (!Array.isArray(architecture?.output_modalities) || !architecture.output_modalities.includes("decisions")) continue;
  if (!Array.isArray(architecture.input_modalities) || !architecture.input_modalities.includes("text")) continue;
  if (typeof id === "string" && /^~?[\w.-]+\/[\w.+-]+(:[\w.-]+)?$/.test(id)) ids.add(id);
}
if (!ids.size) process.exit(1);
console.log([...ids].sort().join("\n"));
JS
}

# Aceita IDs de modelos novos sem precisar manter uma lista de nomes no script.
definir_modelo() {
  local provedor="$1" id="$2" parte='[a-zA-Z0-9_][a-zA-Z0-9_.+-]*'
  case "$provedor" in
    openrouter) [[ "$id" =~ ^~?$parte/$parte(:$parte)?$ ]] || return 1 ;;
    ollama) [[ "$id" =~ ^($parte/)*$parte(:$parte)?$ ]] || return 1 ;;
    *) return 1 ;;
  esac
  PROVEDOR="$provedor"
  MODELO="$id"
}

escolher_no_catalogo() {
  local lista id escolha pergunta
  local -a ids=()
  echo "  Consultando modelos de decisão do OpenRouter..."
  if lista="$(catalogo_openrouter)"; then
    while IFS= read -r id; do
      ids+=("$id")
      printf '    %2d) %s\n' "${#ids[@]}" "$id"
    done <<<"$lista"
    pergunta="Número ou ID do modelo"
  else
    aviso "Catálogo indisponível. Você pode informar o ID diretamente."
    pergunta="ID do OpenRouter no formato organização/modelo"
  fi
  while :; do
    printf '  %s (Enter volta): ' "$pergunta"
    read -r escolha </dev/tty || escolha=""
    [ -n "$escolha" ] || return 1
    if [[ "$escolha" =~ ^[1-9][0-9]{0,4}$ ]]; then
      escolha="${ids[escolha-1]:-}"
    fi
    definir_modelo openrouter "$escolha" && return 0
    aviso "Número ou ID inválido."
  done
}

# Preenche PROVEDOR e MODELO. Enter mantém os valores atuais.
escolher_modelo() {
  local pedido="$1" escolha="${2:-}" interativo=0
  if [ "$#" -eq 3 ]; then
    definir_modelo "$(provedor_valido "$2")" "$3" \
      || falha "Provedor ou ID inválido. Use openrouter organização/modelo ou ollama nome:tag."
    return 0
  fi
  if [ -z "$escolha" ] && tem_terminal; then
    interativo=1
  elif [ -z "$escolha" ] && [ "$pedido" = modelo ]; then
    falha "Sem terminal, informe o modelo. Exemplo: ./setup.sh modelo liquid/d1.3"
  fi
  while :; do
    if [ "$interativo" -eq 1 ]; then
      echo "  Qual modelo deve avaliar as permissões?"
      echo "    1) clef:27b               (Ollama Cloud)"
      echo "    2) cloudflare/clef        (OpenRouter)"
      echo "    3) cloudflare/clef-flash  (OpenRouter)"
      echo "    4) Consultar o catálogo de decisões do OpenRouter"
      echo "    5) Informar outro modelo do Ollama (System One)"
      echo "  Você também pode digitar um ID como organização/modelo ou nome:tag."
      if [ -n "$MODELO" ]; then
        printf '  Número ou ID (Enter mantém %s): ' "$MODELO"
      else
        printf '  Número ou ID (Enter cancela): '
      fi
      read -r escolha </dev/tty || escolha=""
    fi
    case "$escolha" in
      "") return 0 ;;
      1) definir_modelo ollama clef:27b; return 0 ;;
      2) definir_modelo openrouter cloudflare/clef; return 0 ;;
      3) definir_modelo openrouter cloudflare/clef-flash; return 0 ;;
      4)
        [ "$interativo" -eq 1 ] || falha "Sem o menu, informe o ID do OpenRouter."
        escolher_no_catalogo && return 0
        continue
        ;;
      5)
        [ "$interativo" -eq 1 ] || falha "Sem o menu, informe o ID do Ollama."
        printf '  ID do modelo de decisão no Ollama (Enter volta): '
        read -r escolha </dev/tty || escolha=""
        [ -n "$escolha" ] || continue
        definir_modelo ollama "$escolha" && return 0
        ;;
      */*) definir_modelo openrouter "$escolha" && return 0 ;;
      *:*) definir_modelo ollama "$escolha" && return 0 ;;
    esac
    [ "$interativo" -eq 1 ] || falha "Modelo inválido. Use organização/modelo (OpenRouter) ou nome:tag (Ollama)."
    aviso "Escolha de 1 a 5 ou digite o ID de um modelo de decisão."
  done
}

# Preenche config e registro. Dá preferência à pasta atual em qualquer arquivo.
# Se houver mais de uma instalação anterior, pergunta qual substituir.
localizar_registro() {
  local candidato consulta linha i origem escolha indice=0
  local -a arquivos=() registros=()
  for candidato in "$PASTA_OPENCODE/opencode.jsonc" "$PASTA_OPENCODE/opencode.json"; do
    [ -f "$candidato" ] || continue
    config="${config:-$candidato}"
    consulta="$(ACAO=consultar CONFIG="$candidato" PLUGIN="$PASTA" node -e "$(codigo_que_edita_a_config)" 2>/dev/null)" \
      || falha "Não consegui ler $candidato. Confira o arquivo antes de tentar de novo."
    while IFS= read -r linha; do
      case "$linha" in
        minha\|*) config="$candidato"; registro="$linha"; return 0 ;;
        outra\|*) arquivos+=("$candidato"); registros+=("$linha") ;;
      esac
    done <<<"$consulta"
  done
  config="${config:-$PASTA_OPENCODE/opencode.jsonc}"
  if [ "${#registros[@]}" -eq 0 ]; then return 0; fi
  if [ "${#registros[@]}" -gt 1 ]; then
    aviso "Encontrei várias instalações do $NOME. Os demais registros serão mantidos."
    for i in "${!registros[@]}"; do
      IFS='|' read -r _ _ _ _ _ origem <<<"${registros[i]}"
      printf '  %d) %s em %s\n' "$((i + 1))" "$origem" "${arquivos[i]}"
    done
    tem_terminal || falha "Rode o comando em um terminal para escolher o registro. Nada mudou."
    while :; do
      printf '  Qual registro quer substituir? (Enter cancela) '
      read -r escolha </dev/tty || escolha=""
      if [ -z "$escolha" ]; then ok "Nada mudou."; exit 0; fi
      if [[ "$escolha" =~ ^[1-9][0-9]{0,5}$ ]] && [ "$escolha" -le "${#registros[@]}" ]; then
        indice=$((escolha - 1))
        break
      fi
      aviso "Escolha um número da lista."
    done
  fi
  config="${arquivos[indice]}"
  registro="${registros[indice]}"
}

configurar() {
  local pedido="$1" config="" registro=""
  local saida="" codigo=0 falta_passo_manual=0 provedor_atual modelo_atual personalizado
  local tipo revisao origem manter_modelo=0
  local PROVEDOR MODELO
  [ "$#" -le 3 ] || falha "Informe o provedor e o ID do modelo. Veja ./setup.sh ajuda."
  command -v node >/dev/null 2>&1 || falha "Instale o Node.js 22 ou mais novo (https://nodejs.org) e rode de novo."
  etapa "Modelo de decisão do $NOME"
  localizar_registro
  IFS='|' read -r tipo provedor_atual modelo_atual personalizado revisao origem <<<"$registro"
  if [ "$tipo" = outra ]; then
    aviso "Encontrei outra cópia do $NOME em $config"
    printf '  Registro anterior: %s\n  Nova pasta: %s\n' "$origem" "$PASTA"
    echo "  Vou guardar uma cópia da configuração e manter as opções do plugin."
    echo "  A pasta antiga e seu .env ficam intactos. As chaves não serão copiadas."
    tem_terminal || falha "Para confirmar a substituição, rode ./setup.sh $pedido em um terminal. Nada mudou."
    if ! confirmar "  Substituir o registro anterior e instalar o plugin desta pasta? [s/N] "; then
      ok "Mantive a instalação anterior. Nada mudou."
      return 0
    fi
    pedido=instalar
  fi
  provedor_atual="$(provedor_valido "$provedor_atual")"
  provedor_atual="${provedor_atual:-ollama}"
  if [ -z "$modelo_atual" ]; then
    if [ "$provedor_atual" = openrouter ]; then modelo_atual=cloudflare/clef; else modelo_atual=clef:27b; fi
  fi
  PROVEDOR="$provedor_atual"
  MODELO="$modelo_atual"
  if [ "$pedido" = modelo ] && [ -z "$registro" ]; then
    aviso "Não encontrei esta pasta nos plugins de $PASTA_OPENCODE."
    MODELO=""
  fi
  escolher_modelo "$@"
  if [ "$pedido" = modelo ] && [ -z "$registro" ]; then
    if [ -z "$MODELO" ]; then ok "Nada mudou."; return 0; fi
    tem_terminal || falha "Para instalar com esse modelo, rode ./setup.sh instalar $PROVEDOR $MODELO"
    if ! confirmar "  Instalar o plugin desta pasta com $MODELO ($PROVEDOR)? [s/N] "; then
      ok "Nada mudou."
      return 0
    fi
    pedido=instalar
  elif [ "$PROVEDOR" = "$provedor_atual" ] && [ "$MODELO" = "$modelo_atual" ]; then
    if [ "$pedido" = modelo ]; then
      ok "Modelo mantido. Nada mudou."
      return 0
    fi
    # Atualizar sem escolher outro modelo preserva até opções implícitas e aliases.
    if [ "$tipo" = outra ]; then
      manter_modelo=1
    elif [ "$tipo" = minha ]; then
      codigo=10
    fi
  elif [ "$PROVEDOR" != "$provedor_atual" ] && [ -n "$personalizado" ]; then
    falha "A opção $personalizado do $NOME em $config é fixa. Remova essa opção antes de trocar de provedor para não enviar a chave ao serviço errado."
  fi
  if [ "$pedido" = instalar ]; then
    preparar_plugin
    etapa "3/5 · Modelo de decisão e chave de API"
  fi
  ok "Modelo: $MODELO ($PROVEDOR)"
  if [ "$personalizado" = apiKeyEnv ]; then
    aviso "Mantive a variável de chave personalizada em apiKeyEnv."
  else
    garantir_chave "$PROVEDOR" "${registro:+$provedor_atual}"
  fi

  # 4. Registrar o plugin, substituir o registro confirmado ou atualizar o modelo
  if [ "$pedido" = instalar ]; then
    etapa "4/5 · Colocando o plugin no OpenCode"
    mkdir -p "$PASTA_OPENCODE"
  fi
  if [ "$codigo" -eq 0 ]; then
    saida="$(ACAO=colocar CONFIG="$config" PLUGIN="$PASTA" PROVEDOR="$PROVEDOR" MODELO="$MODELO" \
      SUBSTITUIR="$revisao" MANTER_MODELO="$manter_modelo" \
      node -e "$(codigo_que_edita_a_config)" 2>/dev/null)" || codigo=$?
  fi
  case "$codigo" in
    0)
      ok "Configuração salva em $config"
      if [ -n "$saida" ]; then ok "Cópia do arquivo de antes: $saida"; fi
      ;;
    10)
      ok "O OpenCode já tinha este plugin. Não mudei nada."
      ;;
    11)
      falha "O registro mudou durante a instalação. Não sobrescrevi $config. Rode o comando de novo."
      ;;
    *)
      if [ "$tipo" = outra ]; then
        falha "Não consegui substituir o registro em $config. Confira a lista plugins e as permissões do arquivo."
      fi
      aviso "Não consegui mexer no arquivo $config sozinho."
      echo "    Confira a entrada de $PASTA na lista \"plugins\" e as opções provider e model."
      falta_passo_manual=1
      ;;
  esac

  # 5. Recarregar o OpenCode ---------------------------------------------------
  if [ "$pedido" = modelo ] && [ "$falta_passo_manual" -eq 1 ]; then
    falha "Não consegui trocar o modelo."
  fi
  if [ -n "${OPENCODE_GUARD_PROVIDER:-}${OPENCODE_GUARD_MODEL:-}${OPENCODE_CLEF_PROVIDER:-}${OPENCODE_CLEF_MODEL:-}" ]; then
    aviso "As variáveis de provedor e modelo (OPENCODE_GUARD_* ou OPENCODE_CLEF_*) no ambiente do OpenCode têm prioridade sobre o arquivo."
  fi
  if [ "$pedido" = instalar ]; then etapa "5/5 · Recarregando o OpenCode"; fi
  recarregar_opencode

  if [ "$falta_passo_manual" -eq 1 ]; then
    printf '\nQuase lá! Falta só o ajuste manual que aparece acima.\n\n'
  else
    printf '\nPronto! O plugin %s está configurado.\n%s\n' "$NOME" "$DICA_FINAL"
    printf 'Para trocar o modelo: ./setup.sh modelo\nPara trocar o modo: ./setup.sh modo\nPara trocar a chave: ./setup.sh chave\n\n'
  fi
}

# =============================================================================
# Trocar o modo de permissão (persistente no .env do plugin)
# =============================================================================
normalizar_modo() {
  case "$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')" in
    strict) printf 'strict' ;;
    balanced | balance) printf 'balanced' ;;
    permissive | perm) printf 'permissive' ;;
    auto) printf 'auto' ;;
    padrao | default | limpar | clear | remover) printf 'padrao' ;;
    *) return 1 ;;
  esac
}

configurar_modo() {
  local pedido="${1:-}" modo=""
  printf 'Modo do plugin %s\n' "$NOME"
  [ "$#" -le 1 ] || falha "Use: ./setup.sh modo <strict|balanced|permissive|auto>"

  if [ -z "$pedido" ]; then
    tem_terminal || falha "Informe o modo sem terminal: ./setup.sh modo auto (ou strict, balanced, permissive, padrao)"
    echo
    echo "  1) strict     (mais rígido)"
    echo "  2) balanced   (padrão: aprova fluxo local limpo, pergunta em risco moderado)"
    echo "  3) permissive (mais tolerante em risco moderado local)"
    echo "  4) auto       (quase não pergunta: devolve o duvidoso para a IA refazer)"
    echo "  5) padrao     (remove o modo salvo no .env e volta ao options.mode ou balanced)"
    local escolha=""
    while :; do
      printf '  Escolha de 1 a 5 (ou só Enter para cancelar): '
      IFS= read -r escolha </dev/tty || escolha=""
      escolha="$(printf '%s' "$escolha" | tr -d '[:space:]')"
      case "$escolha" in
        "") printf '\nTudo bem, nada mudou.\n\n'; return 0 ;;
        1) modo=strict; break ;;
        2) modo=balanced; break ;;
        3) modo=permissive; break ;;
        4) modo=auto; break ;;
        5) modo=padrao; break ;;
        *) modo="$(normalizar_modo "$escolha" 2>/dev/null || true)"
           if [ -n "$modo" ]; then break; fi
           aviso "Escolha de 1 a 5." ;;
      esac
    done
  else
    modo="$(normalizar_modo "$pedido")" || falha "Modo inválido '$pedido'. Use strict, balanced, permissive, auto ou padrao."
  fi

  if [ "$modo" = "padrao" ]; then
    salvar_variavel OPENCODE_GUARD_MODE ""
    ok "Modo salvo removido de $CHAVE_DO_PLUGIN. Vale options.mode do opencode.json ou o padrão (balanced)."
  else
    salvar_variavel OPENCODE_GUARD_MODE "$modo"
    ok "Modo '$modo' salvo em $CHAVE_DO_PLUGIN (vale depois de reiniciar o OpenCode)."
  fi
  if [ -n "${OPENCODE_GUARD_MODE:-}${OPENCODE_CLEF_MODE:-}" ]; then
    aviso "OPENCODE_GUARD_MODE está exportada no ambiente deste terminal e tem prioridade sobre o .env quando o OpenCode é aberto com ela."
  fi
  recarregar_opencode
  printf '\nPronto! No OpenCode, /guard status mostra o modo ativo.\n\n'
}

# =============================================================================
# Trocar a chave de API
# =============================================================================
trocar_chave() {
  local provedor="" pedido="${1:-}"
  printf 'Trocando a chave de API do plugin %s\n' "$NOME"

  if [ -n "$pedido" ]; then
    provedor="$(provedor_valido "$pedido")"
    [ -n "$provedor" ] || falha "Não conheço o serviço \"$pedido\". Use: ./setup.sh chave ollama  ou  ./setup.sh chave openrouter"
  fi

  if tem_terminal; then
    # Com terminal, sempre pergunta a chave nova (uma chave antiga no terminal não conta).
    if [ -z "$provedor" ]; then
      local escolha=""
      echo
      echo "  De qual serviço é a chave que você quer trocar?"
      echo "    1) Ollama (o padrão do plugin)"
      echo "    2) OpenRouter"
      while [ -z "$provedor" ]; do
        printf '  Digite 1 ou 2 e aperte Enter (ou só Enter para cancelar): '
        IFS= read -r escolha </dev/tty || escolha=""
        escolha="$(printf '%s' "$escolha" | tr -d '[:space:]')"
        case "$escolha" in
          "") printf '\nTudo bem, nada mudou.\n\n'; return 0 ;;
          1) provedor="ollama" ;;
          2) provedor="openrouter" ;;
          *) provedor="$(provedor_valido "$escolha")"
             [ -n "$provedor" ] || aviso "Não entendi. Digite 1 para Ollama ou 2 para OpenRouter." ;;
        esac
      done
    fi
    dados_do_provedor "$provedor"
    etapa "Chave do $NOME_DO_SERVICO"
    local chave_atual
    chave_atual="$(ler_chave "$CHAVE_DO_PLUGIN" "$VAR_DA_CHAVE")"
    if chave_valida "$chave_atual"; then
      echo "  Você já tem uma chave do $NOME_DO_SERVICO salva. A nova vai ficar no lugar dela."
    fi
    echo "  Crie ou copie uma chave em: $SITE_DA_CHAVE"
    perguntar_chave pode_cancelar
    if [ -z "$CHAVE_DIGITADA" ]; then
      printf '\nTudo bem, nada mudou.\n\n'
      return 0
    fi
  else
    # Sem terminal: a chave nova vem da variável (OLLAMA_API_KEY ou OPENROUTER_API_KEY).
    if [ -z "$provedor" ]; then
      local tem_ollama=0 tem_openrouter=0
      if chave_valida "${OLLAMA_API_KEY:-}"; then tem_ollama=1; fi
      if chave_valida "${OPENROUTER_API_KEY:-}"; then tem_openrouter=1; fi
      if [ "$tem_ollama" -eq 1 ] && [ "$tem_openrouter" -eq 0 ]; then provedor="ollama"; fi
      if [ "$tem_openrouter" -eq 1 ] && [ "$tem_ollama" -eq 0 ]; then provedor="openrouter"; fi
      if [ "$tem_ollama" -eq 1 ] && [ "$tem_openrouter" -eq 1 ]; then
        falha "Achei chave do Ollama e do OpenRouter no terminal. Diga qual trocar: ./setup.sh chave ollama  ou  ./setup.sh chave openrouter"
      fi
      [ -n "$provedor" ] \
        || falha "Não consigo perguntar por aqui. Rode assim: OLLAMA_API_KEY=nova_chave ./setup.sh chave  (ou OPENROUTER_API_KEY=nova_chave ./setup.sh chave openrouter)"
    fi
    dados_do_provedor "$provedor"
    etapa "Chave do $NOME_DO_SERVICO"
    CHAVE_DIGITADA="${!VAR_DA_CHAVE:-}"
    chave_valida "$CHAVE_DIGITADA" \
      || falha "Não consigo perguntar por aqui. Rode assim: $VAR_DA_CHAVE=nova_chave ./setup.sh chave $provedor"
  fi

  local mudou=1
  if [ "$CHAVE_DIGITADA" = "$(ler_chave "$CHAVE_DO_PLUGIN" "$VAR_DA_CHAVE")" ]; then
    mudou=0
    ok "Essa já era a chave salva. Não mudei nada."
  else
    salvar_chave "$VAR_DA_CHAVE" "$CHAVE_DIGITADA"
    ok "Chave do $NOME_DO_SERVICO salva em $CHAVE_DO_PLUGIN (só você consegue abrir esse arquivo)."
  fi

  # Avisos sobre coisas que podem impedir a chave nova de ser usada
  local chave_propria
  chave_propria="$(variavel_da_chave_propria "$CHAVE_DO_PLUGIN")"
  if [ -n "$chave_propria" ]; then
    aviso "Esse arquivo também tem $chave_propria, que passa na frente de qualquer outra chave."
    aviso "Apague essa linha de $CHAVE_DO_PLUGIN para o plugin usar a chave nova."
  fi
  if [ ! -f "$PASTA/dist/index.js" ]; then
    aviso "O plugin ainda não está instalado. Para instalar, rode: ./setup.sh"
  fi
  if [ "$provedor" = "openrouter" ]; then
    echo "  Para usar o OpenRouter, escolha um dos modelos dele em ./setup.sh modelo."
  fi

  if [ "$mudou" -eq 1 ]; then
    printf '\nPronto! A chave nova já vale na próxima ação avaliada, sem precisar reiniciar o OpenCode.\n%s\n\n' "$DICA_FINAL"
  else
    printf '\nTudo certo, a chave já era essa.\n\n'
  fi
}

# =============================================================================
# Desinstalar
# =============================================================================
desinstalar() {
  printf 'Desinstalando o plugin %s do OpenCode\n' "$NOME"

  local pode_perguntar=0
  if tem_terminal; then
    pode_perguntar=1
    echo
    if ! confirmar "  O plugin vai sair do OpenCode (suas outras configurações não mudam). Continuar? [s/N] "; then
      printf '\nTudo bem, nada mudou.\n\n'
      return 0
    fi
  fi

  # 1. Tirar o plugin da lista do OpenCode -------------------------------------
  etapa "1/3 · Tirando o plugin do OpenCode"
  local config saida codigo tirou=0 falta_passo_manual=0 linha
  for config in "$PASTA_OPENCODE/opencode.jsonc" "$PASTA_OPENCODE/opencode.json"; do
    [ -f "$config" ] || continue
    if ! command -v node >/dev/null 2>&1; then
      # Sem Node.js não dá para editar com segurança: só confere se a pasta aparece no arquivo
      if grep -qF "$PASTA" "$config" 2>/dev/null; then
        aviso "O Node.js não está instalado, então não consigo mexer em $config sozinho."
        echo "    Abra esse arquivo e apague da lista \"plugins\" a linha com $PASTA"
        falta_passo_manual=1
      fi
      continue
    fi
    saida=""
    codigo=0
    saida="$(ACAO=tirar CONFIG="$config" PLUGIN="$PASTA" node -e "$(codigo_que_edita_a_config)" 2>/dev/null)" || codigo=$?
    case "$codigo" in
      0)
        tirou=1
        ok "Plugin tirado de $config"
        while IFS= read -r linha; do
          case "$linha" in copia=*) ok "Cópia do arquivo de antes: ${linha#copia=}" ;; esac
        done <<<"$saida"
        ;;
      10) ;;
      *)
        aviso "Não consegui mexer no arquivo $config sozinho."
        echo "    Abra esse arquivo e apague da lista \"plugins\" a linha com $PASTA"
        falta_passo_manual=1
        ;;
    esac
    while IFS= read -r linha; do
      case "$linha" in
        outra=*) aviso "O OpenCode também usa o $NOME de outro lugar: ${linha#outra=} (não mexi nisso)." ;;
      esac
    done <<<"$saida"
  done
  if [ "$tirou" -eq 0 ] && [ "$falta_passo_manual" -eq 0 ]; then
    ok "O plugin não estava na lista do OpenCode."
  fi

  # 2. Apagar os arquivos --------------------------------------------------------
  etapa "2/3 · Apagando os arquivos"
  if [ "$falta_passo_manual" -eq 1 ]; then
    # Se o OpenCode ainda carrega o plugin desta pasta, apagar dist/ faria ele dar erro ao abrir
    aviso "Não apaguei nada porque o plugin ainda pode estar na lista do OpenCode."
  else
    local apagou=""
    if [ -d "$PASTA/node_modules" ] && [ ! -L "$PASTA/node_modules" ]; then
      rm -rf "$PASTA/node_modules"
      apagou="node_modules"
    fi
    if [ -d "$PASTA/dist" ]; then
      rm -rf "$PASTA/dist"
      apagou="${apagou:+$apagou e }dist"
    fi
    if [ -n "$apagou" ]; then
      ok "Apaguei os arquivos que a instalação criou ($apagou)."
    else
      ok "Não tinha arquivos da instalação para apagar."
    fi

    if [ -f "$CHAVE_DO_PLUGIN" ]; then
      if [ "$pode_perguntar" -eq 1 ] \
        && confirmar "  Apagar também suas chaves de API salvas em $CHAVE_DO_PLUGIN? [s/N] "; then
        rm -f "$CHAVE_DO_PLUGIN"
        ok "Chaves apagadas."
      else
        ok "Mantive suas chaves em $CHAVE_DO_PLUGIN (é só rodar ./setup.sh de novo para voltar)."
      fi
    fi
    if chave_valida "$(ler_chave "$CHAVE_GERAL" OLLAMA_API_KEY)" \
      || chave_valida "$(ler_chave "$CHAVE_GERAL" OPENROUTER_API_KEY)"; then
      aviso "Também tem chave em $CHAVE_GERAL. Não mexi nesse arquivo porque outras coisas podem usar ele."
    fi

    local historico
    for historico in "$HISTORICO" "$HISTORICO_ANTIGO"; do
      [ -f "$historico" ] || continue
      if [ "$pode_perguntar" -eq 1 ] \
        && confirmar "  Apagar o histórico de decisões do plugin ($historico)? [s/N] "; then
        rm -f "$historico"
        ok "Histórico apagado."
      else
        ok "Mantive o histórico de decisões em $historico."
      fi
    done
  fi

  # 3. Recarregar o OpenCode ---------------------------------------------------
  etapa "3/3 · Recarregando o OpenCode"
  recarregar_opencode

  if [ "$falta_passo_manual" -eq 1 ]; then
    printf '\nQuase lá! Falta só o ajuste manual que aparece acima. Depois rode ./setup.sh desinstalar de novo para apagar os arquivos.\n\n'
  else
    printf '\nPronto! O plugin %s saiu do OpenCode.\n' "$NOME"
    printf 'A pasta %s continua aí: pode apagar quando quiser. Para instalar de novo: ./setup.sh\n\n' "$PASTA"
  fi
}

# Mexe na lista "plugins" do arquivo de configuração do OpenCode, sem apagar
# comentários nem mexer no resto. Guarda uma cópia do arquivo antes de mudar.
#
# ACAO=consultar: identifica o registro e lê provedor, modelo e opções de conexão.
# ACAO=colocar: registra a pasta ou atualiza a entrada existente. SUBSTITUIR
#   identifica a versão do arquivo e o registro que a pessoa autorizou trocar.
#   Respostas: 0 = colocou (escreve o caminho da cópia),
#   11 = registro mudou, 2 = não deu para mexer com segurança.
# ACAO=tirar: tira da lista tudo que aponta para esta pasta.
#   Respostas: 0 = tirou (escreve "copia=<caminho>"), 10 = não estava lá,
#   2 = não deu para mexer com segurança. Nos dois casos escreve "outra=<nome>"
#   para cada cópia do plugin que vem de outro lugar (essas ficam como estão).
codigo_que_edita_a_config() {
  cat <<'JS'
const fs = require("fs");
const path = require("path");
const os = require("os");

const acao = process.env.ACAO;
const arquivo = process.env.CONFIG;
const pastaPlugin = process.env.PLUGIN;
const opcoes = { provider: process.env.PROVEDOR, model: process.env.MODELO };
const entrada = JSON.stringify({ package: pastaPlugin, options: opcoes });

function lerTokens(texto) {
  const tokens = [];
  let i = 0;
  while (i < texto.length) {
    const c = texto[i];
    if (/\s/.test(c) || c === "\uFEFF") { i++; continue; }
    if (c === "/" && texto[i + 1] === "/") {
      const fim = texto.indexOf("\n", i);
      i = fim === -1 ? texto.length : fim;
      continue;
    }
    if (c === "/" && texto[i + 1] === "*") {
      const fim = texto.indexOf("*/", i + 2);
      if (fim === -1) throw new Error("comentário sem fim");
      i = fim + 2;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < texto.length && texto[j] !== '"') j += texto[j] === "\\" ? 2 : 1;
      if (j >= texto.length) throw new Error("texto sem fim");
      tokens.push({ tipo: "texto", ini: i, fim: j + 1, valor: JSON.parse(texto.slice(i, j + 1)) });
      i = j + 1;
      continue;
    }
    if ("{}[],:".includes(c)) {
      tokens.push({ tipo: c, ini: i, fim: i + 1 });
      i++;
      continue;
    }
    let j = i;
    while (j < texto.length && !/[\s{}\[\],:\/"]/.test(texto[j])) j++;
    if (j === i) throw new Error("caractere inesperado");
    tokens.push({ tipo: "valor", ini: i, fim: j });
    i = j;
  }
  return tokens;
}

function semComentarios(texto, tokens) {
  let limpo = "";
  tokens.forEach((t, k) => {
    const proximo = tokens[k + 1];
    if (t.tipo === "," && proximo && (proximo.tipo === "}" || proximo.tipo === "]")) return;
    limpo += texto.slice(t.ini, t.fim) + " ";
  });
  return limpo;
}

function nomeDoPacote(pasta) {
  try {
    return JSON.parse(fs.readFileSync(path.join(pasta, "package.json"), "utf8")).name || "";
  } catch {
    return "";
  }
}

function caminhoReal(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// O nome atual e o de antes da renomeação: cópias antigas continuam sendo este plugin.
const meusNomes = new Set([nomeDoPacote(pastaPlugin), "opencode-guard", "opencode-clef-guard"].filter(Boolean));
const minhaPasta = caminhoReal(pastaPlugin);

// Diz se um item da lista "plugins" é este plugin: "minha" (esta pasta),
// "outra" (o mesmo plugin vindo de outro lugar) ou "" (outro plugin qualquer).
function deQuemE(item) {
  let nome = typeof item === "string" ? item : item && typeof item.package === "string" ? item.package : "";
  if (!nome) return { tipo: "", nome };
  const original = nome;
  const pacote = nome.replace(/^npm:/, "").replace(/@[\w.+*~^-]+$/, "");
  if (meusNomes.has(pacote)) return { tipo: "outra", nome: original };
  if (nome.startsWith("file:/")) {
    try { nome = require("node:url").fileURLToPath(nome); }
    catch { return { tipo: "", nome: original }; }
  }
  if (nome === "~" || nome.startsWith("~/")) nome = path.join(os.homedir(), nome.slice(1));
  else if (nome.startsWith(".")) nome = path.resolve(path.dirname(arquivo), nome);
  if (!path.isAbsolute(nome)) return { tipo: "", nome: original };
  const real = caminhoReal(nome);
  if (real === minhaPasta || real === path.join(minhaPasta, "dist", "index.js")) {
    return { tipo: "minha", nome: original };
  }
  // Instalações manuais podem apontar para a pasta ou direto para dist/index.js.
  const raiz = real.endsWith(path.sep + path.join("dist", "index.js")) ? path.dirname(path.dirname(real)) : real;
  const semManifesto = meusNomes.has(path.basename(raiz)) && !fs.existsSync(path.join(raiz, "package.json"));
  if (semManifesto || meusNomes.has(nomeDoPacote(raiz))) return { tipo: "outra", nome: original };
  return { tipo: "", nome: original };
}

function fechamento(tokens, abre) {
  let nivel = 0;
  for (let k = abre; k < tokens.length; k++) {
    const t = tokens[k].tipo;
    if (t === "{" || t === "[") nivel++;
    else if (t === "}" || t === "]") {
      nivel--;
      if (nivel === 0) return k;
    }
  }
  return -1;
}

// Procura só nas chaves diretas do objeto, ignorando objetos aninhados.
function chaveDoObjeto(tokens, nome, abre = 0) {
  let chave = -1;
  let nivel = 1;
  for (let k = abre + 1; nivel && k < tokens.length; k++) {
    const t = tokens[k];
    if (t.tipo === "{" || t.tipo === "[") nivel++;
    else if (t.tipo === "}" || t.tipo === "]") nivel--;
    else if (nivel === 1 && t.tipo === "texto" && t.valor === nome && tokens[k + 1]?.tipo === ":") chave = k;
  }
  return chave;
}

function lerConfig(texto) {
  const tokens = lerTokens(texto);
  const config = JSON.parse(semComentarios(texto, tokens));
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("não é um objeto");
  if (config.plugins !== undefined && !Array.isArray(config.plugins)) throw new Error("plugins não é uma lista");
  return { tokens, config };
}

function guardarCopiaEEscrever(novo) {
  const agora = new Date();
  const dois = (n) => String(n).padStart(2, "0");
  const carimbo =
    agora.getFullYear() + dois(agora.getMonth() + 1) + dois(agora.getDate()) + "-" +
    dois(agora.getHours()) + dois(agora.getMinutes()) + dois(agora.getSeconds());
  const copia = arquivo + ".copia-" + carimbo + "-" + agora.getMilliseconds();
  fs.copyFileSync(arquivo, copia, fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(arquivo, novo);
  return copia;
}

const texto = fs.existsSync(arquivo) ? fs.readFileSync(arquivo, "utf8") : "";

// A compilação e as perguntas podem demorar. Só vale a confirmação para a
// mesma entrada no mesmo arquivo que foi mostrado no início.
function revisao(indice) {
  return require("node:crypto").createHash("sha256").update(JSON.stringify([arquivo, indice, texto])).digest("hex");
}

function consultar() {
  if (!texto.trim()) return;
  const { config } = lerConfig(texto);
  const campo = (v) => typeof v === "string" ? v.trim().replace(/[|\x00-\x1f]/g, "") : "";
  for (const [indice, item] of (config.plugins || []).entries()) {
    const dono = deQuemE(item);
    if (!dono.tipo) continue;
    const { provider, model, endpoint, apiKeyEnv } = item.options ?? {};
    const personalizado = campo(apiKeyEnv) ? "apiKeyEnv" : campo(endpoint) ? "endpoint" : "";
    const campos = [dono.tipo, campo(provider), campo(model), personalizado];
    if (dono.tipo === "outra") campos.push(revisao(indice), JSON.stringify(dono.nome));
    console.log(campos.join("|"));
  }
}

function colocar() {
  const substituir = process.env.SUBSTITUIR;
  const manterModelo = process.env.MANTER_MODELO === "1";
  if (texto.trim() === "") {
    if (substituir) process.exit(11);
    fs.writeFileSync(arquivo, '{\n  "plugins": [\n    ' + entrada + "\n  ]\n}\n");
    process.exit(0);
  }

  let tokens;
  let config;
  try {
    ({ tokens, config } = lerConfig(texto));
  } catch {
    process.exit(2);
  }

  const donos = (config.plugins || []).map(deQuemE);
  const indice = substituir
    ? donos.findIndex((d, i) => d.tipo === "outra" && revisao(i) === substituir)
    : donos.findIndex((d) => d.tipo === "minha");
  if (indice < 0 && (substituir || donos.some((d) => d.tipo === "outra"))) process.exit(11);

  const recuoDaLinha = (pos) => /^[ \t]*/.exec(texto.slice(texto.lastIndexOf("\n", pos - 1) + 1))[0];

  // Coloca um item no fim de uma lista ou objeto, seguindo o recuo do arquivo.
  function colocarNoFim(abre, recuoFora, item) {
    const fecha = fechamento(tokens, abre);
    if (fecha < 0) process.exit(2);
    const vazio = fecha === abre + 1;
    const anterior = tokens[fecha - 1];
    const posFecha = tokens[fecha].ini;
    const inicioDaLinha = texto.lastIndexOf("\n", posFecha - 1) + 1;
    const sozinhoNaLinha = texto.slice(inicioDaLinha, posFecha).trim() === "";
    let recuo = recuoFora + (recuoFora || "  ");
    if (!vazio && texto.slice(tokens[abre].fim, tokens[abre + 1].ini).includes("\n")) {
      recuo = recuoDaLinha(tokens[abre + 1].ini);
    }
    const mudancas = [];
    if (sozinhoNaLinha) {
      if (!vazio && anterior.tipo !== ",") mudancas.push([anterior.fim, ","]);
      mudancas.push([inicioDaLinha, recuo + item(recuo, true) + "\n"]);
    } else if (vazio) {
      mudancas.push([posFecha, "\n" + recuo + item(recuo, true) + "\n" + recuoFora]);
    } else {
      mudancas.push([anterior.fim, (anterior.tipo === "," ? " " : ", ") + item(recuo, false)]);
    }
    return mudancas;
  }

  const chave = chaveDoObjeto(tokens, "plugins");
  function atualizarEntrada() {
    const { inicio } = itensDaLista(tokens, chave + 2)[indice];
    const item = tokens[inicio];
    if (item.tipo === "texto") {
      const pacote = substituir ? pastaPlugin : item.valor;
      const valor = manterModelo ? pacote : { package: pacote, options: opcoes };
      return [[item.ini, JSON.stringify(valor), item.fim]];
    }
    const edicoes = [];
    if (substituir) {
      const pos = chaveDoObjeto(tokens, "package", inicio);
      if (pos < 0 || tokens[pos + 2].tipo !== "texto") process.exit(2);
      const antigo = tokens[pos + 2];
      edicoes.push([antigo.ini, JSON.stringify(pastaPlugin), antigo.fim]);
      if (manterModelo) return edicoes;
    }
    const chaveOpcoes = chaveDoObjeto(tokens, "options", inicio);
    if (chaveOpcoes < 0) {
      return edicoes.concat(colocarNoFim(inicio, recuoDaLinha(item.ini), () => '"options": ' + JSON.stringify(opcoes)));
    }
    const abre = chaveOpcoes + 2;
    if (tokens[abre].tipo !== "{") process.exit(2);
    const novas = [];
    for (const [nome, valor] of Object.entries(opcoes)) {
      const pos = chaveDoObjeto(tokens, nome, abre);
      if (pos < 0) {
        novas.push(JSON.stringify(nome) + ": " + JSON.stringify(valor));
      } else {
        const antigo = tokens[pos + 2];
        if (antigo.tipo !== "texto") process.exit(2);
        edicoes.push([antigo.ini, JSON.stringify(valor), antigo.fim]);
      }
    }
    if (novas.length) {
      edicoes.push(...colocarNoFim(abre, recuoDaLinha(tokens[abre].ini), () => novas.join(", ")));
    }
    return edicoes;
  }

  let mudancas;
  if (indice >= 0) {
    mudancas = atualizarEntrada();
  } else if (chave >= 0) {
    if (!tokens[chave + 2] || tokens[chave + 2].tipo !== "[") process.exit(2);
    mudancas = colocarNoFim(chave + 2, recuoDaLinha(tokens[chave].ini), () => entrada);
  } else {
    mudancas = colocarNoFim(0, "", (r, emLinhas) =>
      emLinhas ? '"plugins": [\n' + r + r + entrada + "\n" + r + "]" : '"plugins": [' + entrada + "]");
  }

  // Aplica de trás para frente para as posições não mudarem no meio do caminho.
  let novo = texto;
  for (const [pos, pedaco, fim = pos] of mudancas.sort((a, b) => b[0] - a[0])) {
    novo = novo.slice(0, pos) + pedaco + novo.slice(fim);
  }

  try {
    const conferido = lerConfig(novo).config;
    // Confere o documento inteiro, inclusive os outros plugins e as permissões.
    if (indice < 0) {
      (config.plugins ??= []).push(JSON.parse(entrada));
    } else {
      const antigo = config.plugins[indice];
      const pacote = substituir ? pastaPlugin : donos[indice].nome;
      if (typeof antigo === "string") {
        config.plugins[indice] = manterModelo ? pacote : { package: pacote, options: opcoes };
      } else {
        antigo.package = pacote;
        if (!manterModelo) antigo.options = { ...antigo.options, ...opcoes };
      }
    }
    if (!require("node:util").isDeepStrictEqual(conferido, config)) process.exit(2);
  } catch {
    process.exit(2);
  }

  console.log(guardarCopiaEEscrever(novo));
}

// Itens da lista "plugins" com suas posições nos tokens.
function itensDaLista(tokens, abre) {
  const itens = [];
  let k = abre + 1;
  while (k < tokens.length && tokens[k].tipo !== "]") {
    const inicio = k;
    const t = tokens[k].tipo;
    const fim = t === "{" || t === "[" ? fechamento(tokens, k) : k;
    if (fim < 0 || t === "," || t === ":" || t === "}") throw new Error("lista estranha");
    itens.push({ inicio, fim });
    k = fim + 1;
    if (tokens[k] && tokens[k].tipo === ",") k++;
  }
  if (k >= tokens.length) throw new Error("lista sem fim");
  return itens;
}

// Trechos do texto para apagar um item, levando junto a vírgula certa e,
// se o item estava sozinho na linha, a linha inteira (comentários de outros itens ficam).
function trechosParaApagar(texto, tokens, item) {
  const ini = tokens[item.inicio].ini;
  const fim = tokens[item.fim].fim;
  const anterior = tokens[item.inicio - 1];
  const proximo = tokens[item.fim + 1];
  const inicioDaLinha = texto.lastIndexOf("\n", ini - 1) + 1;
  const sozinhoAntes = texto.slice(inicioDaLinha, ini).trim() === "";
  const fimDaLinhaDepois = (pos) => {
    const n = texto.indexOf("\n", pos);
    return n === -1 ? texto.length : n;
  };
  const restoVazio = (pos) => {
    const resto = texto.slice(pos, fimDaLinhaDepois(pos)).trim();
    return resto === "" || resto.startsWith("//");
  };
  const linhaInteira = (pos) => [inicioDaLinha, Math.min(texto.length, fimDaLinhaDepois(pos) + 1)];

  if (proximo.tipo === ",") {
    if (sozinhoAntes && restoVazio(proximo.fim)) return [linhaInteira(proximo.fim)];
    let ate = proximo.fim;
    while (ate < texto.length && (texto[ate] === " " || texto[ate] === "\t")) ate++;
    return [[ini, ate]];
  }
  // Último item da lista: leva junto a vírgula que vem antes dele
  if (anterior.tipo === ",") {
    if (sozinhoAntes && restoVazio(fim)) return [[anterior.ini, anterior.fim], linhaInteira(fim)];
    return [[anterior.ini, fim]];
  }
  // Único item da lista
  if (sozinhoAntes && restoVazio(fim)) return [linhaInteira(fim)];
  return [[ini, fim]];
}

function tirar() {
  if (texto.trim() === "") process.exit(10);

  let tokens;
  let config;
  try {
    ({ tokens, config } = lerConfig(texto));
  } catch {
    process.exit(2);
  }

  const lista = config.plugins || [];
  const outras = lista.map(deQuemE).filter((d) => d.tipo === "outra").map((d) => d.nome);
  const quantasMinhas = lista.map(deQuemE).filter((d) => d.tipo === "minha").length;
  const avisarOutras = () => outras.forEach((nome) => console.log("outra=" + nome));
  if (quantasMinhas === 0) {
    avisarOutras();
    process.exit(10);
  }

  // Tira um item por vez (a mais de uma entrada apontando para esta pasta também sai)
  let novo = texto;
  try {
    for (let vez = 0; vez < quantasMinhas; vez++) {
      tokens = lerTokens(novo);
      const chave = chaveDoObjeto(tokens, "plugins");
      if (chave < 0 || !tokens[chave + 2] || tokens[chave + 2].tipo !== "[") throw new Error("sem lista");
      const itens = itensDaLista(tokens, chave + 2);
      const meu = itens.find((it) => {
        const valor = JSON.parse(semComentarios(novo, tokens.slice(it.inicio, it.fim + 1)));
        return deQuemE(valor).tipo === "minha";
      });
      if (!meu) throw new Error("item sumiu");
      // Aplica de trás para frente para as posições não mudarem no meio do caminho.
      for (const [de, ate] of trechosParaApagar(novo, tokens, meu).sort((a, b) => b[0] - a[0])) {
        novo = novo.slice(0, de) + novo.slice(ate);
      }
    }

    // Confere: só as entradas desta pasta saíram e o resto continua igual
    const conferido = lerConfig(novo).config;
    const depois = conferido.plugins || [];
    if (depois.length !== lista.length - quantasMinhas) throw new Error("contagem errada");
    if (depois.some((p) => deQuemE(p).tipo === "minha")) throw new Error("ainda está lá");
    const resto = lista.filter((p) => deQuemE(p).tipo !== "minha");
    if (JSON.stringify(resto) !== JSON.stringify(depois)) throw new Error("mexeu em outro plugin");
    const { plugins: _a, ...outrasChavesAntes } = config;
    const { plugins: _b, ...outrasChavesDepois } = conferido;
    if (JSON.stringify(outrasChavesAntes) !== JSON.stringify(outrasChavesDepois)) throw new Error("mexeu em outra coisa");
  } catch {
    avisarOutras();
    process.exit(2);
  }

  console.log("copia=" + guardarCopiaEEscrever(novo));
  avisarOutras();
}

if (acao === "tirar") tirar();
else if (acao === "consultar") consultar();
else colocar();
JS
}

principal() {
  local modo="${1:-instalar}"
  if [ "$#" -gt 0 ]; then shift; fi
  case "$(printf '%s' "$modo" | tr '[:upper:]' '[:lower:]')" in
    instalar | install | atualizar | update) configurar instalar "$@" ;;
    modelo | model) configurar modelo "$@" ;;
    modo | mode) configurar_modo "$@" ;;
    chave | trocar-chave | key) trocar_chave "${1:-}" ;;
    desinstalar | uninstall | remover | remove) desinstalar ;;
    ajuda | help | -h | --help) mostrar_ajuda ;;
    *)
      printf 'Não conheço a opção "%s".\n\n' "$modo" >&2
      mostrar_ajuda >&2
      exit 1
      ;;
  esac
}

principal "$@"
