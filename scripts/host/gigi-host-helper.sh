#!/bin/sh
# GIGI OS — helper di sistema (D-046). Gira come root sull'host, avviato SOLO da systemd:
#   gigi-host-helper.path    → c'è una richiesta in REQ_DIR → «run»
#   gigi-host-helper-refresh → ogni ora e all'avvio        → «refresh»
# GIGI OS può solo depositare richieste: un file per richiesta, con dentro il nome di un'azione dell'elenco
# qui sotto. Il contenuto non viene mai eseguito né passato a una shell; tutto il resto è rifiutato.
# Lo stato (STATE_DIR) è di root e GIGI OS lo legge in sola lettura.
# I valori @…@ li scrive install-host-helper.sh.
set -u
umask 022
# GIGI_HELPER_STUBS serve solo ai test (systemd avvia il servizio con un ambiente pulito)
PATH="${GIGI_HELPER_STUBS:+$GIGI_HELPER_STUBS:}/usr/sbin:/usr/bin:/sbin:/bin"
export PATH LC_ALL=C DEBIAN_FRONTEND=noninteractive

REQ_DIR="@REQ_DIR@"
STATE_DIR="@STATE_DIR@"
GIGI_DIR="@GIGI_DIR@"
HELPER_VERSION=1
KEEP_JOBS=20
JOBS="$STATE_DIR/jobs"
ID_RE='^[0-9]{13}-[0-9a-f]{8}$'

mkdir -p "$JOBS"
chmod 0755 "$STATE_DIR" "$JOBS"

# Un'operazione alla volta: un riavvio richiesto durante un aggiornamento dei pacchetti aspetta che finisca
exec 8>"$STATE_DIR/.lock"
flock 8

kv() { printf '%s=%s\n' "$1" "$2"; }
# Solo caratteri innocui nei valori scritti nello stato
clean() { tr -c 'A-Za-z0-9.+:~_ -' '_' | cut -c1-2000; }

write_status() {
  tmp="$STATE_DIR/.status.tmp"
  rr=0
  [ -f /run/reboot-required ] && rr=1
  pkgs=""
  [ -f /run/reboot-required.pkgs ] && pkgs="$(sort -u /run/reboot-required.pkgs | tr '\n' ' ' | clean)"
  # Riavvio programmato (shutdown -r +N): ("reboot", microsecondi) oppure ("", UINT64_MAX)
  sched_mode="" sched_usec=""
  if command -v busctl >/dev/null 2>&1; then
    s="$(busctl get-property org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager ScheduledShutdown 2>/dev/null || true)"
    sched_mode="$(printf '%s' "$s" | sed -n 's/^(st) "\([a-z-]*\)" [0-9]*$/\1/p')"
    sched_usec="$(printf '%s' "$s" | sed -n 's/^(st) "[a-z-]*" \([0-9]*\)$/\1/p')"
    [ -n "$sched_mode" ] || sched_usec=""
  fi
  lists="$(stat -c %Y /var/lib/apt/lists 2>/dev/null || true)"
  upg_ok=0
  if command -v apt >/dev/null 2>&1 && apt list --upgradable 2>/dev/null | grep -v '^Listing' >"$STATE_DIR/.upgradable.tmp"; then
    mv -f "$STATE_DIR/.upgradable.tmp" "$STATE_DIR/upgradable.txt"
    upg_ok=1
  fi
  dpkg_busy=0
  if command -v fuser >/dev/null 2>&1 && fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1; then dpkg_busy=1; fi
  {
    kv helper_version "$HELPER_VERSION"
    kv updated_at "$(date +%s)"
    kv reboot_required "$rr"
    kv reboot_pkgs "$pkgs"
    kv reboot_scheduled_mode "$sched_mode"
    kv reboot_scheduled_usec "$sched_usec"
    kv apt_lists_at "$lists"
    kv apt_available "$upg_ok"
    kv dpkg_busy "$dpkg_busy"
    kv boot_id "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null | clean)"
  } >"$tmp"
  mv -f "$tmp" "$STATE_DIR/status"
}

# Stato di un'operazione: jobs/<id>.state (chiave=valore), output in jobs/<id>.log
job_state() { # job_state ID AZIONE STATO [CODICE]
  {
    kv action "$2"
    kv state "$3"
    kv started "${STARTED:-$(date +%s)}"
    [ "$3" = running ] || kv ended "$(date +%s)"
    kv exit "${4:-}"
  } >"$JOBS/$1.state.tmp"
  mv -f "$JOBS/$1.state.tmp" "$JOBS/$1.state"
}

