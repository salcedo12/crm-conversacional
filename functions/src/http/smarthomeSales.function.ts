import { onCall, HttpsError } from 'firebase-functions/v2/https';
import type { Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import { requireAuth, requireRole, assertCompany, WRITE_ROLES, ADMIN_ROLES } from '../lib/authContext';
import { isAdmin, parseInput } from '../modules/deals/dealAccess';
import { bogotaNow, buildContractData, type ContractData } from '../modules/contracts/contractData';
import { renderContract } from '../modules/contracts/contractRenderer';
import { getProjectLegalProfile, SELLERS } from '../modules/deals/legalProfiles';
import { parseCivilDate } from '../modules/deals/civilDate';
import { summarizePlan } from '../modules/deals/paymentPlan';
import type { ClientProfile, DealLot, PaymentPlan } from '../modules/deals/deals.types';
import { convertToPdf, DOCX_MIME } from './dealDocuments.function';
import { resolveOwnerId, smartHomeEnabledForCompany } from '../modules/smarthome/smarthomeSync.service';
import { DEFAULT_IGNORED_PROSPECT_IDS } from '../modules/smarthomeSales/smarthomeSales.logic';
import { smartHomeSalesCol, smartHomeSalesStateRef, syncSmartHomeSales } from '../modules/smarthomeSales/smarthomeSales.service';
import { copySmartHomeFiles, smartHomeFilesCol, type SmartHomeFileDoc } from '../modules/smarthomeSales/smarthomeFiles.service';
import { storage } from '../lib/admin';

/**
 * Lotes vendidos en SmartHome (copia en Firestore que arma syncSmartHomeSales).
 * Admin ve todos; el asesor solo los suyos (ownerId = su usuario de SmartHome).
 */

const CompanySchema = z.object({ companyId: z.string().min(1) });

const millis = (value: unknown) => (value as Timestamp | undefined)?.toMillis?.() ?? null;

export const listSmartHomeSales = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(CompanySchema, request.data, 'listar ventas de SmartHome');
  assertCompany(ctx, data.companyId);

  if (!(await smartHomeEnabledForCompany(data.companyId))) return { enabled: false, sales: [], lastSyncAt: null, inventoryCheckedAt: null, inventoryOnly: [] };

  const admin = isAdmin(ctx);
  const ownerId = admin ? null : (await resolveOwnerId(data.companyId, ctx.uid)).ownerId;
  if (!admin && !ownerId) return { enabled: true, sales: [], lastSyncAt: null, inventoryCheckedAt: null, inventoryOnly: [] };

  const query = admin ? smartHomeSalesCol(data.companyId) : smartHomeSalesCol(data.companyId).where('ownerId', '==', ownerId);
  const [snap, state, copies] = await Promise.all([
    query.get(),
    smartHomeSalesStateRef(data.companyId).get(),
    smartHomeFilesCol(data.companyId).where('status', 'in', ['copied', 'missing']).select('status').get(),
  ]);
  const copied = new Set(copies.docs.filter((doc) => doc.get('status') === 'copied').map((doc) => doc.id));
  const missing = new Set(copies.docs.filter((doc) => doc.get('status') === 'missing').map((doc) => doc.id));
  const sales = snap.docs.map((doc) => {
    const row = doc.data();
    const ignored = typeof row.ignored === 'boolean'
      ? row.ignored
      : DEFAULT_IGNORED_PROSPECT_IDS.has(String(row.prospectId)) || (String(row.buyerName || '').toUpperCase().includes('WALTEROS'));
    const files = ((row.files ?? []) as Array<{ id: string; title: string }>).map((file) => ({ ...file, copied: copied.has(file.id), missing: missing.has(file.id) }));
    return { ...row, id: doc.id, ignored, files, syncedAt: millis(row.syncedAt) };
  }).filter((sale) => admin || !sale.ignored);

  const stateData = state.data() ?? {};
  const inventoryOnly = Object.values((stateData.inventoryOnlyByProject ?? {}) as Record<string, unknown[]>).flat();
  return {
    enabled: true,
    sales,
    lastSyncAt: millis(stateData.lastSyncAt),
    inventoryCheckedAt: millis(stateData.inventoryCheckedAt),
    inventoryOnly,
  };
});

