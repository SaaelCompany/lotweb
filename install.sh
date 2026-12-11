#!/usr/bin/env bash
# Установка и запуск из папки проекта. Пароли читаются из соседнего .env.
set -euo pipefail
cd "$(dirname "$0")"

env_value() {
  local key="$1"
  [[ -f .env ]] || return 0
  local line
  line="$(grep -E "^${key}=" .env | head -1 || true)"
  line="${line#*=}"
  line="${line%\"}"
  line="${line#\"}"
  line="${line%\'}"
  line="${line#\'}"
  printf '%s' "$line" | tr -d '[:space:]'
}

domain_host() {
  local host
  host="$(env_value SITE_HOST)"
  [[ "$host" =~ ^[A-Za-z0-9.-]+$ ]] || return 1
  [[ "$host" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] && return 1
  printf '%s' "$host"
}

public_ip() {
  local ip
  ip="$(curl -4 -fsS --max-time 8 https://api.ipify.org || true)"
  if [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf '%s' "$ip"
    return 0
  fi
  return 1
}

install_caddy() {
  if command -v caddy >/dev/null 2>&1; then
    return 0
  fi
  apt-get update
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gnupg
  rm -f /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update
  apt-get install -y caddy
}

write_unit() {
  local bind="${1:-}"
  local environment=""
  if [[ "$bind" == "127.0.0.1" ]]; then
    environment=$'Environment=BIND=127.0.0.1\nEnvironment=PORT=3000'
  fi
  cat >/etc/systemd/system/lotweb.service <<EOF
[Unit]
Description=Lot VPN shop
After=network.target

[Service]
WorkingDirectory=$(pwd)
${environment}
ExecStart=$(command -v node) --disable-warning=ExperimentalWarning server.mjs
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable lotweb
}

setup_https() {
  install_caddy
  mkdir -p /etc/caddy
  local host ip
  if host="$(domain_host)"; then
    cat >/etc/caddy/Caddyfile <<EOF
${host} {
	reverse_proxy 127.0.0.1:3000
}
EOF
    echo "Обновляю Caddy для https://${host}"
  else
    cat >/etc/caddy/Caddyfile <<EOF
:80 {
	reverse_proxy 127.0.0.1:3000
}
EOF
    echo "Домена нет: сайт будет открываться по http://IP на порту 80"
  fi
  systemctl enable caddy
  # reload без --no-block может ждать сертификат и не возвращать управление. Панель 3x-ui при этом не останавливаем.
  if ! timeout 20 systemctl reload --no-block caddy 2>/dev/null; then
    timeout 25 systemctl restart caddy || echo "Caddy не поднялся за 25 секунд. Сайт может не открыться, панель 3x-ui этот шаг не трогает."
  fi
  if command -v ufw >/dev/null 2>&1 && ufw status | grep -q '^Status: active'; then
    ufw allow 80/tcp
    if [[ -n "${host:-}" ]]; then
      ufw allow 443/tcp
    fi
  fi
  if [[ -n "${host:-}" ]]; then
    echo "Сайт открывается по адресу https://${host}"
  elif ip="$(public_ip)"; then
    echo "Сайт открывается по адресу http://${ip}"
  else
    echo "Сайт открывается по адресу http://IP-сервера"
  fi
}

setup_php_mail() {
  [[ "$(id -u)" -eq 0 ]] || return 0
  if ! command -v php >/dev/null 2>&1; then
    apt-get update
    apt-get install -y php-cli
  fi
  local host
  host="$(mail_domain)"
  if ! command -v sendmail >/dev/null 2>&1; then
    echo "postfix postfix/mailname string ${host}" | debconf-set-selections
    echo "postfix postfix/main_mailer_type select Internet Site" | debconf-set-selections
    DEBIAN_FRONTEND=noninteractive apt-get install -y postfix || echo "Postfix не установился. Пока на сервере нет sendmail, код на почту не уйдёт."
  fi
  if command -v postconf >/dev/null 2>&1; then
    postconf -e "myhostname=${host}"
    postconf -e "myorigin=${host}"
    postconf -e "inet_interfaces=loopback-only"
    postfix reload >/dev/null 2>&1 || systemctl reload postfix >/dev/null 2>&1 || true
    echo "Письма с кодом уходят с noreply@${host}. Запись A домена на этот сервер для отправки не нужна."
  fi
}

mail_domain() {
  local host
  host="$(env_value MAIL_DOMAIN)"
  host="${host#http://}"
  host="${host#https://}"
  host="${host%%/*}"
  if [[ "$host" == "lotvkno.top" ]]; then
    host=""
  fi
  if [[ "$host" =~ ^[A-Za-z0-9.-]+$ ]] && [[ ! "$host" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf '%s' "$host"
    return 0
  fi
  printf '%s' "lotvknp.top"
}

if [[ "${1:-}" == "start" ]]; then
  echo "Папка запуска: $(pwd)"
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "Коммит: $(git rev-parse --short HEAD) $(git log -1 --format=%s)"
  fi
  if grep -q "настоящего клиента" server.mjs; then
    echo "В server.mjs есть выдача настоящего ключа"
  else
    echo "server.mjs старый: строки про настоящего клиента нет"
  fi
  if [[ -f /etc/systemd/system/lotweb.service ]] && command -v systemctl >/dev/null 2>&1 && [[ "$(id -u)" -eq 0 ]]; then
    setup_php_mail
    bind=""
    if setup_https; then
      bind="127.0.0.1"
    fi
    write_unit "$bind"
    systemctl stop lotweb || true
    if command -v fuser >/dev/null 2>&1; then
      fuser -k 3000/tcp >/dev/null 2>&1 || true
    fi
    sleep 0.4
    systemctl start lotweb
    echo "Ответ сайта:"
    answer=""
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
      if answer="$(curl -fsS --max-time 2 http://127.0.0.1:3000/api/shop)"; then
        break
      fi
      answer=""
      sleep 1
    done
    if [[ -n "$answer" ]]; then
      printf '%s\n' "$answer"
    else
      echo "Сайт на порту 3000 не ответил"
      journalctl -u lotweb -n 40 --no-pager || true
    fi
    systemctl status lotweb --no-pager
    exit 0
  fi
  exec node --disable-warning=ExperimentalWarning server.mjs
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  if [[ "$(id -u)" -ne 0 ]]; then
    echo "Для установки Node.js запустите: sudo ./install.sh"
    exit 1
  fi
  apt-get update
  apt-get install -y ca-certificates curl git
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

npm install
node server.mjs setup

if [[ "$(id -u)" -eq 0 ]] && command -v systemctl >/dev/null 2>&1; then
  bind=""
  if setup_https; then
    bind="127.0.0.1"
  fi
  write_unit "$bind"
  echo "Служба lotweb включена. Она сама прочитает $(pwd)/.env"
fi

echo "Дальше откройте .env в этой папке и выполните ./install.sh start"
