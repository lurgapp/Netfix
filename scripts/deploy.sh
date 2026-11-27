#!/usr/bin/env bash
# Deploy NetFix Speed & Route to netfix.lurg.pro.
#
# The host is expected to have the Lurg Compose stack in NETFIX_REMOTE_ROOT
# (docker-compose.yml + docker-compose.prod.yml) and nginx running as
# lurg-nginx-1. The nginx config must already contain the BEGIN/END NETFIX
# markers; the first rollout inserts them once from nginx.netfix.conf.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REMOTE="${NETFIX_SSH_HOST:-root@89.125.56.225}"
REMOTE_ROOT="${NETFIX_REMOTE_ROOT:-/opt/lurg}"
SITE_DIR="$REMOTE_ROOT/releases/netfix-site"
APP_DIR="$REMOTE_ROOT/netfix-speed"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
STAGE="$REMOTE_ROOT/staging/netfix-speed-$STAMP"
BACKUP="$REMOTE_ROOT/backups/netfix-speed-$STAMP"

SSH=(ssh -o BatchMode=yes "$REMOTE")
RSYNC=(rsync -az)

log() { printf '\n==> %s\n' "$*"; }

log "Preflight $REMOTE"
"${SSH[@]}" "set -e; test -d '$REMOTE_ROOT'; test -f '$REMOTE_ROOT/docker-compose.yml'; test -f '$REMOTE_ROOT/docker-compose.prod.yml'; mkdir -p '$STAGE/site' '$STAGE/server' '$BACKUP'"

log "Backup site, nginx and compose to $BACKUP"
"${SSH[@]}" "set -e; cp -a '$SITE_DIR' '$BACKUP/netfix-site'; cp -a '$REMOTE_ROOT/infra/nginx.prod.conf' '$BACKUP/nginx.prod.conf'; cp -a '$REMOTE_ROOT/docker-compose.prod.yml' '$BACKUP/docker-compose.prod.yml'"

log "Upload release"
"${RSYNC[@]}" --delete "$REPO_DIR/site/" "$REMOTE:$STAGE/site/"
"${RSYNC[@]}" --delete "$REPO_DIR/server/" "$REMOTE:$STAGE/server/"
scp -q "$REPO_DIR/nginx.netfix.conf" "$REMOTE:/tmp/netfix-nginx-block.conf"
scp -q "$REPO_DIR/deploy/docker-compose.netfix.yml" "$REMOTE:/tmp/netfix-compose-override.yml"

log "Install static site and API source"
"${SSH[@]}" "set -e; chmod -R a+rX '$STAGE/site'; rsync -a '$STAGE/site/' '$SITE_DIR/'; chmod -R a+rX '$SITE_DIR'; rsync -a --delete '$STAGE/server/' '$APP_DIR/server/'; chmod -R a+rX '$APP_DIR/server'; install -m 644 /tmp/netfix-compose-override.yml '$APP_DIR/docker-compose.netfix.yml'"

log "Update nginx block (in place, markers required)"
"${SSH[@]}" "python3 - '$REMOTE_ROOT' /tmp/netfix-nginx-block.conf" <<'PY'
from pathlib import Path
import sys

root = Path(sys.argv[1])
block = Path(sys.argv[2]).read_text().strip() + "\n"
path = root / "infra" / "nginx.prod.conf"
text = path.read_text()
begin = "# BEGIN NETFIX SPEED & ROUTE 20261127"
end = "# END NETFIX SPEED & ROUTE 20261127"
if begin not in text or end not in text:
    raise SystemExit(
        "netfix markers are missing in nginx.prod.conf; "
        "insert nginx.netfix.conf once before using this script"
    )
start = text.index(begin)
finish = text.index(end) + len(end)
path.write_text(text[:start] + block.rstrip() + text[finish:])
print("nginx block replaced", len(text), "->", len(path.read_text()), "bytes")
PY

log "Build and start netfix-api"
"${SSH[@]}" "cd '$REMOTE_ROOT' && docker compose -f docker-compose.yml -f docker-compose.prod.yml -f netfix-speed/docker-compose.netfix.yml build netfix-api && docker compose -f docker-compose.yml -f docker-compose.prod.yml -f netfix-speed/docker-compose.netfix.yml up -d --no-deps netfix-api"

log "Validate and reload nginx"
"${SSH[@]}" "docker exec lurg-nginx-1 nginx -t && docker exec lurg-nginx-1 nginx -s reload"

log "Smoke checks through the public ingress"
"${SSH[@]}" "set -e; sleep 2; curl -fsS --resolve netfix.lurg.pro:443:127.0.0.1 https://netfix.lurg.pro/api/health; echo; curl -fsS -o /dev/null -w 'ping HTTP %{http_code}\n' --resolve netfix.lurg.pro:443:127.0.0.1 https://netfix.lurg.pro/api/ping; curl -fsS --resolve netfix.lurg.pro:443:127.0.0.1 https://netfix.lurg.pro/api/meta; echo; curl -fsS -o /dev/null -w 'down HTTP %{http_code} %{size_download} bytes\n' --resolve netfix.lurg.pro:443:127.0.0.1 'https://netfix.lurg.pro/api/down?bytes=1000000'"

log "Deployed"
printf 'Site backup: %s\n' "$BACKUP"
