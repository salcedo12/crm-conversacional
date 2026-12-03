import { httpsCallable } from 'firebase/functions';
import { functions } from '@/config/firebase';
import type { LeadAnalysis } from '@/features/inbox/types';

/** Diagnóstico del lado CRM (derivado de datos ya guardados, sin costo IA). */
export interface CrmDossier {
  status:          string;
  source:          string;
  advisorName:     string;
  createdAt:       number | null;
  createdHour:     number;
  nightLead:       boolean;
  lastMessageAt:   number | null;
  lastMessageText: string;
  lastInboundAt:   number | null;
  firstContactAt:  number | null;
  advisorMsgCount: number;
  waitingReply:    boolean;
  waitingMin:      number | null;
  staleDays:       number | null;
  avgResponseMin:  number | null;
  responseSamples: number;
  flags:           string[];
}



/** Análisis IA sin los metadatos que solo existen cuando se persiste. */
export type DossierAi = Omit<LeadAnalysis, 'messageCount' | 'model' | 'analyzedBy' | 'analyzedAt'>;

export interface LeadDossier {
  generatedAt: number;
  crm:         CrmDossier;
  ai:          DossierAi | null;
}

const _generate = httpsCallable<
  { companyId: string; leadId: string; withAi: boolean },
  LeadDossier
>(functions, 'generateLeadDossier');

/**
 * Genera bajo demanda la radiografía CRM de un lead. NO se guarda en
 * base: cada clic consume lecturas del lead (+ IA si withAi).
 */
export async function generateLeadDossier(companyId: string, leadId: string, withAi = false): Promise<LeadDossier> {
  const r = await _generate({ companyId, leadId, withAi });
  return r.data;
}
