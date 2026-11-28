import { useState } from 'react';
import { Archive, Loader2, Search, X } from 'lucide-react';
import {
  formatArchiveDate,
  getSmartHomeArchiveProspect,
  searchSmartHomeArchive,
  type SmartHomeArchiveProspect,
} from '../services/smarthomeArchive.service';
import { ArchiveProspectCard } from './SmartHomeArchivePanel';

/** Buscador del archivo de SmartHome por teléfono, cédula o nombre (solo administración). */
export function SmartHomeArchiveSearchModal({ companyId, onClose }: { companyId: string; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState<SmartHomeArchiveProspect[] | null>(null);
  const [selected, setSelected] = useState<SmartHomeArchiveProspect | null>(null);

  const run = async () => {
    if (q.trim().length < 3) return;
    setLoading(true);
    setError('');
    setSelected(null);
    try {
      setResults(await searchSmartHomeArchive(companyId, q.trim()));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo buscar.');
    } finally {
      setLoading(false);
    }
  };

  const open = async (p: SmartHomeArchiveProspect) => {
    setLoading(true);
    setError('');
    try {
      setSelected(await getSmartHomeArchiveProspect(companyId, p.prospectId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo abrir el historial.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl border border-zinc-800 bg-zinc-950"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div>
            <p className="flex items-center gap-2 text-sm font-semibold text-zinc-100"><Archive size={15} /> Archivo SmartHome</p>
            <p className="text-[11px] text-zinc-500">Solo consulta · fechas originales · no cuenta como seguimiento</p>
          </div>
          <button onClick={onClose} className="text-zinc-500 hover:text-zinc-200"><X size={16} /></button>
        </div>

        <div className="flex gap-2 border-b border-zinc-800 px-5 py-3">
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && run()}
            placeholder="Teléfono, cédula o nombre (desde el inicio)"
            className="flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-200 outline-none focus:border-amber-500/60"
          />
          <button
            onClick={run}
            disabled={loading || q.trim().length < 3}
            className="flex items-center gap-1.5 rounded-lg border border-amber-600/60 bg-amber-950/40 px-3 py-2 text-xs font-semibold text-amber-300 disabled:opacity-50"
          >
            {loading ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />} Buscar
          </button>
        </div>

        <div className="flex-1 space-y-2 overflow-y-auto px-5 py-4">
          {error && <p className="rounded-md border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</p>}
          {selected ? (
            <>
              <button onClick={() => setSelected(null)} className="text-[11px] text-sky-300 hover:text-sky-200">← Volver a resultados</button>
              <ArchiveProspectCard prospect={selected} />
            </>
          ) : results && results.length === 0 ? (
            <p className="text-xs text-zinc-500">Sin resultados en el archivo.</p>
          ) : (
            results?.map((p) => (
              <button
                key={p.prospectId}
                onClick={() => open(p)}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-left hover:border-zinc-600"
              >
                <p className="text-xs font-semibold text-zinc-200">{p.name || 'Sin nombre'}</p>
                <p className="text-[11px] text-zinc-500">
                  {[p.project, p.stage, p.advisor].filter(Boolean).join(' · ')} · {p.eventCount} eventos
                  {p.lastEventAt ? ` · último ${formatArchiveDate(p.lastEventAt, false)}` : ''}
                </p>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
