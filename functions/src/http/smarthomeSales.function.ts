import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import { requireAuth, requireRole, assertCompany, WRITE_ROLES, ADMIN_ROLES } from '../lib/authContext';
import { isAdmin, parseInput, userDisplayName } from '../modules/deals/dealAccess';
import { bogotaNow, buildContractData, type ContractData } from '../modules/contracts/contractData';
import { renderContract } from '../modules/contracts/contractRenderer';
import { getLotLegalData } from '../modules/inventory/lotLegal.service';
import { getProjectLegalProfile, SELLERS } from '../modules/deals/legalProfiles';
import { parseCivilDate } from '../modules/deals/civilDate';
import { summarizePlan } from '../modules/deals/paymentPlan';
import type { ClientProfile, DealLot, PaymentPlan } from '../modules/deals/deals.types';
import { convertToPdf, DOCX_MIME } from './dealDocuments.function';
import { resolveOwnerId, smartHomeEnabledForCompany } from '../modules/smarthome/smarthomeSync.service';
import {
  DEFAULT_IGNORED_PROSPECT_IDS,
  isSmartHomeManualUploadAllowed,
  type SmartHomeExtraFile,
  type SmartHomeExtraFileCategory,
  type SmartHomeSaleDoc,
} from '../modules/smarthomeSales/smarthomeSales.logic';
import { smartHomeSalesCol, smartHomeSalesStateRef, syncSmartHomeSales } from '../modules/smarthomeSales/smarthomeSales.service';
import { copySmartHomeFiles, smartHomeFilesCol, type SmartHomeFileDoc } from '../modules/smarthomeSales/smarthomeFiles.service';
import { db, storage } from '../lib/admin';
import { logger } from '../utils/logger';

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
    const row = doc.data() as Partial<SmartHomeSaleDoc> & { ignored?: boolean; syncedAt?: unknown; extraFiles?: SmartHomeExtraFile[] };
    const ignored = typeof row.ignored === 'boolean'
      ? row.ignored
      : DEFAULT_IGNORED_PROSPECT_IDS.has(String(row.prospectId)) || (String(row.buyerName || '').toUpperCase().includes('WALTEROS'));
    const syncedFiles = ((row.files ?? []) as Array<{ id: string; title: string; prospectId?: string; fromLot?: string }>).map((file) => ({
      ...file,
      copied: copied.has(file.id),
      missing: missing.has(file.id),
    }));
    const extraFiles = (row.extraFiles ?? []).map((file) => ({
      id: file.id,
      title: file.title,
      copied: copied.has(file.id),
      missing: false,
      manual: true,
      category: file.category,
      paymentAmount: file.paymentAmount,
      paymentDate: file.paymentDate,
      note: file.note,
      uploadedAtMs: file.uploadedAtMs,
      uploadedByName: file.uploadedByName,
    }));
    const allowManualUpload = isSmartHomeManualUploadAllowed({
      crmProjectId: String(row.crmProjectId ?? ''),
      sector: String(row.sector ?? ''),
      lotNumber: String(row.lotNumber ?? ''),
      lotName: String(row.lotName ?? ''),
    });
    return {
      ...row,
      id: doc.id,
      ignored,
      allowManualUpload,
      files: [...syncedFiles, ...extraFiles],
      syncedAt: millis(row.syncedAt),
    };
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

const IgnoreSchema = z.object({ companyId: z.string().min(1), moduleId: z.string().min(1), ignored: z.boolean() });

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

const ExtraCategorySchema = z.enum([
  'separation_payment',
  'buyer_identification',
  'benefit_authorization',
  'other',
]);

const UploadExtraFileSchema = z.object({
  companyId:     z.string().min(1),
  moduleId:      z.string().min(1),
  category:      ExtraCategorySchema,
  fileName:      z.string().trim().min(1).max(180),
  contentType:   z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
  base64:        z.string().min(1).max(15_000_000),
  paymentAmount: z.number().int().min(0).max(100_000_000_000).optional(),
  paymentDate:   z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  note:          z.string().trim().max(300).optional(),
});

