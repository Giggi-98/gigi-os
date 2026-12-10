// Helper di sistema (D-046): aggiornamento dei pacchetti, riavvio del server e aggiornamento di GIGI OS dall'interfaccia.
// GIGI OS non ha privilegi: scrive una richiesta (un file con il solo nome dell'azione) nella cartella delle richieste e
// un servizio systemd di root, installato dall'utente con scripts/host/install-host-helper.sh, esegue solo le azioni di un
// elenco fisso. Lo stato (pacchetti, riavvio, operazioni e loro output) è di root e qui si legge in sola lettura.
import { randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, openSync, readFileSync, readSync, closeSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getSetting, setSetting, type DB } from './db.js';
import type { Events } from './events.js';
import type { Audit } from './security.js';

export const ACTIONS = ['apt-check', 'apt-upgrade', 'reboot', 'reboot-cancel', 'gigi-update'] as const;
export type HostAction = (typeof ACTIONS)[number];
const LABEL: Record<string, string> = {
  'apt-check': 'Controllo dei pacchetti',
  'apt-upgrade': 'Aggiornamento dei pacchetti',
  reboot: 'Riavvio del server',
  'reboot-cancel': 'Annullamento del riavvio',
  'gigi-update': 'Aggiornamento di GIGI OS',
  refresh: 'Aggiornamento dello stato',
  invalid: 'Richiesta non valida',
};
/** Parola da scrivere per confermare le azioni che cambiano il sistema. */
export const CONFIRM: Partial<Record<HostAction, string>> = { 'apt-upgrade': 'AGGIORNA', reboot: 'RIAVVIA', 'gigi-update': 'AGGIORNA' };
const ID_RE = /^\d{13}-[0-9a-f]{8}$/;
// Pacchetti il cui aggiornamento riavvia il demone Docker, e con lui tutti i container
const DOCKER_PKG = /^(docker(\.io|-ce|-ce-cli|-ce-rootless-extras|-buildx-plugin|-compose-plugin|-compose-v2|-buildx)?|containerd(\.io)?|runc)$/;
const KERNEL_PKG = /^linux-(image|modules|generic|headers-generic|firmware)/;

export type Pkg = { name: string; version: string; from: string | null; suites: string[]; security: boolean; docker: boolean; kernel: boolean };
export type Job = {
  id: string;
  action: string;
  label: string;
  state: 'in coda' | 'in corso' | 'completata' | 'errore';
  requestedAt: number;
  started: number | null;
  ended: number | null;
  exit: number | null;
};
export type HelperStatus = {
  installed: boolean;
  /** La cartella delle richieste è scrivibile da GIGI OS (helper installato e cartella montata). */
  ready: boolean;
  helperVersion: number | null;
  updatedAt: number | null;
  reboot: { required: boolean; pkgs: string[]; scheduled: { mode: string; at: number } | null };
  aptListsAt: number | null;
  dpkgBusy: boolean;
  packages: Pkg[] | null;
  jobs: Job[];
};

export function parseKv(txt: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of txt.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

/** Righe di «apt list --upgradable»: nome/suite1,suite2 versione arch [upgradable from: vecchia] */
export function parseUpgradable(txt: string): Pkg[] {
  const out: Pkg[] = [];
  for (const line of txt.split('\n')) {
    const m = /^([a-z0-9][a-z0-9+.-]*)\/(\S+)\s+(\S+)\s+\S+(?:\s+\[upgradable from: ([^\]]+)\])?/.exec(line.trim());
    if (!m) continue;
    const suites = m[2].split(',');
    out.push({ name: m[1], version: m[3], from: m[4] ?? null, suites, security: suites.some((s) => /-security$/.test(s)), docker: DOCKER_PKG.test(m[1]), kernel: KERNEL_PKG.test(m[1]) });
  }
  return out.sort((a, b) => Number(b.security) - Number(a.security) || a.name.localeCompare(b.name));
}

const num = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : null);
/** Secondi (come li scrive l'helper) → millisecondi */
const ms = (v: string | undefined) => (num(v) === null ? null : num(v)! * 1000);
const read = (p: string) => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

