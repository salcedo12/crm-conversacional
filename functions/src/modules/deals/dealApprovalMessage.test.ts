import { describe, expect, it } from 'vitest';
import {
  buildApprovalFallbackText,
  buildApprovalTemplateV1Params,
  buildApprovalTemplateV2Params,
  buildDealApprovalDetails,
  type DealApprovalMessageContext,
} from './dealApprovalMessage';

function baseContext(overrides: Partial<DealApprovalMessageContext> = {}): DealApprovalMessageContext {
  return {
    requesterName: 'Diseño 2',
    advisorName: 'Diseño 2',
    buyerNames: 'JUAN ESTEBAN JARAMILLO, Yiseth Liliana García Agudelo',
    lot: {
      projectId: 'laguna-mar',
      sector: 'MAR CANARIAS',
      lotNumber: '195',
      lotCode: '110542',
      inventoryLotId: 'laguna-mar-MARCANARIAS-195',
      areaM2: 727.34,
      corner: true,
    },
    proposal: {
      termMonths: 24,
      landValue: 174_771_648,
      listPrice: null,
      benefit: 10_000_000,
      totalLand: 164_771_648,
      separationSummary: '$ 12.000.000 (07/02/2027)',
      ordinarySummary: '6 de $ 4.500.000 + 1 de $ 6.987.327 + 17 de $ 6.987.313 (total: $ 152.771.648)',
      extraordinarySummary: '• $ 5.000.000 (15/12/2027)',
      severanceSummary: '$ 15.000.000 (Porvenir)',
      referredBy: 'JULIAN DAVID GARCIA',
      notes: 'Cliente entrega cesantías en marzo',
    },
    severanceAmount: 15_000_000,
    quickActionUrl: 'https://example.com/approve?id=1',
    ...overrides,
  };
}

