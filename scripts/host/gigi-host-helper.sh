#!/bin/sh
# GIGI OS — helper di sistema (D-046, D-047). Gira come root sull'host, avviato SOLO da systemd:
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
# Configurazione di root: quali stack compose si possono aggiornare dall'interfaccia (D-047)
CONF="@CONF@"
HELPER_VERSION=3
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
clean() { tr -d '\n' | tr -c 'A-Za-z0-9.+:~_ -' '_' | cut -c1-2000; }
NAME_RE='^[a-z0-9][a-z0-9_-]{0,62}$'

# Stack autorizzati: STACK_UPDATE_ALLOW="nome1 nome2" (oppure "*") nel file di configurazione; vuoto = nessuno
stacks_allowed() {
  [ -f "$CONF" ] || return 0
  sed -n 's/^STACK_UPDATE_ALLOW=//p' "$CONF" | tail -n 1 | tr -d "\"'" | tr -c 'a-z0-9_ *-' ' ' | sed 's/^ *//; s/ *$//'
}
stack_allowed() { # stack_allowed NOME
  [ "$1" != gigi-os ] || return 1
  for a in $(stacks_allowed | tr '*' '@'); do
    [ "$a" = @ ] && return 0
    [ "$a" = "$1" ] && return 0
  done
  return 1
}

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
  # Cosa installerebbe davvero «Aggiorna pacchetti»: Ubuntu rilascia alcuni aggiornamenti a scaglioni (phased) e apt li
  # trattiene; senza questa simulazione resterebbero in elenco anche dopo l'aggiornamento
  sim_ok=0
  if command -v apt-get >/dev/null 2>&1 && apt-get -s -o Debug::NoLocking=1 upgrade --with-new-pkgs 2>/dev/null >"$STATE_DIR/.sim.tmp"; then
    sed -n 's/^Inst \([^ :]*\).*/\1/p' "$STATE_DIR/.sim.tmp" >"$STATE_DIR/.installable.tmp"
    mv -f "$STATE_DIR/.installable.tmp" "$STATE_DIR/installable.txt"
    sim_ok=1
  fi
  rm -f "$STATE_DIR/.sim.tmp"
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
    kv apt_simulated "$sim_ok"
    kv dpkg_busy "$dpkg_busy"
    kv boot_id "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null | clean)"
    kv stacks_allowed "$(stacks_allowed | clean)"
  } >"$tmp"
  mv -f "$tmp" "$STATE_DIR/status"
}

# Stato di un'operazione: jobs/<id>.state (chiave=valore), output in jobs/<id>.log
job_state() { # job_state ID AZIONE STATO [CODICE]
  {
    kv action "$2"
    kv arg "${ARG:-}"
    kv state "$3"
    kv started "${STARTED:-$(date +%s)}"
    [ "$3" = running ] || kv ended "$(date +%s)"
    kv exit "${4:-}"
  } >"$JOBS/$1.state.tmp"
  mv -f "$JOBS/$1.state.tmp" "$JOBS/$1.state"
}

# Aggiorna le immagini di uno stack compose autorizzato e ricrea SOLO i servizi in esecuzione la cui immagine è cambiata.
# Cartella e file compose si ricavano dalle etichette dei container (come li ha avviati docker compose), non dalla richiesta.
stack_update() { # stack_update PROGETTO
  p="$1"
  if [ "$p" = gigi-os ]; then echo "GIGI OS si aggiorna con «Aggiorna GIGI OS»"; return 2; fi
  stack_allowed "$p" || { echo "Lo stack «$p» non è autorizzato: aggiungilo a STACK_UPDATE_ALLOW in $CONF"; return 3; }
  first="$(docker ps -a -q --filter "label=com.docker.compose.project=$p" | head -n 1)"
  [ -n "$first" ] || { echo "Nessun container dello stack «$p»"; return 4; }
  wd="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$first")"
  files="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$first")"
  PATH_RE='^/[A-Za-z0-9._/-]+$'
  printf '%s' "$wd" | grep -Eq "$PATH_RE" && [ -d "$wd" ] || { echo "Cartella dello stack non valida o sparita: $wd"; return 4; }
  set -- -p "$p" --project-directory "$wd"
  for f in $(printf '%s' "$files" | tr ',' ' '); do
    printf '%s' "$f" | grep -Eq "$PATH_RE" && [ -f "$f" ] || { echo "File compose non valido o sparito: $f"; return 4; }
    set -- "$@" -f "$f"
  done
  echo "Stack $p (cartella $wd)"
  echo "▸ Download delle immagini"
  docker compose "$@" pull --ignore-buildable || { echo "Download non riuscito: nessun container è stato toccato"; return 5; }
  echo "▸ Confronto con i container in esecuzione"
  svcs=""
  for id in $(docker ps -q --filter "label=com.docker.compose.project=$p"); do
    svc="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$id")"
    ref="$(docker inspect -f '{{.Config.Image}}' "$id")"
    cur="$(docker inspect -f '{{.Image}}' "$id")"
    new="$(docker image inspect -f '{{.Id}}' "$ref" 2>/dev/null || true)"
    printf '%s' "$svc" | grep -Eq '^[A-Za-z0-9._-]+$' || continue
    if [ -n "$new" ] && [ "$new" != "$cur" ]; then
      echo "  $svc: $ref, immagine nuova (prima ${cur#sha256:} → ${new#sha256:})"
      svcs="$svcs $svc"
    else
      echo "  $svc: invariato"
    fi
  done
  if [ -z "$svcs" ]; then echo "Nessuna immagine nuova: nessun container riavviato"; return 0; fi
  echo "▸ Ricreazione di:$svcs"
  # shellcheck disable=SC2086
  docker compose "$@" up -d --no-build --no-deps $svcs || return 6
  sleep 10
  docker compose "$@" ps
  echo "Le immagini precedenti restano sul disco (Docker → Pulizia) finché non le elimini."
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
    stack-update) stack_update "$2" ;;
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
    stack-update) printf '%s' "$arg" | grep -Eq "$NAME_RE" || action=invalid ;;
    *) action=invalid ;;
  esac
  [ -e "$JOBS/$name.state" ] && return # già eseguita (mai due volte la stessa richiesta)
  STARTED="$(date +%s)"
  ARG="$arg"
  [ "$action" != invalid ] || ARG=""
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