const DeleteExtraFileSchema = z.object({
  companyId: z.string().min(1),
  moduleId:  z.string().min(1),
  fileId:    z.string().min(1),
});

function safeExtraFileName(name: string): string {
  return name.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 120) || 'soporte';
}

function buildExtraFileTitle(input: {
  category: SmartHomeExtraFileCategory;
  fileName: string;
  paymentAmount?: number;
  paymentDate?: string;
  note?: string;
}): string {
  const note = input.note?.trim();
  if (input.category === 'separation_payment') {
    const amount = `$ ${Math.round(input.paymentAmount ?? 0).toLocaleString('es-CO')}`;
    const when = input.paymentDate ? ` (${input.paymentDate})` : '';
    return `Soporte de pago de separación - ${amount}${when}${note ? ` - ${note}` : ''}`;
  }
  if (input.category === 'buyer_identification') {
    return `Cédula / documento del comprador - ${note || input.fileName}`;
  }
  if (input.category === 'benefit_authorization') {
    return `Autorización de bono o descuento - ${note || input.fileName}`;
  }
  return note || input.fileName;
}

/**
 * Sube un soporte faltante (separación parcial o documento) a un lote vendido de SmartHome habilitado.
 * Se guarda en `extraFiles` (no en `files`) para que la sincronización diaria de SmartHome no lo borre
 * y pueda viajar automáticamente a Expedientes (`control-derechos-peticiones`).
 */
