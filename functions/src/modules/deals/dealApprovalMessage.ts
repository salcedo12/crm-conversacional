import type { DealLot } from './deals.types';
import { INVENTORY_PROJECT_NAMES } from '../inventory/inventory.logic';
import { getProjectLegalProfile, normalizeProjectId } from './legalProfiles';
import { computeEarnestMoney } from './paymentPlan';

const NORMALIZED_PROJECT_NAMES: Record<string, string> = Object.fromEntries(
  Object.entries(INVENTORY_PROJECT_NAMES).map(([k, v]) => [normalizeProjectId(k), v]),
);

function oneLine(text: string, max = 900): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

export interface DealApprovalProposalInput {
  termMonths:           number;
  landValue:            number;
  listPrice?:           number | null;
  benefit:              number;
  totalLand:            number;
  separationSummary:    string;
  ordinarySummary:      string;
  extraordinarySummary?: string;
  severanceSummary?:    string;
  referredBy?:          string;
  notes?:               string;
}

export interface DealApprovalMessageContext {
  requesterName:    string;
  advisorName:      string;
  buyerNames:       string;
  lot:              DealLot;
  proposal:         DealApprovalProposalInput;
  severanceAmount?: number;
  quickActionUrl:   string;
}

export interface DealApprovalFormattedDetails {
  shortProjectName: string;
  legalProjectName: string;
  lotSummary:       string;
  termLabel:        string;
  landValue:        number;
  benefit:          number;
  totalLand:        number;
  listPrice:        number | null;
  earnestPercent:   number;
  earnestMoney:     number;
  severanceAmount:  number;
  netAfterSeverance: number | null;
  extraInline:      string;
  referredBy:       string;
  notes:            string;
  valueSummary:     string;
}

const MAX_V1_TOTAL_PARAMS_CHARS = 780;
/** El texto fijo de la v2 ocupa 249 caracteres; Meta rechaza el cuerpo si pasa de 1024. */
const MAX_V2_TOTAL_PARAMS_CHARS = 770;
const MIN_V2_PAYMENT_CHARS = 300;
const NO_REFERRAL_KEYS = new Set([
  '', 'na', 'noaplica', 'naplica', 'no', 'ninguno', 'ninguna', 'nadie', 'nada', 'sinreferido', 'sinreferida',
  'noreferido', 'notiene', 'noha', 'nohay', 'x', '0', 'none', 'null',
]);

export function formatPesosCol(val: number): string {
  return `$${Math.round(val || 0).toLocaleString('es-CO')}`;
}

function cleanReferral(raw?: string | null): string {
  const text = (raw ?? '').trim();
  const key = text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
  return NO_REFERRAL_KEYS.has(key) ? '' : text;
}

function formatExtraInline(raw?: string): string {
  if (!raw?.trim()) return '';
  return oneLine(
    raw
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*[•\-*]\s*/, '').trim())
      .filter(Boolean)
      .join('; '),
    350,
  );
}

