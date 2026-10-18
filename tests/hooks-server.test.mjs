// D-045: porta pubblica «solo webhook» — nient'altro raggiungibile, blocco degli IP che sbagliano il token,
// reti ammesse, limite sul corpo, impronta del certificato.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { openDb } from '../apps/api/dist/db.js';
import { Vault } from '../apps/api/dist/vault.js';
import { Workflows } from '../apps/api/dist/workflows/engine.js';
import { buildHooksApp, fingerprint } from '../apps/api/dist/hooks-server.js';

let dir, db, wf, https, wfId, token;
const events = [];
before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'gigi-hooks-'));
  db = openDb(dir);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=esempio.ddns.net', '-addext', 'subjectAltName=DNS:esempio.ddns.net', '-keyout', path.join(dir, 'k'), '-out', path.join(dir, 'c')], { stdio: 'ignore' });
  https = { cert: readFileSync(path.join(dir, 'c')), key: readFileSync(path.join(dir, 'k')) };
  wf = new Workflows(db, new Vault(randomBytes(32)), {
    integration: () => null,
    integrationAction: async () => ({}),
    integrationResource: async () => [],
    notify: async () => {},
    channelIds: () => [],
    event: () => {},
    fetchOut: async () => ({ status: 200, text: '{}', type: null }),
    docker: async () => {},
    rescanLibrary: async () => {},
    sleep: async () => {},
    now: () => Date.now(),
    log: () => {},
  });
  const f = wf.create('Hook', { nodes: [{ id: 'h', type: 'trigger.webhook', name: 'Arriva', config: {}, position: { x: 0, y: 0 } }], edges: [] }, 'admin');
  wfId = f.id;
  token = wf.newWebhookToken(f.id, 'h');
  wf.update(f.id, { enabled: true });
});
after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
const app = (o = {}) => buildHooksApp({ workflows: wf, https, allow: [], events: { add: (...a) => events.push(a) }, maxFails: 3, ...o });

test('solo i webhook: pannello, login e API restano irraggiungibili', async () => {
  const a = await app();
  for (const [method, url] of [['GET', '/'], ['GET', '/api/v1/auth/state'], ['POST', '/api/v1/auth/login'], ['GET', '/api/v1/workflows'], ['GET', '/index.html'], ['GET', `/api/v1/hooks/${wfId}/h`]]) {
    const r = await a.inject({ method, url, payload: method === 'POST' ? {} : undefined });
    assert.equal(r.statusCode, 404, `${method} ${url}`);
  }
  const ok = await a.inject({ method: 'POST', url: `/api/v1/hooks/${wfId}/h`, headers: { authorization: `Bearer ${token}` }, payload: { title: 'Dune' } });
  assert.equal(ok.statusCode, 202);
  assert.equal(ok.headers['cache-control'], 'no-store');
  await a.close();
});

test('token sbagliato ripetuto: IP bloccato (anche con il token giusto), gli altri no, evento di sicurezza', async () => {
  const a = await app();
  const url = `/api/v1/hooks/${wfId}/h`;
  const bad = { remoteAddress: '203.0.113.9' };
  for (let i = 0; i < 3; i++) assert.equal((await a.inject({ method: 'POST', url, ...bad, headers: { authorization: 'Bearer no' }, payload: {} })).statusCode, 401);
  assert.equal((await a.inject({ method: 'POST', url, ...bad, headers: { authorization: `Bearer ${token}` }, payload: {} })).statusCode, 429);
  assert.equal((await a.inject({ method: 'POST', url, remoteAddress: '198.51.100.7', headers: { authorization: `Bearer ${token}` }, payload: {} })).statusCode, 202);
  assert.ok(events.some((e) => e[1] === 'sicurezza' && /203\.0\.113\.9 bloccato/.test(e[2])));
  await a.close();
});

test('reti ammesse e limite sul corpo', async () => {
  const a = await app({ allow: ['198.51.100.0/24'] });
  const url = `/api/v1/hooks/${wfId}/h`;
  assert.equal((await a.inject({ method: 'POST', url, remoteAddress: '203.0.113.1', headers: { authorization: `Bearer ${token}` }, payload: {} })).statusCode, 403);
  assert.equal((await a.inject({ method: 'POST', url, remoteAddress: '198.51.100.20', headers: { authorization: `Bearer ${token}` }, payload: {} })).statusCode, 202);
  const big = await a.inject({ method: 'POST', url, remoteAddress: '198.51.100.20', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: JSON.stringify({ x: 'a'.repeat(70_000) }) });
  assert.equal(big.statusCode, 413);
  assert.doesNotMatch(big.body, /at |node_modules/, 'nessun dettaglio interno negli errori');
  await a.close();
});

test('impronta del certificato uguale a quella di openssl', () => {
  const ossl = execFileSync('openssl', ['x509', '-in', path.join(dir, 'c'), '-noout', '-fingerprint', '-sha256']).toString().split('=')[1].trim();
  assert.equal(fingerprint(https.cert), ossl);
});
