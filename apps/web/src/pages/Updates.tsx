// Aggiornamenti (D-032, D-046): rilevamento; con l'helper di sistema anche aggiornamento dei pacchetti, riavvio del server
// e aggiornamento di GIGI OS, sempre su richiesta di un admin. Per gli stack non suoi mostra il comando.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AppWindow, Boxes, Check, CircleArrowUp, Copy, HardDrive, ListChecks, Power, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { GigiUpdateDialog, JobsList, RebootDialog, StackUpdateDialog, UpgradeDialog, stackAllowed, stackBusy, useHelper, useHostAction, type HelperStatus } from '../components/HostOps';
import { Badge, Button, Card, Empty, ErrorBox, PageHeader, Skeleton, useToast, type Tone } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { ago, dateTime } from '../lib/format';

type Img = {
  ref: string;
  containers: string[];
  project: string | null;
  workingDir: string | null;
  status: 'aggiornato' | 'disponibile' | 'locale' | 'errore';
  error: string | null;
  newerVersion: string | null;
  versionError: string | null;
  managedByGigi: boolean;
};
type Result = {
  checkedAt: number;
  images: Img[] | null;
  imagesError: string | null;
  host: {
    supported: boolean;
    packages: { upgradable: number | null; security: number; esm: number; at: number | null; held?: number } | null;
    apt: { lastUpdate: number | null; lastSuccess: number | null; lastUnattended: number | null; listsAt?: number | null };
    unattendedEnabled: boolean;
    kernel: { running: string; newest: string | null; rebootNeeded: boolean };
    aptStale: boolean;
    packagesStale?: boolean;
    source?: 'helper' | 'update-notifier';
    rebootPkgs?: string[];
  } | null;
  hostError: string | null;
  apps: { name: string; status: 'aggiornato' | 'disponibile' | 'non configurato' | 'errore'; current: string | null; latest: string | null; detail: string | null }[];
  gigi: { version: string; latest: string | null; source: string | null; error: string | null; url?: string | null };
};

const tagOf = (ref: string) => {
  const name = ref.split('@')[0];
  const i = name.lastIndexOf(':');
  return i > name.lastIndexOf('/') ? name.slice(i + 1) : 'latest';
};
const newer = (a: string | null, b: string) => {
  if (!a) return false;
  const x = a.replace(/^v/, '').split('.').map(Number);
  const y = b.replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

function imgState(i: Img): [string, Tone] {
  if (i.status === 'locale') return ['costruita in locale', 'idle'];
  if (i.status === 'errore') return ['non verificabile', 'err'];
  if (i.newerVersion) return [`versione ${i.newerVersion}`, 'accent'];
  if (i.status === 'disponibile') return ['nuova immagine', 'accent'];
  return ['aggiornata', 'ok'];
}

function CopyCmd({ cmd }: { cmd: string }) {
  const [ok, setOk] = useState(false);
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <code className="min-w-0 truncate rounded bg-surface-2 px-2 py-1 font-mono text-[11px]" title={cmd}>
        {cmd}
      </code>
      <Button size="icon" variant="ghost" aria-label="Copia il comando" onClick={() => void navigator.clipboard?.writeText(cmd).then(() => setOk(true))}>
        {ok ? <Check /> : <Copy />}
      </Button>
    </div>
  );
}

