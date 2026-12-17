#!/usr/bin/env bash
#
# Configura o plugin Clef Guard no OpenCode.
#
# Como usar (dentro da pasta do plugin):
#   ./setup.sh
#
# O que este script faz:
#   1. Confere se o computador tem o Node.js 22 (ou mais novo).
#   2. Instala e prepara o plugin.
#   3. Pede sua chave do Ollama, só se ela ainda não estiver salva.
#   4. Coloca o plugin na lista do OpenCode (guarda uma cópia do arquivo antes).
#   5. Recarrega o OpenCode.
#
# Ele não muda nenhuma outra configuração sua e pode ser rodado de novo
# quantas vezes você quiser.

if [ -z "${BASH_VERSION:-}" ]; then exec bash "$0" "$@"; fi
set -euo pipefail

NOME="Clef Guard"
DICA_FINAL="Abra o OpenCode e digite /clef status para conferir."

PASTA="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PASTA_OPENCODE="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
CHAVE_DO_PLUGIN="$PASTA/.env"
CHAVE_GERAL="$HOME/.config/opencode/.env"
SITE_DA_CHAVE="https://ollama.com/settings/keys"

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

# Mostra a chave do Ollama guardada num arquivo .env (nada, se não tiver).
ler_chave() {
  [ -f "$1" ] || return 0
  grep -E '^[[:space:]]*(export[[:space:]]+)?OLLAMA_API_KEY[[:space:]]*=' "$1" 2>/dev/null \
    | tail -n 1 \
    | sed -E -e 's/^[^=]*=//' -e 's/^[[:space:]]+//' -e 's/[[:space:]]+$//' \
             -e 's/^"(.*)"$/\1/' -e "s/^'(.*)'\$/\\1/" \
    || true
}

# Uma chave vazia ou o texto de exemplo não contam como chave.
chave_valida() {
  case "$1" in
    "" | *your_ollama_cloud_api_key_here* | *sua_chave_aqui* | *[[:space:]]*) return 1 ;;
  esac
  return 0
}

# Salva a chave no .env do plugin, mantendo o resto do arquivo como estava.
salvar_chave() {
  local resto=""
  if [ -f "$CHAVE_DO_PLUGIN" ]; then
    chmod 600 "$CHAVE_DO_PLUGIN"
    resto="$(grep -vE '^[[:space:]]*(export[[:space:]]+)?OLLAMA_API_KEY[[:space:]]*=' "$CHAVE_DO_PLUGIN" || true)"
  fi
  (
    umask 077
    {
      if [ -n "$resto" ]; then printf '%s\n' "$resto"; fi
      printf 'OLLAMA_API_KEY=%s\n' "$1"
    } >"$CHAVE_DO_PLUGIN"
  )
  chmod 600 "$CHAVE_DO_PLUGIN"
}

principal() {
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

  local tem_opencode=0 versao_oc="" maior menor
  if command -v opencode >/dev/null 2>&1; then
    tem_opencode=1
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

  # 3. Chave do Ollama ---------------------------------------------------------
  etapa "3/5 · Chave do Ollama"
  local chave_aqui chave_geral chave=""
  chave_aqui="$(ler_chave "$CHAVE_DO_PLUGIN")"
  chave_geral="$(ler_chave "$CHAVE_GERAL")"
  if chave_valida "$chave_aqui"; then
    ok "Sua chave já estava salva."
  elif [ -z "$chave_aqui" ] && chave_valida "$chave_geral"; then
    ok "Sua chave já estava salva em $CHAVE_GERAL."
  elif chave_valida "${OLLAMA_API_KEY:-}"; then
    salvar_chave "$OLLAMA_API_KEY"
    ok "Usei a chave do Ollama que já estava no seu terminal e salvei em $CHAVE_DO_PLUGIN."
  else
    { : </dev/tty; } 2>/dev/null \
      || falha "Preciso da sua chave do Ollama, mas não consigo perguntar por aqui. Rode assim: OLLAMA_API_KEY=sua_chave ./setup.sh"
    echo "  O plugin precisa da sua chave do Ollama para funcionar."
    echo "  Crie ou copie uma em: $SITE_DA_CHAVE"
    until chave_valida "$chave"; do
      printf '  Cole a chave aqui e aperte Enter (ela não aparece na tela): '
      IFS= read -rs chave </dev/tty || chave=""
      printf '\n'
      chave="$(printf '%s' "$chave" | tr -d '[:space:]')"
      chave_valida "$chave" || aviso "Não recebi uma chave válida. Tente de novo (ou aperte Ctrl+C para sair)."
    done
    salvar_chave "$chave"
    ok "Chave salva em $CHAVE_DO_PLUGIN (só você consegue abrir esse arquivo)."
  fi

  # 4. Colocar o plugin na lista do OpenCode -----------------------------------
  etapa "4/5 · Colocando o plugin no OpenCode"
  local config saida="" codigo=0 falta_passo_manual=0
  mkdir -p "$PASTA_OPENCODE"
  if [ -f "$PASTA_OPENCODE/opencode.jsonc" ]; then
    config="$PASTA_OPENCODE/opencode.jsonc"
  elif [ -f "$PASTA_OPENCODE/opencode.json" ]; then
    config="$PASTA_OPENCODE/opencode.json"
  else
    config="$PASTA_OPENCODE/opencode.jsonc"
  fi
  saida="$(CONFIG="$config" PLUGIN="$PASTA" node -e "$(codigo_que_edita_a_config)" 2>/dev/null)" || codigo=$?
  case "$codigo" in
    0)
      ok "Plugin colocado em $config"
      if [ -n "$saida" ]; then ok "Cópia do arquivo de antes: $saida"; fi
      ;;
    10)
      ok "O OpenCode já tinha este plugin. Não mudei nada."
      ;;
    11)
      aviso "O OpenCode já usa este plugin de outra pasta: $saida"
      aviso "Não mudei nada. Se quiser usar esta pasta, troque esse caminho por $PASTA em $config"
      falta_passo_manual=1
      ;;
    *)
      aviso "Não consegui mexer no arquivo $config sozinho."
      echo "    Abra esse arquivo e coloque isto dentro da lista \"plugins\":"
      echo "      { \"package\": \"$PASTA\" }"
      falta_passo_manual=1
      ;;
  esac

  # 5. Recarregar o OpenCode ---------------------------------------------------
  etapa "5/5 · Recarregando o OpenCode"
  if [ "$tem_opencode" -eq 1 ] && opencode reload >/dev/null 2>&1; then
    ok "OpenCode recarregado"
  else
    aviso "Se o OpenCode estiver aberto, feche e abra de novo para o plugin aparecer."
  fi

  if [ "$falta_passo_manual" -eq 1 ]; then
    printf '\nQuase lá! Falta só o ajuste manual que aparece acima.\n\n'
  else
    printf '\nPronto! O plugin %s está configurado.\n%s\n\n' "$NOME" "$DICA_FINAL"
  fi
}

