#!/usr/bin/env bash
# Установщик агента «Маяк» для Ubuntu/Debian с systemd.
# Запускайте от root: curl ... | sudo bash -s -- --repo ВЛАДЕЛЕЦ/РЕПОЗИТОРИЙ --token ТОКЕН
set -Eeuo pipefail

INSTALL_DIR="${MAYAK_INSTALL_DIR:-/opt/mayak-agent}"
STATE_DIR="${MAYAK_STATE_DIR:-/var/lib/mayak-agent}"
ENV_FILE="$INSTALL_DIR/.env"
UNIT_FILE="/etc/systemd/system/mayak-agent.service"
SERVICE_NAME="mayak-agent"
SERVICE_USER="mayak-agent"
SERVICE_GROUP="mayak-agent"
GITHUB_BASE="${MAYAK_GITHUB_BASE:-https://github.com}"
NODE_DIST_BASE="${MAYAK_NODE_DIST_BASE:-https://nodejs.org/dist/latest-v24.x}"
IGNORE_SYSTEM_NODE="${MAYAK_IGNORE_SYSTEM_NODE:-0}"

ACTION="install"
REPO="${MAYAK_REPO:-}"
BRANCH="${MAYAK_BRANCH:-}"
TOKEN="${MAYAK_TOKEN:-}"
LOG_ROOTS="${MAYAK_LOGS:-}"
PORT="${MAYAK_PORT:-}"
HOST="${MAYAK_HOST:-}"

if [ -t 1 ]; then
  C_BOLD=$'\033[1m'; C_DIM=$'\033[2m'; C_YELLOW=$'\033[33m'; C_GREEN=$'\033[32m'; C_RED=$'\033[31m'; C_OFF=$'\033[0m'
else
  C_BOLD=''; C_DIM=''; C_YELLOW=''; C_GREEN=''; C_RED=''; C_OFF=''
fi

log() { printf '%s▸%s %s\n' "$C_YELLOW" "$C_OFF" "$*"; }
ok() { printf '%s✓%s %s\n' "$C_GREEN" "$C_OFF" "$*"; }
die() { printf '%sОшибка:%s %s\n' "$C_RED" "$C_OFF" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Маяк — установка агента на Ubuntu/Debian

Одной командой (после публикации проекта на GitHub):
  curl -fsSL https://raw.githubusercontent.com/ВЛАДЕЛЕЦ/РЕПОЗИТОРИЙ/main/deploy/install-agent.sh \
    | sudo bash -s -- --repo ВЛАДЕЛЕЦ/РЕПОЗИТОРИЙ --token 'ТОКЕН_ИЗ_НАСТРОЕК'

Параметры:
  --repo ВЛАДЕЛЕЦ/РЕПОЗИТОРИЙ  Публичный GitHub-репозиторий с проектом (обязательно).
  --token ТОКЕН                Токен агента из раздела «Настройки» панели.
  --branch ВЕТКА               Ветка GitHub для установки из исходников (по умолчанию main).
  --logs ПУТИ                  Каталоги логов через двоеточие (по умолчанию /var/log).
                               Пример: --logs '/var/log:/opt/apps/logs'
  --port ПОРТ                  Порт агента (по умолчанию 8788).
  --host АДРЕС                 Адрес прослушивания (по умолчанию 0.0.0.0).
  --uninstall                  Остановить и удалить агент, его службу и настройки.
  -h, --help                   Показать эту справку.

При повторной установке без --token используется токен из прошлой конфигурации.
Установщик сам подбирает Node.js: системный 22.5+, иначе скачивает Node.js 24
с nodejs.org и проверяет SHA-256. Служба systemd создаётся и запускается сразу.
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --repo=*) REPO="${1#*=}"; shift ;;
    --repo) [ $# -ge 2 ] || die "Не указано значение --repo"; REPO="$2"; shift 2 ;;
    --branch=*) BRANCH="${1#*=}"; shift ;;
    --branch) [ $# -ge 2 ] || die "Не указано значение --branch"; BRANCH="$2"; shift 2 ;;
    --token=*) TOKEN="${1#*=}"; shift ;;
    --token) [ $# -ge 2 ] || die "Не указано значение --token"; TOKEN="$2"; shift 2 ;;
    --logs=*) LOG_ROOTS="${1#*=}"; shift ;;
    --logs) [ $# -ge 2 ] || die "Не указано значение --logs"; LOG_ROOTS="$2"; shift 2 ;;
    --port=*) PORT="${1#*=}"; shift ;;
    --port) [ $# -ge 2 ] || die "Не указано значение --port"; PORT="$2"; shift 2 ;;
    --host=*) HOST="${1#*=}"; shift ;;
    --host) [ $# -ge 2 ] || die "Не указано значение --host"; HOST="$2"; shift 2 ;;
    --uninstall) ACTION="uninstall"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Неизвестный параметр: $1. Используйте --help." ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "Запустите установщик от root: добавьте sudo перед bash."
