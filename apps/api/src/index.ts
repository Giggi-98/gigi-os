import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AgentClient } from './agent.js';
import { buildApp } from './app.js';
import { config, hooksTls, tlsOptions } from './config.js';
import { buildHooksApp, fingerprint } from './hooks-server.js';
import { openDb } from './db.js';
import { Events, followDockerEvents } from './events.js';
import { Integrations } from './integrations.js';
import { MediaBridge } from './media.js';
import { Network } from './network.js';
import { Metrics } from './metrics.js';
import { Mfa } from './mfa.js';
import { Launcher } from './launcher.js';
import { TelegramBot } from './telegram.js';
import { Workflows } from './workflows/engine.js';
import { Digest } from './digest.js';
import { Updates } from './updates.js';
import { HostHelper } from './host-helper.js';
import { MFA_REQUIRED } from './mfa.js';
import { Automations, watchDownloads } from './automations.js';
import { Backups } from './backup.js';
import { getSetting, setSetting } from './db.js';
import { Audit, LoginLimiter, Sessions } from './security.js';
import { buildBlockList, validateUrl } from './ssrf.js';
import { Vault } from './vault.js';

const log = (level: string, msg: string, extra: object = {}) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...extra }));

async function main() {
  const db = openDb(config.dataDir);
  const vault = Vault.fromFile(config.masterKeyFile);
  const agent = new AgentClient(config.agentSocket);
  const events = new Events(db);
  const integrations = new Integrations(db, vault, buildBlockList(config.allowedTargets), events, config.host);
  const sessions = new Sessions(db, config.sessionIdleHours * 3600_000, config.sessionMaxDays * 86400_000);
  const limiter = new LoginLimiter(db);
  const audit = new Audit(db);
  const automations = new Automations(db, vault, integrations, buildBlockList(config.allowedTargets), buildBlockList, (m, e) => log('warn', m, e ?? {}));
  automations.seedRules();
  automations.ensurePresets();
  // Solo per i test con un finto server Telegram locale: in produzione non va impostata
  if (process.env.GIGI_TELEGRAM_API) automations.telegramBase = validateUrl(process.env.GIGI_TELEGRAM_API).origin;
  events.onAdd = (e) => automations.onEvent(e);
  const backups = new Backups(db, config.dataDir, config.backupDir, config.backupExtra, config.masterKeyFile, events, [
    {
      name: 'qbittorrent',
      root: '/backup-src/qbittorrent',
      include: /^(qBittorrent\.conf|qBittorrent-data\.conf|categories\.json|watched_folders\.json|BT_backup\/[^/]+\.(fastresume|torrent)|rss\/.+)$/,
    },
    {
      name: 'jellyfin',
      root: '/backup-src/jellyfin',
      include: /^(config\/[^/]+\.xml|root\/.+|plugins\/configurations\/.+\.xml)$/,
      sqlite: ['data/jellyfin.db'],
    },
  ]);
  backups.schedule((m, e) => log('warn', m, e ?? {}));
  const network = new Network(db, config.dataDir, agent, events, config.host);
  network.startMonitor((m, e) => log('warn', m, e ?? {}));
  const metrics = new Metrics(db, agent, config.metricsDays);
  const launcher = new Launcher(db, buildBlockList(config.allowedTargets), integrations, agent, () => network.listening(), config.host, config.port);
  launcher.start((m, e) => log('warn', m, e ?? {}));
  const mfa = new Mfa(db, vault);
  metrics.start((m, e) => log('warn', m, e ?? {}));
  const media = new MediaBridge(new AgentClient(config.mediaSocket, 'Motore media'), agent, integrations, events, new AgentClient(config.filesSocket, 'File manager'));
  const warn = (m: string, e?: object) => log('warn', m, e ?? {});
  // Dopo un aggiornamento (pacchetti o stack) il rilevamento si ripete subito, così la pagina non mostra dati vecchi
  const hostHelper = new HostHelper(db, events, config.hostHelper, {
    onJobDone: (j) => {
      if (['apt-check', 'apt-upgrade', 'stack-update'].includes(j.action)) void updates.check().catch((e) => warn('controllo aggiornamenti non riuscito', { err: (e as Error).message }));
    },
  });
  const updates = new Updates(db, agent, integrations, events, { version: config.version, releaseRepo: config.releaseRepo, stackRoots: config.stackRoots, hostHelper });
  updates.start(warn);
  hostHelper.start(warn);
  const digest = new Digest(db, automations, metrics, agent, integrations, media, undefined, updates);
  digest.start(warn);
  // Flussi (D-041): i blocchi usano gli stessi servizi dell'interfaccia, con le stesse protezioni
  const workflows = new Workflows(db, vault, {
    integration: (type) => {
      const i = integrations.list().find((x) => x.type === type && x.enabled);
      return i ? { id: i.id, name: i.name } : null;
    },
    integrationAction: (id, name, body) => integrations.action(id, name, body),
    integrationResource: (id, name, params) => integrations.resource(id, name, params, 0),
    notify: (channel, title, body, level, label) => automations.deliver(channel, title, body, level, label),
    channelIds: () => automations.channels().filter((c) => c.enabled).map((c) => c.id),
    event: (level, title, details) => events.add(level, 'automazioni', title, details ?? null),
    fetchOut: (url, init) => automations.fetchOut(url, init),
    docker: async (name, op) => {
      const c = await agent.json<{ name: string; controllable: boolean }>('GET', `/v1/containers/${encodeURIComponent(name)}`);
      if (!c.controllable) throw new Error(`Il container ${c.name} è protetto (GIGI_CONTROL_ALLOW)`);
      await agent.json('POST', `/v1/containers/${encodeURIComponent(name)}/${op}`, 60_000);
      events.add('info', 'docker', `${c.name}: ${op} richiesto da un flusso`);
    },
    rescanLibrary: () => media.libraryRescan(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    log: warn,
  });
  events.onAdd = (e) => {
    automations.onEvent(e);
    workflows.onEvent(e);
  };
  workflows.startScheduler();

  const bot = new TelegramBot({
    db,
    automations,
    audit,
    events,
    integrations,
    agent,
    metrics,
    media,
    digest,
    mfa: { required: (r) => MFA_REQUIRED.has(r), enabled: (id) => mfa.enabled(id) },
    warn,
  });
  bot.start();
  bot.workflows = workflows;
  workflows.approvalSender = (a) => bot.sendApproval(a);

  // Codice di setup monouso: serve solo finché non esiste alcun utente.
  const tokenFile = path.join(config.dataDir, 'setup-token');
  let setupToken: string | null = null;
  const hasUsers = (db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n > 0;
  if (!hasUsers) {
    setupToken = existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : randomBytes(9).toString('base64url');
    writeFileSync(tokenFile, setupToken, { mode: 0o600 });
    log('warn', `SETUP RICHIESTO — codice di setup monouso: ${setupToken}`);
  } else if (existsSync(tokenFile)) rmSync(tokenFile);

  const tls = tlsOptions();
  const app = await buildApp({
    db,
    agent,
    integrations,
    events,
    sessions,
    limiter,
    audit,
    secureCookies: !!tls,
    setupToken: () => setupToken,
    consumeSetupToken: () => {
      setupToken = null;
      rmSync(tokenFile, { force: true });
    },
    webDir: config.webDir,
    logger: { level: config.logLevel },
    https: tls,
    media,
    filesSocket: config.filesSocket,
    automations,
    backups,
    network,
    metrics,
    mfa,
    launcher,
    bot,
    digest,
    updates,
    hostHelper,
    workflows,
  });

  followDockerEvents(agent, events, (m, e) => log('warn', m, e ?? {}));

  // Manutenzione periodica: health integrazioni, disco, pulizia.
  const disks = async () => {
    try {
      const s = await agent.json<{ disks: { label: string; total: number; free: number; ok: boolean }[] }>('GET', '/v1/system');
      for (const dk of s.disks.filter((x) => x.ok && x.total > 0)) {
        const used = 1 - dk.free / dk.total;
        if (used > 0.9) events.add(used > 0.95 ? 'error' : 'warning', 'sistema', `Disco «${dk.label}» al ${Math.round(used * 100)}%`, null, `disk:${dk.label}`);
      }
    } catch {}
    try {
      const svc = await agent.json<{ name: string; active: string }[]>('GET', '/v1/systemd/services');
      for (const u of svc.filter((x) => x.active === 'failed')) {
        events.add('warning', 'sistema', `Servizio ${u.name} in errore`, 'Dettagli nella pagina Sistema → Servizi', `systemd:${u.name}:${new Date().toISOString().slice(0, 10)}`);
      }
    } catch {}
  };
  setInterval(() => void integrations.checkAll(), config.healthIntervalMs).unref();
  setInterval(() => void media.scan('pianificazione').catch((e) => log('warn', 'scansione media non riuscita', { err: (e as Error).message })), config.mediaScanMs).unref();
  setInterval(() => void disks(), 5 * 60_000).unref();
  const downloads = watchDownloads(
    integrations,
    events,
    () => JSON.parse(getSetting(db, 'downloads.seen') ?? '[]') as string[],
    (h) => setSetting(db, 'downloads.seen', JSON.stringify(h)),
  );
  setInterval(() => void downloads().catch(() => undefined), 60_000).unref();
  setInterval(() => {
    sessions.purge();
    limiter.purge();
    audit.purge(config.auditRetentionDays);
    events.purge();
  }, 3600_000).unref();
  setTimeout(() => {
    void integrations.checkAll();
    void disks();
  }, 3000).unref();

  await app.listen({ host: config.host, port: config.port });
  log('info', 'GIGI OS API in ascolto', { host: config.host, port: config.port, tls: !!tls });

  // Porta pubblica «solo webhook» (D-045), solo se configurata e con il suo certificato
  if (config.hooks.port) {
    const htls = hooksTls();
    if (!htls) log('warn', 'GIGI_HOOKS_PORT impostata ma manca il certificato secrets/hooks.crt: lancia scripts/init-secrets.sh', {});
    else {
      const hooks = await buildHooksApp({ workflows, https: htls, allow: config.hooks.allow, events });
      await hooks.listen({ host: config.host, port: config.hooks.port });
      log('info', 'webhook pubblici in ascolto', { host: config.host, port: config.hooks.port, fingerprint: fingerprint(htls.cert) });
    }
  }

  const stop = async () => {
    await app.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((e) => {
  log('error', 'avvio fallito', { err: (e as Error).message });
  process.exit(1);
});
