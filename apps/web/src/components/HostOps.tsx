// Operazioni sul server tramite l'helper di sistema (D-046): aggiornamento dei pacchetti, riavvio, aggiornamento di GIGI OS.
// L'API deposita solo una richiesta; l'helper di root sull'host la esegue. Qui: stato, conferme, avanzamento e log.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Power, RotateCcw, ScrollText, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { dateTime } from '../lib/format';
import { Badge, Button, Dialog, Input, Select, cx, useToast, type Tone } from './ui';

export type Pkg = { name: string; version: string; from: string | null; suites: string[]; security: boolean; docker: boolean; kernel: boolean; held: boolean };
export type Job = { id: string; action: string; arg: string | null; label: string; state: 'in coda' | 'in corso' | 'completata' | 'errore'; requestedAt: number; started: number | null; ended: number | null; exit: number | null };
export type HelperStatus = {
  installed: boolean;
  ready: boolean;
  helperVersion: number | null;
  stacks: { all: boolean; names: string[] };
  updatedAt: number | null;
  reboot: { required: boolean; pkgs: string[]; scheduled: { mode: string; at: number } | null };
  aptListsAt: number | null;
  dpkgBusy: boolean;
  packages: Pkg[] | null;
  jobs: Job[];
};
export type HostAction = 'apt-check' | 'apt-upgrade' | 'reboot' | 'reboot-cancel' | 'gigi-update' | 'stack-update';

export const active = (j: Job) => j.state === 'in coda' || j.state === 'in corso';
/** Lo stack si può aggiornare dall'interfaccia (autorizzato nella configurazione di root dell'helper, D-047). */
export const stackAllowed = (s: HelperStatus | undefined, project: string | null) =>
  !!s?.ready && !!project && project !== 'gigi-os' && (s.helperVersion ?? 0) >= 2 && (s.stacks.all || s.stacks.names.includes(project));
export const stackBusy = (s: HelperStatus | undefined, project: string) => !!s?.jobs.some((j) => j.action === 'stack-update' && j.arg === project && active(j));

/** Stato dell'helper: più frequente mentre c'è un'operazione in corso o un riavvio programmato. */
export function useHelper() {
  return useQuery({
    queryKey: ['host-helper'],
    queryFn: () => api<HelperStatus>('/host/helper'),
    refetchInterval: (q) => (q.state.data?.jobs.some(active) || q.state.data?.reboot.scheduled ? 4000 : 30_000),
    retry: false,
  });
}

export function useHostAction(onDone?: (a: HostAction) => void) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: (b: { action: HostAction; delayMinutes?: number; project?: string; confirm?: string }) => api<Job>('/host/helper/actions', { method: 'POST', body: b }),
    onSuccess: (j, b) => {
      toast('ok', `${j.label}: richiesta inviata`);
      void qc.invalidateQueries({ queryKey: ['host-helper'] });
      onDone?.(b.action);
    },
    onError: (e: Error) => toast('err', e.message),
  });
}

/** Il server risponde? Interroga /health solo quando serve (riavvio o aggiornamento di GIGI OS in corso). */
export function useReachable(enabled: boolean) {
  const [up, setUp] = useState(true);
  const [downSince, setDownSince] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled) {
      setUp(true);
      setDownSince(null);
      return;
    }
    let stop = false;
    const tick = async () => {
      let ok = false;
      try {
        ok = (await fetch('/api/v1/health', { cache: 'no-store', signal: AbortSignal.timeout(4000) })).ok;
      } catch {}
      if (stop) return;
      setUp(ok);
      setDownSince((d) => (ok ? null : d ?? Date.now()));
    };
    void tick();
    const id = setInterval(() => void tick(), 3000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [enabled]);
  return { up, downSince };
}