export const syncSmartHomeSalesNow = onCall({ region: 'us-central1', timeoutSeconds: 540, memory: '1GiB' }, async (request) => {
  const startedAt = Date.now();
  const ctx = requireAuth(request);
  requireRole(ctx, ADMIN_ROLES);
  const data = parseInput(CompanySchema, request.data, 'sincronizar ventas de SmartHome');
  assertCompany(ctx, data.companyId);
  if (!(await smartHomeEnabledForCompany(data.companyId))) {
    throw new HttpsError('failed-precondition', 'SmartHome no está activo para esta empresa.');
  }
  try {
    const sync = await syncSmartHomeSales(data.companyId);
    // Una tanda de copia de archivos con el tiempo que sobre (máx. 3 min); el resto
    // lo sigue processSmartHomeFileCopy cada hora.
    const budget = Math.min(180_000, 480_000 - (Date.now() - startedAt));
    const files = budget > 10_000 ? await copySmartHomeFiles(data.companyId, budget) : { copied: 0, failed: 0, remaining: -1 };
    return { ...sync, files };
  } catch (err) {
    throw new HttpsError('unavailable', err instanceof Error ? err.message : 'No se pudo sincronizar con SmartHome.');
  }
});

const FileSchema = z.object({ companyId: z.string().min(1), fileId: z.string().min(1) });

/** Descarga la copia (en Storage del CRM) de un archivo de SmartHome. Asesor: solo de sus ventas. */
export const downloadSmartHomeFile = onCall({ region: 'us-central1', timeoutSeconds: 60, memory: '512MiB' }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(FileSchema, request.data, 'descargar el archivo');
  assertCompany(ctx, data.companyId);

  const snap = await smartHomeFilesCol(data.companyId).doc(data.fileId).get();
  const file = snap.data() as SmartHomeFileDoc | undefined;
  if (!file || file.status !== 'copied' || !file.storagePath) {
    throw new HttpsError('not-found', 'Este archivo todavía no está copiado en el CRM.');
  }
  if (!isAdmin(ctx)) {
    const [sale, owner] = await Promise.all([
      smartHomeSalesCol(data.companyId).doc(file.moduleId).get(),
      resolveOwnerId(data.companyId, ctx.uid),
    ]);
    if (!owner.ownerId || sale.data()?.ownerId !== owner.ownerId) {
      throw new HttpsError('permission-denied', 'Solo puedes descargar archivos de tus ventas.');
    }
  }
  const [buffer] = await storage.bucket().file(file.storagePath).download();
  return { fileName: file.fileName || file.title, contentType: file.contentType || 'application/octet-stream', base64: buffer.toString('base64') };
});

const IgnoreSchema =z.object({ companyId: z.string().min(1), moduleId: z.string().min(1), ignored: z.boolean() });

/** Marca/desmarca una venta como "de prueba" (se oculta en el CRM; la sync no lo pisa). */
export const setSmartHomeSaleIgnored = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, ADMIN_ROLES);
  const data = parseInput(IgnoreSchema, request.data, 'marcar la venta');
  assertCompany(ctx, data.companyId);
  const ref = smartHomeSalesCol(data.companyId).doc(data.moduleId);
  if (!(await ref.get()).exists) throw new HttpsError('not-found', 'Venta no encontrada.');
  await ref.set({ ignored: data.ignored }, { merge: true });
  return { ok: true as const };
});

const civilDate = z.string().refine((v) => { try { parseCivilDate(v); return true; } catch { return false; } }, 'Fecha inválida');
const testMoney = z.number().int().min(0).max(100_000_000_000);

const SandboxBuyerSchema = z.object({
  personKind:           z.enum(['natural', 'juridica']).default('natural'),
  firstNames:           z.string().trim().min(1).max(120),
  lastNames:            z.string().trim().max(120).default(''),
  identificationKind:   z.enum(['CC', 'CE', 'NIT', 'PAS', 'PPT', 'TI']).default('CC'),
  identificationNumber: z.string().trim().min(1).max(40),
  expeditionCity:       z.string().trim().min(1).max(120),
  expeditionCountry:    z.string().trim().max(80).optional(),
  expeditionDate:       civilDate,
  maritalStatus:        z.enum(['soltero', 'casado', 'union_libre', 'divorciado', 'viudo', 'separado']).optional(),
  residenceCity:        z.string().trim().min(1).max(120),
  residenceCountry:     z.string().trim().max(80).optional(),
  address:              z.string().trim().min(1).max(200),
  mobile:               z.string().trim().min(5).max(30),
  email:                z.string().trim().min(3).max(160),
});

const SandboxPlanSchema = z.object({
  landValue:  testMoney.refine((v) => v > 0, 'El valor del terreno debe ser mayor que cero'),
  termMonths: z.number().int().min(0).max(240),
  benefit:    testMoney.default(0),
  severance:  z.object({ fundName: z.string().trim().max(120), amount: testMoney }).nullable().default(null),
  rows:       z.array(z.object({
    kind:      z.enum(['separacion', 'ordinaria', 'extraordinaria', 'bono']),
    count:     z.number().int().min(0).max(240),
    amount:    testMoney,
    firstDate: civilDate,
  })).min(1).max(200),
  referredBy: z.string().trim().max(200).optional(),
  notes:      z.string().trim().max(2000).optional(),
});