/** Ultimi `max` byte di un file (i log di apt e di update.sh possono essere lunghi). */
function tail(p: string, max = 64 * 1024): string | null {
  let fd: number;
  try {
    fd = openSync(p, 'r');
  } catch {
    return null;
  }
  try {
    const size = statSync(p).size;
    const len = Math.min(size, max);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const s = buf.toString('utf8');
    return size > max ? `…\n${s.slice(s.indexOf('\n') + 1)}` : s;
  } finally {
    closeSync(fd);
  }
}

export class HostHelper {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private db: DB,
    private events: Pick<Events, 'add'>,
    private dirs: { requests: string; state: string },
    private opts: { now?: () => number; bootIdFile?: string } = {},
  ) {}

  private now() {
    return this.opts.now?.() ?? Date.now();
  }

  private ready() {
    try {
      accessSync(this.dirs.requests, constants.W_OK);
      return existsSync(path.join(this.dirs.state, 'status'));
    } catch {
      return false;
    }
  }

  jobs(): Job[] {
    const jobs: Job[] = [];
    const jobsDir = path.join(this.dirs.state, 'jobs');
    let names: string[] = [];
    try {
      names = readdirSync(jobsDir);
    } catch {}
    const done = new Set<string>();
    for (const n of names) {
      if (!n.endsWith('.state')) continue;
      const id = n.slice(0, -6);
      if (!ID_RE.test(id)) continue;
      const kv = parseKv(read(path.join(jobsDir, n)) ?? '');
      done.add(id);
      jobs.push({
        id,
        action: kv.action ?? 'invalid',
        label: LABEL[kv.action ?? 'invalid'] ?? kv.action ?? '?',
        state: kv.state === 'running' ? 'in corso' : kv.state === 'ok' ? 'completata' : 'errore',
        requestedAt: Number(id.slice(0, 13)),
        started: ms(kv.started),
        ended: ms(kv.ended),
        exit: num(kv.exit),
      });
    }
    // Richieste non ancora prese in carico dall'helper
    try {
      for (const n of readdirSync(this.dirs.requests)) {
        const id = n.replace(/\.req$/, '');
        if (!n.endsWith('.req') || !ID_RE.test(id) || done.has(id)) continue;
        const action = (read(path.join(this.dirs.requests, n)) ?? '').split(/[\s]/)[0];
        jobs.push({ id, action, label: LABEL[action] ?? action, state: 'in coda', requestedAt: Number(id.slice(0, 13)), started: null, ended: null, exit: null });
      }
    } catch {}
    return jobs.sort((a, b) => b.id.localeCompare(a.id)).slice(0, 20);
  }

  status(): HelperStatus {
    const kv = parseKv(read(path.join(this.dirs.state, 'status')) ?? '');
    const installed = !!kv.helper_version;
    const upg = installed && kv.apt_available === '1' ? read(path.join(this.dirs.state, 'upgradable.txt')) : null;
    const usec = num(kv.reboot_scheduled_usec);
    return {
      installed,
      ready: installed && this.ready(),
      helperVersion: num(kv.helper_version),
      updatedAt: ms(kv.updated_at),
      reboot: {
        required: kv.reboot_required === '1',
        pkgs: (kv.reboot_pkgs ?? '').split(' ').filter(Boolean),
        scheduled: kv.reboot_scheduled_mode && usec ? { mode: kv.reboot_scheduled_mode, at: Math.round(usec / 1000) } : null,
      },
      aptListsAt: ms(kv.apt_lists_at),
      dpkgBusy: kv.dpkg_busy === '1',
      packages: upg === null ? null : parseUpgradable(upg),
      jobs: installed ? this.jobs() : [],
    };
  }

  log(id: string): string | null {
    if (!ID_RE.test(id)) return null;
    return tail(path.join(this.dirs.state, 'jobs', `${id}.log`));
  }

  /** Deposita una richiesta; l'helper la esegue entro pochi secondi (systemd .path). */
  request(action: HostAction, arg?: number): Job {
    if (!this.ready()) throw Object.assign(new Error('Helper di sistema non installato: sul server, sudo sh scripts/host/install-host-helper.sh'), { statusCode: 409 });
    const busy = this.jobs().find((j) => j.action === action && (j.state === 'in coda' || j.state === 'in corso'));
    if (busy) throw Object.assign(new Error(`${LABEL[action]}: già ${busy.state}`), { statusCode: 409 });
    const id = `${this.now()}-${randomBytes(4).toString('hex')}`;
    const line = action === 'reboot' ? `reboot ${Math.round(arg ?? 1)}` : action;
    const tmp = path.join(this.dirs.requests, `.${id}.tmp`);
    writeFileSync(tmp, `${line}\n`, { mode: 0o600 });
    renameSync(tmp, path.join(this.dirs.requests, `${id}.req`));
    return { id, action, label: LABEL[action], state: 'in coda', requestedAt: Number(id.slice(0, 13)), started: null, ended: null, exit: null };
  }

  /** Avvisa (eventi «aggiornamenti»/«sistema») quando un'operazione finisce e quando il server è stato riavviato. */
  start(warn: (m: string, e?: object) => void) {
    try {
      const boot = readFileSync(this.opts.bootIdFile ?? '/proc/sys/kernel/random/boot_id', 'utf8').trim();
      const prev = getSetting(this.db, 'host.bootId');
      if (prev && prev !== boot) this.events.add('info', 'sistema', 'Il server è stato riavviato', null, `boot:${boot}`);
      if (prev !== boot) setSetting(this.db, 'host.bootId', boot);
    } catch (e) {
      warn('boot id non leggibile', { err: (e as Error).message });
    }
    this.announce(true);
    this.timer = setInterval(() => {
      try {
        this.announce(false);
      } catch (e) {
        warn('helper di sistema: stato non leggibile', { err: (e as Error).message });
      }
    }, 15_000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Un evento per operazione conclusa; al primo giro dopo l'installazione si segnano come già viste quelle vecchie. */
  announce(firstRun: boolean) {
    const jobs = this.jobs().filter((j) => j.state === 'completata' || j.state === 'errore');
    let seen: string[] | null = null;
    try {
      seen = JSON.parse(getSetting(this.db, 'hosthelper.announced') ?? 'null');
    } catch {}
    const known = new Set(seen ?? []);
    if (seen !== null || !firstRun)
      for (const j of jobs.filter((x) => !known.has(x.id)).reverse()) {
        if (j.action === 'refresh') continue;
        const ok = j.state === 'completata';
        this.events.add(ok ? 'info' : 'error', j.action === 'reboot' || j.action === 'reboot-cancel' ? 'sistema' : 'aggiornamenti', `${j.label}: ${ok ? 'completato' : 'non riuscito'}`, ok ? null : `Codice ${j.exit ?? '?'}: dettagli in Aggiornamenti → Operazioni`, `hostjob:${j.id}`);
      }
    setSetting(this.db, 'hosthelper.announced', JSON.stringify(jobs.map((j) => j.id).slice(0, 50)));
  }
}

export function registerHostHelper(app: FastifyInstance, h: HostHelper, audit: Audit, viewer: object, admin: object) {
  app.get('/api/v1/host/helper', viewer, async () => h.status());
  app.get<{ Params: { id: string } }>('/api/v1/host/helper/jobs/:id/log', admin, async (req, reply) => {
    const log = h.log(req.params.id);
    if (log === null) return reply.code(404).send({ error: 'Nessun output per questa operazione' });
    return { log };
  });
  app.post('/api/v1/host/helper/actions', { ...admin, config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (req, reply) => {
    const b = z
      .object({ action: z.enum(ACTIONS), delayMinutes: z.number().int().min(1).max(1440).optional(), confirm: z.string().max(32).optional() })
      .parse(req.body);
    const word = CONFIRM[b.action];
    if (word && b.confirm !== word) {
      audit.log(req, `host.${b.action}`, 'denied', null, { motivo: 'conferma mancante' });
      return reply.code(400).send({ error: `Conferma richiesta: scrivi ${word}` });
    }
    try {
      const job = h.request(b.action, b.delayMinutes);
      audit.log(req, `host.${b.action}`, 'ok', job.id, b.action === 'reboot' ? { minuti: b.delayMinutes ?? 1 } : undefined);
      return job;
    } catch (e) {
      const err = e as Error & { statusCode?: number };
      audit.log(req, `host.${b.action}`, 'error', null, { errore: err.message });
      return reply.code(err.statusCode ?? 500).send({ error: err.message });
    }
  });
}