export function ConfirmWord({ word, value, onChange }: { word: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="mt-3 block text-xs text-fg-2">
      Per confermare scrivi <code className="font-mono font-semibold text-fg">{word}</code>
      <Input className="mt-1" value={value} onChange={(e) => onChange(e.target.value)} autoComplete="off" spellCheck={false} aria-label={`Scrivi ${word} per confermare`} />
    </label>
  );
}

/** Conteggio alla rovescia «tra 4 min 12 s». */
function useCountdown(at: number | null) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!at) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [at]);
  if (!at) return null;
  const s = Math.max(0, Math.round((at - now) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s` : `${s} s`;
}

export function RebootDialog({ open, onClose, status }: { open: boolean; onClose: () => void; status: HelperStatus | undefined }) {
  const [delay, setDelay] = useState(1);
  const [word, setWord] = useState('');
  const act = useHostAction(() => onClose());
  useEffect(() => {
    if (open) setWord('');
  }, [open]);
  const running = status?.jobs.find((j) => active(j) && j.action !== 'reboot');
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Riavvia il server"
      description="Riavvio completo della macchina, programmato e annullabile fino all’ultimo momento."
      footer={
        <>
          <Button onClick={onClose}>Annulla</Button>
          <Button variant="danger" disabled={word !== 'RIAVVIA'} loading={act.isPending} onClick={() => act.mutate({ action: 'reboot', delayMinutes: delay, confirm: word })}>
            <Power /> Riavvia
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-[13px]">
        <ul className="list-disc space-y-1 pl-5 text-fg-2">
          <li>Tutti i servizi (Jellyfin, Home Assistant, Armony, download…) e GIGI OS saranno irraggiungibili per qualche minuto.</li>
          <li>I container con riavvio automatico ripartono da soli; questa pagina si ricollega quando il server torna su.</li>
          <li>Le sessioni SSH aperte ricevono un avviso e vengono chiuse.</li>
        </ul>
        {status?.reboot.required && (
          <p className="text-xs text-muted">
            Motivo: {status.reboot.pkgs.length ? status.reboot.pkgs.join(', ') : 'aggiornamenti installati'}
          </p>
        )}
        {running && (
          <p className="flex gap-2 rounded-lg border border-warn/40 bg-warn/10 p-2 text-xs text-warn">
            <AlertTriangle className="size-4 shrink-0" /> «{running.label}» è {running.state}: il riavvio verrà programmato solo quando sarà finita.
          </p>
        )}
        {status?.dpkgBusy && (
          <p className="flex gap-2 rounded-lg border border-warn/40 bg-warn/10 p-2 text-xs text-warn">
            <AlertTriangle className="size-4 shrink-0" /> In questo momento il sistema sta installando pacchetti (aggiornamenti automatici): meglio attendere che finisca.
          </p>
        )}
        <label className="block text-xs text-fg-2">
          Quando
          <Select className="mt-1" value={String(delay)} onChange={(e) => setDelay(Number(e.target.value))}>
            <option value="1">Tra 1 minuto</option>
            <option value="5">Tra 5 minuti</option>
            <option value="15">Tra 15 minuti</option>
            <option value="60">Tra un’ora</option>
          </Select>
        </label>
        <ConfirmWord word="RIAVVIA" value={word} onChange={setWord} />
      </div>
    </Dialog>
  );
}

export function UpgradeDialog({ open, onClose, status }: { open: boolean; onClose: () => void; status: HelperStatus | undefined }) {
  const [word, setWord] = useState('');
  const act = useHostAction(() => onClose());
  useEffect(() => {
    if (open) setWord('');
  }, [open]);
  const pkgs = (status?.packages ?? []).filter((p) => !p.held);
  const held = (status?.packages ?? []).filter((p) => p.held);
  const docker = pkgs.filter((p) => p.docker);
  const kernel = pkgs.some((p) => p.kernel);
  const sec = pkgs.filter((p) => p.security).length;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      wide
      title="Aggiorna i pacchetti del sistema"
      description={`${pkgs.length} pacchetti${sec ? `, ${sec} di sicurezza` : ''}. Come «sudo apt update && sudo apt upgrade»: nessun pacchetto viene rimosso.`}
      footer={
        <>
          <Button onClick={onClose}>Annulla</Button>
          <Button variant="primary" disabled={word !== 'AGGIORNA'} loading={act.isPending} onClick={() => act.mutate({ action: 'apt-upgrade', confirm: word })}>
            Aggiorna
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-[13px]">
        {docker.length > 0 && (
          <p className="flex gap-2 rounded-lg border border-warn/40 bg-warn/10 p-2 text-xs text-warn">
            <AlertTriangle className="size-4 shrink-0" />
            Contiene {docker.map((d) => d.name).join(', ')}: Docker si riavvierà e con lui tutti i container (Jellyfin, Home Assistant, GIGI OS…) per circa un minuto.
          </p>
        )}
        <ul className="list-disc space-y-1 pl-5 text-xs text-fg-2">
          <li>I file di configurazione modificati a mano restano quelli attuali.</li>
          <li>I servizi non vengono riavviati a sorpresa: se serve, la pagina proporrà di riavviare il server{kernel ? ' (c’è un kernel nuovo, quindi servirà)' : ''}.</li>
          <li>Dura da pochi secondi a qualche minuto; l’avanzamento è in «Operazioni».</li>
          {held.length > 0 && (
            <li>
              {held.length} {held.length === 1 ? 'pacchetto resta' : 'pacchetti restano'} in attesa (Ubuntu li rilascia a scaglioni, oppure sono bloccati): {held.map((p) => p.name).join(', ')}.
            </li>
          )}
        </ul>
        <div className="max-h-56 overflow-y-auto rounded-lg border border-line">
          <table className="w-full text-left text-xs">
            <tbody>
              {pkgs.map((p) => (
                <tr key={p.name} className="border-b border-line/60 last:border-0">
                  <td className="px-3 py-1.5 font-mono">{p.name}</td>
                  <td className="px-3 py-1.5 font-mono text-muted">
                    {p.from} → {p.version}
                  </td>
                  <td className="px-3 py-1.5 text-right">{p.security && <Badge tone="warn">sicurezza</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ConfirmWord word="AGGIORNA" value={word} onChange={setWord} />
      </div>
    </Dialog>
  );
}

export function GigiUpdateDialog({ open, onClose, from, to }: { open: boolean; onClose: () => void; from: string; to: string }) {
  const [word, setWord] = useState('');
  const act = useHostAction(() => onClose());
  useEffect(() => {
    if (open) setWord('');
  }, [open]);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Aggiorna GIGI OS a ${to}`}
      description={`In uso: ${from}. Esegue update.sh sul server, come «sudo ./update.sh --yes».`}
      footer={
        <>
          <Button onClick={onClose}>Annulla</Button>
          <Button variant="primary" disabled={word !== 'AGGIORNA'} loading={act.isPending} onClick={() => act.mutate({ action: 'gigi-update', confirm: word })}>
            Aggiorna GIGI OS
          </Button>
        </>
      }
    >
      <ul className="list-disc space-y-1 pl-5 text-[13px] text-fg-2">
        <li>Costruisce le nuove immagini mentre GIGI OS continua a funzionare (alcuni minuti), poi lo ferma circa un minuto.</li>
        <li>Prima del riavvio copia i dati in backups/; se la nuova versione non parte, torna da sola a quella di prima.</li>
        <li>Gli altri container non vengono toccati.</li>
      </ul>
      <ConfirmWord word="AGGIORNA" value={word} onChange={setWord} />
    </Dialog>
  );
}

