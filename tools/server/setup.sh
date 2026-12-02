#!/usr/bin/env bash
# Instala el servidor central de PelaCord en Ubuntu (probado en Oracle Cloud, Ubuntu 24.04 ARM).
# Uso (como root): bash setup.sh <ip-publica>
# Deja: Caddy con HTTPS en https://<ip-con-guiones>.sslip.io, coturn (TURN) y el servicio
# pelacord-server. La clave del grupo queda en /etc/pelacord/server.env (PELACORD_KEY).
set -euo pipefail
PUBLIC_IP="$1"
DOMAIN="${PUBLIC_IP//./-}.sslip.io"
PRIVATE_IP="$(hostname -I | awk '{print $1}')"
HERE="$(cd "$(dirname "$0")" && pwd)"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq nodejs npm caddy coturn openssl iptables-persistent >/dev/null

# Claves (se generan una sola vez).
mkdir -p /etc/pelacord
if [ ! -f /etc/pelacord/server.env ]; then
	umask 077
	cat > /etc/pelacord/server.env <<EOF
PELACORD_KEY=$(openssl rand -hex 16)
TURN_SECRET=$(openssl rand -hex 32)
TURN_HOST=${PUBLIC_IP}
PORT=7788
EOF
fi
# shellcheck disable=SC1091
. /etc/pelacord/server.env

# Servicio de PelaCord.
id pelacord >/dev/null 2>&1 || useradd --system --home /opt/pelacord-server --shell /usr/sbin/nologin pelacord
mkdir -p /opt/pelacord-server
cp "$HERE/pelacord-server.cjs" /opt/pelacord-server/
cd /opt/pelacord-server
[ -f package.json ] || echo '{"name":"pelacord-server","private":true}' > package.json
npm install --silent --no-audit --no-fund ws@8 >/dev/null
chown -R pelacord:pelacord /opt/pelacord-server
chgrp pelacord /etc/pelacord/server.env
chmod 640 /etc/pelacord/server.env
cat > /etc/systemd/system/pelacord-server.service <<EOF
[Unit]
Description=Servidor central de PelaCord
After=network-online.target

[Service]
User=pelacord
EnvironmentFile=/etc/pelacord/server.env
ExecStart=/usr/bin/node /opt/pelacord-server/pelacord-server.cjs
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
StateDirectory=pelacord

[Install]
WantedBy=multi-user.target
EOF

# HTTPS (certificado automático de Let's Encrypt).
cat > /etc/caddy/Caddyfile <<EOF
${DOMAIN} {
	reverse_proxy 127.0.0.1:7788
}
EOF

# TURN para la voz y el video.
cat > /etc/turnserver.conf <<EOF
listening-port=3478
listening-ip=${PRIVATE_IP}
relay-ip=${PRIVATE_IP}
external-ip=${PUBLIC_IP}/${PRIVATE_IP}
min-port=49160
max-port=49400
use-auth-secret
static-auth-secret=${TURN_SECRET}
realm=pelacord
fingerprint
no-tls
no-dtls
no-cli
no-multicast-peers
no-loopback-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
user-quota=12
total-quota=200
log-file=syslog
EOF
chmod 640 /etc/turnserver.conf
chgrp turnserver /etc/turnserver.conf 2>/dev/null || true
sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn 2>/dev/null || true

# Firewall de Ubuntu (las imágenes de Oracle traen REJECT al final de INPUT).
add_rule() {
	iptables -C INPUT "$@" -j ACCEPT 2>/dev/null || iptables -I INPUT 5 "$@" -j ACCEPT
}
add_rule -p tcp --dport 80 -m state --state NEW
add_rule -p tcp --dport 443 -m state --state NEW
add_rule -p udp --dport 443
add_rule -p tcp --dport 3478 -m state --state NEW
add_rule -p udp --dport 3478
add_rule -p udp --dport 49160:49400
netfilter-persistent save >/dev/null

systemctl daemon-reload
systemctl enable --now pelacord-server >/dev/null
systemctl restart pelacord-server caddy coturn
systemctl enable caddy coturn >/dev/null
sleep 2
systemctl is-active pelacord-server caddy coturn
echo "Listo: https://${DOMAIN}"
