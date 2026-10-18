// Porta pubblica «solo webhook» (D-045): un secondo server HTTPS dentro gigi-api che espone soltanto
// POST/PUT /api/v1/hooks/<flusso>/<blocco>. Niente pannello, niente login, niente file statici: tutto il resto è 404.
// Pensata per un inoltro dal router (es. armony-net.ddns.net:48470 → 192.168.222.200:8471); il pannello resta sulla LAN.
import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyRequest } from 'fastify';
import type { Events } from './events.js';
import { buildBlockList } from './ssrf.js';
import type { Workflows } from './workflows/engine.js';
import { hookHandler } from './workflows/routes.js';

export type HooksOptions = {
  workflows: Workflows;
  https: { cert: Buffer; key: Buffer };
  /** Reti o indirizzi ammessi (vuoto = tutti): utile se il servizio esterno ha un IP fisso */
  allow: string[];
  events: Pick<Events, 'add'>;
  now?: () => number;
  /** Tentativi con token sbagliato prima del blocco dell'IP, e durata del blocco */
  maxFails?: number;
  blockMs?: number;
};

const WINDOW = 10 * 60_000;

export async function buildHooksApp(o: HooksOptions) {
  const now = o.now ?? Date.now;
  const maxFails = o.maxFails ?? 10;
  const blockMs = o.blockMs ?? 30 * 60_000;
  const app = Fastify({ https: o.https, bodyLimit: 64 * 1024, trustProxy: false, logger: false, connectionTimeout: 15_000, requestTimeout: 15_000 });
  await app.register(rateLimit, { global: true, max: 30, timeWindow: '1 minute' });
  const allow = o.allow.length ? buildBlockList(o.allow) : null;
  const fails = new Map<string, number[]>();
  const blocked = new Map<string, number>();

  app.addHook('onRequest', async (req, reply) => {
    const ip = req.ip;
    if (allow && !allow.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4')) return reply.code(403).send({ error: 'Indirizzo non ammesso' });
    const until = blocked.get(ip);
    if (until && until > now()) return reply.code(429).send({ error: 'Troppi tentativi con token non valido: riprova più tardi' });
    if (until) blocked.delete(ip);
  });
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'no-store');
  });

  // Token sbagliati: dopo maxFails in 10 minuti l'IP resta fuori per blockMs, con un evento di sicurezza
  const onResult = (req: FastifyRequest, status: number) => {
    if (status !== 401) return;
    const t = now();
    const list = (fails.get(req.ip) ?? []).filter((x) => t - x < WINDOW);
    list.push(t);
    fails.set(req.ip, list);
    if (fails.size > 5000) for (const k of [...fails.keys()].slice(0, 1000)) fails.delete(k);
    if (list.length >= maxFails) {
      blocked.set(req.ip, t + blockMs);
      fails.delete(req.ip);
      o.events.add('warning', 'sicurezza', `Webhook pubblico: ${req.ip} bloccato per ${Math.round(blockMs / 60_000)} minuti`, `${maxFails} tentativi con token non valido in 10 minuti`);
    }
  };
  const handler = hookHandler(o.workflows, onResult);
  app.post('/api/v1/hooks/:wf/:node', handler);
  app.put('/api/v1/hooks/:wf/:node', handler);
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'Non trovato' }));
  // Errori senza dettagli interni (JSON non valido, corpo troppo grande, limite di frequenza)
  app.setErrorHandler((err: { statusCode?: number; message?: string }, _req, reply) => {
    const code = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    reply.code(code).send({ error: code === 413 ? 'Corpo troppo grande (massimo 64 KB)' : code === 429 ? 'Troppe richieste' : code < 500 ? 'Richiesta non valida' : 'Errore interno' });
  });
  return app;
}

/** Impronta SHA-256 del certificato, da dare a chi chiama per fissarlo («pinning») */
export function fingerprint(cert: Buffer) {
  return new X509Certificate(cert).fingerprint256;
}