[ "$(uname -s)" = "Linux" ] || die "Этот установщик предназначен для Linux (Ubuntu/Debian)."

if [ "$ACTION" = "uninstall" ]; then
  log "Останавливаю и удаляю агент «Маяк»…"
  systemctl disable --now "$SERVICE_NAME" >/dev/null 2>&1 || true
  rm -f "$UNIT_FILE"
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl reset-failed "$SERVICE_NAME" >/dev/null 2>&1 || true
  rm -rf "$INSTALL_DIR" "$STATE_DIR"
  if id -u "$SERVICE_USER" >/dev/null 2>&1; then userdel "$SERVICE_USER" >/dev/null 2>&1 || true; fi
  if getent group "$SERVICE_GROUP" >/dev/null 2>&1; then groupdel "$SERVICE_GROUP" >/dev/null 2>&1 || true; fi
  ok "Агент, служба, настройки и каталоги данных удалены."
  exit 0
fi

for cmd in curl tar gzip sha256sum systemctl useradd groupadd getent install sed awk find grep; do
  command -v "$cmd" >/dev/null 2>&1 || die "Не найдена команда «$cmd». Установите базовые пакеты Ubuntu и повторите запуск."
done
[ -d /run/systemd/system ] || die "Система запущена не под systemd — автоматическая установка службы невозможна."

existing_env() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1 || true
}

if [ -z "$BRANCH" ]; then BRANCH="main"; fi
if [ -z "$PORT" ]; then PORT="$(existing_env AGENT_PORT || true)"; PORT="${PORT:-8788}"; fi
if [ -z "$HOST" ]; then HOST="$(existing_env AGENT_HOST || true)"; HOST="${HOST:-0.0.0.0}"; fi
if [ -z "$LOG_ROOTS" ]; then LOG_ROOTS="$(existing_env LOG_ROOTS || true)"; LOG_ROOTS="${LOG_ROOTS:-/var/log}"; fi
if [ -z "$TOKEN" ]; then TOKEN="$(existing_env AGENT_TOKEN || true)"; fi

if [ -z "$TOKEN" ] && [ -r /dev/tty ]; then
  printf 'Токен агента из «Настроек» панели: ' > /dev/tty
  IFS= read -r TOKEN < /dev/tty || true