/** Calcula los campos enriquecidos y consistentes de lote, valores y forma de pago para Gerencia. */
export function buildDealApprovalDetails(ctx: DealApprovalMessageContext): DealApprovalFormattedDetails {
  const { lot, proposal } = ctx;
  const profile = getProjectLegalProfile(lot.projectId);
  const shortProjectName = NORMALIZED_PROJECT_NAMES[normalizeProjectId(lot.projectId)] || profile?.contractName || lot.projectId;
  const legalProjectName = profile?.contractName || shortProjectName;
  const areaStr = lot.areaM2 ? `${lot.areaM2.toLocaleString('es-CO')} m²` : '';

  const lotParts = [
    shortProjectName,
    lot.sector,
    `Lote ${lot.lotNumber}`,
    lot.lotCode ? `Cód. ${lot.lotCode}` : '',
    areaStr,
    lot.corner ? 'Esquinero' : 'Medianero',
  ].filter(Boolean);

  const benefit = Math.max(0, proposal.benefit || 0);
  const totalLand = Math.max(0, proposal.totalLand || 0);
  const landValue = proposal.landValue > 0 ? proposal.landValue : totalLand + benefit;
  const listPrice = proposal.listPrice && proposal.listPrice > 0 ? proposal.listPrice : null;

  const earnestPercent = profile?.earnestPercent ?? 30;
  const earnestMoney = computeEarnestMoney(landValue, earnestPercent);
  const severanceAmount = Math.max(0, ctx.severanceAmount ?? 0);
  const hasSeverance = Boolean(proposal.severanceSummary?.trim()) || severanceAmount > 0;
  const netAfterSeverance = hasSeverance && severanceAmount > 0 ? Math.max(0, totalLand - severanceAmount) : null;

  const termLabel = proposal.termMonths === 0 ? 'De contado' : `${proposal.termMonths} meses`;
  const hasDistinctList = listPrice !== null && listPrice !== landValue;

  let valueSummary: string;
  if (benefit > 0) {
    valueSummary = `Neto: ${formatPesosCol(totalLand)} (Total terreno: ${formatPesosCol(landValue)} − Bono: ${formatPesosCol(benefit)}${
      hasDistinctList ? ` | Lista: ${formatPesosCol(listPrice!)}` : ''
    })`;
  } else {
    valueSummary = `${formatPesosCol(totalLand)} (Total terreno · Sin bono${
      hasDistinctList ? ` | Lista: ${formatPesosCol(listPrice!)}` : ''
    })`;
  }

  return {
    shortProjectName,
    legalProjectName,
    lotSummary: lotParts.join(' · '),
    termLabel,
    landValue,
    benefit,
    totalLand,
    listPrice,
    earnestPercent,
    earnestMoney,
    severanceAmount,
    netAfterSeverance,
    extraInline: formatExtraInline(proposal.extraordinarySummary),
    referredBy: cleanReferral(proposal.referredBy),
    notes: (proposal.notes ?? '').trim(),
    valueSummary,
  };
}

function fitSegmentedDetail(segments: Array<{ key: string; text: string; minKeep?: number }>, maxLen: number): string {
  const joined = segments.map((s) => s.text).join(' | ');
  if (joined.length <= maxLen) return joined;

  // Recorta primero observaciones, luego extraordinarias y ordinarias, para conservar todos los encabezados.
  const mutable = segments.map((s) => ({ ...s }));
  const priorityTrim = ['notes', 'extra', 'ordinary', 'separation', 'referral'];
  for (const key of priorityTrim) {
    const curLen = mutable.map((s) => s.text).join(' | ').length;
    if (curLen <= maxLen) break;
    const item = mutable.find((s) => s.key === key);
    if (!item) continue;
    const excess = curLen - maxLen;
    const minKeep = item.minKeep ?? 30;
    const targetLen = Math.max(minKeep, item.text.length - excess);
    if (targetLen < item.text.length) {
      item.text = `${item.text.slice(0, Math.max(1, targetLen - 1)).trimEnd()}…`;
    }
  }
  return oneLine(mutable.map((s) => s.text).join(' | '), maxLen);
}

/**
 * Parámetros {{1}}..{{6}} para la plantilla oficial aprobada en Meta `autorizacion_plan_especial`.
 * Incluye todos los detalles del lote, valor total, bono, neto, cesantías, extraordinarias,
 * arras, referido y observaciones dentro del límite de 1024 caracteres de Meta.
 */
