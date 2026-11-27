import { describe, expect, it } from 'vitest';
import {
  bogotaDateOffset,
  computeSeparationProgress,
  findSeparationDueForDate,
  formatCivilDateEs,
  formatPesosCol,
} from './separationProgress';
import type { Deal, DealAttachment, PaymentPlan } from './deals.types';

function makePlan(payments: Array<{ amount: number; date: string }>): PaymentPlan {
  return {
    lotId: 'lot-1',
    mode: 'simple',
    simple: {
      separationTotal: payments.reduce((sum, p) => sum + p.amount, 0),
      separationCount: payments.length,
      separationFirstDate: payments[0]?.date ?? '2026-11-25',
      separationPayments: payments,
      ordinaryCount: 1,
      ordinaryFirstDate: '2026-12-25',
      extraordinary: [],
    },
    landValue: 100_000_000,
    termMonths: 12,
    benefit: 0,
    severance: null,
    rows: payments.map((p) => ({ kind: 'separacion' as const, count: 1, amount: p.amount, firstDate: p.date })),
  };
}

function makeAttachment(amount: number, date: string, overrides: Partial<DealAttachment> = {}): DealAttachment {
  return {
    id: `att-${amount}-${date}`,
    category: 'separation_payment',
    fileName: 'recibo.jpg',
    contentType: 'image/jpeg',
    size: 1024,
    storagePath: 'companies/c/deals/d/att.jpg',
    paymentAmount: amount,
    paymentDate: date,
    uploadedAt: {} as DealAttachment['uploadedAt'],
    uploadedBy: 'u1',
    uploadedByName: 'Asesor',
    ...overrides,
  };
}

function makeDeal(overrides: Partial<Deal> = {}): Pick<Deal, 'status' | 'lot' | 'plan' | 'attachments'> {
  return {
    status: 'plan_listo',
    lot: {
      projectId: 'laguna-mar',
      sector: 'MAR SANTORINI',
      lotNumber: '12',
      inventoryLotId: 'lot-1',
      areaM2: 120,
      price: 100_000_000,
      reservedAt: {} as NonNullable<Deal['lot']>['reservedAt'],
      reservedBy: 'u1',
    },
    plan: makePlan([
      { amount: 1_000_000, date: '2026-11-25' },
      { amount: 6_000_000, date: '2026-11-28' },
    ]),
    attachments: [],
    ...overrides,
  };
}

describe('separationProgress', () => {
  it('maneja el escenario de abonos distintos ($1M+$6M pactado, $2M abonado el 26 -> faltan $5M el 28)', () => {
    const deal = makeDeal({
      attachments: [makeAttachment(2_000_000, '2026-11-26')],
    });

    const progress = computeSeparationProgress(deal);
    expect(progress.requiredTotal).toBe(7_000_000);
    expect(progress.paidTotal).toBe(2_000_000);
    expect(progress.remainingTotal).toBe(5_000_000);
    expect(progress.complete).toBe(false);
    expect(progress.installments[0]?.status).toBe('covered');
    expect(progress.installments[1]?.status).toBe('partial');
    expect(progress.installments[1]?.remainingForQuota).toBe(5_000_000);

    const due = findSeparationDueForDate(deal, '2026-11-28');
    expect(due).not.toBeNull();
    expect(due?.pendingForDate).toBe(5_000_000);
    expect(due?.paidTotal).toBe(2_000_000);
    expect(due?.requiredTotal).toBe(7_000_000);
  });

  it('marca completa la separación si el cliente paga $2M + $5M y no dispara recordatorio', () => {
    const deal = makeDeal({
      attachments: [
        makeAttachment(2_000_000, '2026-11-26'),
        makeAttachment(5_000_000, '2026-11-28'),
      ],
    });

    const progress = computeSeparationProgress(deal);
    expect(progress.complete).toBe(true);
    expect(progress.remainingTotal).toBe(0);
    expect(progress.overpaidTotal).toBe(0);
    expect(findSeparationDueForDate(deal, '2026-11-28')).toBeNull();
  });

  it('marca completa la separación cuando pagan los $7M en 1 solo comprobante', () => {
    const deal = makeDeal({
      attachments: [makeAttachment(7_000_000, '2026-11-25')],
    });

    const progress = computeSeparationProgress(deal);
    expect(progress.complete).toBe(true);
    expect(progress.proofCount).toBe(1);
    expect(progress.installments.every((i) => i.status === 'covered')).toBe(true);
    expect(findSeparationDueForDate(deal, '2026-11-28')).toBeNull();
  });

  it('calcula excedente cuando se suben más abonos del total pactado', () => {
    const deal = makeDeal({
      attachments: [
        makeAttachment(1_000_000, '2026-11-25'),
        makeAttachment(2_000_000, '2026-11-26'),
        makeAttachment(5_000_000, '2026-11-28'),
      ],
    });

    const progress = computeSeparationProgress(deal);
    expect(progress.complete).toBe(true);
    expect(progress.paidTotal).toBe(8_000_000);
    expect(progress.overpaidTotal).toBe(1_000_000);
    expect(progress.remainingTotal).toBe(0);
  });

  it('ignora comprobantes de un lote anterior y negocios anulados', () => {
    const otherLotDeal = makeDeal({
      attachments: [
        makeAttachment(7_000_000, '2026-11-25', {
          lot: { projectId: 'laguna-mar', sector: 'MAR SANTORINI', lotNumber: '99', inventoryLotId: 'lot-old' },
        }),
      ],
    });
    expect(computeSeparationProgress(otherLotDeal).paidTotal).toBe(0);
    expect(findSeparationDueForDate(otherLotDeal, '2026-11-28')?.pendingForDate).toBe(7_000_000);

    const cancelled = makeDeal({ status: 'anulado' });
    expect(findSeparationDueForDate(cancelled, '2026-11-28')).toBeNull();
  });

  it('solo exige el acumulado hasta la fecha de la cuota sin incluir cuotas futuras posteriores', () => {
    const deal = makeDeal({
      plan: makePlan([
        { amount: 2_000_000, date: '2026-11-25' },
        { amount: 2_000_000, date: '2026-11-28' },
        { amount: 3_000_000, date: '2026-12-15' },
      ]),
      attachments: [makeAttachment(2_000_000, '2026-11-25')],
    });

    const due = findSeparationDueForDate(deal, '2026-11-28');
    expect(due?.pendingForDate).toBe(2_000_000);
    expect(due?.remainingTotal).toBe(5_000_000);
  });

  it('calcula fechas civiles en Bogotá y formatea fecha y pesos en español', () => {
    // 2026-11-27T08:00:00-05:00 -> mañana es 2026-11-28
    const sample = new Date('2026-11-27T13:00:00Z');
    expect(bogotaDateOffset(0, sample)).toBe('2026-11-27');
    expect(bogotaDateOffset(1, sample)).toBe('2026-11-28');
    expect(formatCivilDateEs('2026-11-28')).toBe('28 de noviembre de 2026');
    expect(formatPesosCol(5_000_000)).toContain('5.000.000');
  });
});