fi
[ -n "$TOKEN" ] || die "Не указан токен агента. Скопируйте готовую команду из «Настроек» панели или добавьте --token."
case "$TOKEN" in *[[:space:]]*) die "Токен не должен содержать пробелы или переводы строк." ;; esac
[ -n "$REPO" ] || die "Не указан GitHub-репозиторий. Используйте готовую команду из «Настроек» панели или добавьте --repo ВЛАДЕЛЕЦ/РЕПОЗИТОРИЙ."
[[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "Репозиторий должен быть в формате ВЛАДЕЛЕЦ/РЕПОЗИТОРИЙ (латиница, цифры, . _ -)."
[[ "$REPO" != *".."* ]] || die "Некорректное имя GitHub-репозитория."
[[ "$BRANCH" =~ ^[A-Za-z0-9_.-]+$ ]] || die "Имя ветки может содержать только латиницу, цифры, точку, дефис и подчёркивание."
[[ "$PORT" =~ ^[0-9]+$ ]] && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "Порт должен быть числом от 1 до 65535."
[[ "$HOST" =~ ^[A-Za-z0-9.:-]+$ ]] || die "Некорректный адрес прослушивания."
case "$LOG_ROOTS" in *[[:space:]]*) die "Пути в LOG_ROOTS не должны содержать пробелы. Укажите каталоги через двоеточие." ;; esac
[ -n "$LOG_ROOTS" ] || die "Список каталогов логов пуст."
IFS=':' read -r -a _log_parts <<< "$LOG_ROOTS"
for _log_path in "${_log_parts[@]}"; do
  [[ "$_log_path" == /* ]] || die "Каталог логов должен быть абсолютным путём: $_log_path"
done
unset _log_parts _log_path

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

download() {
  curl -fsSL --retry 3 --retry-delay 1 --connect-timeout 10 "$1" -o "$2"
}

node_supported() {
  "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=5)?0:1)' >/dev/null 2>&1
}

install_node_runtime() {
  local machine arch file expected
  machine="$(uname -m)"
  case "$machine" in
    x86_64|amd64) arch="x64" ;;
    aarch64|arm64) arch="arm64" ;;
    armv7l) arch="armv7l" ;;
    ppc64le) arch="ppc64le" ;;
    s390x) arch="s390x" ;;
    *) die "Архитектура $machine не поддерживается автоматической установкой Node.js. Установите Node.js 22.5+ вручную." ;;
  esac

  log "Системный Node.js не найден или старше 22.5 — скачиваю Node.js 24 (linux-$arch) с nodejs.org…"
  download "$NODE_DIST_BASE/SHASUMS256.txt" "$TMP_DIR/SHASUMS256.txt" || die "Не удалось получить список контрольных сумм Node.js. Проверьте доступ к nodejs.org."
  file="$(awk -v arch="$arch" '$2 ~ ("^node-v[0-9.]+-linux-" arch "[.]tar[.]gz$") {print $2}' "$TMP_DIR/SHASUMS256.txt" | head -n 1)"
  [ -n "$file" ] || die "В каталоге Node.js не найден архив для linux-$arch."
  expected="$(awk -v file="$file" '$2 == file {print $1}' "$TMP_DIR/SHASUMS256.txt" | head -n 1)"
  download "$NODE_DIST_BASE/$file" "$TMP_DIR/$file" || die "Не удалось скачать $file с nodejs.org."
  printf '%s  %s\n' "$expected" "$TMP_DIR/$file" | sha256sum -c - >/dev/null 2>&1 || die "Контрольная сумма Node.js не совпала — скачивание прервано."

  rm -rf "$INSTALL_DIR/runtime"
  mkdir -p "$INSTALL_DIR/runtime"
  tar -xzf "$TMP_DIR/$file" -C "$INSTALL_DIR/runtime" --strip-components=1 || die "Не удалось распаковать Node.js."
  chown -R root:root "$INSTALL_DIR/runtime"
  chmod -R u=rwX,go=rX "$INSTALL_DIR/runtime"
  ok "Node.js 24 установлен в $INSTALL_DIR/runtime."
}

log "Скачиваю агент «Маяк» из GitHub ($REPO)…"
RELEASE_URL="$GITHUB_BASE/$REPO/releases/latest/download/mayak-agent.tar.gz"
ARCHIVE_URL="$GITHUB_BASE/$REPO/archive/refs/heads/$BRANCH.tar.gz"
SOURCE_LABEL=""
if download "$RELEASE_URL" "$TMP_DIR/agent.tar.gz" 2>/dev/null; then
  SOURCE_LABEL="GitHub Release"
  ok "Найден опубликованный релиз агента."
else
  log "Релиз пока не опубликован — ставлю агент из ветки $BRANCH."
  download "$ARCHIVE_URL" "$TMP_DIR/agent.tar.gz" || die "Не удалось скачать репозиторий $REPO. Проверьте, что репозиторий публичный и ветка $BRANCH существует."
  SOURCE_LABEL="ветка $BRANCH"
fi

mkdir -p "$TMP_DIR/extracted"
tar -xzf "$TMP_DIR/agent.tar.gz" -C "$TMP_DIR/extracted" || die "Не удалось распаковать архив агента."
AGENT_ROOT="$(find "$TMP_DIR/extracted" -maxdepth 4 -type f -path '*/server/agent.js' -print -quit | sed 's#/server/agent.js$##')"
[ -n "$AGENT_ROOT" ] && [ -f "$AGENT_ROOT/server/start.js" ] || die "В скачанном архиве не найден агент Маяка (server/agent.js)."

NODE_BIN=""
if [ -x "$INSTALL_DIR/runtime/bin/node" ] && node_supported "$INSTALL_DIR/runtime/bin/node"; then
  NODE_BIN="$INSTALL_DIR/runtime/bin/node"
elif [ "$IGNORE_SYSTEM_NODE" != "1" ] && command -v node >/dev/null 2>&1 && node_supported "$(command -v node)"; then
  NODE_BIN="$(command -v node)"
  ok "Использую системный Node.js $("$NODE_BIN" --version)."
else
  install_node_runtime
  NODE_BIN="$INSTALL_DIR/runtime/bin/node"
fi

if ! getent group "$SERVICE_GROUP" >/dev/null 2>&1; then
  groupadd --system "$SERVICE_GROUP"
fi
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --gid "$SERVICE_GROUP" --home-dir "$INSTALL_DIR" --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi
if [ "$(id -gn "$SERVICE_USER")" != "$SERVICE_GROUP" ]; then
  usermod -g "$SERVICE_GROUP" "$SERVICE_USER"
fi
if getent group adm >/dev/null 2>&1; then
  if ! id -nG "$SERVICE_USER" | tr ' ' '\n' | grep -qx adm; then
    usermod -aG adm "$SERVICE_USER" >/dev/null 2>&1 || true
  fi
fi

log "Устанавливаю файлы агента в $INSTALL_DIR…"
systemctl stop "$SERVICE_NAME" >/dev/null 2>&1 || true
install -d -m 0755 "$INSTALL_DIR"
rm -rf "$INSTALL_DIR/server"
cp -a "$AGENT_ROOT/server" "$INSTALL_DIR/server"
install -m 0644 "$AGENT_ROOT/package.json" "$INSTALL_DIR/package.json"
chown -R root:root "$INSTALL_DIR/server" "$INSTALL_DIR/package.json"
chmod -R u=rwX,go=rX "$INSTALL_DIR/server"

install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0750 "$STATE_DIR"

{
  printf 'NODE_ENV=production\n'
  printf 'AGENT_HOST=%s\n' "$HOST"
  printf 'AGENT_PORT=%s\n' "$PORT"
  printf 'AGENT_TOKEN=%s\n' "$TOKEN"
  printf 'LOG_ROOTS=%s\n' "$LOG_ROOTS"
  printf 'DATA_DIR=%s\n' "$STATE_DIR"
} > "$TMP_DIR/mayak-agent.env"
install -o root -g "$SERVICE_GROUP" -m 0640 "$TMP_DIR/mayak-agent.env" "$ENV_FILE"

cat > "$TMP_DIR/mayak-agent.service" <<EOF
[Unit]
Description=Mayak remote monitoring agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_GROUP
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=$ENV_FILE
StateDirectory=mayak-agent
StateDirectoryMode=0750
ExecStart=$NODE_BIN $INSTALL_DIR/server/start.js --mode=agent
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
install -o root -g root -m 0644 "$TMP_DIR/mayak-agent.service" "$UNIT_FILE"

log "Запускаю службу mayak-agent…"
systemctl daemon-reload
systemctl enable "$SERVICE_NAME" >/dev/null 2>&1
systemctl restart "$SERVICE_NAME"

HEALTH_OK=0
for _attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  if curl -fsS --max-time 2 -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/v1/info" 2>/dev/null | grep -q '"ok":true'; then
    HEALTH_OK=1
    break
  fi
  sleep 0.5
done
if [ "$HEALTH_OK" -ne 1 ]; then
  printf '\nСлужба не ответила на локальную проверку. Последние строки журнала:\n' >&2
  systemctl status "$SERVICE_NAME" --no-pager --lines=20 >&2 || true
  journalctl -u "$SERVICE_NAME" -n 30 --no-pager >&2 || true
  die "Агент не запустился. Исправьте ошибку и повторите установку."
fi

PRIMARY_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
[ -n "$PRIMARY_IP" ] || PRIMARY_IP="IP-сервера"

printf '\n%s✓ Готово: агент «Маяк» установлен и запущен.%s\n\n' "$C_BOLD$C_GREEN" "$C_OFF"
printf '  Служба:          %s (systemd)\n' "$SERVICE_NAME"
printf '  Каталог:         %s\n' "$INSTALL_DIR"
printf '  Настройки:       %s\n' "$ENV_FILE"
printf '  Node.js:         %s (%s)\n' "$("$NODE_BIN" --version)" "$NODE_BIN"
printf '  Источник:        %s\n' "$SOURCE_LABEL"
printf '  Каталоги логов:  %s\n' "$LOG_ROOTS"
printf '  Адрес агента:    http://%s:%s\n' "$PRIMARY_IP" "$PORT"
printf '  Журнал службы:   journalctl -u %s -f\n' "$SERVICE_NAME"
printf '\n'
printf 'Добавьте сервер в панели «Маяк»:\n'
printf '  • адрес агента — http://%s:%s\n' "$PRIMARY_IP" "$PORT"
printf '  • токен — тот, из «Настроек» панели (он уже сохранён в конфигурации агента)\n\n'
printf 'Порт %s должен быть доступен панели. Не открывайте его всему интернету:\n' "$PORT"
printf '  • используйте VPN/приватную сеть или SSH-туннель;\n'
printf '  • либо в UFW разрешите порт только для IP панели:\n'
printf '      sudo ufw allow from IP_ПАНЕЛИ to any port %s proto tcp\n' "$PORT"
printf 'По умолчанию агенту разрешено читать /var/log. Другие каталоги добавляются при установке:\n'
printf '  --logs '\''/var/log:/opt/apps/logs'\''\n'
printf 'Чтобы обновить агент, просто выполните команду установки ещё раз.\n'

