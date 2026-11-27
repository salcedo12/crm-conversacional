/**
 * Copia para la vista previa del plan de functions/src/modules/deals/paymentPlan.ts
 * (y addMonths de civilDate.ts). El backend revalida todo al guardar con `summarizePlan`,
 * así que si algo difiere manda el backend. Mantener ambas en sincronía.
 */

export type InstallmentKind = 'separacion' | 'ordinaria' | 'extraordinaria' | 'bono';

export interface PlanRow {
  kind:      InstallmentKind;
  count:     number;
  amount:    number;
  firstDate: string;   // 'YYYY-MM-DD'
}

export interface Installment {
  kind:   InstallmentKind;
  amount: number;
  date:   string;
}

export interface OrdinaryRange {
  amount:   number;
  fromDate: string;
  toDate:   string;
  /** Si es true, calcula y distribuye el saldo pendiente entre las cuotas del rango. */
  auto?:    boolean;
}

export interface ResolvedOrdinaryRange {
  count:       number;
  baseAmount:  number;
  firstAmount: number;
  total:       number;
  isAuto:      boolean;
  rows:        PlanRow[];
}

export interface SimpleInputs {
  separationTotal:     number;
  separationCount:     number;
  separationFirstDate: string;
  /** Pagos de separación con valor y fecha propios. Ausente en planes antiguos. */
  separationPayments?: Array<{ amount: number; date: string }>;
  ordinaryCount:       number;
  ordinaryFirstDate:   string;
  ordinaryMode?:       'automatico' | 'rangos';
  ordinaryRanges?:     OrdinaryRange[];
  extraordinary:       Array<{ amount: number; date: string }>;
}

const KIND_ORDER: Record<InstallmentKind, number> = { separacion: 0, ordinaria: 1, extraordinaria: 2, bono: 3 };
const pad = (n: number) => String(n).padStart(2, '0');

export function isValidDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

