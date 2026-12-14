#!/usr/bin/env bash
set -Eeuo pipefail

[[ $EUID == 0 ]] || { echo 'WSL setup requires root.' >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive
case "${1:-}" in
    prepare)
        # The Windows installer imports an isolated Ubuntu root filesystem.
        # Configure it before installing packages that may start services.
        printf '[boot]\nsystemd=true\n\n[network]\ngenerateHosts=false\n' > /etc/wsl.conf
        apt-get update
        apt-get -o Dpkg::Options::=--force-confold upgrade -y
        apt-get install -y --no-install-recommends systemd systemd-sysv python3
        ;;
    install|reinstall)
        source_dir=$2
        domain=$3
        mode=$4
        [[ -d /run/systemd/system ]] || { echo 'WSL systemd did not start.' >&2; exit 1; }
        install -d -m 0755 /opt/dama
        exec 8>/run/dama-setup.lock
        flock --nonblock 8 || exit 1
        if [[ "$1" == install && -f /var/lib/dama/windows-install.complete ]]; then
            systemctl start docker.service dama.service nginx.service dama-worker.service
            curl -fsS --retry 10 --retry-delay 1 --retry-connrefused --max-time 5 http://127.0.0.1:3100/api/health
            exit
        fi
        stage=$(mktemp -d /opt/dama/.source.XXXXXX)
        trap 'rm -rf -- "$stage"' EXIT
        mkdir -m 0755 "$stage/source"
        for name in src public scripts test deploy package.json package-lock.json tsconfig.json tsconfig.base.json tsconfig.browser.json; do
            cp -R -- "$source_dir/$name" "$stage/source/"
        done
        build=()
        if [[ -d "$source_dir/prebuilt" ]]; then
            cp -R -- "$source_dir/prebuilt" "$stage/source/"
            build=(--prebuilt "$stage/source/prebuilt")
        fi
        if [[ "$1" == reinstall ]]; then
            [[ -f /var/lib/dama/windows-install.complete ]] || { echo 'A completed Dama installation is required.' >&2; exit 1; }
            build+=(--reinstall)
        fi
        case "$mode" in
            certificate)
                certificate_dir=$5
                if [[ "$1" == install ]]; then
                    install -d -m 0700 /etc/ssl/dama
                    install -m 0644 "$certificate_dir/fullchain.pem" /etc/ssl/dama/fullchain.pem
                    install -m 0600 "$certificate_dir/privkey.pem" /etc/ssl/dama/privkey.pem
                fi
                arguments=(--cert-dir /etc/ssl/dama)
                ;;
            route53)
                email=$5
                credentials=$6
                if [[ "$1" == install ]]; then
                    install -d -m 0700 /root/.aws
                    install -m 0600 "$credentials" /root/.aws/credentials
                fi
                arguments=(--route53 "$email" --accept-acme-terms)
                ;;
            *) echo 'Unknown WSL certificate mode.' >&2; exit 1 ;;
        esac
        bash "$stage/source/scripts/install-linux-vm.sh" --domain "$domain" "${build[@]}" "${arguments[@]}"
        if [[ -d /opt/dama/source ]]; then mv /opt/dama/source "$stage/old"; fi
        if ! mv "$stage/source" /opt/dama/source; then
            trap - EXIT
            if [[ -d "$stage/old" ]]; then mv "$stage/old" /opt/dama/source; fi
            exit 1
        fi
        touch /var/lib/dama/windows-install.complete
        ;;
    *) echo 'Usage: setup-wsl.sh prepare | {install|reinstall} SOURCE DOMAIN {certificate DIR|route53 EMAIL CREDENTIALS}' >&2; exit 1 ;;
esac