export function buildApprovalTemplateV1Params(ctx: DealApprovalMessageContext): string[] {
  const d = buildDealApprovalDetails(ctx);
  const { proposal } = ctx;

  const advisorDisplay =
    ctx.requesterName && ctx.advisorName && ctx.requesterName !== ctx.advisorName
      ? `${ctx.requesterName} (Asesor: ${ctx.advisorName})`
      : (ctx.requesterName || ctx.advisorName || 'Asesor');

  const p1 = oneLine(advisorDisplay, 70);
  const p2 = oneLine(ctx.buyerNames || 'Cliente', 110);
  const p3 = oneLine(d.lotSummary, 120);
  const p4 = oneLine(d.valueSummary, 140);
  const p5 = oneLine(`${d.termLabel} (Especial)`, 40);

  const detailSegments: Array<{ key: string; text: string; minKeep?: number }> = [
    { key: 'separation', text: `Separación: ${oneLine(proposal.separationSummary, 160)}`, minKeep: 45 },
    { key: 'ordinary', text: `Ordinarias: ${oneLine(proposal.ordinarySummary, 200)}`, minKeep: 55 },
  ];
  if (d.extraInline) {
    detailSegments.push({ key: 'extra', text: `Extraordinarias: ${d.extraInline}`, minKeep: 40 });
  }
  if (proposal.severanceSummary?.trim()) {
    const sevText = `Cesantías: ${oneLine(proposal.severanceSummary, 90)}${
      d.netAfterSeverance !== null ? ` · Saldo cuotas: ${formatPesosCol(d.netAfterSeverance)}` : ''
    }`;
    detailSegments.push({ key: 'severance', text: sevText, minKeep: 50 });
  }
  detailSegments.push({
    key: 'earnest',
    text: `Arras (${d.earnestPercent}%): ${formatPesosCol(d.earnestMoney)}`,
    minKeep: 25,
  });
  if (d.referredBy) {
    detailSegments.push({ key: 'referral', text: `Ref: ${oneLine(d.referredBy, 80)}`, minKeep: 20 });
  }
  if (d.notes) {
    detailSegments.push({ key: 'notes', text: `Obs: ${oneLine(d.notes, 240)}`, minKeep: 35 });
  }

  const used = p1.length + p2.length + p3.length + p4.length + p5.length;
  const budgetForDetail = Math.max(260, MAX_V1_TOTAL_PARAMS_CHARS - used);
  const p6 = fitSegmentedDetail(detailSegments, budgetForDetail);

  return [p1, p2, p3, p4, p5, p6];
}

/**
 * Parámetros {{1}}..{{7}} para la plantilla mejorada `autorizacion_plan_especial_v2` (si está configurada y aprobada).
 */
export function buildApprovalTemplateV2Params(ctx: DealApprovalMessageContext): string[] {
  const d = buildDealApprovalDetails(ctx);
  const { proposal } = ctx;

  const advisorDisplay =
    ctx.requesterName && ctx.advisorName && ctx.requesterName !== ctx.advisorName
      ? `${ctx.requesterName} (Asesor: ${ctx.advisorName})`
      : (ctx.requesterName || ctx.advisorName || 'Asesor');

  const p1 = oneLine(advisorDisplay, 70);
  const p2 = oneLine(ctx.buyerNames || 'Cliente', 110);
  const p3 = oneLine(d.lotSummary, 120);
  const p4 = oneLine(`${d.valueSummary} | Arras (${d.earnestPercent}%): ${formatPesosCol(d.earnestMoney)}`, 170);
  const p5 = oneLine(`${d.termLabel} (Especial)`, 40);

  const paymentSegments: Array<{ key: string; text: string; minKeep?: number }> = [
    { key: 'separation', text: `Separación: ${oneLine(proposal.separationSummary, 150)}`, minKeep: 45 },
    { key: 'ordinary', text: `Ordinarias: ${oneLine(proposal.ordinarySummary, 180)}`, minKeep: 55 },
  ];
  if (d.extraInline) {
    paymentSegments.push({ key: 'extra', text: `Extraordinarias: ${d.extraInline}`, minKeep: 40 });
  }
  if (proposal.severanceSummary?.trim()) {
    paymentSegments.push({
      key: 'severance',
      text: `Cesantías: ${oneLine(proposal.severanceSummary, 90)}${
        d.netAfterSeverance !== null ? ` · Saldo cuotas: ${formatPesosCol(d.netAfterSeverance)}` : ''
      }`,
      minKeep: 50,
    });
  }

  const extraInfoSegments: string[] = [];
  if (d.referredBy) extraInfoSegments.push(`Referido: ${oneLine(d.referredBy, 80)}`);
  if (d.notes) extraInfoSegments.push(`Obs: ${oneLine(d.notes, 200)}`);
  const extraInfo = extraInfoSegments.length ? extraInfoSegments.join(' | ') : 'Sin referido ni observaciones';

  // La forma de pago tiene prioridad: referido y observaciones solo usan lo que ella deja libre.
  const available = MAX_V2_TOTAL_PARAMS_CHARS - (p1.length + p2.length + p3.length + p4.length + p5.length);
  const paymentLength = paymentSegments.map((s) => s.text).join(' | ').length;
  const infoBudget = Math.min(available - Math.min(paymentLength, MIN_V2_PAYMENT_CHARS), 300);
  const p7 = extraInfo.length <= infoBudget ? extraInfo : `${oneLine(extraInfo, Math.max(1, infoBudget - 1))}…`;
  const p6 = fitSegmentedDetail(paymentSegments, Math.max(1, available - p7.length));

  return [p1, p2, p3, p4, p5, p6, p7];
}

