import { expandRows } from './paymentPlan';
import { sameLot } from './dealDocumentLot.logic';
import type { Deal, DealAttachment, PaymentPlan } from './deals.types';

export interface SeparationQuotaProgress {
  index: number;
  amount: number;
  date: string;
  paidToward: number;
  remainingForQuota: number;
  cumulativeRequired: number;
  status: 'covered' | 'partial' | 'pending';
}

export interface SeparationProgress {
  installments: SeparationQuotaProgress[];
  requiredTotal: number;
  paidTotal: number;
  proofCount: number;
  remainingTotal: number;
  overpaidTotal: number;
  complete: boolean;
}

export interface SeparationDueNotice {
  dueDate: string;
  quotaAmountSum: number;
  pendingForDate: number;
  requiredTotal: number;
  paidTotal: number;
  remainingTotal: number;
}

type DealSeparationInput = Pick<Deal, 'status' | 'lot' | 'plan' | 'attachments'>;

const MONTHS_ES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];

/** Extrae cronológicamente las cuotas de separación del plan (modo simple o específico). */
export function getSeparationInstallments(plan: PaymentPlan | null | undefined): Array<{ amount: number; date: string }> {
  if (!plan) return [];
  const fromRows = expandRows(plan.rows ?? [])
    .filter((row) => row.kind === 'separacion' && row.amount > 0 && row.date)
    .map((row) => ({ amount: row.amount, date: row.date }));
  if (fromRows.length > 0) return fromRows;

  return [...(plan.simple?.separationPayments ?? [])]
    .filter((p) => p.amount > 0 && /^\d{4}-\d{2}-\d{2}$/.test(p.date))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** True si el soporte fue cargado cuando el negocio tenía otro lote distinto al actual. */
export function isAttachmentFromOtherLot(attachment: Pick<DealAttachment, 'lot'>, deal: Pick<Deal, 'lot'>): boolean {
  return Boolean(attachment.lot && deal.lot && !sameLot(attachment.lot, deal.lot));
}

/**
 * Calcula el progreso real de la separación asignando el total abonado (comprobantes reales)
 * en orden cronológico sobre las cuotas pactadas, tolerando pagos parciales, adelantados o en más/menos cuotas.
 */
export function computeSeparationProgress(deal: DealSeparationInput): SeparationProgress {
  const scheduled = getSeparationInstallments(deal.plan);
  const currentProofs = (deal.attachments ?? []).filter(
    (att) => att.category === 'separation_payment' && !isAttachmentFromOtherLot(att, deal),
  );
  const paidTotal = currentProofs.reduce((sum, att) => sum + (att.paymentAmount ?? 0), 0);

  let pool = paidTotal;
  let cumulativeRequired = 0;
  const installments: SeparationQuotaProgress[] = scheduled.map((item, idx) => {
    cumulativeRequired += item.amount;
    const paidToward = Math.min(item.amount, Math.max(0, pool));
    pool = Math.max(0, pool - paidToward);
    const remainingForQuota = Math.max(0, item.amount - paidToward);
    const status: SeparationQuotaProgress['status'] =
      remainingForQuota === 0 ? 'covered' : paidToward > 0 ? 'partial' : 'pending';

    return {
      index: idx + 1,
      amount: item.amount,
      date: item.date,
      paidToward,
      remainingForQuota,
      cumulativeRequired,
      status,
    };
  });

  const requiredTotal = scheduled.reduce((sum, item) => sum + item.amount, 0) || (deal.plan?.simple?.separationTotal ?? 0);
  const remainingTotal = Math.max(0, requiredTotal - paidTotal);
  const overpaidTotal = Math.max(0, paidTotal - requiredTotal);

  return {
    installments,
    requiredTotal,
    paidTotal,
    proofCount: currentProofs.length,
    remainingTotal,
    overpaidTotal,
    complete: requiredTotal === 0 || paidTotal >= requiredTotal,
  };
}

/**
 * Evalúa si un negocio tiene una cuota de separación que vence exactamente en `targetDate` ('YYYY-MM-DD')
 * y cuánto saldo real falta por recaudar hasta esa fecha después de descontar abonos previos.
 */
export function findSeparationDueForDate(deal: DealSeparationInput, targetDate: string): SeparationDueNotice | null {
  if (!deal.plan || deal.status === 'anulado') return null;

  const progress = computeSeparationProgress(deal);
  if (progress.requiredTotal <= 0 || progress.complete) return null;

  const dueOnTarget = progress.installments.filter((inst) => inst.date === targetDate);
  if (dueOnTarget.length === 0) return null;

  const quotaAmountSum = dueOnTarget.reduce((sum, inst) => sum + inst.amount, 0);
  const cumulativeUpToDate = progress.installments
    .filter((inst) => inst.date <= targetDate)
    .reduce((sum, inst) => sum + inst.amount, 0);
  const pendingForDate = Math.max(0, cumulativeUpToDate - progress.paidTotal);

  if (pendingForDate <= 0) return null;

  return {
    dueDate: targetDate,
    quotaAmountSum,
    pendingForDate,
    requiredTotal: progress.requiredTotal,
    paidTotal: progress.paidTotal,
    remainingTotal: progress.remainingTotal,
  };
}

/** Devuelve la fecha civil 'YYYY-MM-DD' en America/Bogota desplazada en `offsetDays` días. */
export function bogotaDateOffset(offsetDays = 0, now = new Date()): string {
  const bogotaToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const [y, m, d] = bogotaToday.split('-').map(Number);
  const utc = new Date(Date.UTC(y!, m! - 1, d! + offsetDays));
  const yy = utc.getUTCFullYear();
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** Formatea '2026-11-28' como '28 de noviembre de 2026'. */
export function formatCivilDateEs(ymd: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!match) return ymd;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const monthName = MONTHS_ES[month - 1];
  if (!monthName) return ymd;
  return `${day} de ${monthName} de ${year}`;
}

/** Formatea moneda colombiana sin decimales, ej. '$ 5.000.000'. */
export function formatPesosCol(amount: number): string {
  return `$ ${Math.round(amount).toLocaleString('es-CO')}`;
}
