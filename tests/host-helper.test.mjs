// Helper di sistema (D-046): parser, unione con il rilevamento, richieste dall'API e script di root eseguito
// con comandi finti (apt-get, shutdown, busctl): nessun pacchetto installato, nessun riavvio vero.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { HostHelper, parseKv, parseUpgradable } from '../apps/api/dist/host-helper.js';
import { mergeHost } from '../apps/api/dist/updates.js';
import { buildApp } from '../apps/api/dist/app.js';
import { openDb } from '../apps/api/dist/db.js';
import { Events } from '../apps/api/dist/events.js';
import { Integrations } from '../apps/api/dist/integrations.js';
import { Audit, LoginLimiter, Sessions } from '../apps/api/dist/security.js';
import { buildBlockList } from '../apps/api/dist/ssrf.js';
import { Vault } from '../apps/api/dist/vault.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const H = 3600_000;

const UPG = `apt/resolute-updates 3.2.2ubuntu0.1 amd64 [upgradable from: 3.2.1ubuntu0.1]
libc6/resolute-updates,resolute-security 2.42-0ubuntu3.2 amd64 [upgradable from: 2.42-0ubuntu3.1]
docker.io/resolute-updates 28.2.2-0ubuntu1 amd64 [upgradable from: 28.2.1-0ubuntu1]
linux-image-generic/resolute-updates 7.0.0.48.48 amd64 [upgradable from: 7.0.0.44.44]
riga senza senso
`;

test('parseUpgradable: sicurezza, Docker e kernel riconosciuti; righe estranee ignorate', () => {
  const p = parseUpgradable(UPG);
  assert.equal(p.length, 4);
  assert.equal(p[0].name, 'libc6', 'prima quelli di sicurezza');
  assert.equal(p[0].security, true);
  assert.equal(p[0].from, '2.42-0ubuntu3.1');
  assert.deepEqual(p.filter((x) => x.docker).map((x) => x.name), ['docker.io']);
  assert.deepEqual(p.filter((x) => x.kernel).map((x) => x.name), ['linux-image-generic']);
  assert.deepEqual(parseKv('a=1\nb=x=y\n\nrotto'), { a: '1', b: 'x=y' });
});

const agentHost = (over = {}) => ({
  supported: true,
  packages: { upgradable: 0, security: 0, esm: 27, at: Date.parse('2026-10-13T18:00:00Z') },
  apt: { lastUpdate: Date.parse('2026-12-10T05:01:00Z'), lastSuccess: Date.parse('2026-10-13T16:51:00Z'), lastUnattended: null, listsAt: Date.parse('2026-12-10T05:01:00Z') },
  unattendedEnabled: true,
  kernel: { running: '7.0.0-44-generic', newest: '7.0.0-48-generic', rebootNeeded: true },
  ...over,
});
const NOW = Date.parse('2026-12-10T19:00:00Z');

test('mergeHost senza helper: update-notifier fermo → conteggio sconosciuto, nessun falso «apt bloccato»', () => {
  const r = mergeHost(agentHost(), null, NOW);
  assert.equal(r.aptStale, false, 'gli indici sono di stamattina: apt funziona');
  assert.equal(r.packagesStale, true);
  assert.equal(r.packages.upgradable, null);
  assert.equal(r.source, 'update-notifier');
  // Indici davvero fermi da 4 giorni
  const old = mergeHost(agentHost({ apt: { ...agentHost().apt, listsAt: NOW - 96 * H } }), null, NOW);
  assert.equal(old.aptStale, true);
  // Agent vecchio senza listsAt: regola di prima
  const legacy = mergeHost(agentHost({ apt: { lastUpdate: NOW, lastSuccess: NOW - 72 * H, lastUnattended: null } }), null, NOW);
  assert.equal(legacy.aptStale, true);
});

test('mergeHost con helper: pacchetti reali e riavvio da /run/reboot-required', () => {
  const helper = { installed: true, packages: parseUpgradable(UPG), updatedAt: NOW - 60_000, aptListsAt: NOW - H, reboot: { required: true, pkgs: ['dbus'], scheduled: null } };
  const r = mergeHost(agentHost({ kernel: { running: '7.0.0-48-generic', newest: '7.0.0-48-generic', rebootNeeded: false } }), helper, NOW);
  assert.equal(r.source, 'helper');
  assert.equal(r.packages.upgradable, 4);
  assert.equal(r.packages.security, 1);
  assert.equal(r.packages.esm, 27);
  assert.equal(r.kernel.rebootNeeded, true);
  assert.deepEqual(r.rebootPkgs, ['dbus']);
  assert.equal(r.packagesStale, false);
});

