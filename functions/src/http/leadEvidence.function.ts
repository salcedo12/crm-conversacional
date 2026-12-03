import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { randomBytes } from 'crypto';
import { z } from 'zod';
import { logger } from '../utils/logger';
import { env } from '../config/env';
import { db } from '../lib/admin';
import { leadsRepository } from '../modules/leads/leads.repository';
import { requireAuth, requireRole, assertCompany, ADMIN_ROLES, WRITE_ROLES } from '../lib/authContext';
import { bogotaNowString, mergeBitacoraLists } from '../modules/deals/dealAudit';

const SHORT_CODE_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** Código corto aleatorio (base62) para el redireccionador de evidencia (función `ev`). */
function shortCode(length = 10): string {
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += SHORT_CODE_ALPHABET[bytes[i] % SHORT_CODE_ALPHABET.length];
  return out;
}

async function crmUserName(companyId: string, uid: string): Promise<string> {
  const snap = await db.collection('companies').doc(companyId).collection('users').doc(uid).get();
  const data = snap.data() ?? {};
  return String(data.displayName || data.email || uid).trim();
}

/** Tipo de gestión que se deduce del texto (para "Falta seguimiento" y Gestión Comercial). */
function inferActionType(text: string): string {
  const t = text.toLowerCase();
  if (/llamada|tel[eé]fono/.test(t)) return 'llamada';
  if (/visita|terreno/.test(t)) return 'visita_terreno';
  if (/cita|reuni[oó]n/.test(t)) return 'cita_reunion';
  if (/cotizaci[oó]n|brochure|informaci[oó]n/.test(t)) return 'envio_informacion';
  return 'seguimiento_general';
}

/**
 * Evidencia fotográfica de un lead, SOLO en el CRM (reemplaza el envío a
 * SmartHome, que se dejó de usar en dic-2026).
 *
 * El archivo lo sube el cliente a Firebase Storage bajo
 * `companies/{companyId}/media/{leadId}/…` y aquí llegan las URLs ya subidas.
 * Se guarda:
 *  - un doc por foto en `leads/{id}/evidence` + enlace corto `evidenceLinks/{code}`;
 *  - la entrada en la bitácora del lead, una nota de ficha técnica y el último
 *    seguimiento (es una gestión real del asesor).
 *
 * Puede registrarla el asesor asignado o un administrador.
 */