export const uploadSmartHomeSaleFile = onCall(
  { region: 'us-central1', timeoutSeconds: 120, memory: '512MiB' },
  async (request) => {
    const ctx = requireAuth(request);
    requireRole(ctx, WRITE_ROLES);
    const data = parseInput(UploadExtraFileSchema, request.data, 'subir el soporte de la venta');
    assertCompany(ctx, data.companyId);

    const saleRef = smartHomeSalesCol(data.companyId).doc(data.moduleId);
    const saleSnap = await saleRef.get();
    if (!saleSnap.exists) throw new HttpsError('not-found', 'Venta no encontrada.');
    const sale = saleSnap.data() as Partial<SmartHomeSaleDoc>;

    if (!isSmartHomeManualUploadAllowed({
      crmProjectId: String(sale.crmProjectId ?? ''),
      sector: String(sale.sector ?? ''),
      lotNumber: String(sale.lotNumber ?? ''),
      lotName: String(sale.lotName ?? ''),
    })) {
      throw new HttpsError('permission-denied', 'Este lote no está habilitado para subir documentos adicionales.');
    }

    if (!isAdmin(ctx)) {
      const owner = await resolveOwnerId(data.companyId, ctx.uid);
      if (!owner.ownerId || sale.ownerId !== owner.ownerId) {
        throw new HttpsError('permission-denied', 'Solo puedes subir documentos a tus ventas.');
      }
    }

    if (data.category === 'separation_payment' && (!data.paymentAmount || !data.paymentDate)) {
      throw new HttpsError('invalid-argument', 'El soporte de separación necesita valor y fecha del pago.');
    }

    const buffer = Buffer.from(data.base64, 'base64');
    if (!buffer.length || buffer.length > 10 * 1024 * 1024) {
      throw new HttpsError('invalid-argument', 'El archivo debe pesar máximo 10 MB.');
    }

    const fileId = smartHomeFilesCol(data.companyId).doc().id;
    const prospectFolder = String(sale.prospectId || data.moduleId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const storagePath = `companies/${data.companyId}/smarthome-files/${prospectFolder}/${fileId}-${safeExtraFileName(data.fileName)}`;
    await storage.bucket().file(storagePath).save(buffer, {
      contentType: data.contentType,
      resumable: false,
      metadata: { cacheControl: 'private, max-age=0, no-store' },
    });

    const actor = await userDisplayName(data.companyId, ctx.uid);
    const title = buildExtraFileTitle(data);
    const now = Timestamp.now();

    await smartHomeFilesCol(data.companyId).doc(fileId).set({
      fileId,
      prospectId: String(sale.prospectId || data.moduleId),
      moduleId: data.moduleId,
      crmProjectId: String(sale.crmProjectId ?? ''),
      title,
      status: 'copied',
      attempts: 1,
      storagePath,
      fileName: data.fileName,
      contentType: data.contentType,
      size: buffer.length,
      copiedAt: now,
      updatedAt: now,
    } satisfies SmartHomeFileDoc);

    const extraFile: SmartHomeExtraFile = {
      id: fileId,
      title,
      fileName: data.fileName,
      contentType: data.contentType,
      size: buffer.length,
      category: data.category,
      ...(data.paymentAmount ? { paymentAmount: data.paymentAmount } : {}),
      ...(data.paymentDate ? { paymentDate: data.paymentDate } : {}),
      ...(data.note ? { note: data.note } : {}),
      uploadedAtMs: now.toMillis(),
      uploadedByUid: ctx.uid,
      uploadedByName: actor.name,
    };
    await saleRef.update({ extraFiles: FieldValue.arrayUnion(extraFile) });

    logger.info('[SmartHomeSales] Soporte manual cargado', {
      companyId: data.companyId,
      moduleId: data.moduleId,
      fileId,
      category: data.category,
    });
    return {
      file: {
        id: fileId,
        title,
        copied: true,
        missing: false,
        manual: true as const,
        category: data.category,
        paymentAmount: data.paymentAmount,
        paymentDate: data.paymentDate,
        note: data.note,
        uploadedAtMs: extraFile.uploadedAtMs,
        uploadedByName: actor.name,
      },
    };
  },
);

export const deleteSmartHomeSaleExtraFile = onCall(
  { region: 'us-central1', timeoutSeconds: 30 },
  async (request) => {
    const ctx = requireAuth(request);
    requireRole(ctx, WRITE_ROLES);
    const data = parseInput(DeleteExtraFileSchema, request.data, 'eliminar el soporte de la venta');
    assertCompany(ctx, data.companyId);

    const saleRef = smartHomeSalesCol(data.companyId).doc(data.moduleId);
    const saleSnap = await saleRef.get();
    if (!saleSnap.exists) throw new HttpsError('not-found', 'Venta no encontrada.');
    const sale = saleSnap.data() as Partial<SmartHomeSaleDoc> & { extraFiles?: SmartHomeExtraFile[] };
    const existing = sale.extraFiles ?? [];
    const target = existing.find((item) => item.id === data.fileId);
    if (!target) throw new HttpsError('not-found', 'Soporte adicional no encontrado.');

    if (!isAdmin(ctx)) {
      const owner = await resolveOwnerId(data.companyId, ctx.uid);
      if (!owner.ownerId || sale.ownerId !== owner.ownerId || target.uploadedByUid !== ctx.uid) {
        throw new HttpsError('permission-denied', 'Solo un administrador o quien cargó el archivo puede eliminarlo.');
      }
    }

    const fileRef = smartHomeFilesCol(data.companyId).doc(data.fileId);
    const fileDoc = (await fileRef.get()).data() as SmartHomeFileDoc | undefined;

    await Promise.all([
      saleRef.update({ extraFiles: existing.filter((item) => item.id !== data.fileId) }),
      fileRef.delete(),
      fileDoc?.storagePath
        ? storage.bucket().file(fileDoc.storagePath).delete({ ignoreNotFound: true })
        : Promise.resolve(),
    ]);

    return { ok: true as const };
  },
);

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
  // Vacía cuando SmartHome no la trae: no se inventa una ciudad.
  residenceCity:        z.string().trim().max(120).default(''),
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

const SandboxInputSchema = z.object({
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
  /** Replicar un contrato real cuyo plan no cuadra (solo en pruebas). */
  allowUnbalanced: z.boolean().default(false),
});
type SandboxInput = z.infer<typeof SandboxInputSchema>;

const GenerateSmartHomeTestDocSchema = SandboxInputSchema.extend({
  companyId: z.string().min(1),
  kind:      z.enum(['preventa', 'promesa']),
  format:    z.enum(['pdf', 'docx']).default('pdf'),
});

const DIFFERENCE_ISSUE = /^(Faltan \d+ pesos|Las cuotas superan)/;

/** Arma los datos del contrato de prueba con el mismo motor de Negocios (lee la matrícula de la disponibilidad). No escribe nada. */
async function buildSandboxContract(data: SandboxInput, needsLotLegal = true) {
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
  const issues = data.allowUnbalanced ? summary.issues.filter((issue) => !DIFFERENCE_ISSUE.test(issue)) : summary.issues;
  if (issues.length) {
    throw new HttpsError('invalid-argument', `El plan de prueba no cuadra: ${issues.join(' ')}`);
  }

  const now = bogotaNow();
  const contractData: ContractData = buildContractData({
    buyers: data.buyers as unknown as ClientProfile[],
    lot,
    plan,
    profile,
    seller: SELLERS[profile.seller],
    advisorName: data.advisorName,
    // La preventa no lleva matrícula: un lote sin registrar no la detiene.
    lotLegal: needsLotLegal ? await getLotLegalData({ projectId: lot.projectId, sector: lot.sector, lotNumber: lot.lotNumber }) : undefined,
    issuedAt: data.issuedDate ? { date: data.issuedDate, time: now.time } : now,
  });
  return { profile, lot, contractData, difference: summary.difference };
}

function sandboxBaseName(kind: TestDocKind, lot: DealLot): string {
  const label = kind === 'preventa' ? 'CONTRATO DE PREVENTA' : 'PROMESA DE COMPRAVENTA';
  return `PRUEBA - ${label} - ${lot.sector} ${lot.lotNumber}`.replace(/[\\/:*?"<>|]/g, '');
}

type TestDocKind = 'preventa' | 'promesa';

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

    const { profile, lot, contractData } = await buildSandboxContract(data, data.kind === 'promesa');
    const docx = renderContract(data.kind, contractData, profile.templateVariant);
    const baseName = sandboxBaseName(data.kind, lot);

    if (data.format === 'pdf') {
      const pdf = await convertToPdf(docx, `${baseName}.docx`);
      return { fileName: `${baseName}.pdf`, mimeType: 'application/pdf', base64: pdf.toString('base64') };
    }

    return { fileName: `${baseName}.docx`, mimeType: DOCX_MIME, base64: docx.toString('base64') };
  },
);

// ─── Documentos de prueba guardados en la tarjeta de la venta ─────────────────
// Colección y carpeta propias: ni SmartHome, ni el inventario, ni el importador de
// Expedientes las leen, así que una réplica nunca se confunde con un contrato real.

const TEST_DOC_KINDS: TestDocKind[] = ['preventa', 'promesa'];
const testDocsCol = (companyId: string) => db.collection('companies').doc(companyId).collection('smarthomeTestDocs');

interface SavedTestDoc {
  moduleId:   string;
  input:      SandboxInput;
  /** TOTAL TERRENO − cuotas − cesantías; distinto de 0 si se replicó un plan que no cuadra. */
  difference: number;
  files:      Record<TestDocKind, { fileName: string; docxPath: string; pdfPath: string | null }>;
  updatedAt:  Timestamp;
  byUid:      string;
  byName:     string;
}

const SaveTestDocsSchema = SandboxInputSchema.extend({
  companyId: z.string().min(1),
  moduleId:  z.string().regex(/^[\w-]{1,80}$/),
});

/** Genera preventa y promesa de prueba y las deja en la tarjeta de la venta (reemplaza las anteriores). Solo admin. */
export const saveSmartHomeTestDocs = onCall(
  { region: 'us-central1', timeoutSeconds: 180, memory: '512MiB', secrets: ['DOCX_PDF_KEY'] },
  async (request) => {
    const ctx = requireAuth(request);
    requireRole(ctx, ADMIN_ROLES);
    const { companyId, moduleId, ...input } = parseInput(SaveTestDocsSchema, request.data, 'guardar documentos de prueba');
    assertCompany(ctx, companyId);
    if (!(await smartHomeSalesCol(companyId).doc(moduleId).get()).exists) throw new HttpsError('not-found', 'Venta no encontrada.');

    const { profile, lot, contractData, difference } = await buildSandboxContract(input);
    const bucket = storage.bucket();
    const entries = await Promise.all(TEST_DOC_KINDS.map(async (kind) => {
      const docx = renderContract(kind, contractData, profile.templateVariant);
      const fileName = sandboxBaseName(kind, lot);
      const base = `companies/${companyId}/smarthomeTestDocs/${moduleId}/${kind}`;
      await bucket.file(`${base}.docx`).save(docx, { contentType: DOCX_MIME, resumable: false });
      let pdfPath: string | null = null;
      try {
        const pdf = await convertToPdf(docx, `${fileName}.docx`);
        await bucket.file(`${base}.pdf`).save(pdf, { contentType: 'application/pdf', resumable: false });
        pdfPath = `${base}.pdf`;
      } catch (err) {
        logger.warn('[SmartHomeTestDocs] Sin PDF; queda el Word', { moduleId, kind, error: String(err) });
      }
      return [kind, { fileName, docxPath: `${base}.docx`, pdfPath }] as const;
    }));

    await testDocsCol(companyId).doc(moduleId).set({
      moduleId,
      input: JSON.parse(JSON.stringify(input)) as SandboxInput,
      difference,
      files: Object.fromEntries(entries) as SavedTestDoc['files'],
      updatedAt: Timestamp.now(),
      byUid: ctx.uid,
      byName: (await userDisplayName(companyId, ctx.uid)).name,
    } satisfies SavedTestDoc);
    return { ok: true as const, difference };
  },
);

/** Documentos de prueba guardados, para pintarlos en las tarjetas. Solo admin. */
export const listSmartHomeTestDocs = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, ADMIN_ROLES);
  const data = parseInput(CompanySchema, request.data, 'listar documentos de prueba');
  assertCompany(ctx, data.companyId);
  const snap = await testDocsCol(data.companyId).get();
  return {
    docs: snap.docs.map((doc) => {
      const row = doc.data() as SavedTestDoc;
      return {
        moduleId: doc.id,
        input: row.input,
        difference: row.difference,
        files: TEST_DOC_KINDS.map((kind) => ({ kind, fileName: row.files[kind].fileName, hasPdf: Boolean(row.files[kind].pdfPath) })),
        updatedAt: millis(row.updatedAt),
        byName: row.byName,
      };
    }),
  };
});

const DownloadTestDocSchema = z.object({
  companyId: z.string().min(1),
  moduleId:  z.string().regex(/^[\w-]{1,80}$/),
  kind:      z.enum(['preventa', 'promesa']),
  format:    z.enum(['pdf', 'docx']),
});

export const downloadSmartHomeTestDoc = onCall({ region: 'us-central1', timeoutSeconds: 60, memory: '512MiB' }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, ADMIN_ROLES);
  const data = parseInput(DownloadTestDocSchema, request.data, 'abrir el documento de prueba');
  assertCompany(ctx, data.companyId);
  const row = (await testDocsCol(data.companyId).doc(data.moduleId).get()).data() as SavedTestDoc | undefined;
  const file = row?.files[data.kind];
  const path = data.format === 'pdf' ? file?.pdfPath : file?.docxPath;
  if (!file || !path) throw new HttpsError('not-found', 'Este documento de prueba no está guardado.');
  const [buffer] = await storage.bucket().file(path).download();
  return {
    fileName: `${file.fileName}.${data.format}`,
    mimeType: data.format === 'pdf' ? 'application/pdf' : DOCX_MIME,
    base64: buffer.toString('base64'),
  };
});
