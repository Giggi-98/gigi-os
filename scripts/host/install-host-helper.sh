#!/bin/sh
# Installa (o rimuove con --uninstall) l'helper di sistema di GIGI OS (D-046): permette agli admin di
# aggiornare i pacchetti del sistema operativo, riavviare il server e aggiornare GIGI OS dall'interfaccia.
# GIGI OS non ottiene privilegi: deposita richieste in REQ_DIR e un servizio systemd di root esegue solo
# le azioni di un elenco fisso (apt-check, apt-upgrade, reboot, reboot-cancel, gigi-update, stack-update, refresh).
# Rilanciarlo aggiorna l'helper senza toccare la configurazione (update.sh lo fa da solo).
# Uso: sudo sh scripts/host/install-host-helper.sh [--allow-stacks "jellyfin qbittorrent" | --allow-stacks "*"] [--uninstall]
#   --allow-stacks  stack compose che gli admin possono aggiornare dall'interfaccia (D-047); "" = nessuno
set -eu

BASE=/var/lib/gigi-os-host
REQ_DIR=$BASE/requests
STATE_DIR=$BASE/state
BIN=/usr/local/lib/gigi-os/gigi-host-helper
UNIT=gigi-host-helper
CONF=/etc/gigi-os/host-helper.conf
GIGI_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
# Utente dei container di GIGI OS (compose.yaml: user "1000:1000")
GIGI_UID=1000

[ "$(id -u)" -eq 0 ] || { echo "Esegui con sudo" >&2; exit 1; }

ALLOW_SET=0 ALLOW=""
case "${1:-}" in
  --allow-stacks)
    ALLOW_SET=1
    ALLOW="${2:-}"
    printf '%s' "$ALLOW" | grep -Eq '^[a-z0-9_ *-]*$' || { echo "Nomi di stack non validi: $ALLOW" >&2; exit 2; }
    ;;
esac

if [ "${1:-}" = "--uninstall" ]; then
  systemctl disable --now "$UNIT.path" "$UNIT-refresh.timer" 2>/dev/null || true
  rm -f "/etc/systemd/system/$UNIT.path" "/etc/systemd/system/$UNIT.service" \
    "/etc/systemd/system/$UNIT-refresh.service" "/etc/systemd/system/$UNIT-refresh.timer" "$BIN"
  rmdir /usr/local/lib/gigi-os 2>/dev/null || true
  systemctl daemon-reload
  rm -rf "$REQ_DIR" "$STATE_DIR"
  rm -f "$CONF"
  rmdir /etc/gigi-os 2>/dev/null || true
  echo "Rimosso. La pagina Aggiornamenti torna in sola lettura (le cartelle vuote in $BASE restano se GIGI OS è acceso)."
  exit 0
fi

command -v systemctl >/dev/null || { echo "Serve systemd" >&2; exit 1; }
command -v flock >/dev/null || { echo "Serve flock (util-linux)" >&2; exit 1; }
[ -f "$GIGI_DIR/compose.yaml" ] || { echo "Cartella di GIGI OS non trovata ($GIGI_DIR)" >&2; exit 1; }

# Il programma va in una cartella di root: GIGI OS e l'utente dei container non possono modificarlo
install -d -m 0755 -o root -g root /usr/local/lib/gigi-os
sed -e "s|@REQ_DIR@|$REQ_DIR|" -e "s|@STATE_DIR@|$STATE_DIR|" -e "s|@GIGI_DIR@|$GIGI_DIR|" -e "s|@CONF@|$CONF|" \
  "$GIGI_DIR/scripts/host/gigi-host-helper.sh" >"$BIN.tmp"
chown root:root "$BIN.tmp"
chmod 0755 "$BIN.tmp"
mv -f "$BIN.tmp" "$BIN"

# Configurazione di root (mai sovrascritta): nessuno stack autorizzato finché non lo decide l'utente
install -d -m 0755 -o root -g root /etc/gigi-os
if [ ! -f "$CONF" ]; then
  cat >"$CONF" <<'CONFEOF'
# GIGI OS — helper di sistema (D-046, D-047). Letto a ogni operazione: le modifiche valgono subito.
# Stack compose che gli admin possono aggiornare dalla pagina Aggiornamenti: scarica le immagini nuove e
# ricrea solo i servizi in esecuzione la cui immagine è cambiata. Nomi dei progetti come in «docker compose ls»,
# separati da spazi. Vuoto = nessuno; "*" = tutti (tranne gigi-os, che si aggiorna con update.sh).
STACK_UPDATE_ALLOW=""
CONFEOF
  chmod 0644 "$CONF"
fi
if [ "$ALLOW_SET" = 1 ]; then
  sed -i "s|^STACK_UPDATE_ALLOW=.*|STACK_UPDATE_ALLOW=\"$ALLOW\"|" "$CONF"
  echo "Stack aggiornabili dall'interfaccia: ${ALLOW:-nessuno}"
fi

# Richieste: scrivibili solo dall'utente dei container. Stato: di root, in sola lettura per tutti.
install -d -m 0755 -o root -g root "$BASE"
install -d -m 0700 -o "$GIGI_UID" -g "$GIGI_UID" "$REQ_DIR"
chown "$GIGI_UID:$GIGI_UID" "$REQ_DIR"
chmod 0700 "$REQ_DIR"
install -d -m 0755 -o root -g root "$STATE_DIR"
chown root:root "$STATE_DIR"
chmod 0755 "$STATE_DIR"

cat >"/etc/systemd/system/$UNIT.service" <<EOF
[Unit]
Description=GIGI OS: esegue le richieste dell'interfaccia (aggiornamenti, riavvio)
Documentation=file://$GIGI_DIR/DECISIONS.md

[Service]
Type=oneshot
ExecStart=$BIN run
# Un aggiornamento di GIGI OS ricostruisce le immagini: può durare parecchi minuti
TimeoutStartSec=3h
EOF

cat >"/etc/systemd/system/$UNIT.path" <<EOF
[Unit]
Description=GIGI OS: attende le richieste dell'interfaccia

[Path]
PathExistsGlob=$REQ_DIR/*.req
Unit=$UNIT.service

[Install]
WantedBy=paths.target
EOF

cat >"/etc/systemd/system/$UNIT-refresh.service" <<EOF
[Unit]
Description=GIGI OS: stato di pacchetti e riavvio per l'interfaccia

[Service]
Type=oneshot
ExecStart=$BIN refresh
EOF

cat >"/etc/systemd/system/$UNIT-refresh.timer" <<EOF
[Unit]
Description=GIGI OS: aggiorna ogni ora lo stato di pacchetti e riavvio

[Timer]
OnBootSec=2min
OnUnitActiveSec=1h

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now "$UNIT.path" "$UNIT-refresh.timer"
# --no-block: se l'installer lo lancia update.sh da «Aggiorna GIGI OS», l'helper sta lavorando e tiene il lock
systemctl start --no-block "$UNIT-refresh.service"
echo "Installato. Configurazione: $CONF; stato: $STATE_DIR/status"
echo "GIGI OS (dalla versione con D-046) lo vede entro un minuto in Sistema → Aggiornamenti."