export const postLeadEvidence = onCall(
  { region: 'us-central1', timeoutSeconds: 60 },
  async (request) => {
    const ctx = requireAuth(request);
    requireRole(ctx, WRITE_ROLES);

    const input = z.object({
      companyId:     z.string().min(1),
      leadId:        z.string().min(1),
      note:          z.string().trim().max(2000).optional(),
      actionLabel:   z.string().trim().max(120).optional(),
      context:       z.string().trim().max(120).optional(),
      isAnEvent:     z.boolean().optional(),
      scheduledDate: z.string().trim().max(32).nullish(),
      attachments:   z.array(z.object({
        downloadUrl: z.string().url().max(2000),
        storagePath: z.string().min(1).max(500),
        contentType: z.string().max(120).optional(),
        fileName:    z.string().max(300).optional(),
      })).min(1).max(10),
    }).parse(request.data);
    assertCompany(ctx, input.companyId);
    const { companyId, leadId, attachments } = input;

    const lead = await leadsRepository.findById(companyId, leadId);
    if (!lead) throw new HttpsError('not-found', 'Lead no encontrado.');

    const isAdmin = ctx.platformAdmin || ADMIN_ROLES.includes(ctx.role);
    if (!isAdmin && lead.assignedTo !== ctx.uid) {
      throw new HttpsError('permission-denied', 'Solo el asesor asignado o un administrador puede registrar evidencias en este contacto.');
    }

    // Anti-inyección: cada archivo debe vivir bajo la carpeta de media de este lead.
    const expectedPrefix = `companies/${companyId}/media/${leadId}/`;
    if (attachments.some((file) => !file.storagePath.startsWith(expectedPrefix))) {
      throw new HttpsError('invalid-argument', 'Evidencia con ruta de almacenamiento no válida.');
    }

    const authorName = await crmUserName(companyId, ctx.uid);
    const note = input.note ?? '';
    const actionLabel = input.actionLabel || 'Evidencia fotográfica';
    const leadRef = db.collection('companies').doc(companyId).collection('leads').doc(leadId);
    const createdAt = FieldValue.serverTimestamp();
    const linkBase = env.evidenceLinkBase();

    // 1) Fotos + enlaces cortos.
    const batch = db.batch();
    const shortUrls = attachments.map((file) => {
      const code = shortCode();
      const shortUrl = `${linkBase}/${code}`;
      batch.set(db.collection('evidenceLinks').doc(code), {
        downloadUrl: file.downloadUrl,
        storagePath: file.storagePath,
        companyId,
        leadId,
        createdAt,
      });
      batch.set(leadRef.collection('evidence').doc(), {
        downloadUrl:    file.downloadUrl,
        shortUrl,
        shortCode:      code,
        storagePath:    file.storagePath,
        contentType:    file.contentType ?? 'image/jpeg',
        fileName:       file.fileName ?? 'evidencia.jpg',
        note,
        actionLabel,
        context:        input.context ?? '',
        isAnEvent:      input.isAnEvent ?? false,
        scheduledDate:  input.scheduledDate || null,
        uploadedBy:     ctx.uid,
        uploadedByName: authorName,
        createdAt,
      });
      return shortUrl;
    });
    await batch.commit();

    // 2) Bitácora del lead + nota de ficha técnica + último seguimiento.
    const nowTs = Timestamp.now();
    const fecha = bogotaNowString(nowTs.toMillis());
    const photoLines = shortUrls.map((url, i) => `Foto ${i + 1}: ${url}`);
    const description = [note || 'Registro de evidencia fotográfica.', ...photoLines].join('\n').slice(0, 600);
    const summary = (note || `${attachments.length} foto(s) de evidencia`).slice(0, 240);
    const actionType = inferActionType(`${actionLabel} ${note}`);
    const updatedBitacoras = mergeBitacoraLists(
      [(lead as unknown as { bitacoras?: unknown }).bitacoras, lead.metadata?.smarthomeBitacoras],
      {
        id_registro: `crm_ev_${nowTs.toMillis()}`,
        origen:      'CRM',
        fecha,
        lastDate:    fecha,
        action:      actionLabel,
        description,
        asesor:      authorName,
      },
    );

    await leadRef.update({
      bitacoras: updatedBitacoras,
      'metadata.smarthomeBitacoras': updatedBitacoras,
      lastPhotoEvidenceAt:          nowTs,
      lastPhotoEvidenceUrl:         attachments[0].downloadUrl,
      smartHomeLastBitacoraAt:      nowTs,
      smartHomeLastBitacoraBy:      ctx.uid,
      smartHomeLastBitacoraByName:  authorName,
      smartHomeLastBitacoraText:    summary,
      smartHomeLastActionLabel:     actionLabel,
      smartHomeTrackingUpdatedAt:   nowTs,
      lastFollowUpAt:               nowTs,
      lastFollowUpAction:           actionType,
      lastFollowUpSummary:          `${actionLabel}: ${summary}`.slice(0, 240),
      lastFollowUpAuthor:           authorName,
      aiTakeoverSlaStatus:          'compliant',
      updatedAt:                    nowTs,
    });

    await leadRef.collection('notes').add({
      companyId,
      leadId,
      authorId:   ctx.uid,
      authorName,
      text:       [`📷 EVIDENCIA · ${actionLabel}`, note ? `• Observaciones: ${note}` : '', ...photoLines.map((l) => `• ${l}`)].filter(Boolean).join('\n'),
      kind:       'note',
      type:       'ficha_tecnica',
      actionType,
      result:     actionLabel,
      notes:      note,
      createdAt:  nowTs,
    }).catch((err) => logger.warn('[postLeadEvidence] No se pudo escribir la nota', { leadId, err: String(err) }));

    logger.info('[postLeadEvidence] Evidencia guardada', { companyId, leadId, photos: attachments.length, by: ctx.uid });
    return { ok: true, shortUrls };
  }
);