// ───────── HostHelper (API) su cartelle temporanee ─────────
function fixture() {
  const base = mkdtempSync(path.join(tmpdir(), 'gigi-hh-'));
  const dirs = { requests: path.join(base, 'requests'), state: path.join(base, 'state') };
  mkdirSync(dirs.requests);
  mkdirSync(path.join(dirs.state, 'jobs'), { recursive: true });
  const db = openDb(path.join(base, 'db'));
  const events = new Events(db);
  return { base, dirs, db, events };
}
const writeStatus = (dirs, extra = '') =>
  writeFileSync(path.join(dirs.state, 'status'), `helper_version=1\nupdated_at=1796930000\nreboot_required=1\nreboot_pkgs=linux-image-7.0.0-48-generic dbus\nreboot_scheduled_mode=reboot\nreboot_scheduled_usec=1796931000000000\napt_lists_at=1796900000\napt_available=1\ndpkg_busy=0\n${extra}`);

test('HostHelper: non installato → richieste rifiutate; installato → richiesta scritta in modo atomico', () => {
  const f = fixture();
  const h = new HostHelper(f.db, f.events, f.dirs);
  assert.equal(h.status().installed, false);
  assert.throws(() => h.request('reboot', 5), /non installato/);
  writeStatus(f.dirs);
  writeFileSync(path.join(f.dirs.state, 'upgradable.txt'), UPG);
  const s = h.status();
  assert.equal(s.ready, true);
  assert.equal(s.packages.length, 4);
  assert.deepEqual(s.reboot, { required: true, pkgs: ['linux-image-7.0.0-48-generic', 'dbus'], scheduled: { mode: 'reboot', at: 1796931000000 } });
  assert.equal(s.aptListsAt, 1796900000000);
  const j = h.request('reboot', 5);
  assert.equal(readFileSync(path.join(f.dirs.requests, `${j.id}.req`), 'utf8'), 'reboot 5\n');
  assert.deepEqual(readdirSync(f.dirs.requests), [`${j.id}.req`], 'nessun file temporaneo rimasto');
  assert.equal(h.jobs()[0].state, 'in coda');
  assert.throws(() => h.request('reboot', 10), /già in coda/);
  h.request('apt-upgrade');
  assert.equal(h.jobs().length, 2);
  f.db.close();
  rmSync(f.base, { recursive: true, force: true });
});

test('HostHelper: operazioni concluse → un evento ciascuna, le vecchie non si annunciano; log in coda', () => {
  const f = fixture();
  writeStatus(f.dirs);
  const jobs = path.join(f.dirs.state, 'jobs');
  writeFileSync(path.join(jobs, '1796000000000-aaaaaaaa.state'), 'action=apt-upgrade\nstate=ok\nstarted=1796000000\nended=1796000100\nexit=0\n');
  const h = new HostHelper(f.db, f.events, f.dirs, { bootIdFile: path.join(f.base, 'boot') });
  writeFileSync(path.join(f.base, 'boot'), 'uno\n');
  h.announce(true);
  const count = () => f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE dedup LIKE 'hostjob:%'").get().n;
  assert.equal(count(), 0, 'al primo giro le operazioni vecchie non generano avvisi');
  writeFileSync(path.join(jobs, '1796000200000-bbbbbbbb.state'), 'action=apt-upgrade\nstate=error\nstarted=1796000200\nended=1796000300\nexit=100\n');
  writeFileSync(path.join(jobs, '1796000200000-bbbbbbbb.log'), 'x'.repeat(70 * 1024) + '\nE: errore finale\n');
  h.announce(false);
  h.announce(false);
  assert.equal(count(), 1);
  const ev = f.db.prepare("SELECT level, source, title FROM events WHERE dedup LIKE 'hostjob:%'").get();
  assert.deepEqual({ ...ev }, { level: 'error', source: 'aggiornamenti', title: 'Aggiornamento dei pacchetti: non riuscito' });
  const log = h.log('1796000200000-bbbbbbbb');
  assert.ok(log.length <= 64 * 1024 + 2 && log.endsWith('E: errore finale\n'));
  assert.equal(h.log('../../etc/passwd'), null);
  // Riavvio rilevato dal cambio del boot id
  h.start(() => {});
  h.stop();
  writeFileSync(path.join(f.base, 'boot'), 'due\n');
  h.start(() => {});
  h.stop();
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM events WHERE title = 'Il server è stato riavviato'").get().n, 1);
  f.db.close();
  rmSync(f.base, { recursive: true, force: true });
});

