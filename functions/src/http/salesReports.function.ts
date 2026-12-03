import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import { db } from '../lib/admin';
import { requireAuth, requireRole, assertCompany, ADMIN_ROLES, WRITE_ROLES } from '../lib/authContext';
import { logger } from '../utils/logger';


export interface SalesReportDocumentVersion {
  id: string;
  clientName: string;
  documentNumber: string;
  deposit: number;
  paymentTerms: string;
  source: string;
  agentCr: string;
  agentLinea: string;
  agentCierre: string;
  director: string;
  referralApplies: string;
  referralName: string;
  createdAt: number;
  createdDateStr: string;
  createdByUid: string;
  createdByName: string;
}


// ── Seguridad (R04) ──────────────────────────────────────────────────────────
// Admin/manager gestionan cualquier reporte de venta de su empresa (pantalla de
// Reportes). Un asesor solo el de SU propio negocio (saleId = id del deal).
function isAdminCtx(auth: ReturnType<typeof requireAuth>): boolean {
  return auth.platformAdmin || ADMIN_ROLES.includes(auth.role);
}

async function assertCanAccessSalesReport(
  auth: ReturnType<typeof requireAuth>,
  companyId: string,
  saleId: string
): Promise<void> {
  if (isAdminCtx(auth)) return;
  if (saleId.includes('/')) {
    throw new HttpsError('invalid-argument', 'Identificador de venta inválido.');
  }
  const dealSnap = await db.doc(`companies/${companyId}/deals/${saleId}`).get();
  if (dealSnap.exists && dealSnap.data()?.advisorId === auth.uid) return;
  logger.warn('[salesReports][SECURITY] Acceso denegado a reporte de venta ajeno', {
    uid: auth.uid, companyId, saleId,
  });
  throw new HttpsError('permission-denied', 'No tienes permiso sobre este reporte de venta.');
}

const money = z.number().finite().nonnegative();

const SaveDocumentSchema = z.object({
  companyId: z.string().min(1),
  saleId: z.string().min(1),
  monthKey: z.string().optional(),
  module: z.string().optional(),
  clientName: z.string().optional(),
  documentNumber: z.string().optional(),
  deposit: money.optional(),
  paymentTerms: z.union([z.string(), z.number()]).optional(),
  source: z.string().optional(),
  agentCr: z.string().optional(),
  agentLinea: z.string().optional(),
  agentCierre: z.string().optional(),
  director: z.string().optional(),
  referralApplies: z.string().optional(),
  referralName: z.string().optional(),
  createdByName: z.string().optional(),
  documentUrl: z.string().optional().nullable(),
  landValue: money.optional(),
  lotNumber: z.string().optional(),
  sectorStage: z.string().optional(),
  projectName: z.string().optional(),
  area: z.union([z.string(), z.number()]).optional(),
  discount: money.optional(),
  commissions: z.any().optional(),
});