/** Aggiornamento di uno o più stack compose: download delle immagini e ricreazione dei soli servizi cambiati. */
export function StackUpdateDialog({ open, onClose, stacks }: { open: boolean; onClose: () => void; stacks: { project: string; containers: string[] }[] }) {
  const [word, setWord] = useState('');
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();
  const toast = useToast();
  useEffect(() => {
    if (open) setWord('');
  }, [open]);
  const go = async () => {
    setBusy(true);
    let ok = 0;
    for (const s of stacks) {
      try {
        await api('/host/helper/actions', { method: 'POST', body: { action: 'stack-update', project: s.project, confirm: word } });
        ok++;
      } catch (e) {
        toast('err', `${s.project}: ${(e as Error).message}`);
      }
    }
    setBusy(false);
    if (ok) toast('ok', ok === 1 ? 'Aggiornamento richiesto' : `${ok} aggiornamenti richiesti`);
    void qc.invalidateQueries({ queryKey: ['host-helper'] });
    onClose();
  };
  const names = stacks.flatMap((s) => s.containers);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={stacks.length === 1 ? `Aggiorna lo stack ${stacks[0].project}` : `Aggiorna ${stacks.length} stack`}
      description="Come «docker compose pull» seguito da «docker compose up -d» dei soli servizi con un’immagine nuova."
      footer={
        <>
          <Button onClick={onClose}>Annulla</Button>
          <Button variant="primary" disabled={word !== 'AGGIORNA' || !stacks.length} loading={busy} onClick={() => void go()}>
            Aggiorna
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-[13px]">
        <ul className="list-disc space-y-1 pl-5 text-fg-2">
          <li>
            I container con un’immagine nuova (<span className="font-mono text-xs">{names.join(', ')}</span>) vengono ricreati: restano fermi per qualche secondo, con gli stessi volumi e le stesse impostazioni del compose.
          </li>
          <li>Se nel frattempo hai modificato il compose di questi servizi senza applicarlo, le modifiche entrano in vigore ora.</li>
          <li>Le immagini precedenti restano sul disco finché non le elimini da Docker → Pulizia.</li>
          {stacks.length > 1 && <li>Gli stack si aggiornano uno alla volta; l’avanzamento è in «Operazioni».</li>}
        </ul>
        <ConfirmWord word="AGGIORNA" value={word} onChange={setWord} />
      </div>
    </Dialog>
  );
}

