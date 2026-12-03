import { test, expect } from 'vitest';
import {
  isGenericManualFuente,
  pickBestDealLeadSource,
  resolveLeadCurrentFuente,
  resolveLeadEntryFuente,
} from './leadSourceLabel';

test('prioriza fuenteUbicacionInicial aunque luego hayan cambiado fuenteUbicacion', () => {
  const lead = {
    source: 'meta_ads',
    fuenteUbicacionInicial: 'PAUTA WHATSAPP 317',
    fuenteUbicacion: 'Trabajo de campo',
  };
  expect(resolveLeadEntryFuente(lead)).toBe('PAUTA WHATSAPP 317');
  expect(resolveLeadCurrentFuente(lead)).toBe('Trabajo de campo');
});

test('recupera la fuente original desde bitácoras en leads editados antes de fuenteUbicacionInicial', () => {
  const leadAdminEdited = {
    source: 'whatsapp',
    fuenteUbicacion: 'Referidos',
    bitacoras: [
      { description: 'Fuente/Medio actualizado por el administrador Admin: De "Feria" a "Referidos" el 02/12/2026.' },
      { description: 'Fuente/Medio actualizado por el administrador Admin: De "PAUTA WHATSAPP 317" a "Feria" el 01/12/2026.' },
    ],
  };
  expect(resolveLeadEntryFuente(leadAdminEdited)).toBe('PAUTA WHATSAPP 317');

  const leadFichaEdited = {
    source: 'whatsapp',
    fuenteUbicacion: 'Trabajo de campo',
    bitacoras: [
      { description: 'Nombre: “Juan” → “Juan Pérez” · Fuente: “Campaña Cañón de Arizona” → “Trabajo de campo”' },
    ],
  };
  expect(resolveLeadEntryFuente(leadFichaEdited)).toBe('Campaña Cañón de Arizona');
});

test('usa smarthomeFuenteOriginal o respaldo por canal cuando falta fuenteUbicacion', () => {
  expect(resolveLeadEntryFuente({
    source: 'manual',
    metadata: { smarthomeFuenteOriginal: 'CORFERIAS AGOSTO 2026' },
  })).toBe('CORFERIAS AGOSTO 2026');

  expect(resolveLeadEntryFuente({ source: 'meta_ads', sourceMeta: { headline: 'Anuncio Laguna Mar' } })).toBe('Anuncio Laguna Mar');
  expect(resolveLeadEntryFuente({ source: 'meta_ads' })).toBe('PAUTA WHATSAPP 317');
  expect(resolveLeadEntryFuente({ source: 'advisor_whatsapp' })).toBe('WhatsApp Asesor Directo');
  expect(resolveLeadEntryFuente({ source: 'web' })).toBe('Página Web');
  expect(resolveLeadEntryFuente({ source: 'whatsapp', inbox: 'central_317' })).toBe('Línea WhatsApp 317');
});

test('pickBestDealLeadSource recupera la pauta de un co-comprador cuando el lead principal es manual genérico', () => {
  const manualPrimary = { source: 'manual', fuenteUbicacion: 'Trabajo de campo' };
  const coBuyerPauta = {
    source: 'meta_ads',
    fuenteUbicacion: '5 garantías que respaldan tu inversión',
  };

  expect(isGenericManualFuente('Trabajo de campo', 'manual')).toBe(true);
  expect(isGenericManualFuente('Sala de ventas', 'manual')).toBe(false);
  expect(pickBestDealLeadSource(manualPrimary, [coBuyerPauta])).toBe(coBuyerPauta);

  // Si el lead principal ya tiene una fuente real (ej. Sala de ventas o Expoferia), no se pisa
  const realPrimary = { source: 'manual', fuenteUbicacion: 'Sala de ventas' };
  expect(pickBestDealLeadSource(realPrimary, [coBuyerPauta])).toBe(realPrimary);
});
