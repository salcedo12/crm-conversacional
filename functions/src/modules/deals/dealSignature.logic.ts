import type { Deal, DealStatus, SignatureStatus } from './deals.types';

/** Estados en que el documento sigue en DocuBlock esperando firmas (se consulta). */
export const isPendingSignature = (status: SignatureStatus) => status === 'en_firma' || status === 'firmado_parcial';

/**
 * Documento "vigente" de cada tipo para la firma: el último que se envió a DocuBlock
 * (puede no ser la última versión: se puede escoger cuál enviar); si ninguno, el último.
 */
export const signatureDocOf = (deal: Pick<Deal, 'documents'>, kind: 'preventa' | 'promesa') => {
  const activeDocs = (deal.documents ?? []).filter((d) => d.kind === kind && !d.superseded);
  const sent = activeDocs
    .filter((d) => d.docublockDocumentId)
    .sort((a, b) => (a.sentAt?.toMillis?.() ?? 0) - (b.sentAt?.toMillis?.() ?? 0));
  return sent.at(-1) ?? activeDocs.at(-1);
};
const latest = signatureDocOf;

/**
 * Estado del negocio según la firma (preventa y promesa se envían a la vez):
 * - promesa_firmada: las dos firmadas.
 * - promesa_en_firma: preventa firmada, falta la promesa.
 * - preventa_en_firma: algo enviado y la preventa sin terminar.
 * Si nada está en firma (anulado/vencido/sin enviar) vuelve a "plan_listo".
 */
export function signatureDealStatus(deal: Pick<Deal, 'documents' | 'status'>): DealStatus {
  if (deal.status === 'anulado') return 'anulado';
  const preventa = latest(deal, 'preventa');
  const promesa = latest(deal, 'promesa');
  const signed = (s?: SignatureStatus) => s === 'firmado';
  const active = (s?: SignatureStatus) => !!s && (isPendingSignature(s) || s === 'firmado');
  if (signed(preventa?.signatureStatus) && signed(promesa?.signatureStatus)) return 'promesa_firmada';
  if (signed(preventa?.signatureStatus)) return 'promesa_en_firma';
  if (active(preventa?.signatureStatus) || active(promesa?.signatureStatus)) return 'preventa_en_firma';
  return 'plan_listo';
}

/**
 * Regla comercial de "venta" (informe comercial): todos los COMPRADORES firmaron la preventa
 * y la promesa vigentes. No espera al representante de Meraki ni al avalador, que tardan días.
 */
export function buyersSignedBothContracts(deal: Pick<Deal, 'documents' | 'status'>): boolean {
  if (deal.status === 'anulado') return false;
  return (['preventa', 'promesa'] as const).every((kind) => {
    const doc = latest(deal, kind);
    if (!doc?.docublockDocumentId) return false;
    if (doc.signatureStatus === 'firmado') return true;
    if (!isPendingSignature(doc.signatureStatus)) return false;
    const buyers = (doc.signature?.signers ?? []).filter((s) => s.source === 'buyer');
    return buyers.length > 0 && buyers.every((s) => s.signed);
  });
}

export interface SignatureStopActivityInput {
  status:               'anulado' | 'rechazado' | 'vencido';
  documentLabel:        string;
  version?:             number;
  source:               'docublock' | 'crm';
  signerEmail?:         string;
  reason?:              string;
  hasPendingOthers:     boolean;
  lotReturnedToReserve: boolean;
}

/**
 * Redacta título y detalle comprensibles para el historial del negocio cuando una firma
 * se anula, se rechaza o vence (sin exponer tecnicismos como nombres internos de webhook).
 */
export function formatSignatureStopActivity(input: SignatureStopActivityInput): { title: string; lines: string[] } {
  const versionPrefix = input.version ? `Versión ${input.version} · ` : '';

  let title: string;
  let detailLine: string;
  if (input.status === 'anulado') {
    if (input.source === 'crm') {
      title = `${input.documentLabel}: documento anulado en el CRM`;
      detailLine = `${versionPrefix}Motivo: ${input.reason?.trim() || 'Anulado manualmente por administración'}`;
    } else {
      title = `${input.documentLabel}: documento anulado en DocuBlock`;
      detailLine = `${versionPrefix}El proceso de firma fue cancelado directamente en DocuBlock`;
    }
  } else if (input.status === 'rechazado') {
    title = `${input.documentLabel}: firma rechazada`;
    detailLine = `${versionPrefix}${input.signerEmail
      ? `${input.signerEmail} rechazó firmar el documento en DocuBlock`
      : 'Un firmante rechazó el documento en DocuBlock'}`;
  } else {
    title = `${input.documentLabel}: enlace de firma vencido`;
    detailLine = `${versionPrefix}El plazo para firmar venció sin completarse en DocuBlock`;
  }

  const nextStepLine = input.lotReturnedToReserve
    ? 'Sin firmas activas · El lote volvió a reserva (NEGOCIACIÓN) y ya puedes enviar una nueva versión'
    : input.hasPendingOthers
      ? 'Otros documentos siguen pendientes de firma · El lote continúa en TRÁMITE'
      : 'Ya puedes enviar una nueva versión a firma si lo necesitas';

  return { title, lines: [detailLine, nextStepLine] };
}
