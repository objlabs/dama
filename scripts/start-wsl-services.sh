#!/usr/bin/env bash
set -Eeuo pipefail
deployment_domain() {
    local domain
    domain=$(sed -n -E 's/^DAMA_DEPLOYMENT_DOMAIN=([A-Za-z0-9.-]+)$/\1/p' /etc/dama/dama.env)
    if [[ -z "$domain" ]]; then
        domain=$(sed -n -E 's!^DAMA_NGINX_PROBE=https://([A-Za-z0-9.-]+)/?$!\1!p' /etc/dama/dama.env)
    fi
    [[ -n "$domain" ]] || { echo 'Dama deployment domain is missing.' >&2; return 1; }
    printf '%s\n' "$domain"
}
if [[ "${1:-}" == --domain ]]; then
    deployment_domain
    exit
fi
worker_ready() {
    local invocation
    systemctl is-active --quiet dama-worker.service || return 1
    invocation=$(systemctl show -p InvocationID --value dama-worker.service) || return 1
    local ready=/var/lib/dama/dama.sqlite.worker-ready
    [[ "$invocation" =~ ^[0-9a-f]{32}$ && "$invocation" != 00000000000000000000000000000000 &&
        -f "$ready" && ! -L "$ready" && "$(<"$ready")" == "$invocation" ]] &&
        [[ "$(systemctl show -p InvocationID --value dama-worker.service)" == "$invocation" ]]
}
if [[ "${1:-}" == --worker-ready ]]; then
    worker_ready
    exit
fi
if [[ "${1:-}" == --check ]]; then
    domain=$(deployment_domain)
    for unit in docker.service dama.service nginx.service; do
        systemctl is-active --quiet "$unit"
    done
    worker_ready
    curl -fsS --max-time 5 http://127.0.0.1:3100/api/health >/dev/null
    [[ "$(curl -fsS --max-time 10 --resolve "$domain:443:127.0.0.1" "https://$domain/_dama/ready")" == dama-nginx-ready ]]
    exit
fi
# WSL can start before Windows finishes initializing networking and services.
for ((attempt=0; attempt<60; attempt++)); do
    if [[ -d /run/systemd/system ]] && systemctl start docker.service; then
        break
    fi
    sleep 2
done
systemctl is-active --quiet docker.service
systemctl start dama.service
systemctl start nginx.service
systemctl start dama-worker.service
exec sleep infinity