// ───────── Rotte ─────────
let app, rf, cookie, csrf;
before(async () => {
  rf = fixture();
  writeStatus(rf.dirs);
  app = await buildApp({
    db: rf.db,
    agent: { json: async () => ({}), stream: async () => { throw new Error('no'); } },
    integrations: new Integrations(rf.db, new Vault(randomBytes(32)), buildBlockList(['127.0.0.0/8']), rf.events),
    events: rf.events,
    sessions: new Sessions(rf.db, 3600_000, 86400_000),
    limiter: new LoginLimiter(rf.db, 5),
    audit: new Audit(rf.db),
    secureCookies: false,
    setupToken: () => 'x',
    consumeSetupToken: () => {},
    hostHelper: new HostHelper(rf.db, rf.events, rf.dirs),
  });
  const ok = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { username: 'gigi', password: 'una-frase-lunga-sicura', setupToken: 'x' } });
  cookie = ok.headers['set-cookie'].toString().split(';')[0];
  csrf = ok.json().user.csrf;
});
after(async () => {
  await app.close();
  rf.db.close();
  rmSync(rf.base, { recursive: true, force: true });
});
const post = (payload, c = cookie) => app.inject({ method: 'POST', url: '/api/v1/host/helper/actions', headers: { cookie: c, 'x-csrf-token': csrf }, payload });

test('rotte: conferma obbligatoria per riavvio e aggiornamenti, azioni fuori elenco rifiutate, audit', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/host/helper' })).statusCode, 401);
  assert.equal((await post({ action: 'reboot', delayMinutes: 1 })).statusCode, 400);
  assert.equal((await post({ action: 'reboot', delayMinutes: 1, confirm: 'riavvia' })).statusCode, 400);
  assert.equal((await post({ action: 'rm -rf /' })).statusCode, 400);
  assert.equal((await post({ action: 'reboot', delayMinutes: 0, confirm: 'RIAVVIA' })).statusCode, 400);
  const r = await post({ action: 'reboot', delayMinutes: 2, confirm: 'RIAVVIA' });
  assert.equal(r.statusCode, 200);
  assert.equal(readFileSync(path.join(rf.dirs.requests, `${r.json().id}.req`), 'utf8'), 'reboot 2\n');
  assert.equal((await post({ action: 'reboot-cancel' })).statusCode, 200, 'annullare non chiede conferma');
  assert.equal((await post({ action: 'apt-upgrade', confirm: 'AGGIORNA' })).statusCode, 200);
  assert.equal((await post({ action: 'apt-upgrade', confirm: 'AGGIORNA' })).statusCode, 409, 'già in coda');
  const st = await app.inject({ method: 'GET', url: '/api/v1/host/helper', headers: { cookie } });
  assert.equal(st.json().jobs.length, 3);
  const audit = rf.db.prepare("SELECT action, result FROM audit_log WHERE action LIKE 'host.%' ORDER BY id").all().map((x) => `${x.action}:${x.result}`);
  assert.deepEqual(audit, ['host.reboot:denied', 'host.reboot:denied', 'host.reboot:ok', 'host.reboot-cancel:ok', 'host.apt-upgrade:ok', 'host.apt-upgrade:error']);
});

