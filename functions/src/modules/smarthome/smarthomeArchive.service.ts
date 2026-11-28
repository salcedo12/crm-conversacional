import type { Timestamp } from 'firebase-admin/firestore';
import { db } from '../../lib/admin';

/**
 * Archivo histórico de SmartHome (solo consulta). Ver scripts/smarthome-rescue/import-archive.cjs
 * y http/smarthomeArchive.function.ts. Nada de aquí cuenta como seguimiento.
 */
export const smartHomeArchiveCol = (companyId: string) =>
  db.collection('companies').doc(companyId).collection('smarthomeArchive');

export const archivePhoneKey = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-10);

/** Aviso corto "este número estuvo en SmartHome" (regla de negocio: solo avisar, no bloquea ni reasigna). */
export interface SmartHomeArchiveHint {
  prospectId:  string;
  project:     string | null;
  saleCycle:   string | null;
  stage:       string | null;
  advisor:     string | null;   // asesor que lo tenía en SmartHome (null si quien pregunta no es admin)
  lastEventAt: number | null;   // fecha ORIGINAL de la última gestión en SmartHome
  eventCount:  number;
  matches:     number;          // cuántos prospectos de SmartHome tienen ese número
}

export async function findSmartHomeArchiveHint(
  companyId: string,
  phone: unknown,
  opts: { includeAdvisor: boolean },
): Promise<SmartHomeArchiveHint | null> {
  const key = archivePhoneKey(phone);
  if (key.length < 7) return null;
  try {
    const snap = await smartHomeArchiveCol(companyId).where('phoneKeys', 'array-contains', key).limit(5).get();
    if (snap.empty) return null;
    // El más reciente por última gestión.
    const best = snap.docs
      .map((d) => ({ id: d.id, d: d.data() }))
      .sort((a, b) => ((b.d.lastEventAt as Timestamp | null)?.toMillis?.() ?? 0) - ((a.d.lastEventAt as Timestamp | null)?.toMillis?.() ?? 0))[0];
    return {
      prospectId:  best.id,
      project:     best.d.project ?? null,
      saleCycle:   best.d.saleCycle ?? null,
      stage:       best.d.stage ?? null,
      advisor:     opts.includeAdvisor ? best.d.advisor ?? null : null,
      lastEventAt: (best.d.lastEventAt as Timestamp | null)?.toMillis?.() ?? null,
      eventCount:  Number(best.d.eventCount ?? 0),
      matches:     snap.size,
    };
  } catch {
    // El aviso es informativo: si falla, la validación del teléfono sigue normal.
    return null;
  }
}
