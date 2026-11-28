import { useEffect, useState } from 'react';
import { Archive, ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import {
  formatArchiveDate,
  getSmartHomeArchiveForLead,
  getSmartHomeArchiveSummaryForLead,
  type SmartHomeArchiveEvent,
  type SmartHomeArchiveProspect,
} from '../services/smarthomeArchive.service';
import { SmartHomeHistoryNotice } from './SmartHomeHistoryNotice';

/**
 * Historial de SmartHome de un lead (archivo de solo consulta).
 * Al abrir la ficha consulta solo el resumen: si el cliente estuvo en SmartHome
 * muestra el aviso (regla: solo avisar) y el historial completo se carga al
 * desplegarlo. Si no estuvo, no muestra nada. Fechas originales; no es seguimiento.
 */
export function SmartHomeArchivePanel({ companyId, leadId }: { companyId: string; leadId: string }) {
  const [summary, setSummary] = useState<SmartHomeArchiveProspect[] | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [prospects, setProspects] = useState<SmartHomeArchiveProspect[] | null>(null);

  useEffect(() => {
    let alive = true;
    setSummary(null);
    setProspects(null);
    setOpen(false);
    getSmartHomeArchiveSummaryForLead(companyId, leadId)
      .then((s) => { if (alive) setSummary(s); })
      .catch(() => { if (alive) setSummary([]); });   // el aviso es opcional: si falla, no se muestra
    return () => { alive = false; };
  }, [companyId, leadId]);

  if (!summary || summary.length === 0) return null;
  const top = summary[0];

  const toggle = async () => {
    const next = !open;
    setOpen(next);
    if (!next || prospects) return;
    setLoading(true);
    setError('');
    try {
      setProspects(await getSmartHomeArchiveForLead(companyId, leadId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cargar el historial.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="border-t border-zinc-800 px-5 py-4">
      <button
        onClick={toggle}
        className="mb-2 flex w-full items-center justify-between text-[10px] font-semibold uppercase text-zinc-500 hover:text-zinc-300"
      >
        <span className="flex items-center gap-1.5">
          <Archive size={12} /> Historial SmartHome (archivo)
        </span>
        <span className="flex items-center gap-1 normal-case font-normal">
          {open ? 'Ocultar' : 'Ver historial'} {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>

      <SmartHomeHistoryNotice hint={top} compact />

      {open && (
        <div className="mt-3 space-y-3">
          <p className="text-[11px] text-zinc-500">
            Copia de solo consulta de lo que había en SmartHome. Las fechas son las originales y no cuenta como seguimiento.
          </p>
          {loading && <p className="flex items-center gap-2 text-xs text-zinc-400"><Loader2 size={13} className="animate-spin" /> Cargando…</p>}
          {error && <p className="rounded-md border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</p>}
          {prospects?.map((p) => <ArchiveProspectCard key={p.prospectId} prospect={p} />)}
        </div>
      )}
    </section>
  );
}

export function ArchiveProspectCard({ prospect: p }: { prospect: SmartHomeArchiveProspect }) {
  const [showSystem, setShowSystem] = useState(false);
  const events = (p.events ?? []).filter((e) => showSystem || !e.system);
  const systemCount = (p.events ?? []).filter((e) => e.system).length;

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-3">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="text-xs font-semibold text-zinc-200">{p.name || 'Sin nombre'}</p>
        <p className="text-[11px] text-zinc-500">
          Creado en SmartHome: {formatArchiveDate(p.createdAtSh, false)}
        </p>
      </div>
      <dl className="mb-3 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
        <Field label="Proyecto" value={p.project} />
        <Field label="Lote(s)" value={p.modules.join(', ')} />
        <Field label="Asesor" value={p.advisor} />
        <Field label="Ciclo / etapa" value={[p.saleCycle, p.stage].filter(Boolean).join(' · ')} />
        <Field label="Cédula" value={p.documentNumber} />
        <Field label="Cierre" value={p.closedAtSh ? formatArchiveDate(p.closedAtSh, false) : null} />
      </dl>

      <div className="mb-2 flex items-center justify-between text-[11px] text-zinc-500">
        <span>
          {p.eventCount} eventos
          {p.firstEventAt && ` · ${formatArchiveDate(p.firstEventAt, false)} → ${formatArchiveDate(p.lastEventAt, false)}`}
        </span>
        {systemCount > 0 && (
          <label className="flex cursor-pointer items-center gap-1">
            <input type="checkbox" checked={showSystem} onChange={(e) => setShowSystem(e.target.checked)} />
            Ver {systemCount} del sistema
          </label>
        )}
      </div>

      {events.length === 0 ? (
        <p className="text-[11px] text-zinc-600">Sin notas de asesor.</p>
      ) : (
        <ol className="max-h-80 space-y-2 overflow-y-auto pr-1">
          {events.map((e) => <ArchiveEventRow key={e.id} event={e} />)}
        </ol>
      )}
    </div>
  );
}

function ArchiveEventRow({ event: e }: { event: SmartHomeArchiveEvent }) {
  return (
    <li className={`border-l-2 pl-2 ${e.system ? 'border-zinc-700' : 'border-amber-500/50'}`}>
      <p className="text-[10px] text-zinc-500">
        {formatArchiveDate(e.date)} · {e.action || 'Evento'}{e.userName ? ` · ${e.userName}` : ''}
      </p>
      {e.content && <p className="whitespace-pre-wrap text-[11px] text-zinc-300">{e.content}</p>}
    </li>
  );
}

function Field({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <>
      <dt className="text-zinc-500">{label}</dt>
      <dd className="truncate text-zinc-300" title={value ?? ''}>{value || '—'}</dd>
    </>
  );
}
