#!/bin/bash
set -euo pipefail
[[ "${3:-/}" == / ]] || { echo 'Install Dama on the current startup volume.' >&2; exit 1; }
label=com.objlabs.dama
plist="/Library/LaunchDaemons/$label.plist"
app=/Applications/Dama.app
umask 077
hold=/var/run/dama-upgrade
files=(dama.sqlite dama.sqlite-wal dama.sqlite-shm dama.sqlite.git-key)
as_owner() { /usr/bin/sudo -H -u "$account" -- "$@"; }
loaded() { /bin/launchctl print "system/$label" >/dev/null 2>&1; }
stop_service() {
    /bin/launchctl bootout "system/$label"
    for ((i=0; i<30; i++)); do
        if ! loaded; then return; fi
        sleep 1
    done
    return 1
}
restart_previous() {
    if [[ -f "$backup/running" ]] && ! loaded; then
        /bin/launchctl bootstrap system "$plist"
    fi
}