const GenerateSmartHomeTestDocSchema = z.object({
  companyId:   z.string().min(1),
  kind:        z.enum(['preventa', 'promesa']),
  format:      z.enum(['pdf', 'docx']).default('pdf'),
  advisorName: z.string().trim().min(1).max(120).default('Asesor'),
  issuedDate:  civilDate.optional(),
  lot: z.object({
    projectId:      z.string().min(1),
    sector:         z.string().trim().min(1).max(120),
    lotNumber:      z.string().trim().min(1).max(40),
    lotCode:        z.string().trim().max(40).default(''),
    areaM2:         z.number().min(0).max(1_000_000),
    corner:         z.boolean().default(false),
  }),
  buyers: z.array(SandboxBuyerSchema).min(1).max(20),
  plan:   SandboxPlanSchema,
});

/**
 * Genera Preventa o Promesa de PRUEBA a partir de una venta de SmartHome sin escribir
 * nada en Firestore, Storage, Inventario ni DocuBlock. Sirve para comparar nuestras
 * plantillas y cálculos contra los contratos reales emitidos en SmartHome.
 */
export const generateSmartHomeTestDocument = onCall(
  { region: 'us-central1', timeoutSeconds: 120, memory: '512MiB', secrets: ['DOCX_PDF_KEY'] },
  async (request) => {
    const ctx = requireAuth(request);
    requireRole(ctx, WRITE_ROLES);
    const data = parseInput(GenerateSmartHomeTestDocSchema, request.data, 'generar contrato de prueba');
    assertCompany(ctx, data.companyId);

    if (data.format === 'docx' && !isAdmin(ctx)) {
      throw new HttpsError('permission-denied', 'Solo un administrador puede descargar el archivo Word (.docx).');
    }

    const profile = getProjectLegalProfile(data.lot.projectId);
    if (!profile) {
      throw new HttpsError('failed-precondition', `No hay ficha legal configurada para el proyecto "${data.lot.projectId}".`);
    }
    if (profile.missingTexts.length) {
      throw new HttpsError('failed-precondition', `Faltan textos legales de ${profile.contractName}: ${profile.missingTexts.join(', ')}.`);
    }

    const lot: DealLot = {
      projectId: data.lot.projectId,
      sector: data.lot.sector,
      lotNumber: data.lot.lotNumber,
      lotCode: data.lot.lotCode || data.lot.lotNumber,
      inventoryLotId: `sandbox-${profile.projectId}-${data.lot.lotNumber}`,
      areaM2: data.lot.areaM2,
      corner: data.lot.corner,
    };

    const plan: PaymentPlan = {
      lotId: lot.inventoryLotId,
      mode: 'especifico',
      landValue: data.plan.landValue,
      termMonths: data.plan.termMonths,
      benefit: data.plan.benefit,
      severance: data.plan.severance && data.plan.severance.amount > 0 ? data.plan.severance : null,
      rows: data.plan.rows,
      referredBy: data.plan.referredBy || '',
      notes: data.plan.notes || '',
    };

    const summary = summarizePlan(plan);
    if (summary.issues.length) {
      throw new HttpsError('invalid-argument', `El plan de prueba no cuadra: ${summary.issues.join(' ')}`);
    }

    const buyers = data.buyers as unknown as ClientProfile[];
    const now = bogotaNow();
    const issuedAt = data.issuedDate ? { date: data.issuedDate, time: now.time } : now;

    const contractData: ContractData = buildContractData({
      buyers,
      lot,
      plan,
      profile,
      seller: SELLERS[profile.seller],
      advisorName: data.advisorName,
      issuedAt,
    });

    const docx = renderContract(data.kind, contractData, profile.templateVariant);
    const label = data.kind === 'preventa' ? 'CONTRATO DE PREVENTA' : 'PROMESA DE COMPRAVENTA';
    const baseName = `PRUEBA - ${label} - ${lot.sector} ${lot.lotNumber}`.replace(/[\\/:*?"<>|]/g, '');

    if (data.format === 'pdf') {
      const pdf = await convertToPdf(docx, `${baseName}.docx`);
      return { fileName: `${baseName}.pdf`, mimeType: 'application/pdf', base64: pdf.toString('base64') };
    }

    return { fileName: `${baseName}.docx`, mimeType: DOCX_MIME, base64: docx.toString('base64') };
  },
);