export function addMonths(value: string, months: number): string {
  const [y, m, d] = value.split('-').map(Number);
  const index = y * 12 + (m - 1) + months;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${pad(month)}-${pad(Math.min(d, last))}`;
}

export function formatDMY(value: string): string {
  const [y, m, d] = value.split('-');
  return `${d}/${m}/${y}`;
}

export function splitIntoInstallments(total: number, count: number): number[] {
  const base = Math.floor(total / count);
  const amounts = Array<number>(count).fill(base);
  amounts[0] += total - base * count;
  return amounts;
}

export function rowsForEvenSplit(kind: InstallmentKind, total: number, count: number, firstDate: string): PlanRow[] {
  const amounts = splitIntoInstallments(total, count);
  if (count === 1 || amounts[0] === amounts[1]) {
    return [{ kind, count, amount: amounts[1] ?? amounts[0], firstDate }];
  }
  return [
    { kind, count: 1, amount: amounts[0], firstDate },
    { kind, count: count - 1, amount: amounts[1], firstDate: addMonths(firstDate, 1) },
  ];
}

/** Número de pagos mensuales entre dos fechas, ambas incluidas. Retorna 0 si no pertenecen a la misma secuencia mensual. */
export function monthlyInstallmentCount(fromDate: string, toDate: string): number {
  if (!isValidDate(fromDate) || !isValidDate(toDate) || toDate < fromDate) return 0;
  for (let index = 0; index < 240; index++) {
    const date = addMonths(fromDate, index);
    if (date === toDate) return index + 1;
    if (date > toDate) return 0;
  }
  return 0;
}

/** Calcula la fecha final (`Hasta`) de un rango dada su fecha inicial (`Desde`) y la cantidad de cuotas mensuales. */
export function rangeEndDate(fromDate: string, count: number): string {
  if (!isValidDate(fromDate) || !Number.isInteger(count) || count < 1) return '';
  return addMonths(fromDate, Math.min(240, count) - 1);
}

/**
 * Calcula la fecha `Desde` del siguiente rango conservando el día original del mes del rango
 * anterior (evita perder el día 29/30/31 cuando el rango previo terminó en febrero).
 */
export function nextRangeStartDate(
  ranges: Array<{ fromDate: string; toDate: string }>,
  fallbackFirstDate: string,
): string {
  const previous = ranges[ranges.length - 1];
  if (!previous) return fallbackFirstDate;
  const prevCount = monthlyInstallmentCount(previous.fromDate, previous.toDate);
  if (prevCount > 0 && isValidDate(previous.fromDate)) {
    return addMonths(previous.fromDate, prevCount);
  }
  if (isValidDate(previous.toDate)) return addMonths(previous.toDate, 1);
  return fallbackFirstDate;
}

export function expandRows(rows: PlanRow[]): Installment[] {
  const out: Installment[] = [];
  for (const row of rows) {
    if (row.count <= 0 || row.amount <= 0 || !isValidDate(row.firstDate)) continue;
    for (let i = 0; i < row.count; i++) out.push({ kind: row.kind, amount: row.amount, date: addMonths(row.firstDate, i) });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind]);
}

export interface InstallmentGroup { count: number; amount: number; from: string; to: string }

export function groupInstallments(installments: Installment[]): InstallmentGroup[] {
  const groups: InstallmentGroup[] = [];
  for (const item of installments) {
    const last = groups[groups.length - 1];
    if (last && last.amount === item.amount && addMonths(last.from, last.count) === item.date) {
      last.count += 1;
      last.to = item.date;
    } else {
      groups.push({ count: 1, amount: item.amount, from: item.date, to: item.date });
    }
  }
  return groups;
}

export function computeOrdinaryTarget(
  inputs: Pick<SimpleInputs, 'separationTotal' | 'separationPayments' | 'extraordinary'>,
  amounts: { landValue: number; benefit: number; severance: number },
): number {
  const separationTotal = inputs.separationPayments !== undefined
    ? inputs.separationPayments.reduce((acc, payment) => acc + payment.amount, 0)
    : inputs.separationTotal;
  const extraTotal = inputs.extraordinary.reduce((acc, e) => acc + e.amount, 0);
  return amounts.landValue - amounts.benefit - separationTotal - extraTotal - amounts.severance;
}

/** Resuelve cada rango ordinario; los rangos con `auto: true` reparten el saldo pendiente. */
export function resolveOrdinaryRanges(
  ranges: OrdinaryRange[],
  ordinaryTotal: number,
): ResolvedOrdinaryRange[] {
  const counts = ranges.map((r) => monthlyInstallmentCount(r.fromDate, r.toDate));
  const fixedTotal = ranges.reduce((acc, r, i) => (
    !r.auto && counts[i] > 0 && r.amount > 0 ? acc + counts[i] * r.amount : acc
  ), 0);
  const remainingForAuto = Math.max(0, ordinaryTotal - fixedTotal);
  const totalAutoCount = ranges.reduce((acc, r, i) => (
    r.auto && counts[i] > 0 ? acc + counts[i] : acc
  ), 0);

  const base = totalAutoCount > 0 ? Math.floor(remainingForAuto / totalAutoCount) : 0;
  const remainder = totalAutoCount > 0 ? remainingForAuto - base * totalAutoCount : 0;
  let usedFirstAuto = false;

  return ranges.map((range, i) => {
    const count = counts[i];
    const isAuto = Boolean(range.auto);
    if (!isAuto) {
      const total = count > 0 && range.amount > 0 ? count * range.amount : 0;
      const rows: PlanRow[] = count > 0 && range.amount > 0
        ? [{ kind: 'ordinaria', count, amount: range.amount, firstDate: range.fromDate }]
        : [];
      return { count, baseAmount: range.amount, firstAmount: range.amount, total, isAuto: false, rows };
    }

    if (count <= 0 || remainingForAuto <= 0 || totalAutoCount <= 0) {
      return { count, baseAmount: 0, firstAmount: 0, total: 0, isAuto: true, rows: [] };
    }

    const isFirstAuto = !usedFirstAuto;
    usedFirstAuto = true;
    const firstAmount = isFirstAuto ? base + remainder : base;
    const total = firstAmount + Math.max(0, count - 1) * base;
    const rows: PlanRow[] = [];
    if (count === 1 || firstAmount === base) {
      if (firstAmount > 0) rows.push({ kind: 'ordinaria', count, amount: firstAmount, firstDate: range.fromDate });
    } else {
      if (firstAmount > 0) rows.push({ kind: 'ordinaria', count: 1, amount: firstAmount, firstDate: range.fromDate });
      if (base > 0) rows.push({ kind: 'ordinaria', count: count - 1, amount: base, firstDate: addMonths(range.fromDate, 1) });
    }
    return { count, baseAmount: base, firstAmount, total, isAuto: true, rows };
  });
}

export function buildSimpleRows(
  inputs: SimpleInputs,
  amounts: { landValue: number; benefit: number; severance: number },
): PlanRow[] {
  const rows: PlanRow[] = [];
  const separationPayments = inputs.separationPayments;
  if (separationPayments !== undefined) {
    for (const payment of separationPayments) {
      if (payment.amount > 0 && isValidDate(payment.date)) {
        rows.push({ kind: 'separacion', count: 1, amount: payment.amount, firstDate: payment.date });
      }
    }
  } else if (inputs.separationTotal > 0 && inputs.separationCount > 0 && isValidDate(inputs.separationFirstDate)) {
    rows.push(...rowsForEvenSplit('separacion', inputs.separationTotal, inputs.separationCount, inputs.separationFirstDate));
  }
  for (const e of inputs.extraordinary) {
    if (e.amount > 0 && isValidDate(e.date)) rows.push({ kind: 'extraordinaria', count: 1, amount: e.amount, firstDate: e.date });
  }
  const ordinaryTotal = computeOrdinaryTarget(inputs, amounts);
  if (inputs.ordinaryMode === 'rangos') {
    for (const resolved of resolveOrdinaryRanges(inputs.ordinaryRanges ?? [], ordinaryTotal)) {
      rows.push(...resolved.rows);
    }
  } else if (ordinaryTotal > 0 && inputs.ordinaryCount > 0 && isValidDate(inputs.ordinaryFirstDate)) {
    rows.push(...rowsForEvenSplit('ordinaria', ordinaryTotal, inputs.ordinaryCount, inputs.ordinaryFirstDate));
  }
  if (amounts.benefit > 0) {
    const last = expandRows(rows).map((i) => i.date).sort().pop();
    const date = last ? addMonths(last, 1) : inputs.ordinaryFirstDate;
    if (isValidDate(date)) rows.push({ kind: 'bono', count: 1, amount: amounts.benefit, firstDate: date });
  }
  return rows;
}

export interface PlanSummary {
  totalLand:          number;
  separationTotal:    number;
  ordinaryTotal:      number;
  extraordinaryTotal: number;
  bonusTotal:         number;
  installmentsTotal:  number;
  difference:         number;
  installments:       Installment[];
  issues:             string[];
}

export function summarizePlan(p: {
  landValue: number; benefit: number; severance: { fundName: string; amount: number } | null; rows: PlanRow[];
}): PlanSummary {
  const installments = expandRows(p.rows);
  const sum = (k: InstallmentKind) => installments.filter((i) => i.kind === k).reduce((a, i) => a + i.amount, 0);
  const separationTotal = sum('separacion');
  const ordinaryTotal = sum('ordinaria');
  const extraordinaryTotal = sum('extraordinaria');
  const bonusTotal = sum('bono');
  const severance = p.severance?.amount ?? 0;
  const totalLand = p.landValue - p.benefit;
  const installmentsTotal = separationTotal + ordinaryTotal + extraordinaryTotal;
  const difference = totalLand - installmentsTotal - severance;

  const issues: string[] = [];
  if (p.landValue <= 0) issues.push('El valor del terreno debe ser mayor que cero.');
  if (p.benefit < 0 || p.benefit >= p.landValue) issues.push('El beneficio debe estar entre cero y el valor del terreno.');
  if (separationTotal <= 0) issues.push('Falta la separación.');
  if (difference !== 0) {
    issues.push(difference > 0
      ? `Faltan ${difference} pesos por asignar en cuotas.`
      : `Las cuotas superan el total del terreno en ${-difference} pesos.`);
  }
  if (bonusTotal !== 0 && bonusTotal !== p.benefit) issues.push('La cuota bono descuento debe ser igual al beneficio.');
  if (p.severance && p.severance.amount > 0 && !p.severance.fundName.trim()) issues.push('Falta el nombre del fondo de cesantías.');

  return { totalLand, separationTotal, ordinaryTotal, extraordinaryTotal, bonusTotal, installmentsTotal, difference, installments, issues };
}

const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

/** '2029-06-09' → 'jun 2029' */
export function formatMonthYear(value: string): string {
  const [y, m] = value.split('-');
  return `${MONTHS[Number(m) - 1] ?? m} ${y}`;
}

export interface TermCheck {
  /** Plazo escogido en la lista de precios (meses). */
  termMonths: number;
  /** Mes de la primera cuota ordinaria: ahí arranca el plazo (cuenta como el mes 1). */
  start: string;
  /** Último día permitido: el mes número `termMonths` contado desde `start`. */
  end: string;
  /** Cuotas ordinarias o extraordinarias que caen después del plazo. */
  outside: Installment[];
}

/**
 * ¿Caben las cuotas en el plazo escogido? El plazo arranca con la primera cuota ordinaria
 * (esa cuota es el mes 1), así 30 meses desde ene 2027 llegan hasta jun 2029. La separación
 * va antes del plazo y la cuota bono no la paga el cliente, por eso no cuentan.
 * Se compara por mes: una extraordinaria el 20 de jun 2029 sigue dentro del plazo.
 * Devuelve null si no hay plazo (de contado o valor manual) o aún no hay cuotas ordinarias.
 * (Regla pura, sin React: se puede usar igual en la app móvil.)
 */
export function checkTerm(installments: Installment[], termMonths: number | null | undefined): TermCheck | null {
  if (!termMonths || termMonths <= 0) return null;
  const start = installments.filter((i) => i.kind === 'ordinaria').map((i) => i.date).sort()[0];
  if (!start) return null;
  const end = addMonths(start, termMonths - 1);
  const endMonth = end.slice(0, 7);
  const outside = installments.filter((i) =>
    (i.kind === 'ordinaria' || i.kind === 'extraordinaria') && i.date.slice(0, 7) > endMonth);
  return { termMonths, start, end, outside };
}

/** '$ 145.000.000' */
export function formatPesos(n: number): string {
  return `$ ${Math.round(n).toLocaleString('es-CO').replace(/,/g, '.')}`;
}

/** '145.000.000' → 145000000 (para inputs de dinero). */
export function parsePesos(value: string): number {
  const digits = value.replace(/[^\d]/g, '');
  return digits ? Number(digits) : 0;
}

/** Lo que escriben los asesores cuando NO hay referido ("N/a", "no aplica", "ninguno", "-"…). */
const NO_REFERRAL = new Set([
  '', 'na', 'noaplica', 'naplica', 'no', 'ninguno', 'ninguna', 'nadie', 'nada', 'sinreferido', 'sinreferida',
  'noreferido', 'notiene', 'noha', 'nohay', 'x', '0', 'none', 'null',
]);

/**
 * Nombre del referido, o '' si no hay. Así "N/A" no pide "Evidencia del referido".
 * (Regla pura, sin React: se puede usar igual en la app móvil.)
 */
export function referralName(referredBy: string | null | undefined): string {
  const text = (referredBy ?? '').trim();
  const key = text.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
  return NO_REFERRAL.has(key) ? '' : text;
}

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

/** Extrae cronológicamente las cuotas de separación del plan (simple o específico). */
export function getSeparationInstallments(plan: {
  rows?: PlanRow[];
  simple?: SimpleInputs;
} | null | undefined): Array<{ amount: number; date: string }> {
  if (!plan) return [];
  const fromRows = expandRows(plan.rows ?? [])
    .filter((row) => row.kind === 'separacion' && row.amount > 0 && row.date)
    .map((row) => ({ amount: row.amount, date: row.date }));
  if (fromRows.length > 0) return fromRows;

  return [...(plan.simple?.separationPayments ?? [])]
    .filter((p) => p.amount > 0 && isValidDate(p.date))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Asigna el total abonado en orden cronológico sobre las cuotas de separación pactadas,
 * permitiendo abonos parciales, pagos adelantados o en diferente número de recibos.
 */
export function computeSeparationProgress(
  plan: { rows?: PlanRow[]; simple?: SimpleInputs } | null | undefined,
  paidTotal: number,
  proofCount: number,
): SeparationProgress {
  const scheduled = getSeparationInstallments(plan);
  let pool = Math.max(0, paidTotal);
  let cumulativeRequired = 0;

  const installments: SeparationQuotaProgress[] = scheduled.map((item, idx) => {
    cumulativeRequired += item.amount;
    const paidToward = Math.min(item.amount, pool);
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

  const requiredTotal = scheduled.reduce((sum, item) => sum + item.amount, 0) || (plan?.simple?.separationTotal ?? 0);
  const remainingTotal = Math.max(0, requiredTotal - paidTotal);
  const overpaidTotal = Math.max(0, paidTotal - requiredTotal);

  return {
    installments,
    requiredTotal,
    paidTotal,
    proofCount,
    remainingTotal,
    overpaidTotal,
    complete: requiredTotal === 0 || paidTotal >= requiredTotal,
  };
}