function Todo({ i, hs, onUpdate }: { i: Img; hs: HelperStatus | undefined; onUpdate: (project: string) => void }) {
  const { isAdmin } = useAuth();
  if (i.status === 'locale') return <span className="text-xs text-muted">Si aggiorna ricostruendola dal suo progetto</span>;
  if (i.status === 'errore') return <span className="text-xs text-muted" title={i.error ?? undefined}>{i.error ?? 'Registry non raggiungibile'}</span>;
  if (!i.newerVersion && i.status !== 'disponibile') return <span className="text-xs text-muted">—</span>;
  if (i.managedByGigi)
    return (
      <Link to="/docker?tab=stacks" className="text-xs text-accent hover:underline">
        {i.newerVersion ? `Cambia il tag in ${i.newerVersion} e aggiorna da Docker → Stack` : 'Aggiorna da Docker → Stack'}
      </Link>
    );
  const cmd = i.workingDir ? `cd ${i.workingDir} && docker compose pull && docker compose up -d` : `docker pull ${i.ref}`;
  // Nuova immagine per lo stesso tag in uno stack autorizzato: si aggiorna da qui (D-047)
  if (i.status === 'disponibile' && i.project && stackAllowed(hs, i.project)) {
    const busy = stackBusy(hs, i.project);
    return (
      <div className="space-y-1">
        {isAdmin ? (
          <Button size="sm" variant="primary" disabled={busy} onClick={() => onUpdate(i.project!)}>
            <CircleArrowUp /> {busy ? 'Aggiornamento in corso…' : `Aggiorna lo stack ${i.project}`}
          </Button>
        ) : (
          <span className="text-xs text-muted">Un admin può aggiornarlo da qui</span>
        )}
        {i.newerVersion && (
          <p className="text-[11px] text-muted">
            Per passare a <code className="font-mono">{i.newerVersion}</code> cambia il tag nel compose (<code className="font-mono">{i.workingDir}</code>).
          </p>
        )}
      </div>
    );
  }
  const allowCmd =
    isAdmin && hs?.ready && i.project && i.project !== 'gigi-os' && i.status === 'disponibile'
      ? `sudo sh scripts/host/install-host-helper.sh --allow-stacks "${[...(hs.stacks.all ? ['*'] : hs.stacks.names), i.project].join(' ')}"`
      : null;
  return (
    <div className="space-y-1">
      {i.newerVersion && (
        <p className="text-xs text-fg-2">
          Nel compose cambia <code className="font-mono">{tagOf(i.ref)}</code> in <code className="font-mono">{i.newerVersion}</code>, poi:
        </p>
      )}
      <CopyCmd cmd={cmd} />
      {allowCmd && (
        <details className="text-[11px] text-muted">
          <summary className="cursor-pointer hover:text-fg">Aggiornarlo da qui con un clic</summary>
          <p className="mt-1">Autorizza lo stack «{i.project}» sul server (una volta; vale per gli aggiornamenti dello stesso tag):</p>
          <CopyCmd cmd={allowCmd} />
        </details>
      )}
    </div>
  );
}