# Coloca { "package": "<pasta do plugin>" } na lista "plugins" do arquivo de
# configuração do OpenCode, sem apagar comentários nem mexer no resto.
# Respostas: 0 = colocou, 10 = já estava lá, 11 = já está lá vindo de outra
# pasta, 2 = não deu para mexer no arquivo com segurança.
codigo_que_edita_a_config() {
  cat <<'JS'
const fs = require("fs");
const path = require("path");
const os = require("os");

const arquivo = process.env.CONFIG;
const pastaPlugin = process.env.PLUGIN;
const entrada = '{ "package": ' + JSON.stringify(pastaPlugin) + " }";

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

const texto = fs.existsSync(arquivo) ? fs.readFileSync(arquivo, "utf8") : "";

if (texto.trim() === "") {
  fs.writeFileSync(arquivo, '{\n  "plugins": [\n    ' + entrada + "\n  ]\n}\n");
  process.exit(0);
}

let tokens;
let config;
try {
  tokens = lerTokens(texto);
  config = JSON.parse(semComentarios(texto, tokens));
} catch {
  process.exit(2);
}
if (!config || typeof config !== "object" || Array.isArray(config)) process.exit(2);
if (config.plugins !== undefined && !Array.isArray(config.plugins)) process.exit(2);

const meuNome = nomeDoPacote(pastaPlugin);
const minhaPasta = caminhoReal(pastaPlugin);
for (const item of config.plugins || []) {
  let nome = typeof item === "string" ? item : item && typeof item.package === "string" ? item.package : "";
  if (!nome) continue;
  if (meuNome && nome === meuNome) { console.log(nome); process.exit(11); }
  if (nome === "~" || nome.startsWith("~/")) nome = path.join(os.homedir(), nome.slice(1));
  else if (nome.startsWith(".")) nome = path.resolve(path.dirname(arquivo), nome);
  if (!path.isAbsolute(nome)) continue;
  if (caminhoReal(nome) === minhaPasta) process.exit(10);
  if (meuNome && nomeDoPacote(nome) === meuNome) { console.log(nome); process.exit(11); }
}

const recuoDaLinha = (pos) => /^[ \t]*/.exec(texto.slice(texto.lastIndexOf("\n", pos - 1) + 1))[0];

function fechamento(abre) {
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

// Coloca um item no fim de uma lista ou objeto, seguindo o recuo do arquivo.
function colocarNoFim(abre, recuoFora, item) {
  const fecha = fechamento(abre);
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

let chave = -1;
let nivel = 0;
tokens.forEach((t, k) => {
  if (t.tipo === "{" || t.tipo === "[") nivel++;
  else if (t.tipo === "}" || t.tipo === "]") nivel--;
  else if (nivel === 1 && t.tipo === "texto" && t.valor === "plugins" && tokens[k + 1] && tokens[k + 1].tipo === ":") chave = k;
});

let mudancas;
if (chave >= 0) {
  if (!tokens[chave + 2] || tokens[chave + 2].tipo !== "[") process.exit(2);
  mudancas = colocarNoFim(chave + 2, recuoDaLinha(tokens[chave].ini), () => entrada);
} else {
  mudancas = colocarNoFim(0, "", (r, emLinhas) =>
    emLinhas ? '"plugins": [\n' + r + r + entrada + "\n" + r + "]" : '"plugins": [' + entrada + "]");
}

// Aplica de trás para frente para as posições não mudarem no meio do caminho.
let novo = texto;
for (const [pos, pedaco] of mudancas.sort((a, b) => b[0] - a[0])) {
  novo = novo.slice(0, pos) + pedaco + novo.slice(pos);
}

try {
  const conferido = JSON.parse(semComentarios(novo, lerTokens(novo)));
  if (!conferido.plugins.some((p) => p && p.package === pastaPlugin)) process.exit(2);
} catch {
  process.exit(2);
}

const agora = new Date();
const dois = (n) => String(n).padStart(2, "0");
const carimbo =
  agora.getFullYear() + dois(agora.getMonth() + 1) + dois(agora.getDate()) + "-" +
  dois(agora.getHours()) + dois(agora.getMinutes()) + dois(agora.getSeconds());
const copia = arquivo + ".copia-" + carimbo;
fs.copyFileSync(arquivo, copia);
fs.writeFileSync(arquivo, novo);
console.log(copia);
JS
}

principal "$@"
