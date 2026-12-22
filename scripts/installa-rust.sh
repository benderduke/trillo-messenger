#!/usr/bin/env bash
# Passa il servizio Trillo del Raspberry da Node a Rust, sugli stessi dati.
# Da lanciare sul Raspberry, con l'utente del servizio (senza sudo), dalla cartella
# che contiene gli eseguibili trillo-server-*:
#   bash installa-rust.sh                 installa (se qualcosa va storto torna da solo a Node)
#   bash installa-rust.sh --torna-a-node  torna al server Node
# Porta, nginx e indirizzo non cambiano. Il codice Node resta dov'e'.
set -euo pipefail
unit=trillo.service
dropin="$HOME/.config/systemd/user/$unit.d/rust.conf"
here="$(cd "$(dirname "$0")" && pwd)"
sc() { systemctl --user "$@"; }
die() { echo "ERRORE: $*" >&2; exit 1; }

if [ "${1:-}" = --torna-a-node ]; then
  rm -f "$dropin"
  sc daemon-reload
  sc restart "$unit"
  echo "Trillo usa di nuovo il server Node."
  exit 0
fi

case "$(uname -m)" in
  aarch64) bin="$here/trillo-server-aarch64" ;;
  armv7l) bin="$here/trillo-server-armv7" ;;
  x86_64) bin="$here/trillo-server-x86_64" ;;
  *) die "processore non previsto: $(uname -m)" ;;
esac
[ -f "$bin" ] || die "manca $bin"

# porta e file dati li chiediamo al server che sta girando
pid="$(sc show -p MainPID --value "$unit")"
[ "${pid:-0}" != 0 ] || die "$unit non e' attivo: avvialo e riprova"
var() { tr '\0' '\n' <"/proc/$pid/environ" | sed -n "s/^$1=//p" | head -1; }
port="$(var PORT)"
port="${port:-8080}"
dir="$(readlink "/proc/$pid/cwd")"
data="$(var DATA_FILE)"
data="${data:-$dir/data/server.json}"
case "$data" in /*) ;; *) data="$dir/$data" ;; esac
[ -s "$data" ] || die "non trovo il file dati ($data)"
url="http://127.0.0.1:$port"
key="$(curl -fsS "$url/api/push-key")" || die "il server attuale non risponde su $url"

mkdir -p "$HOME/.local/bin" "$(dirname "$dropin")"
install -m 755 "$bin" "$HOME/.local/bin/trillo-server.nuovo"
mv "$HOME/.local/bin/trillo-server.nuovo" "$HOME/.local/bin/trillo-server"

sc stop "$unit"
backup="$data.prima-di-rust-$(date +%Y%m%d-%H%M%S)"
torna() {
  echo "Qualcosa e' andato storto, torno al server Node." >&2
  rm -f "$dropin"
  sc daemon-reload
  sc restart "$unit"
  exit 1
}
trap torna ERR
cp -p "$data" "$backup"
cat >"$dropin" <<EOF
# Creato da installa-rust.sh. Per tornare a Node: installa-rust.sh --torna-a-node
[Service]
ExecStart=
ExecStart="$HOME/.local/bin/trillo-server"
Environment="DATA_FILE=$data"
EOF
sc daemon-reload
sc start "$unit"
ok=
for _ in $(seq 40); do
  # la stessa chiave delle notifiche vuol dire che ha letto i dati di prima
  if [ "$(curl -fsS "$url/api/push-key" 2>/dev/null)" = "$key" ]; then ok=1; break; fi
  sleep 0.5
done
[ -n "$ok" ] || torna
new="$(sc show -p MainPID --value "$unit")"
case "$(readlink "/proc/$new/exe")" in *trillo-server) ;; *) torna ;; esac
echo "Fatto: Trillo gira con il server Rust sulla porta $port ($(awk '/VmRSS/ {print int($2/1024) " MB di memoria"}' "/proc/$new/status"))."
echo "Copia dei dati di prima: $backup"
