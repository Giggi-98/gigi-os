# Novità

Ogni versione ha un tag `vX.Y.Z`. Il workflow di release copia nella pagina della release la sezione con lo stesso numero.
Per aggiornare un server: `sudo ./update.sh` nella cartella di GIGI OS (vedi LEGGIMI.md).

## [Non rilasciato]

## [0.5.1] — 2026-12-10

Aggiornamento da 0.5.0: «Aggiorna GIGI OS» dalla pagina Aggiornamenti, oppure `sudo ./update.sh`. Nessuna migrazione del database.

- Sicurezza: Docker Compose dell’agent passa a v5.8.1, ricompilato con Go 1.26.12, containerd 2.4.2 e golang.org/x/net 0.65.0 (Trivy segnalava 3 vulnerabilità nel binario della 0.5.0).
- `update.sh` restituisce al proprietario della cartella i file di `.git` rimasti di root (es. dopo un `git commit` lanciato con sudo): prima l’aggiornamento si fermava con «impossibile scaricare da origin».

## [0.5.0] — 2026-12-10

Aggiornamento da 0.4.0: `sudo ./update.sh` (o «Aggiorna GIGI OS» dalla pagina Aggiornamenti): reinstalla da solo l’helper di sistema. Nessuna migrazione del database.

- **Aggiornamento degli stack Docker dall’interfaccia:** per gli stack compose autorizzati sul server (`sudo sh scripts/host/install-host-helper.sh --allow-stacks "jellyfin qbittorrent"`), «Aggiorna lo stack» o «Aggiorna tutti» scaricano le immagini nuove e ricreano solo i container la cui immagine è cambiata. Nessuno stack è autorizzato finché non lo decidi tu.
- `update.sh` aggiorna anche l’helper di sistema; l’installer dell’helper non resta più in attesa (poteva bloccarsi se lanciato da «Aggiorna GIGI OS»).
- Sicurezza: zod 4.6.7, react-router 7.18.7, fastify 5.12.8, fast-xml-parser 5.12.1, glob e minimatch aggiornati (`npm audit`: nessuna vulnerabilità).
- **L’installer propone gli strumenti dell’host:** `install.sh` chiede se installare l’helper di sistema e l’istantanea delle regole UFW (`--host-tools`, `--allow-stacks`); `update.sh` non li installa mai di nascosto e aggiorna l’helper solo dove c’è già.
- Pacchetti **in attesa** (Ubuntu li rilascia a scaglioni): l’helper simula `apt upgrade` e la pagina conta solo quelli che verrebbero installati davvero; gli altri compaiono come «in attesa» e «Aggiorna pacchetti» non li ripropone più a vuoto.
- La riga GIGI OS dice sempre se sei all’ultima versione pubblicata e quando comparirà «Aggiorna GIGI OS».
- Corretto: l’istantanea UFW usava sempre `/opt/gigi-os` anche con GIGI OS installato in un’altra cartella; nello stato dell’helper il boot id terminava con un carattere in più.

## [0.4.0] — 2026-12-10

Aggiornamento da 0.3.x: `sudo ./update.sh`. Poi, per aggiornare e riavviare dall’interfaccia, una volta sola: `sudo sh scripts/host/install-host-helper.sh` (vedi LEGGIMI.md → Helper di sistema). Nessuna migrazione del database.

- **Aggiornamenti e riavvio dall’interfaccia:** con l’helper di sistema (`sudo sh scripts/host/install-host-helper.sh`, una volta) gli admin aggiornano i pacchetti del sistema operativo, riavviano il server (programmato e annullabile) e aggiornano GIGI OS dalla pagina Aggiornamenti, con conferma, audit, output di ogni operazione e avvisi. Striscia in cima a ogni pagina per riavvii programmati e aggiornamenti in corso; la pagina si ricollega da sola dopo il riavvio. Evento «Il server è stato riavviato».
- Aggiornamenti del sistema operativo rilevati correttamente anche senza update-notifier: prima, se il pacchetto veniva rimosso (succede passando a Ubuntu 26.04), il conteggio restava fermo e compariva il falso avviso «apt non riesce ad aggiornare gli indici». Il riavvio necessario considera anche `/run/reboot-required` (es. dbus), non solo il kernel.