export const saveSalesReportDocument = onCall({ region: 'us-central1' }, async (request) => {
  const auth = requireAuth(request);
  const input = SaveDocumentSchema.parse(request.data);
  assertCompany(auth, input.companyId);
  requireRole(auth, WRITE_ROLES);
  await assertCanAccessSalesReport(auth, input.companyId, input.saleId);

  try {
    const docRef = db.doc(`companies/${input.companyId}/sales_reports/${input.saleId}`);
    const now = Timestamp.now();
    const existingSnap = await docRef.get();
    const existingDoc = existingSnap.exists ? existingSnap.data() || {} : {};
    const existingHistory: SalesReportDocumentVersion[] = Array.isArray(existingDoc.history) ? existingDoc.history : [];

    // La autoría del historial no la decide un asesor: se toma de su sesión.
    const profileName = isAdminCtx(auth)
      ? input.createdByName
      : String((await db.doc(`companies/${input.companyId}/users/${auth.uid}`).get()).data()?.displayName || '');
    const createdByName = String(
      profileName ||
      (request.auth?.token?.name as string) ||
      (request.auth?.token?.email as string) ||
      'Claudia Patricia Bolaños Vega'
    ).trim();

    const versionId = `ver_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const createdDateStr = new Date(now.toMillis()).toLocaleString('es-CO', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    });

    const newVersion: SalesReportDocumentVersion = {
      id: versionId,
      clientName: input.clientName ?? '',
      documentNumber: input.documentNumber ?? '',
      deposit: input.deposit ?? 0,
      paymentTerms: String(input.paymentTerms ?? '24'),
      source: input.source ?? '',
      agentCr: input.agentCr ?? '',
      agentLinea: input.agentLinea ?? '',
      agentCierre: input.agentCierre ?? '',
      director: input.director ?? 'Claudia bolaños',
      referralApplies: input.referralApplies ?? 'N/A',
      referralName: input.referralName ?? 'N/A',
      createdAt: now.toMillis(),
      createdDateStr,
      createdByUid: auth.uid,
      createdByName,
      ...(input.landValue !== undefined ? { landValue: input.landValue } : {}),
      ...(input.lotNumber !== undefined ? { lotNumber: input.lotNumber } : {}),
      ...(input.sectorStage !== undefined ? { sectorStage: input.sectorStage } : {}),
      ...(input.projectName !== undefined ? { projectName: input.projectName } : {}),
      ...(input.area !== undefined ? { area: input.area } : {}),
      ...(input.discount !== undefined ? { discount: input.discount } : {}),
      ...(input.commissions !== undefined ? { commissions: input.commissions } : {}),
    };

    const updatedHistory = [newVersion, ...existingHistory];

    const dataToSave = {
      saleId: input.saleId,
      companyId: input.companyId,
      monthKey: input.monthKey ?? '',
      module: input.module ?? '',
      clientName: input.clientName ?? '',
      documentNumber: input.documentNumber ?? '',
      deposit: input.deposit ?? 0,
      paymentTerms: String(input.paymentTerms ?? '24'),
      source: input.source ?? '',
      agentCr: input.agentCr ?? '',
      agentLinea: input.agentLinea ?? '',
      agentCierre: input.agentCierre ?? '',
      director: input.director ?? 'Claudia bolaños',
      referralApplies: input.referralApplies ?? 'N/A',
      referralName: input.referralName ?? 'N/A',
      documentUrl: input.documentUrl ?? null,
      documentGeneratedAt: now,
      history: updatedHistory,
      updatedAt: now,
      updatedBy: auth.uid,
      ...(input.landValue !== undefined ? { landValue: input.landValue } : {}),
      ...(input.lotNumber !== undefined ? { lotNumber: input.lotNumber } : {}),
      ...(input.sectorStage !== undefined ? { sectorStage: input.sectorStage } : {}),
      ...(input.projectName !== undefined ? { projectName: input.projectName } : {}),
      ...(input.area !== undefined ? { area: input.area } : {}),
      ...(input.discount !== undefined ? { discount: input.discount } : {}),
      ...(input.commissions !== undefined ? { commissions: input.commissions } : {}),
    };

    await docRef.set(dataToSave, { merge: true });

    // También sincronizar metadatos en companies/{companyId}/deals/{saleId} si existe
    try {
      const dealRef = db.doc(`companies/${input.companyId}/deals/${input.saleId}`);
      const dealSnap = await dealRef.get();
      if (dealSnap.exists) {
        await dealRef.set(
          {
            salesReportGeneratedAt: now.toMillis(),
            salesReportGeneratedDateStr: createdDateStr,
            salesReportVersionCount: updatedHistory.length,
            salesReportLastCreatedBy: createdByName,
          },
          { merge: true }
        );
      }
    } catch (dealErr) {
      // Ignorar si no es un deal o falla silenciosamente
    }

    return {
      ok: true,
      saleId: input.saleId,
      version: newVersion,
      history: updatedHistory,
      documentGeneratedAt: now.toMillis(),
      documentGeneratedDateStr: createdDateStr,
    };
  } catch (err) {
    logger.error('[saveSalesReportDocument] error:', { error: err instanceof Error ? err.message : String(err) });
    throw new HttpsError('internal', 'Error guardando el documento del reporte de venta.');
  }
});

const GetDocumentSchema = z.object({
  companyId: z.string().min(1),
  saleId: z.string().min(1),
});

export const getSalesReportDocument = onCall({ region: 'us-central1' }, async (request) => {
  const auth = requireAuth(request);
  const input = GetDocumentSchema.parse(request.data);
  assertCompany(auth, input.companyId);
  requireRole(auth, WRITE_ROLES);
  await assertCanAccessSalesReport(auth, input.companyId, input.saleId);

  try {
    const docRef = db.doc(`companies/${input.companyId}/sales_reports/${input.saleId}`);
    const snap = await docRef.get();
    if (!snap.exists) return { exists: false, data: null };
    return { exists: true, data: snap.data() };
  } catch (err) {
    logger.error('[getSalesReportDocument] error:', { error: err instanceof Error ? err.message : String(err) });
    throw new HttpsError('internal', 'Error consultando el reporte de venta.');
  }
});

const DeleteVersionSchema = z.object({
  companyId: z.string().min(1),
  saleId: z.string().min(1),
  versionId: z.string().min(1),
});

export const deleteSalesReportVersion = onCall({ region: 'us-central1' }, async (request) => {
  const auth = requireAuth(request);
  const input = DeleteVersionSchema.parse(request.data);
  assertCompany(auth, input.companyId);
  requireRole(auth, ADMIN_ROLES);

  try {
    const docRef = db.doc(`companies/${input.companyId}/sales_reports/${input.saleId}`);
    const snap = await docRef.get();
    if (!snap.exists) {
      return { ok: true, saleId: input.saleId, history: [], documentGenerated: false };
    }

    const data = snap.data() || {};
    const history: SalesReportDocumentVersion[] = Array.isArray(data.history) ? data.history : [];
    const updatedHistory = history.filter((v) => v.id !== input.versionId);

    const updatePayload: Record<string, any> = {
      history: updatedHistory,
      updatedAt: Timestamp.now(),
      updatedBy: auth.uid,
    };

    if (updatedHistory.length === 0) {
      updatePayload.documentGeneratedAt = null;
    } else {
      updatePayload.documentGeneratedAt = Timestamp.fromMillis(updatedHistory[0].createdAt);
    }

    await docRef.update(updatePayload);

    // Mantener sincronizados los contadores en el negocio si saleId es un dealId del CRM
    const dealRef = db.doc(`companies/${input.companyId}/deals/${input.saleId}`);
    const dealSnap = await dealRef.get();
    if (dealSnap.exists) {
      await dealRef.update({
        salesReportVersionCount: updatedHistory.length,
        salesReportGeneratedAt: updatedHistory.length > 0 ? Timestamp.fromMillis(updatedHistory[0].createdAt) : null,
        updatedAt: Timestamp.now(),
      });
    }

    return {
      ok: true,
      saleId: input.saleId,
      history: updatedHistory,
      documentGenerated: updatedHistory.length > 0,
      documentGeneratedAt: updatedHistory.length > 0 ? updatedHistory[0].createdAt : null,
      documentGeneratedDateStr: updatedHistory.length > 0 ? updatedHistory[0].createdDateStr : null,
    };
  } catch (err) {
    logger.error('[deleteSalesReportVersion] error:', { error: err instanceof Error ? err.message : String(err) });
    throw new HttpsError('internal', 'Error eliminando la versión del reporte.');
  }
});