APT_OPTS="-o DPkg::Lock::Timeout=900 -o Dpkg::Use-Pty=0"
run_action() { # run_action AZIONE ARG — l'output va nel log dell'operazione
  case "$1" in
    apt-check)
      # shellcheck disable=SC2086
      apt-get $APT_OPTS update
      ;;
    apt-upgrade)
      # Come «apt upgrade»: installa anche i pacchetti nuovi necessari (es. un kernel) ma non ne rimuove mai.
      # File di configurazione modificati a mano: si tengono quelli attuali. needrestart elenca soltanto i servizi
      # da riavviare (non riavvia Docker e i container a sorpresa): li sistema il riavvio del server.
      export NEEDRESTART_MODE=l
      # shellcheck disable=SC2086
      apt-get $APT_OPTS update && apt-get $APT_OPTS -y \
        -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
        upgrade --with-new-pkgs
      ;;
    reboot)
      echo "Riavvio programmato tra $2 minuti"
      shutdown -r "+$2" "GIGI OS: riavvio richiesto dall'interfaccia (annullabile con: sudo shutdown -c)"
      ;;
    reboot-cancel)
      shutdown -c "GIGI OS: riavvio annullato"
      echo "Riavvio annullato"
      ;;
    gigi-update)
      [ -f "$GIGI_DIR/update.sh" ] || { echo "update.sh non trovato in $GIGI_DIR"; return 1; }
      sh "$GIGI_DIR/update.sh" --yes
      ;;
    refresh) echo "Stato aggiornato" ;;
    *) echo "Azione non consentita"; return 2 ;;
  esac
}

process() { # process FILE
  f="$1"
  name="$(basename "$f" .req)"
  # Solo file regolari (niente link), piccoli, con nome nel formato atteso
  if [ -L "$f" ] || [ ! -f "$f" ] || ! printf '%s' "$name" | grep -Eq "$ID_RE"; then
    rm -f -- "$f"
    return
  fi
  line="$(timeout 5 head -c 64 -- "$f" | head -n 1)"
  rm -f -- "$f"
  action="${line%% *}"
  arg=""
  [ "$action" = "$line" ] || arg="${line#* }"
  case "$action" in
    apt-check|apt-upgrade|reboot-cancel|gigi-update|refresh) [ -z "$arg" ] || action=invalid ;;
    reboot) printf '%s' "$arg" | grep -Eq '^[0-9]{1,4}$' && [ "$arg" -ge 1 ] && [ "$arg" -le 1440 ] || action=invalid ;;
    *) action=invalid ;;
  esac
  [ -e "$JOBS/$name.state" ] && return # già eseguita (mai due volte la stessa richiesta)
  STARTED="$(date +%s)"
  if [ "$action" = invalid ]; then
    echo "Richiesta rifiutata: non è un'azione consentita" >"$JOBS/$name.log"
    job_state "$name" invalid error 2
    return
  fi
  job_state "$name" "$action" running
  # gigi-update riavvia GIGI OS: lo stato si scrive qui, sull'host, e GIGI OS lo ritrova quando torna su
  run_action "$action" "$arg" >"$JOBS/$name.log" 2>&1 </dev/null
  code=$?
  if [ "$code" = 0 ]; then job_state "$name" "$action" ok 0; else job_state "$name" "$action" error "$code"; fi
  write_status
}

prune_jobs() {
  # shellcheck disable=SC2012
  ls -1t "$JOBS"/*.state 2>/dev/null | tail -n +$((KEEP_JOBS + 1)) | while read -r s; do
    rm -f -- "$s" "${s%.state}.log"
  done
}

case "${1:-}" in
  run)
    # Le richieste arrivate durante un'operazione lunga si eseguono subito dopo, in ordine (il glob è ordinato)
    rounds=0
    while [ "$rounds" -lt 50 ]; do
      found=0
      for f in "$REQ_DIR"/*.req; do
        [ -e "$f" ] || [ -L "$f" ] || continue
        found=1
        process "$f"
      done
      [ "$found" = 1 ] || break
      rounds=$((rounds + 1))
    done
    prune_jobs
    write_status
    ;;
  refresh) write_status ;;
  *) echo "Uso: $0 run|refresh" >&2; exit 2 ;;
esac
