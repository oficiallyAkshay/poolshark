#!/bin/bash
# A stand-in for systemctl in a container that has no systemd: it runs the poolshark unit file the way systemd would
# (User, Environment, EnvironmentFile, ExecStart, Restart=always, RestartSec) and nothing else. Run it with sudo.
set -eu
unit=/etc/systemd/system/poolshark.service
pidfile=/run/poolshark-unit.pid
value() { sed -n "s/^$1=//p" "$unit"; }
stop() {
	if [ -f "$pidfile" ]; then
		kill -TERM -- "-$(cat "$pidfile")" 2>/dev/null || true
		for _ in $(seq 1 60); do kill -0 -- "-$(cat "$pidfile")" 2>/dev/null || break; sleep 1; done
		rm -f "$pidfile"
	fi
}
start() {
	stop
	{
		echo '#!/bin/bash'
		echo "while true; do ( set -a; . $(value EnvironmentFile); set +a"
		value Environment | sed 's/^/export /'
		echo "exec runuser -u $(value User) -- $(value ExecStart) ) >> /var/log/poolshark-unit.log 2>&1; sleep 2; done"
	} > /run/poolshark-unit.sh
	setsid bash /run/poolshark-unit.sh </dev/null >/dev/null 2>&1 &
	echo $! > "$pidfile"
}
case "${1:-}" in
	daemon-reload) ;;
	enable) [ "${2:-}" = "--now" ] && start ;;
	disable) [ "${2:-}" = "--now" ] && stop ;;
	start | restart) start ;;
	stop) stop ;;
	*) echo "systemctl stand-in: not supported: $*" >&2; exit 1 ;;
esac