const JOB_TONE: Record<Job['state'], Tone> = { 'in coda': 'idle', 'in corso': 'accent', completata: 'ok', errore: 'err' };

export function JobsList({ jobs }: { jobs: Job[] }) {
  const { isAdmin } = useAuth();
  const [log, setLog] = useState<Job | null>(null);
  if (!jobs.length) return <p className="text-xs text-muted">Nessuna operazione ancora.</p>;
  return (
    <>
      <ul className="divide-y divide-line text-[13px]">
        {jobs.slice(0, 8).map((j) => (
          <li key={j.id} className="flex items-center gap-2 py-2">
            <div className="min-w-0 flex-1">
              <div className="font-medium">{j.label}</div>
              <div className="text-[11px] text-muted">
                {dateTime(j.requestedAt)}
                {j.ended && j.started ? ` · ${Math.max(1, Math.round((j.ended - j.started) / 1000))} s` : ''}
                {j.state === 'errore' && j.exit !== null ? ` · codice ${j.exit}` : ''}
              </div>
            </div>
            <Badge tone={JOB_TONE[j.state]}>{j.state}</Badge>
            {isAdmin && j.state !== 'in coda' && (
              <Button size="icon" variant="ghost" aria-label={`Output di ${j.label}`} onClick={() => setLog(j)}>
                <ScrollText />
              </Button>
            )}
          </li>
        ))}
      </ul>
      <LogDialog job={log} onClose={() => setLog(null)} />
    </>
  );
}