// ───────── Script di root con comandi finti ─────────
function shellFixture() {
  const base = mkdtempSync(path.join(tmpdir(), 'gigi-hs-'));
  const req = path.join(base, 'requests');
  const state = path.join(base, 'state');
  const gigi = path.join(base, 'gigi');
  const stubs = path.join(base, 'stubs');
  const calls = path.join(base, 'calls.log');
  for (const d of [req, gigi, stubs]) mkdirSync(d);
  const stub = (name, body = '') => {
    writeFileSync(path.join(stubs, name), `#!/bin/sh\necho "${name} $*" >>"${calls}"\n${body}\n`);
    chmodSync(path.join(stubs, name), 0o755);
  };
  stub('apt-get');
  stub('apt', `printf 'Listing...\\n${UPG.split('\n')[0]}\\n'`);
  stub('shutdown');
  stub('busctl', `echo '(st) "reboot" 1796931000000000'`);
  stub('fuser', 'exit 1');
  writeFileSync(path.join(gigi, 'update.sh'), `echo "update.sh $*" >>"${calls}"\n`);
  const script = readFileSync(path.join(ROOT, 'scripts/host/gigi-host-helper.sh'), 'utf8').replace('@REQ_DIR@', req).replace('@STATE_DIR@', state).replace('@GIGI_DIR@', gigi);
  writeFileSync(path.join(base, 'helper.sh'), script);
  const run = (arg = 'run') => execFileSync('sh', [path.join(base, 'helper.sh'), arg], { env: { GIGI_HELPER_STUBS: stubs }, encoding: 'utf8' });
  const put = (id, content) => writeFileSync(path.join(req, `${id}.req`), content);
  const job = (id) => parseKv(readFileSync(path.join(state, 'jobs', `${id}.state`), 'utf8'));
  const callLog = () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '');
  return { base, req, state, run, put, job, callLog };
}

test('script: esegue solo le azioni in elenco, con argomenti fissi', () => {
  const s = shellFixture();
  s.put('1796000000001-00000001', 'apt-upgrade\n');
  s.put('1796000000002-00000002', 'reboot 5\n');
  s.put('1796000000003-00000003', 'gigi-update\n');
  s.put('1796000000004-00000004', 'reboot-cancel\n');
  s.run();
  const calls = s.callLog();
  assert.match(calls, /apt-get -o DPkg::Lock::Timeout=900 -o Dpkg::Use-Pty=0 update\n/);
  assert.match(calls, /apt-get .* -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade --with-new-pkgs\n/);
  assert.match(calls, /shutdown -r \+5 GIGI OS: riavvio richiesto/);
  assert.match(calls, /update\.sh --yes\n/);
  assert.match(calls, /shutdown -c/);
  for (const id of ['1796000000001-00000001', '1796000000002-00000002', '1796000000003-00000003', '1796000000004-00000004']) assert.equal(s.job(id).state, 'ok', id);
  assert.deepEqual(readdirSync(s.req), [], 'richieste consumate');
  const st = parseKv(readFileSync(path.join(s.state, 'status'), 'utf8'));
  assert.equal(st.helper_version, '1');
  assert.equal(st.reboot_scheduled_mode, 'reboot');
  assert.equal(st.reboot_scheduled_usec, '1796931000000000');
  assert.match(readFileSync(path.join(s.state, 'upgradable.txt'), 'utf8'), /^apt\/resolute-updates/);
  rmSync(s.base, { recursive: true, force: true });
});

test('script: contenuti ostili, nomi non validi, link e richieste ripetute non eseguono nulla', () => {
  const s = shellFixture();
  s.put('1796000000001-00000001', 'reboot 5; touch /tmp/pwned\n');
  s.put('1796000000002-00000002', 'reboot 0\n');
  s.put('1796000000003-00000003', 'reboot 99999\n');
  s.put('1796000000004-00000004', '$(id)\n');
  s.put('1796000000005-00000005', 'apt-upgrade --allow-downgrades\n');
  s.put('nome-strano', 'reboot 1\n');
  writeFileSync(path.join(s.base, 'bersaglio'), 'reboot 1\n');
  symlinkSync(path.join(s.base, 'bersaglio'), path.join(s.req, '1796000000006-00000006.req'));
  s.run();
  assert.equal(s.callLog().includes('shutdown'), false);
  assert.equal(s.callLog().includes('apt-get'), false);
  for (const n of [1, 2, 3, 4, 5]) assert.equal(s.job(`179600000000${n}-0000000${n}`).state, 'error');
  assert.equal(existsSync(path.join(s.state, 'jobs', '1796000000006-00000006.state')), false, 'il link si elimina senza seguirlo');
  assert.equal(readFileSync(path.join(s.base, 'bersaglio'), 'utf8'), 'reboot 1\n');
  assert.deepEqual(readdirSync(s.req), []);
  // Stesso id già eseguito: non si ripete
  s.put('1796000000007-00000007', 'reboot 3\n');
  s.run();
  s.put('1796000000007-00000007', 'reboot 3\n');
  s.run();
  assert.equal(s.callLog().match(/shutdown -r/g).length, 1);
  rmSync(s.base, { recursive: true, force: true });
});