- Flussi: blocco «Una sola esecuzione per chiave» (una data nuova o un annullamento sostituiscono l’attesa precedente); il webhook ha i suoi dati di prova per «Esegui»; le esecuzioni dicono quando si fermano su un’uscita non collegata. Modello Borollo con annullamento, cambio di data, avviso «in programma» e ricerca anche col titolo originale.
- **Webhook da internet:** porta HTTPS separata che espone solo i webhook dei flussi (mai il pannello), con certificato dedicato al nome pubblico, blocco degli IP che sbagliano il token, reti ammesse e limiti; spenta di default (`GIGI_HOOKS_PORT`).
- GitHub: la release pubblica le immagini con il proprietario in minuscolo (GHCR lo richiede) e si può riavviare a mano per un tag già pubblicato; la CI usa Trivy fissato a un commit e riporta ogni vulnerabilità come annotazione.
- Immagini più sicure e leggere: aggiornamenti di sicurezza di Debian/Alpine applicati in build (es. `liblzma5`), npm, npx, corepack e yarn tolti dalle immagini finali.
- Docker Compose dell’agent ricompilato dai sorgenti ufficiali v5.6.0 con Go 1.26.9 e golang.org/x/net 0.60.0 (il binario pubblicato aveva 4 vulnerabilità alte già corrette).

## [0.3.1] — 2026-10-17

Aggiornamento da 0.3.0: `sudo ./update.sh` (applica da solo la migrazione 008 del database; copia dei dati in `backups/update-0.3.0-to-0.3.1-…`).

- **Flussi** in Automazioni: editor grafico stile n8n con blocchi di ricezione (webhook con token, API JSON, GitHub, RSS, pianificazione, eventi di GIGI OS, comandi Telegram), logica (filtri, strade, attese fino a una data, doppioni, conferme con pulsanti su Telegram) e azioni (notifiche, HTTP, ricerca e download torrent, Jellyfin, container). Storico di ogni esecuzione blocco per blocco. Modelli pronti: «Borollo: film confermato», «/film da Telegram», «Avvisami quando un titolo è pronto».
- **Controllo libreria** in Media: titoli rimasti in Jellyfin e Apollo senza più un torrent (con «Elimina») e schede di Jellyfin senza file (con «Togli da Jellyfin»).
- Un titolo eliminato sparisce da Jellyfin anche quando era l’ultimo della sua libreria (Jellyfin salta le cartelle vuote nella scansione); «Aggiunti di recente» si aggiorna da solo.
- Eliminando un torrent «con i file scaricati», avviso se il titolo resta in libreria e quindi in Jellyfin e Apollo.

## [0.3.0] — 2026-10-16

Prima versione pubblica.

- **Aggiornamento in un comando:** `sudo ./update.sh` scarica l’ultima versione, ricostruisce le immagini, salva una copia dei dati e, se la nuova versione non parte, torna da sola alla precedente. La pagina Aggiornamenti e il digest avvisano quando esce una versione nuova.
- **Elimina dalla libreria:** da Media si cerca un film, una serie o un episodio e lo si toglie (cestino o definitivo), insieme ai torrent con gli stessi file; sparisce da Jellyfin e Apollo in pochi secondi. «Elimina ovunque» trova le copie in libreria anche se importate prima di GIGI OS e dice prima cosa sparirà.
- **Dispositivi fidati per la verifica in due passaggi:** «Ricorda questo dispositivo» al login, per un periodo scelto dall’amministratore (da 1 a 90 giorni, oppure mai).
- **Installazione su qualsiasi server:** `install.sh` rileva IP, gruppi, fuso orario e configurazioni di Jellyfin e qBittorrent; nessun valore di un server specifico nel codice.
- **Interfaccia in italiano e inglese** (menu, componenti comuni, login, 2FA, dashboard; le altre pagine sono ancora in italiano).
- **Rilevamento aggiornamenti:** immagini dei container, nuove versioni per i tag fissati, sistema operativo, Jellyfin, Home Assistant e GIGI OS.
- Ruolo operatore e 2FA obbligatoria per amministratori e operatori; bot Telegram e digest; launcher delle app e ricerca Ctrl+K; storico di 30 giorni con previsione dei dischi.
- Già presenti: dashboard, Docker (container, stack compose, pulizia), rete, file manager, download con qBittorrent, importazione automatica in Jellyfin, automazioni e notifiche, backup, integrazioni.