function LogDialog({ job, onClose }: { job: Job | null; onClose: () => void }) {
  const ref = useRef<HTMLPreElement>(null);
  const q = useQuery({
    queryKey: ['host-helper-log', job?.id],
    queryFn: () => api<{ log: string }>(`/host/helper/jobs/${job!.id}/log`),
    enabled: !!job,
    refetchInterval: job && active(job) ? 2000 : false,
  });
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [q.data]);
  return (
    <Dialog open={!!job} onClose={onClose} wide title={job?.label ?? ''} description={job ? `${dateTime(job.requestedAt)} · ${job.state}` : undefined}>
      <pre ref={ref} className="max-h-[60vh] overflow-auto rounded-lg bg-surface-2 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap">
        {q.isPending ? 'Caricamento…' : q.isError ? (q.error as Error).message : q.data?.log || '(nessun output)'}
      </pre>
    </Dialog>
  );
}

/**
 * Striscia in cima a ogni pagina: riavvio programmato (con annullamento), aggiornamento in corso,
 * server non raggiungibile durante un riavvio o un aggiornamento di GIGI OS.
 */
export function HostBanner() {
  const { isAdmin } = useAuth();
  const q = useHelper();
  const qc = useQueryClient();
  const s = q.data;
  const sched = s?.reboot.scheduled ?? null;
  const gigiJob = s?.jobs.find((j) => j.action === 'gigi-update' && active(j));
  const aptJob = s?.jobs.find((j) => j.action === 'apt-upgrade' && active(j));
  // Ultimo stato noto: se il server sparisce, la query fallisce ma questi restano
  const expectDown = useRef(false);
  expectDown.current = !!(sched && sched.at - Date.now() < 90_000) || !!gigiJob || (expectDown.current && q.isError);
  const { up, downSince } = useReachable(expectDown.current);
  const wasDown = useRef(false);
  const toast = useToast();
  useEffect(() => {
    if (!up) wasDown.current = true;
    if (up && wasDown.current) {
      wasDown.current = false;
      toast('ok', 'Il server è di nuovo raggiungibile');
      void qc.invalidateQueries();
    }
  }, [up, qc, toast]);
  const countdown = useCountdown(sched?.at ?? null);
  const cancel = useHostAction();
  const [hidden, setHidden] = useState(false);

  let tone: 'warn' | 'accent' | null = null;
  let text: React.ReactNode = null;
  if (!up) {
    tone = 'warn';
    text = (
      <>
        Server non raggiungibile{downSince ? ` da ${Math.round((Date.now() - downSince) / 1000)} s` : ''}: {gigiJob ? 'aggiornamento di GIGI OS' : 'riavvio'} in corso. La pagina si ricollega da sola.
      </>
    );
  } else if (sched) {
    tone = 'warn';
    text = (
      <>
        Riavvio del server programmato alle {new Date(sched.at).toLocaleTimeString()} {countdown && `(tra ${countdown})`}
      </>
    );
  } else if (gigiJob) {
    tone = 'accent';
    text = <>Aggiornamento di GIGI OS {gigiJob.state}: GIGI OS si fermerà per circa un minuto.</>;
  } else if (aptJob) {
    tone = 'accent';
    text = <>Aggiornamento dei pacchetti del sistema {aptJob.state}.</>;
  }
  if (!tone || (hidden && up)) return null;
  return (
    <div role="status" className={cx('mb-4 flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-[13px]', tone === 'warn' ? 'border-warn/40 bg-warn/10' : 'border-accent/40 bg-accent/10')}>
      {sched || !up ? <Power className="size-4 shrink-0" /> : <RotateCcw className="size-4 shrink-0 animate-spin [animation-duration:3s]" />}
      <span className="min-w-0 flex-1">{text}</span>
      {up && (
        <Link to="/aggiornamenti" className="text-xs text-accent hover:underline">
          Dettagli
        </Link>
      )}
      {up && sched && isAdmin && (
        <Button size="sm" loading={cancel.isPending} onClick={() => cancel.mutate({ action: 'reboot-cancel' })}>
          Annulla il riavvio
        </Button>
      )}
      {up && (
        <Button size="icon" variant="ghost" aria-label="Nascondi" onClick={() => setHidden(true)}>
          <X />
        </Button>
      )}
    </div>
  );
}