/** Mensaje de texto completo usado en `sendText` (ventana 24h) y fallback `alerta_sistema`. */
export function buildApprovalFallbackText(ctx: DealApprovalMessageContext): string {
  const d = buildDealApprovalDetails(ctx);
  const { proposal } = ctx;
  const projectLabel =
    d.legalProjectName !== d.shortProjectName
      ? `${d.shortProjectName} (${d.legalProjectName})`
      : d.shortProjectName;

  const lines: string[] = [
    '📋 *SOLICITUD DE AUTORIZACIÓN ESPECIAL*',
    '',
    `👤 *Asesor:* ${ctx.requesterName || ctx.advisorName}`,
    `🤝 *Cliente(s):* ${ctx.buyerNames}`,
    `📍 *Proyecto:* ${projectLabel}`,
    `🏡 *Lote:* ${d.lotSummary}`,
    '',
    '💰 *Valores del negocio:*',
    `• *Valor total del terreno:* ${formatPesosCol(d.landValue)}`,
  ];

  if (d.listPrice !== null && d.listPrice !== d.landValue) {
    lines.push(`• *Precio de lista:* ${formatPesosCol(d.listPrice)}`);
  }
  lines.push(
    d.benefit > 0
      ? `• *Bono / Descuento:* -${formatPesosCol(d.benefit)}`
      : '• *Bono / Descuento:* Sin bono ($0)',
  );
  lines.push(`• *Valor neto cliente:* ${formatPesosCol(d.totalLand)}`);
  lines.push(`• *Arras (${d.earnestPercent}%):* ${formatPesosCol(d.earnestMoney)}`);
  lines.push(`• *Plazo propuesto:* ${d.termLabel} (Especial)`);
  lines.push('');
  lines.push('📌 *Forma de pago propuesta:*');
  lines.push(`• *Separación:* ${proposal.separationSummary}`);
  lines.push(`• *Cuotas ordinarias:* ${proposal.ordinarySummary}`);
  if (proposal.extraordinarySummary?.trim()) {
    lines.push(`• *Cuotas extraordinarias:*\n${proposal.extraordinarySummary.trim()}`);
  }
  if (proposal.severanceSummary?.trim()) {
    lines.push(`• *Cesantías:* ${proposal.severanceSummary.trim()}`);
    if (d.netAfterSeverance !== null) {
      lines.push(`• *Saldo a financiar en cuotas:* ${formatPesosCol(d.netAfterSeverance)}`);
    }
  }
  if (d.referredBy) lines.push(`• *Referido por:* ${d.referredBy}`);
  if (d.notes) lines.push(`• *Observaciones:* ${d.notes}`);

  lines.push('');
  lines.push('───────────────────');
  lines.push('👉 *Para autorizar desde este chat, responde:*');
  lines.push('*AUTORIZADO* o *APROBAR*');
  lines.push('_(puedes agregar condiciones, ej: "Autorizado sin referido")_');
  lines.push('');
  lines.push('O para rechazar, responde: *RECHAZAR*');
  lines.push('');
  lines.push('⚡ *O autoriza con 1 toque desde tu celular:*');
  lines.push(ctx.quickActionUrl);

  return lines.join('\n');
}