export function UpdatesPage() {
  const { isAdmin } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['updates'], queryFn: () => api<Result | null>('/updates'), refetchInterval: 60_000 });
  const helper = useHelper();
  const hs = helper.data;
  const [dialog, setDialog] = useState<'reboot' | 'upgrade' | 'gigi' | null>(null);
  const [stackDialog, setStackDialog] = useState<string[] | null>(null);
  const check = useMutation({
    // Con l'helper si aggiornano anche gli indici di apt (in sottofondo, pochi secondi)
    mutationFn: async () => {
      if (hs?.ready && !hs.jobs.some((j) => j.action === 'apt-check' && (j.state === 'in coda' || j.state === 'in corso')))
        await api('/host/helper/actions', { method: 'POST', body: { action: 'apt-check' } }).catch(() => {});
      return api<Result>('/updates/check', { method: 'POST' });
    },
    onSuccess: (r) => {
      qc.setQueryData(['updates'], r);
      toast('ok', 'Controllo completato');
    },
    onError: (e: Error) => toast('err', e.message),
  });
  const r = q.data;
  const imgs = [...(r?.images ?? [])].sort((a, b) => Number(!!b.newerVersion || b.status === 'disponibile') - Number(!!a.newerVersion || a.status === 'disponibile') || a.ref.localeCompare(b.ref));
  const toUpdate = imgs.filter((i) => i.newerVersion || i.status === 'disponibile').length;
  const h = r?.host;
  // Stack autorizzati con almeno un'immagine nuova, per «Aggiorna tutti»
  const updatable = [...new Set(imgs.filter((i) => i.status === 'disponibile' && i.project && stackAllowed(hs, i.project) && !stackBusy(hs, i.project)).map((i) => i.project!))];
  const stacksFor = (projects: string[]) => projects.map((p) => ({ project: p, containers: imgs.filter((i) => i.project === p && i.status === 'disponibile').flatMap((i) => i.containers) }));
  const gigiNew = !!r && newer(r.gigi.latest, r.gigi.version);

  return (
    <div>
      <PageHeader
        title="Aggiornamenti"
        description={`GIGI OS non aggiorna nulla da solo: ogni aggiornamento o riavvio parte da un admin. Controllo automatico ogni 12 ore${r ? ` · ultimo ${ago(r.checkedAt)}` : ''}.`}
        actions={
          isAdmin && (
            <Button size="sm" variant="primary" onClick={() => check.mutate()} loading={check.isPending}>
              <RefreshCw /> Controlla ora
            </Button>
          )
        }
      />
      {q.isError && <ErrorBox error={q.error} />}
      {q.isPending && <Skeleton className="h-48 w-full" />}
      {q.data === null && (
        <Empty icon={<CircleArrowUp />} title="Nessun controllo ancora">
          Il primo parte 2 minuti dopo l’avvio di GIGI OS{isAdmin ? ', oppure usa «Controlla ora».' : '.'}
        </Empty>
      )}
      {r && (
        <div className="grid gap-4 xl:grid-cols-3">
          <Card
            title="Container"
            icon={<Boxes />}
            subtitle={r.images ? (toUpdate ? `${toUpdate} da aggiornare su ${imgs.length} immagini` : `Tutte le ${imgs.length} immagini verificabili sono aggiornate`) : undefined}
            actions={
              isAdmin &&
              updatable.length > 1 && (
                <Button size="sm" variant="primary" onClick={() => setStackDialog(updatable)}>
                  <CircleArrowUp /> Aggiorna tutti ({updatable.length})
                </Button>
              )
            }
            className="xl:col-span-3"
            bodyClassName="!px-0"
          >
            {r.imagesError && (
              <div className="px-4">
                <ErrorBox error={new Error(r.imagesError)} compact />
              </div>
            )}
            {r.images && (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] text-left text-[13px]">
                  <thead className="border-y border-line text-xs text-muted">
                    <tr>
                      <th className="px-4 py-2 font-medium">Container</th>
                      <th className="px-3 py-2 font-medium">Immagine</th>
                      <th className="px-3 py-2 font-medium">Stato</th>
                      <th className="px-4 py-2 font-medium">Cosa fare</th>
                    </tr>
                  </thead>
                  <tbody>
                    {imgs.map((i) => {
                      const [label, tone] = imgState(i);
                      return (
                        <tr key={i.ref} className="border-b border-line/60 align-top last:border-0">
                          <td className="px-4 py-2.5 font-medium">{i.containers.join(', ')}</td>
                          <td className="max-w-[260px] truncate px-3 py-2.5 font-mono text-xs text-fg-2" title={i.ref}>
                            {i.ref}
                          </td>
                          <td className="px-3 py-2.5">
                            <Badge tone={tone}>{label}</Badge>
                            {i.versionError && <div className="mt-1 text-[11px] text-muted" title={i.versionError}>versioni non controllate</div>}
                          </td>
                          <td className="max-w-[420px] px-4 py-2.5">
                            <Todo i={i} hs={hs} onUpdate={(p) => setStackDialog([p])} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <p className="px-4 pt-3 text-[11px] text-muted">
              «Nuova immagine»: il tag in uso (es. latest) punta a un’immagine più recente. «Versione»: per un tag fissato esiste un numero più alto. Le immagini costruite in locale non si possono confrontare.
            </p>
          </Card>

          <Card
            title="Sistema operativo"
            icon={<HardDrive />}
            className="xl:col-span-2"
            actions={
              isAdmin &&
              hs?.ready && (
                <div className="flex gap-2">
                  <Button size="sm" variant="primary" disabled={!hs.packages?.some((p) => !p.held) || hs.jobs.some((j) => j.action === 'apt-upgrade' && (j.state === 'in coda' || j.state === 'in corso'))} onClick={() => setDialog('upgrade')}>
                    <CircleArrowUp /> Aggiorna pacchetti
                  </Button>
                  <Button size="sm" variant={hs.reboot.required || h?.kernel.rebootNeeded ? 'danger' : 'secondary'} disabled={!!hs.reboot.scheduled} onClick={() => setDialog('reboot')}>
                    <Power /> Riavvia…
                  </Button>
                </div>
              )
            }
          >
            {r.hostError && <ErrorBox error={new Error(r.hostError)} compact />}
            {h && !h.supported && <p className="text-xs text-muted">Non disponibile su questo sistema: servono i file di apt di Debian/Ubuntu.</p>}
            {h?.supported && (
              <dl className="divide-y divide-line text-[13px]">
                <Row k="Pacchetti">
                  <Packages h={h} hs={hs} />
                </Row>
                <Row k="Indici dei pacchetti">
                  {h.apt.lastSuccess ? `aggiornati ${ago(h.apt.lastSuccess)}` : 'mai'}
                  {h.aptStale && (
                    <div className="mt-1 text-xs text-warn">
                      Da più di 3 giorni apt non riesce ad aggiornarli. Esegui <code className="font-mono whitespace-nowrap">sudo apt update</code> per vedere quale sorgente non risponde.
                    </div>
                  )}
                </Row>
                <Row k="Aggiornamenti automatici">
                  {h.unattendedEnabled ? <Badge tone="ok">attivi</Badge> : <Badge>non attivi</Badge>}
                  {h.apt.lastUnattended && <span className="ml-2 text-xs text-muted">ultimo giro {ago(h.apt.lastUnattended)}</span>}
                  {h.unattendedEnabled && <div className="mt-0.5 text-[11px] text-muted">Installano da soli gli aggiornamenti di sicurezza; il riavvio resta da fare.</div>}
                </Row>
                <Row k="Riavvio">
                  <RebootRow h={h} hs={hs} />
                </Row>
              </dl>
            )}
            {isAdmin && helper.isSuccess && !hs?.ready && <HelperHint hs={hs} />}
          </Card>

          <Card title="App e GIGI OS" icon={<AppWindow />}>
            <dl className="divide-y divide-line text-[13px]">
              {r.apps.map((a) => (
                <Row key={a.name} k={a.name}>
                  <Badge tone={a.status === 'disponibile' ? 'accent' : a.status === 'aggiornato' ? 'ok' : a.status === 'errore' ? 'err' : 'idle'}>{a.status}</Badge>
                  {(a.current || a.latest) && (
                    <span className="ml-2 font-mono text-xs text-muted">
                      {a.current}
                      {a.latest ? ` → ${a.latest}` : ''}
                    </span>
                  )}
                  {a.status === 'errore' && a.detail && <div className="mt-0.5 text-[11px] text-muted">{a.detail}</div>}
                </Row>
              ))}
              <Row k="GIGI OS">
                <span className="font-mono text-xs">{r.gigi.version}</span>
                {gigiNew && <Badge tone="accent" className="ml-2">{r.gigi.latest} disponibile</Badge>}
                {gigiNew && r.gigi.url && (
                  <a href={r.gigi.url} target="_blank" rel="noreferrer" className="ml-2 text-xs text-accent hover:underline">
                    Novità
                  </a>
                )}
                {gigiNew && isAdmin && hs?.ready && (
                  <div className="mt-1.5">
                    <Button size="sm" variant="primary" onClick={() => setDialog('gigi')} disabled={hs.jobs.some((j) => j.action === 'gigi-update' && (j.state === 'in coda' || j.state === 'in corso'))}>
                      <CircleArrowUp /> Aggiorna GIGI OS
                    </Button>
                  </div>
                )}
                {gigiNew && !hs?.ready && (
                  <div className="mt-1.5 space-y-1 text-[11px] text-muted">
                    <div>Sul server, nella cartella di GIGI OS (backup e ripristino automatici se qualcosa va storto):</div>
                    <CopyCmd cmd="sudo ./update.sh" />
                  </div>
                )}
                {!gigiNew && r.gigi.latest && !r.gigi.error && (
                  <div className="mt-0.5 text-[11px] text-muted">
                    È l’ultima versione pubblicata ({r.gigi.latest}, controllo {ago(r.checkedAt)}). «Aggiorna GIGI OS» compare quando ne esce una nuova{isAdmin ? ': «Controlla ora» la cerca subito' : ''}.
                  </div>
                )}
                {r.gigi.source && !r.gigi.error && !r.gigi.latest && <div className="mt-0.5 text-[11px] text-muted">Nessuna versione pubblicata su {r.gigi.source}</div>}
                {!r.gigi.source && <div className="mt-0.5 text-[11px] text-muted">Controllo delle release non configurato (GIGI_RELEASE_REPO)</div>}
                {r.gigi.error && <div className="mt-0.5 text-[11px] text-muted">{r.gigi.error}</div>}
              </Row>
            </dl>
          </Card>

          {hs?.installed && (
            <Card title="Operazioni" icon={<ListChecks />} subtitle="Eseguite sul server dall’helper di sistema" className="xl:col-span-3">
              <JobsList jobs={hs.jobs} />
            </Card>
          )}
        </div>
      )}
      <StackUpdateDialog open={!!stackDialog} onClose={() => setStackDialog(null)} stacks={stacksFor(stackDialog ?? [])} />
      <RebootDialog open={dialog === 'reboot'} onClose={() => setDialog(null)} status={hs} />
      <UpgradeDialog open={dialog === 'upgrade'} onClose={() => setDialog(null)} status={hs} />
      {r && r.gigi.latest && <GigiUpdateDialog open={dialog === 'gigi'} onClose={() => setDialog(null)} from={r.gigi.version} to={r.gigi.latest} />}
    </div>
  );
}

type Host = NonNullable<Result['host']>;

function Packages({ h, hs }: { h: Host; hs: HelperStatus | undefined }) {
  const [open, setOpen] = useState(false);
  const pkgs = hs?.installed ? hs.packages : null;
  if (h.packages?.upgradable === null || !h.packages)
    return (
      <>
        sconosciuto
        {h.packagesStale && (
          <div className="mt-0.5 text-[11px] text-muted">
            Il conteggio di update-notifier è fermo al {h.packages?.at ? dateTime(h.packages.at) : '?'} (pacchetto rimosso o non attivo). Con l’helper di sistema il conteggio torna reale.
          </div>
        )}
      </>
    );
  return (
    <>
      {h.packages.upgradable ? (
        <>
          <Badge tone={h.packages.security ? 'warn' : 'accent'}>{h.packages.upgradable} da aggiornare</Badge>
          {h.packages.security > 0 && <span className="ml-2 text-xs text-warn">{h.packages.security} di sicurezza</span>}
          {pkgs && pkgs.length > 0 && (
            <button type="button" className="ml-2 text-xs text-accent hover:underline" onClick={() => setOpen(!open)} aria-expanded={open}>
              {open ? 'Nascondi' : 'Elenco'}
            </button>
          )}
        </>
      ) : (
        <Badge tone="ok">aggiornati</Badge>
      )}
      {h.packages.held ? (
        <span className="ml-2 text-xs text-muted" title="Ubuntu rilascia alcuni aggiornamenti a scaglioni: apt li installa quando arriva il turno di questo server">
          +{h.packages.held} in attesa (rilascio graduale)
          {!h.packages.upgradable && pkgs && (
            <button type="button" className="ml-2 text-accent hover:underline" onClick={() => setOpen(!open)} aria-expanded={open}>
              {open ? 'Nascondi' : 'Elenco'}
            </button>
          )}
        </span>
      ) : null}
      {h.packages.esm ? <span className="ml-2 text-xs text-muted">+{h.packages.esm} con Ubuntu Pro (ESM)</span> : null}
      {h.packages.at && <div className="mt-0.5 text-[11px] text-muted">dati del {dateTime(h.packages.at)}</div>}
      {open && pkgs && (
        <ul className="mt-2 max-h-48 overflow-y-auto rounded-lg border border-line text-xs">
          {pkgs.map((p) => (
            <li key={p.name} className="flex gap-2 border-b border-line/60 px-2 py-1 last:border-0">
              <span className="font-mono">{p.name}</span>
              <span className="min-w-0 flex-1 truncate text-right font-mono text-muted">{p.version}</span>
              {p.held && <Badge>in attesa</Badge>}
              {p.security && <Badge tone="warn">sicurezza</Badge>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function RebootRow({ h, hs }: { h: Host; hs: HelperStatus | undefined }) {
  const { isAdmin } = useAuth();
  const cancel = useHostAction();
  const kernelNew = h.kernel.newest && h.kernel.newest !== h.kernel.running && h.kernel.rebootNeeded;
  const why = [kernelNew ? `kernel ${h.kernel.newest}` : null, ...(h.rebootPkgs ?? hs?.reboot.pkgs ?? []).filter((p) => !p.startsWith('linux-'))].filter(Boolean);
  return (
    <>
      {hs?.reboot.scheduled ? (
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="warn">programmato alle {new Date(hs.reboot.scheduled.at).toLocaleTimeString()}</Badge>
          {isAdmin && (
            <Button size="sm" loading={cancel.isPending} onClick={() => cancel.mutate({ action: 'reboot-cancel' })}>
              Annulla il riavvio
            </Button>
          )}
        </div>
      ) : h.kernel.rebootNeeded ? (
        <Badge tone="warn">necessario</Badge>
      ) : (
        <Badge tone="ok">non necessario</Badge>
      )}
      {why.length > 0 && <div className="mt-0.5 text-[11px] text-muted">Per: {why.join(', ')}</div>}
      <div className="mt-0.5 text-[11px] text-muted">
        Kernel in uso <span className="font-mono">{h.kernel.running}</span>
      </div>
    </>
  );
}

function HelperHint({ hs }: { hs: HelperStatus | undefined }) {
  return (
    <div className="mt-3 space-y-1.5 rounded-lg border border-line bg-surface-2 p-3 text-xs text-fg-2">
      <div className="font-medium text-fg">Aggiornare e riavviare da qui</div>
      {hs?.installed ? (
        <p>L’helper è installato ma GIGI OS non può scrivere nella sua cartella delle richieste: rilancia l’installazione e riavvia lo stack di GIGI OS.</p>
      ) : (
        <p>
          Serve l’helper di sistema: un piccolo servizio di root che esegue solo azioni fisse (aggiornare i pacchetti, riavviare, aggiornare GIGI OS) quando un admin lo chiede da qui. Sul server, nella cartella di GIGI OS:
        </p>
      )}
      <CopyCmd cmd="sudo sh scripts/host/install-host-helper.sh" />
    </div>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 py-2.5 sm:grid-cols-[170px_1fr]">
      <dt className="text-xs font-medium text-fg-2">{k}</dt>
      <dd>{children}</dd>
    </div>
  );
}
