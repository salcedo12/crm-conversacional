import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { z } from 'zod';
import type { Timestamp } from 'firebase-admin/firestore';
import { db } from '../lib/admin';
import { requireAuth, assertCompany, ADMIN_ROLES, type AuthContext } from '../lib/authContext';
import { leadsRepository } from '../modules/leads/leads.repository';

/**
 * Archivo histórico de SmartHome (SOLO CONSULTA).
 *
 * Lo carga scripts/smarthome-rescue/import-archive.cjs en
 * `companies/{c}/smarthomeArchive/{prospectId}` (+ subcolección `events`) con la
 * FECHA ORIGINAL de cada evento. Vive aparte de los leads a propósito: ningún
 * informe, embudo ni "Falta seguimiento" lo lee, así que consultar o recargar el
 * archivo nunca cuenta como seguimiento ni hace que algo parezca reciente.
 */

const MAX_EVENTS = 500;
const phoneKey = (v: unknown) => String(v ?? '').replace(/\D/g, '').slice(-10);
const archiveCol = (companyId: string) => db.collection('companies').doc(companyId).collection('smarthomeArchive');
const ms = (t: unknown) => ((t as Timestamp | null)?.toMillis?.() ?? null);

/** Admin/gerente y el rol de solo lectura ven todo el archivo; el asesor, solo lo de sus leads. */
function seesWholeArchive(ctx: AuthContext): boolean {
  return ctx.platformAdmin || ADMIN_ROLES.includes(ctx.role) || ctx.role === 'viewer';
}

function summary(doc: FirebaseFirestore.DocumentSnapshot) {
  const d = doc.data() ?? {};
  return {
    prospectId:     doc.id,
    name:           d.name ?? '',
    documentNumber: d.documentNumber ?? null,
    phones:         (d.phoneKeys ?? []) as string[],
    email:          d.email ?? null,
    project:        d.project ?? null,
    modules:        (d.modules ?? []) as string[],
    advisor:        d.advisor ?? null,
    saleCycle:      d.saleCycle ?? null,
    stage:          d.stage ?? null,
    createdAtSh:    ms(d.createdAtSh),
    closedAtSh:     ms(d.closedAtSh),
    offeredValue:   d.offeredValue ?? null,
    eventCount:     d.eventCount ?? 0,
    firstEventAt:   ms(d.firstEventAt),
    lastEventAt:    ms(d.lastEventAt),
  };
}

async function withEvents(doc: FirebaseFirestore.DocumentSnapshot) {
  const evSnap = await doc.ref.collection('events').orderBy('date', 'desc').limit(MAX_EVENTS).get();
  return {
    ...summary(doc),
    events: evSnap.docs.map((e) => {
      const x = e.data();
      return {
        id:       e.id,
        date:     ms(x.date),
        action:   x.action ?? '',
        content:  x.content ?? '',
        system:   x.system === true,
        userName: x.userName ?? null,
      };
    }),
  };
}

/**
 * Historial SmartHome de un lead del CRM (cruce por teléfono y por el
 * prospectId guardado). Devuelve [] si ese cliente no estaba en SmartHome.
 */
export const getSmartHomeArchive = onCall({ region: 'us-central1', timeoutSeconds: 60 }, async (request) => {
  const ctx = requireAuth(request);
  const { companyId, leadId, prospectId, summaryOnly } = z.object({
    companyId:   z.string().min(1),
    leadId:      z.string().min(1).optional(),
    prospectId:  z.string().min(1).optional(),
    /** true = solo el resumen (para el aviso al abrir la ficha), sin cargar los eventos. */
    summaryOnly: z.boolean().optional(),
  }).parse(request.data);
  assertCompany(ctx, companyId);

  if (prospectId) {
    if (!seesWholeArchive(ctx)) throw new HttpsError('permission-denied', 'Solo administración puede consultar el archivo sin un lead.');
    const doc = await archiveCol(companyId).doc(prospectId).get();
    return { prospects: doc.exists ? [await withEvents(doc)] : [] };
  }
  if (!leadId) throw new HttpsError('invalid-argument', 'Falta leadId o prospectId.');

  const lead = await leadsRepository.findById(companyId, leadId);
  if (!lead) throw new HttpsError('not-found', 'Lead no encontrado.');
  if (!seesWholeArchive(ctx) && lead.assignedTo !== ctx.uid) {
    throw new HttpsError('permission-denied', 'Solo puedes consultar el historial de tus leads.');
  }

  const found = new Map<string, FirebaseFirestore.DocumentSnapshot>();
  const storedId = String(lead.smartHomeProspectId ?? '').trim();
  if (storedId) {
    const doc = await archiveCol(companyId).doc(storedId).get();
    if (doc.exists) found.set(doc.id, doc);
  }
  const key = phoneKey(lead.phone);
  if (key.length >= 7) {
    const snap = await archiveCol(companyId).where('phoneKeys', 'array-contains', key).limit(10).get();
    snap.docs.forEach((d) => found.set(d.id, d));
  }

  const prospects = summaryOnly
    ? [...found.values()].map(summary)
    : await Promise.all([...found.values()].map(withEvents));
  prospects.sort((a, b) => (b.lastEventAt ?? 0) - (a.lastEventAt ?? 0));
  return { prospects };
});

/**
 * Búsqueda en el archivo (teléfono, cédula o nombre) — para clientes que estaban
 * en SmartHome aunque nunca hayan llegado al CRM. Solo administración/lectura.
 */
export const searchSmartHomeArchive = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  const { companyId, query } = z.object({
    companyId: z.string().min(1),
    query:     z.string().trim().min(3).max(80),
  }).parse(request.data);
  assertCompany(ctx, companyId);
  if (!seesWholeArchive(ctx)) throw new HttpsError('permission-denied', 'Solo administración puede buscar en el archivo de SmartHome.');

  const col = archiveCol(companyId);
  const digits = query.replace(/\D/g, '');
  const found = new Map<string, FirebaseFirestore.DocumentSnapshot>();

  if (digits.length >= 6 && digits.length === query.replace(/[\s.\-+()]/g, '').length) {
    const [byPhone, byDoc] = await Promise.all([
      col.where('phoneKeys', 'array-contains', digits.slice(-10)).limit(20).get(),
      col.where('documentNumber', '==', digits).limit(20).get(),
    ]);
    [...byPhone.docs, ...byDoc.docs].forEach((d) => found.set(d.id, d));
  } else {
    const q = query.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    const snap = await col.orderBy('nameLower').startAt(q).endAt(`${q}`).limit(20).get();
    snap.docs.forEach((d) => found.set(d.id, d));
  }

  return { results: [...found.values()].map(summary) };
});
