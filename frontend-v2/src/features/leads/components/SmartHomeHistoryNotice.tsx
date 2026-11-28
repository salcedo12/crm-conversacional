import { Archive } from 'lucide-react';
import { formatArchiveDate } from '../services/smarthomeArchive.service';

interface HintLike {
  project:     string | null;
  saleCycle:   string | null;
  stage:       string | null;
  advisor:     string | null;
  lastEventAt: number | null;
  eventCount:  number;
}

/**
 * Aviso "este cliente estuvo en SmartHome". Regla de negocio: SOLO informa; no
 * bloquea el registro ni cambia el asesor. Las fechas son las originales.
 */
export function SmartHomeHistoryNotice({ hint, compact = false }: { hint: HintLike; compact?: boolean }) {
  const parts = [
    hint.advisor ? `asesor ${hint.advisor}` : null,
    hint.lastEventAt ? `última gestión ${formatArchiveDate(hint.lastEventAt, false)}` : 'sin gestiones registradas',
    [hint.saleCycle, hint.stage].filter(Boolean).join(' · ') || null,
  ].filter(Boolean);

  return (
    <div className={`flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 ${compact ? 'px-2.5 py-2' : 'px-3 py-2.5'} text-amber-200`}>
      <Archive size={14} className="mt-0.5 shrink-0 text-amber-400" />
      <div className="text-[11px] leading-snug">
        <p className="font-semibold text-amber-300">Estuvo en SmartHome{hint.project ? ` (${hint.project})` : ''}</p>
        <p className="text-amber-200/80">{parts.join(' · ')}</p>
        {!compact && (
          <p className="mt-0.5 text-amber-200/60">Solo informativo: no cambia la asignación. El historial queda en la ficha del lead.</p>
        )}
      </div>
    </div>
  );
}
