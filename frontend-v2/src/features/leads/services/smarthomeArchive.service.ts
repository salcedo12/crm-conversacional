import { httpsCallable } from 'firebase/functions';
import { functions } from '@/config/firebase';

/**
 * Archivo histórico de SmartHome (solo consulta). Las fechas son las ORIGINALES
 * de SmartHome (ms epoch) y nada de esto cuenta como seguimiento en el CRM.
 */
export interface SmartHomeArchiveEvent {
  id:       string;
  date:     number | null;
  action:   string;
  content:  string;
  system:   boolean;
  userName: string | null;
}

export interface SmartHomeArchiveProspect {
  prospectId:     string;
  name:           string;
  documentNumber: string | null;
  phones:         string[];
  email:          string | null;
  project:        string | null;
  modules:        string[];
  advisor:        string | null;
  saleCycle:      string | null;
  stage:          string | null;
  createdAtSh:    number | null;
  closedAtSh:     number | null;
  offeredValue:   number | null;
  eventCount:     number;
  firstEventAt:   number | null;
  lastEventAt:    number | null;
  events?:        SmartHomeArchiveEvent[];
}

const _get = httpsCallable<
  { companyId: string; leadId?: string; prospectId?: string; summaryOnly?: boolean },
  { prospects: SmartHomeArchiveProspect[] }
>(functions, 'getSmartHomeArchive');

/** Solo el resumen (sin eventos): para el aviso al abrir la ficha. */
export async function getSmartHomeArchiveSummaryForLead(companyId: string, leadId: string) {
  return (await _get({ companyId, leadId, summaryOnly: true })).data.prospects;
}

const _search = httpsCallable<
  { companyId: string; query: string },
  { results: SmartHomeArchiveProspect[] }
>(functions, 'searchSmartHomeArchive');

export async function getSmartHomeArchiveForLead(companyId: string, leadId: string) {
  return (await _get({ companyId, leadId })).data.prospects;
}

export async function getSmartHomeArchiveProspect(companyId: string, prospectId: string) {
  return (await _get({ companyId, prospectId })).data.prospects[0] ?? null;
}

export async function searchSmartHomeArchive(companyId: string, query: string) {
  return (await _search({ companyId, query })).data.results;
}

/** Fecha y hora en Bogotá, siempre con año (son datos históricos). */
export function formatArchiveDate(ms: number | null, withTime = true): string {
  if (!ms) return '—';
  return new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota',
    day: '2-digit', month: 'short', year: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  }).format(new Date(ms));
}