describe('dealApprovalMessage', () => {
  it('incluye todos los detalles del lote, valor total, bono, neto, cesantías, extraordinarias, arras, referido y observaciones en plantilla v1', () => {
    const params = buildApprovalTemplateV1Params(baseContext());
    expect(params).toHaveLength(6);

    const [asesor, cliente, lote, valor, plazo, detalle] = params;
    expect(asesor).toBe('Diseño 2');
    expect(cliente).toContain('JUAN ESTEBAN JARAMILLO');
    expect(lote).toBe('Laguna Mar · MAR CANARIAS · Lote 195 · Cód. 110542 · 727,34 m² · Esquinero');
    expect(valor).toBe('Neto: $164.771.648 (Total terreno: $174.771.648 − Bono: $10.000.000)');
    expect(plazo).toBe('24 meses (Especial)');

    expect(detalle).toContain('Separación: $ 12.000.000 (07/02/2027)');
    expect(detalle).toContain('Ordinarias: 6 de $ 4.500.000');
    expect(detalle).toContain('Extraordinarias: $ 5.000.000 (15/12/2027)');
    expect(detalle).toContain('Cesantías: $ 15.000.000 (Porvenir) · Saldo cuotas: $149.771.648');
    expect(detalle).toContain('Arras (30%): $52.431.494');
    expect(detalle).toContain('Ref: JULIAN DAVID GARCIA');
    expect(detalle).toContain('Obs: Cliente entrega cesantías en marzo');
  });

  it('indica explícitamente Sin bono cuando benefit es 0 e incluye precio lista si difiere', () => {
    const ctx = baseContext({
      lot: {
        projectId: 'rio-claro',
        sector: 'ETAPA 1',
        lotNumber: '12',
        lotCode: '',
        inventoryLotId: 'rio-claro-ETAPA1-12',
        areaM2: 400,
        corner: false,
      },
      proposal: {
        termMonths: 0,
        landValue: 130_000_000,
        listPrice: 145_000_000,
        benefit: 0,
        totalLand: 130_000_000,
        separationSummary: '$ 10.000.000 (01/03/2027)',
        ordinarySummary: 'Sin cuotas ordinarias',
        extraordinarySummary: '',
        severanceSummary: '',
        referredBy: 'N/A',
        notes: '',
      },
      severanceAmount: 0,
    });

    const params = buildApprovalTemplateV1Params(ctx);
    expect(params[2]).toBe('Río Claro · ETAPA 1 · Lote 12 · 400 m² · Medianero');
    expect(params[3]).toBe('$130.000.000 (Total terreno · Sin bono | Lista: $145.000.000)');
    expect(params[4]).toBe('De contado (Especial)');
    expect(params[5]).not.toContain('Ref:');
    expect(params[5]).not.toContain('Obs:');
    expect(params[5]).not.toContain('Cesantías:');
  });

  it('mantiene los parámetros dentro del presupuesto de Meta (<= 780 caracteres) aunque las observaciones sean muy largas', () => {
    const ctx = baseContext({
      proposal: {
        ...baseContext().proposal,
        extraordinarySummary: Array.from({ length: 10 }, (_, i) => `• $ 2.000.000 (15/0${(i % 9) + 1}/2027)`).join('\n'),
        notes: 'Observación muy extensa '.repeat(30),
      },
    });

    const params = buildApprovalTemplateV1Params(ctx);
    const totalChars = params.reduce((acc, p) => acc + p.length, 0);
    expect(totalChars).toBeLessThanOrEqual(780);
    // Conserva los segmentos clave incluso tras recortar
    expect(params[5]).toContain('Separación:');
    expect(params[5]).toContain('Cesantías:');
    expect(params[5]).toContain('Ref:');
    expect(params[5]).toContain('Obs:');
  });

  it('la plantilla v2 nunca supera 1024 caracteres (249 de texto fijo) y conserva las cesantías', () => {
    const base = baseContext();
    const params = buildApprovalTemplateV2Params(baseContext({
      requesterName: 'R'.repeat(60),
      advisorName: 'A'.repeat(60),
      buyerNames: 'C'.repeat(200),
      lot: { ...base.lot, sector: 'S'.repeat(60) },
      proposal: {
        ...base.proposal,
        listPrice: 180_000_000,
        separationSummary: 's'.repeat(400),
        ordinarySummary: 'o'.repeat(400),
        extraordinarySummary: 'e'.repeat(800),
        referredBy: 'j'.repeat(150),
        notes: 'n'.repeat(1500),
      },
    }));
    expect(params.join('').length + 249).toBeLessThanOrEqual(1024);
    expect(params[5]).toContain('Cesantías: $ 15.000.000 (Porvenir) · Saldo cuotas: $149.771.648');
    expect(params[5]).toContain('Extraordinarias:');
    expect(params[6]).toContain('Referido:');
  });

  it('construye mensaje de texto de respaldo y parámetros v2 completos', () => {
    const ctx = baseContext();
    const details = buildDealApprovalDetails(ctx);
    expect(details.netAfterSeverance).toBe(149_771_648);

    const text = buildApprovalFallbackText(ctx);
    expect(text).toContain('Valor total del terreno:* $174.771.648');
    expect(text).toContain('Bono / Descuento:* -$10.000.000');
    expect(text).toContain('Valor neto cliente:* $164.771.648');
    expect(text).toContain('Cesantías:* $ 15.000.000 (Porvenir)');
    expect(text).toContain('Saldo a financiar en cuotas:* $149.771.648');
    expect(text).toContain('Observaciones:* Cliente entrega cesantías en marzo');
    expect(text).toContain('Cód. 110542');
    expect(text).toContain('Esquinero');

    const v2 = buildApprovalTemplateV2Params(ctx);
    expect(v2).toHaveLength(7);
    expect(v2[6]).toContain('Referido: JULIAN DAVID GARCIA');
    expect(v2[6]).toContain('Obs: Cliente entrega cesantías en marzo');
  });
});
