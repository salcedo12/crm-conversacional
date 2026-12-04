import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { Timestamp } from 'firebase-admin/firestore';
import { z } from 'zod';
import { db, storage } from '../lib/admin';
import { logger } from '../utils/logger';
import { ADMIN_ROLES, requireAuth, requireRole, assertCompany, WRITE_ROLES } from '../lib/authContext';
import { sendAdvisorPush } from '../modules/messages/pushNotifications.service';
import { leadsRepository } from '../modules/leads/leads.repository';
import {
  isGenericManualFuente,
  pickBestDealLeadSource,
  resolveLeadCurrentFuente,
  resolveLeadEntryFuente,
  type LeadSourceSnapshot,
} from '../modules/leads/leadSourceLabel';
import { ClientInputSchema, clientDocId, normalizeIdentification, MAX_BUYERS } from '../modules/deals/clientProfile';
import type { ClientProfile, Deal, DealAttachment, DealAttachmentCategory, DealBenefitExemption } from '../modules/deals/deals.types';
import { canEditDealBuyers, clientsCol, dealsCol, draftStatusFor, EDITABLE_STATUSES, isAdmin, loadDeal, parseInput, userDisplayName } from '../modules/deals/dealAccess';
import { dealActivityDoc, dealActivityRef, leadRef, syncDealActivityToLead } from '../modules/deals/dealAudit';
import { phoneTail, toNormalizedPhone } from '../utils/phone';
import { backfillDealLots, lotSnapshot, supersedeUnsignedDrafts } from '../modules/deals/dealDocumentLot';
import { isPendingSignature } from '../modules/deals/dealSignature.logic';
import { INVENTORY_PROJECT_NAMES } from '../modules/inventory/inventory.logic';
import { releaseLot } from '../modules/inventory/lotReservation.service';

/**
 * Módulo Negocios — Fase 1: ficha de compradores y negocio desde el lead.
 * Todo pasa por callables (las fichas tienen cédulas; las reglas no exponen `clients`).
 * Plan completo en PLAN-gestion-comercial-contratos.md.
 */

function serializeDeal(deal: Deal) {
  return {
    ...deal,
    createdAt: deal.createdAt?.toMillis?.() ?? null,
    updatedAt: deal.updatedAt?.toMillis?.() ?? null,
    documents: (deal.documents ?? []).map((d) => ({
      ...d,
      generatedAt: d.generatedAt?.toMillis?.() ?? null,
      sentAt: d.sentAt?.toMillis?.() ?? null,
      signedAt: d.signedAt?.toMillis?.() ?? null,
      lastStatusCheckAt: d.lastStatusCheckAt?.toMillis?.() ?? null,
    })),
    extraSignatures: (deal.extraSignatures ?? []).map((e) => ({
      ...e,
      sentAt: e.sentAt?.toMillis?.() ?? null,
      signedAt: e.signedAt?.toMillis?.() ?? null,
      lastStatusCheckAt: e.lastStatusCheckAt?.toMillis?.() ?? null,
    })),
    attachments: (deal.attachments ?? []).map((a) => ({
      ...a,
      uploadedAt: a.uploadedAt?.toMillis?.() ?? null,
    })),
    benefitExemption: deal.benefitExemption
      ? {
          ...deal.benefitExemption,
          updatedAt: deal.benefitExemption.updatedAt?.toMillis?.() ?? null,
        }
      : null,
  };
}

function serializeClient(client: ClientProfile) {
  return {
    ...client,
    createdAt: client.createdAt?.toMillis?.() ?? null,
    updatedAt: client.updatedAt?.toMillis?.() ?? null,
  };
}

async function loadBuyerProfiles(companyId: string, deal: Deal) {
  const refs = (deal.buyers ?? []).map((b) => clientsCol(companyId).doc(b.clientId));
  if (!refs.length) return [];
  const snaps = await db.getAll(...refs);
  return snaps
    .filter((s) => s.exists)
    .map((s) => serializeClient({ id: s.id, ...s.data() } as ClientProfile));
}

function needsBuyerSourceLookup(deal: Deal, leadData?: LeadSourceSnapshot | null): boolean {
  if (deal.fuenteUbicacionManual) return false;
  const existingEntry = String(deal.fuenteUbicacionInicial ?? '').trim() || resolveLeadEntryFuente(leadData);
  return isGenericManualFuente(existingEntry, deal.leadSource || leadData?.firstTouch?.source || leadData?.source);
}

async function findRelatedBuyerLeads(
  companyId: string,
  excludeLeadId: string,
  buyers: Array<{ leadIds?: string[]; mobile?: string; email?: string }>,
): Promise<LeadSourceSnapshot[]> {
  if (!buyers.length) return [];
  const leadsCollection = db.collection('companies').doc(companyId).collection('leads');
  const directIds = Array.from(
    new Set(
      buyers.flatMap((b) => (b.leadIds ?? []).filter((id) => Boolean(id) && id !== excludeLeadId)),
    ),
  );

  const queries: Array<Promise<FirebaseFirestore.QuerySnapshot>> = [];
  const seenPhones = new Set<string>();
  const seenEmails = new Set<string>();

  for (const buyer of buyers) {
    const rawMobile = String(buyer.mobile ?? '').trim();
    if (rawMobile) {
      const tail = phoneTail(rawMobile);
      const norm = toNormalizedPhone(rawMobile);
      if (tail.length >= 7 && !seenPhones.has(`t:${tail}`)) {
        seenPhones.add(`t:${tail}`);
        queries.push(leadsCollection.where('phoneTail', '==', tail).limit(5).get());
      }
      if (norm && !seenPhones.has(`n:${norm}`)) {
        seenPhones.add(`n:${norm}`);
        queries.push(leadsCollection.where('normalizedPhone', '==', norm).limit(5).get());
        queries.push(leadsCollection.where('phone', '==', norm).limit(5).get());
      }
    }
    const rawEmail = String(buyer.email ?? '').trim();
    if (rawEmail && rawEmail.includes('@')) {
      const lower = rawEmail.toLowerCase();
      if (!seenEmails.has(lower)) {
        seenEmails.add(lower);
        queries.push(leadsCollection.where('email', '==', lower).limit(5).get());
        if (rawEmail !== lower) {
          queries.push(leadsCollection.where('email', '==', rawEmail).limit(5).get());
        }
      }
    }
  }

  const [directSnaps, ...querySnaps] = await Promise.all([
    directIds.length ? db.getAll(...directIds.map((id) => leadsCollection.doc(id))) : Promise.resolve([]),
    ...queries,
  ]);

  const found = new Map<string, LeadSourceSnapshot>();
  for (const snap of directSnaps) {
    if (snap.exists && snap.id !== excludeLeadId) {
      found.set(snap.id, snap.data() as LeadSourceSnapshot);
    }
  }
  for (const qSnap of querySnaps) {
    for (const docSnap of qSnap.docs) {
      if (docSnap.id !== excludeLeadId && !found.has(docSnap.id)) {
        found.set(docSnap.id, docSnap.data() as LeadSourceSnapshot);
      }
    }
  }
  return Array.from(found.values());
}

function resolveDealSourceFields(
  deal: Deal,
  leadData?: LeadSourceSnapshot | null,
  buyerLeads: LeadSourceSnapshot[] = [],
) {
  const clean = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();
  if (!deal.fuenteUbicacionManual && buyerLeads.length > 0) {
    const bestLead = pickBestDealLeadSource(leadData, buyerLeads);
    if (bestLead && bestLead !== leadData) {
      const entry = resolveLeadEntryFuente(bestLead);
      const current = resolveLeadCurrentFuente(bestLead) || entry;
      const leadSource = clean(bestLead.source) || clean(deal.leadSource);
      return {
        ...(current ? { fuenteUbicacion: current } : {}),
        ...(entry ? { fuenteUbicacionInicial: entry } : {}),
        ...(leadSource ? { leadSource } : {}),
      };
    }
  }
  const entry = clean(deal.fuenteUbicacionInicial) || resolveLeadEntryFuente(leadData) || clean(deal.fuenteUbicacion);
  const current = clean(deal.fuenteUbicacion) || resolveLeadCurrentFuente(leadData) || entry;
  const leadSource = clean(deal.leadSource) || clean(leadData?.source);
  return {
    ...(current ? { fuenteUbicacion: current } : {}),
    ...(entry ? { fuenteUbicacionInicial: entry } : {}),
    ...(leadSource ? { leadSource } : {}),
  };
}

// ─── Negocios del lead ───────────────────────────────────────────────────────

const LeadDealsSchema = z.object({ companyId: z.string().min(1), leadId: z.string().min(1) });
const CreateDealSchema = LeadDealsSchema.extend({
  advisorId:            z.string().min(1).optional(),
  projectId:            z.string().trim().min(1).max(60).optional(),
  copyBuyersFromDealId: z.string().min(1).optional(),
});

export const listLeadDeals = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(LeadDealsSchema, request.data, 'listar negocios');
  assertCompany(ctx, data.companyId);

  const snap = await dealsCol(data.companyId).where('leadId', '==', data.leadId).get();
  const deals = snap.docs
    .map((d) => ({ id: d.id, ...d.data() } as Deal))
    .filter((d) => isAdmin(ctx) || d.advisorId === ctx.uid)
    .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));

  const advisorIds = Array.from(new Set(deals.map((d) => d.advisorId).filter(Boolean)));
  const userRefs = advisorIds.map((id) => db.collection('companies').doc(data.companyId).collection('users').doc(id));
  const [userSnaps, leadSnap] = await Promise.all([
    userRefs.length ? db.getAll(...userRefs) : Promise.resolve([]),
    leadRef(data.companyId, data.leadId).get(),
  ]);
  const advisorNames = new Map(userSnaps.map((s) => [s.id, String(s.get('displayName') || s.get('email') || 'Asesor')]));
  const leadData = leadSnap.exists ? (leadSnap.data() as LeadSourceSnapshot) : null;

  const result = await Promise.all(deals.map(async (deal) => {
    const buyerProfiles = await loadBuyerProfiles(data.companyId, deal);
    const buyerLeads = needsBuyerSourceLookup(deal, leadData)
      ? await findRelatedBuyerLeads(data.companyId, deal.leadId, buyerProfiles)
      : [];
    return {
      ...serializeDeal(deal),
      ...resolveDealSourceFields(deal, leadData, buyerLeads),
      advisorName: advisorNames.get(deal.advisorId) || 'Asesor',
      buyerProfiles,
    };
  }));
  return { deals: result };
});

/** Tablero central: administradores ven toda la empresa; asesores solo sus negocios. */
export const listCompanyDeals = onCall({ region: 'us-central1', timeoutSeconds: 60 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(z.object({ companyId: z.string().min(1) }), request.data, 'listar negocios');
  assertCompany(ctx, data.companyId);

  const snap = await dealsCol(data.companyId).get();
  const deals = snap.docs
    .map((d) => ({ id: d.id, ...d.data() } as Deal))
    .filter((d) => isAdmin(ctx) || d.advisorId === ctx.uid)
    .sort((a, b) => (b.updatedAt?.toMillis?.() ?? 0) - (a.updatedAt?.toMillis?.() ?? 0));

  const advisorIds = Array.from(new Set(deals.map((d) => d.advisorId)));
  const leadIds = Array.from(new Set(deals.map((d) => d.leadId)));
  const userRefs = advisorIds.map((id) => db.collection('companies').doc(data.companyId).collection('users').doc(id));
  const leadRefs = leadIds.map((id) => leadRef(data.companyId, id));
  const [userSnaps, leadSnaps] = await Promise.all([
    userRefs.length ? db.getAll(...userRefs) : Promise.resolve([]),
    leadRefs.length ? db.getAll(...leadRefs) : Promise.resolve([]),
  ]);
  const advisorNames = new Map(userSnaps.map((s) => [s.id, String(s.get('displayName') || s.get('email') || 'Asesor')]));
  const leadNames = new Map(leadSnaps.map((s) => [s.id, String(s.get('name') || s.get('phone') || 'Lead')]));
  const leadDataMap = new Map(leadSnaps.filter((s) => s.exists).map((s) => [s.id, s.data() as LeadSourceSnapshot]));

  // Rellenar fuenteUbicacionInicial / fuenteUbicacion en negocios históricos que aún no la tenían guardada
  const toBackfill: Array<{ id: string; fields: Record<string, string> }> = [];
  const enriched = await Promise.all(deals.map(async (deal) => {
    const buyerProfiles = await loadBuyerProfiles(data.companyId, deal);
    const primaryLead = leadDataMap.get(deal.leadId);
    const buyerLeads = needsBuyerSourceLookup(deal, primaryLead)
      ? await findRelatedBuyerLeads(data.companyId, deal.leadId, buyerProfiles)
      : [];
    const sourceFields = resolveDealSourceFields(deal, primaryLead, buyerLeads);
    if (
      (sourceFields.fuenteUbicacionInicial && sourceFields.fuenteUbicacionInicial !== deal.fuenteUbicacionInicial) ||
      (sourceFields.fuenteUbicacion && sourceFields.fuenteUbicacion !== deal.fuenteUbicacion)
    ) {
      toBackfill.push({ id: deal.id, fields: sourceFields });
    }
    return {
      ...serializeDeal(deal),
      ...sourceFields,
      advisorName: advisorNames.get(deal.advisorId) || 'Asesor',
      leadName: leadNames.get(deal.leadId) || 'Lead',
      buyerProfiles,
    };
  }));

  if (toBackfill.length > 0) {
    const writer = db.bulkWriter();
    for (const item of toBackfill) {
      writer.set(dealsCol(data.companyId).doc(item.id), item.fields, { merge: true });
    }
    void writer.close().catch((err) => logger.warn('[Deals] No se pudo completar backfill de fuente en negocios', { error: String(err) }));
  }

  return { deals: enriched };
});

export const createDeal = onCall({ region: 'us-central1', timeoutSeconds: 60 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(CreateDealSchema, request.data, 'crear el negocio');
  assertCompany(ctx, data.companyId);

  const lead = await leadsRepository.findById(data.companyId, data.leadId);
  if (!lead) throw new HttpsError('not-found', 'Lead no encontrado.');
  if (!isAdmin(ctx) && lead.assignedTo !== ctx.uid) {
    throw new HttpsError('permission-denied', 'Solo puedes crear negocios para tus leads asignados.');
  }

  let advisorId = lead.assignedTo || ctx.uid;
  if (data.advisorId) {
    if (!isAdmin(ctx) && data.advisorId !== ctx.uid) {
      throw new HttpsError('permission-denied', 'Solo administración puede asignar el negocio a otro asesor.');
    }
    const targetSnap = await db.collection('companies').doc(data.companyId).collection('users').doc(data.advisorId).get();
    const target = targetSnap.data();
    if (!targetSnap.exists || !target || target.active === false || target.role === 'viewer') {
      throw new HttpsError('failed-precondition', 'El asesor seleccionado no es válido.');
    }
    advisorId = data.advisorId;
  }

  const now = Timestamp.now();
  const entryFuente = resolveLeadEntryFuente(lead);
  const currentFuente = resolveLeadCurrentFuente(lead) || entryFuente;

  let inheritedBuyers: Deal['buyers'] = [];
  let inheritedBuyerNames: string[] = [];
  let inheritedBuyerAttachments: DealAttachment[] = [];

  if (data.copyBuyersFromDealId !== 'none') {
    const prevSnap = await dealsCol(data.companyId).where('leadId', '==', data.leadId).get();
    const candidates = prevSnap.docs
      .map((d) => ({ ...(d.data() as Deal), id: d.id }))
      .filter((d) => Array.isArray(d.buyers) && d.buyers.length > 0);
    const chosenPrev = data.copyBuyersFromDealId
      ? candidates.find((d) => d.id === data.copyBuyersFromDealId)
      : candidates.sort((a, b) => Number(a.status === 'anulado') - Number(b.status === 'anulado') || (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0))[0];

    inheritedBuyers = chosenPrev?.buyers ?? [];
    inheritedBuyerNames = chosenPrev?.buyerNames ?? [];
    inheritedBuyerAttachments = (chosenPrev?.attachments ?? [])
      .filter((a) => a.category === 'buyer_identification');

    // Si no había compradores en deals previos y no se pidió explícitamente empezar en cero, buscar en clientsCol
    if (!inheritedBuyers.length && !data.copyBuyersFromDealId) {
      try {
        const clientSnap = await clientsCol(data.companyId).where('leadIds', 'array-contains', data.leadId).get();
        if (!clientSnap.empty) {
          const sorted = clientSnap.docs.map((doc) => ({ ...(doc.data() as ClientProfile), id: doc.id }));
          inheritedBuyers = sorted.map((c, i) => ({ clientId: c.id, order: i + 1 }));
          inheritedBuyerNames = sorted.map((c) => `${c.firstNames} ${c.lastNames}`.trim());
        }
      } catch (clientErr) {
        logger.warn('[Deals] Error buscando clientes existentes para lead', { leadId: data.leadId, error: clientErr });
      }
    }
  }

  const deal: Omit<Deal, 'id'> = {
    companyId: data.companyId,
    leadId: data.leadId,
    advisorId,
    ...(data.projectId ? { projectId: data.projectId } : {}),
    ...(currentFuente ? { fuenteUbicacion: currentFuente } : {}),
    ...(entryFuente ? { fuenteUbicacionInicial: entryFuente } : {}),
    ...(lead.source ? { leadSource: lead.source } : {}),
    status: 'borrador',
    buyers: inheritedBuyers,
    ...(inheritedBuyerNames.length ? { buyerNames: inheritedBuyerNames } : {}),
    lot: null,
    plan: null,
    documents: [],
    ...(inheritedBuyerAttachments.length ? { attachments: inheritedBuyerAttachments } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const [actor, assigned] = await Promise.all([
    userDisplayName(data.companyId, ctx.uid),
    advisorId === ctx.uid ? Promise.resolve(null) : userDisplayName(data.companyId, advisorId),
  ]);
  const ref = dealsCol(data.companyId).doc();
  const batch = db.batch();
  batch.set(ref, { ...deal, createdBy: ctx.uid });
  const createTitle = inheritedBuyers.length ? 'Nuevo negocio creado (compradores vinculados)' : 'Negocio creado';
  const projectLabel = data.projectId ? (INVENTORY_PROJECT_NAMES[data.projectId] ?? data.projectId) : '';
  const createLinesList = [
    ...(projectLabel ? [`Proyecto: ${projectLabel}`] : []),
    ...(entryFuente ? [`Fuente de ubicación: ${entryFuente}`] : []),
    ...(assigned ? [`Broker / asesor asignado: ${assigned.name}`] : []),
  ];
  const createLines = createLinesList.length ? createLinesList : undefined;
  batch.set(dealActivityRef(data.companyId, data.leadId), dealActivityDoc({
    companyId: data.companyId,
    leadId: data.leadId,
    dealId: ref.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'created',
    title: createTitle,
    ...(createLines ? { lines: createLines } : {}),
  }));
  await batch.commit();
  await syncDealActivityToLead({
    companyId: data.companyId,
    leadId: data.leadId,
    dealId: ref.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'created',
    title: createTitle,
    ...(createLines ? { lines: createLines } : {}),
  });
  logger.info('[Deals] Negocio creado', { companyId: data.companyId, leadId: data.leadId, dealId: ref.id });
  return { dealId: ref.id };
});

const GetDealSchema = z.object({ companyId: z.string().min(1), dealId: z.string().min(1) });

export const getDeal = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(GetDealSchema, request.data, 'consultar el negocio');
  assertCompany(ctx, data.companyId);

  const { ref, deal: rawDeal } = await loadDeal(ctx, data.companyId, data.dealId);
  const deal = await backfillDealLots(data.companyId, ref, rawDeal);
  const [advisor, leadSnap, buyerProfiles] = await Promise.all([
    deal.advisorId ? userDisplayName(data.companyId, deal.advisorId) : Promise.resolve({ name: 'Sin asesor', email: '' }),
    leadRef(data.companyId, deal.leadId).get(),
    loadBuyerProfiles(data.companyId, deal),
  ]);
  const leadName = leadSnap.exists
    ? String(leadSnap.get('name') || leadSnap.get('phone') || 'Lead')
    : 'Lead';
  const leadData = leadSnap.exists ? (leadSnap.data() as LeadSourceSnapshot) : null;
  const buyerLeads = needsBuyerSourceLookup(deal, leadData)
    ? await findRelatedBuyerLeads(data.companyId, deal.leadId, buyerProfiles)
    : [];
  const sourceFields = resolveDealSourceFields(deal, leadData, buyerLeads);

  if (
    (sourceFields.fuenteUbicacionInicial && sourceFields.fuenteUbicacionInicial !== deal.fuenteUbicacionInicial) ||
    (sourceFields.fuenteUbicacion && sourceFields.fuenteUbicacion !== deal.fuenteUbicacion)
  ) {
    void ref.set(sourceFields, { merge: true }).catch((err) =>
      logger.warn('[Deals] No se pudo persistir fuente de ubicación en getDeal', { dealId: deal.id, error: String(err) })
    );
  }

  return {
    deal: {
      ...serializeDeal(deal),
      ...sourceFields,
      advisorName: advisor.name,
      leadName,
      buyerProfiles,
    },
  };
});

// ─── Fichas de compradores ───────────────────────────────────────────────────

const FindClientSchema = z.object({
  companyId:            z.string().min(1),
  identificationKind:   z.enum(['CC', 'CE', 'NIT', 'PAS', 'PPT', 'TI']),
  identificationNumber: z.string().trim().min(3).max(30),
});

/** Busca una ficha existente por documento para no volver a digitarla (otro negocio del mismo cliente). */
export const findClientByIdentification = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(FindClientSchema, request.data, 'buscar el cliente');
  assertCompany(ctx, data.companyId);

  const snap = await clientsCol(data.companyId).doc(clientDocId(data.identificationKind, data.identificationNumber)).get();
  if (!snap.exists) return { client: null };
  return { client: serializeClient({ id: snap.id, ...snap.data() } as ClientProfile) };
});

const SaveBuyersSchema = z.object({
  companyId: z.string().min(1),
  dealId:    z.string().min(1),
  buyers:    z.array(ClientInputSchema).min(1).max(MAX_BUYERS),
});

/**
 * Guarda los compradores del negocio en orden (1 = titular). Crea o actualiza cada
 * ficha por su documento y la vincula al lead del negocio.
 */
export const saveDealBuyers = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(SaveBuyersSchema, request.data, 'guardar los compradores');
  assertCompany(ctx, data.companyId);

  const ids = data.buyers.map((b) => clientDocId(b.identificationKind, b.identificationNumber));
  if (new Set(ids).size !== ids.length) {
    throw new HttpsError('invalid-argument', 'Hay compradores repetidos (mismo documento).');
  }

  const { ref: dealRef, deal } = await loadDeal(ctx, data.companyId, data.dealId);
  if (deal.status === 'anulado') {
    throw new HttpsError('failed-precondition', 'No se pueden modificar los compradores de un negocio anulado.');
  }
  const editingAfterDraft = !EDITABLE_STATUSES.includes(deal.status);
  if (!canEditDealBuyers(deal.status, isAdmin(ctx))) {
    throw new HttpsError('failed-precondition', 'Este negocio ya entró a firma; solo administración puede corregir o agregar compradores.');
  }

  const now = Timestamp.now();
  const actor = await userDisplayName(data.companyId, ctx.uid);
  const primaryCandidate = data.buyers[0];
  let canPromotePrimaryPhone = false;
  if (/^\+\d{7,15}$/.test(primaryCandidate.mobile)) {
    const dup = await leadsRepository.findByPhoneTail(data.companyId, phoneTail(primaryCandidate.mobile), deal.leadId);
    canPromotePrimaryPhone = !dup;
  }

  let savedActivityTitle = editingAfterDraft ? 'Compradores actualizados por administración (en firma)' : 'Compradores guardados y ficha actualizada';
  let savedActivityLines: string[] = [];

  await db.runTransaction(async (tx) => {
    const clientRefs = ids.map((id) => clientsCol(data.companyId).doc(id));
    const lRef = leadRef(data.companyId, deal.leadId);
    const [leadSnap, ...existing] = await tx.getAll(lRef, ...clientRefs);

    const auditLines: string[] = [];
    const labels: Array<[keyof (typeof data.buyers)[number], string]> = [
      ['firstNames', 'nombres'], ['lastNames', 'apellidos'], ['identificationKind', 'tipo de documento'],
      ['identificationNumber', 'documento'], ['email', 'correo'], ['mobile', 'móvil'],
      ['residenceCountry', 'país de residencia'], ['residenceCity', 'ciudad'], ['address', 'dirección'],
      ['expeditionCountry', 'país de expedición'], ['expeditionCity', 'lugar de expedición'],
      ['expeditionDate', 'fecha de expedición'], ['birthDate', 'fecha de nacimiento'],
      ['maritalStatus', 'estado civil'], ['gender', 'género'],
    ];

    data.buyers.forEach((buyer, index) => {
      const prev = existing[index];
      const prevLeadIds = prev.exists ? ((prev.get('leadIds') as string[] | undefined) ?? []) : [];
      const previous = prev.exists ? prev.data() : undefined;
      const fullName = `${buyer.firstNames} ${buyer.lastNames}`.trim();
      if (!previous) {
        auditLines.push(`Comprador ${index + 1} agregado: ${fullName} · ${buyer.identificationKind} ${normalizeIdentification(buyer.identificationNumber)} · ${buyer.email} · ${buyer.mobile}`);
      } else {
        const changes = labels.flatMap(([field, label]) => {
          const before = String(previous[field as string] ?? '').trim();
          const after = String(buyer[field] ?? '').trim();
          return before !== after ? [`${label}: “${before || 'vacío'}” → “${after || 'vacío'}”`] : [];
        });
        auditLines.push(changes.length
          ? `Comprador ${index + 1} (${fullName}): ${changes.join('; ')}`
          : `Comprador ${index + 1} confirmado sin cambios: ${fullName}`);
      }
      const profile: Omit<ClientProfile, 'id'> = {
        companyId: data.companyId,
        personKind: buyer.personKind,
        firstNames: buyer.firstNames,
        lastNames: buyer.lastNames,
        ...(buyer.birthDate ? { birthDate: buyer.birthDate } : {}),
        ...(buyer.maritalStatus ? { maritalStatus: buyer.maritalStatus } : {}),
        ...(buyer.gender ? { gender: buyer.gender } : {}),
        residenceCity: buyer.residenceCity,
        residenceCountry: buyer.residenceCountry || 'Colombia',
        address: buyer.address,
        identificationKind: buyer.identificationKind,
        identificationNumber: normalizeIdentification(buyer.identificationNumber),
        expeditionCity: buyer.expeditionCity,
        expeditionCountry: buyer.expeditionCountry || 'Colombia',
        expeditionDate: buyer.expeditionDate,
        mobile: buyer.mobile,
        email: buyer.email,
        leadIds: Array.from(new Set([...prevLeadIds, deal.leadId])),
        createdAt: prev.exists ? (prev.get('createdAt') as Timestamp) : now,
        updatedAt: now,
      };
      tx.set(clientRefs[index], profile);
    });

    const buyers = ids.map((clientId, i) => ({ clientId, order: i + 1 }));
    const { documents: nextDocuments, superseded: supersededDocs } = supersedeUnsignedDrafts(
      deal.documents ?? [],
      'Actualización de compradores',
      now,
    );
    tx.update(dealRef, {
      buyers,
      ...(supersededDocs.length ? { documents: nextDocuments } : {}),
      status: draftStatusFor({ ...deal, buyers }),
      buyerNames: data.buyers.map((b) => `${b.firstNames} ${b.lastNames}`.trim()),
      updatedAt: now,
    });
    if (supersededDocs.length) {
      auditLines.push(`Borradores sin firmar marcados como vencidos (${supersededDocs.length}): vuelve a generar el contrato antes de firmar.`);
    }

    const primary = data.buyers[0];
    const primaryFullName = `${primary.firstNames} ${primary.lastNames}`.trim();
    const prevLeadData = leadSnap.exists ? (leadSnap.data() as Record<string, any>) : {};
    const prevLeadPhone = String(prevLeadData.phone ?? '').trim();
    const prevLeadContactPhone = String(prevLeadData.contactPhone ?? prevLeadData.dealPrimaryBuyer?.mobile ?? '').trim();
    const prevLeadDoc = String(prevLeadData.documentNumber ?? '').trim();
    const prevLeadName = String(prevLeadData.name ?? '').trim();
    const nextPrimaryDoc = normalizeIdentification(primary.identificationNumber);

    const leadChanges: string[] = [];
    if (prevLeadName && prevLeadName !== primaryFullName) leadChanges.push(`Nombre en ficha: “${prevLeadName}” → “${primaryFullName}”`);
    if (prevLeadDoc && prevLeadDoc !== nextPrimaryDoc) leadChanges.push(`Cédula/Doc ficha: “${prevLeadDoc}” → “${nextPrimaryDoc}”`);
    if (prevLeadPhone && prevLeadPhone !== primary.mobile && prevLeadContactPhone !== primary.mobile) {
      leadChanges.push(`Celular comprador: “${prevLeadContactPhone || prevLeadPhone}” → “${primary.mobile}”`);
    }

    const isPlaceholderPhone = !prevLeadPhone || prevLeadPhone.startsWith('user_') || prevLeadPhone.includes('CO.');
    const shouldPromotePhone = isPlaceholderPhone && canPromotePrimaryPhone;

    tx.update(lRef, {
      name: primaryFullName,
      email: primary.email,
      city: primary.residenceCity,
      documentNumber: nextPrimaryDoc,
      documentType: primary.identificationKind,
      contactPhone: primary.mobile,
      'metadata.documentType': primary.identificationKind,
      'metadata.address': primary.address,
      'metadata.residenceCountry': primary.residenceCountry || 'Colombia',
      'metadata.expeditionCity': primary.expeditionCity,
      'metadata.expeditionCountry': primary.expeditionCountry || 'Colombia',
      'metadata.expeditionDate': primary.expeditionDate,
      ...(primary.birthDate ? { 'metadata.birthDate': primary.birthDate } : {}),
      'metadata.contactPhone': primary.mobile,
      ...(shouldPromotePhone ? {
        phone: primary.mobile,
        normalizedPhone: toNormalizedPhone(primary.mobile),
        phoneTail: phoneTail(primary.mobile),
      } : {}),
      dealPrimaryBuyer: {
        dealId: deal.id,
        personKind: primary.personKind,
        firstNames: primary.firstNames,
        lastNames: primary.lastNames,
        identificationKind: primary.identificationKind,
        identificationNumber: nextPrimaryDoc,
        email: primary.email,
        mobile: primary.mobile,
        residenceCity: primary.residenceCity,
        residenceCountry: primary.residenceCountry || 'Colombia',
        address: primary.address,
        expeditionCity: primary.expeditionCity,
        expeditionCountry: primary.expeditionCountry || 'Colombia',
        expeditionDate: primary.expeditionDate,
        ...(primary.birthDate ? { birthDate: primary.birthDate } : {}),
        updatedAt: now,
      },
      updatedAt: now,
    });

    savedActivityLines = editingAfterDraft
      ? [`Negocio en estado "${deal.status}": regenerar contratos si aplica.`, ...leadChanges, ...auditLines]
      : [...leadChanges, ...auditLines];

    tx.set(dealActivityRef(data.companyId, deal.leadId), dealActivityDoc({
      companyId: data.companyId,
      leadId: deal.leadId,
      dealId: deal.id,
      actorId: ctx.uid,
      actorName: actor.name,
      event: 'buyers_saved',
      title: savedActivityTitle,
      lines: savedActivityLines,
      createdAt: now,
    }));
  });

  await syncDealActivityToLead({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'buyers_saved',
    title: savedActivityTitle,
    lines: savedActivityLines,
    createdAt: now,
  });

  try {
    const leadSnapAfter = await leadRef(data.companyId, deal.leadId).get();
    const primaryLeadAfter = leadSnapAfter.exists ? (leadSnapAfter.data() as LeadSourceSnapshot) : null;
    if (needsBuyerSourceLookup(deal, primaryLeadAfter)) {
      const buyerLeads = await findRelatedBuyerLeads(data.companyId, deal.leadId, data.buyers);
      const sourceFields = resolveDealSourceFields(deal, primaryLeadAfter, buyerLeads);
      if (
        (sourceFields.fuenteUbicacionInicial && sourceFields.fuenteUbicacionInicial !== deal.fuenteUbicacionInicial) ||
        (sourceFields.fuenteUbicacion && sourceFields.fuenteUbicacion !== deal.fuenteUbicacion)
      ) {
        await dealRef.set(sourceFields, { merge: true });
      }
    }
  } catch (srcErr) {
    logger.warn('[Deals] No se pudo cruzar fuente de ubicación con compradores', { dealId: data.dealId, error: String(srcErr) });
  }

  logger.info('[Deals] Compradores guardados', { companyId: data.companyId, dealId: data.dealId, buyers: ids.length });
  return { ok: true as const };
});

// ─── Carpeta documental del negocio ─────────────────────────────────────────

const AttachmentCategorySchema = z.enum([
  'buyer_identification',
  'benefit_authorization',
  'referral_evidence',
  'separation_payment',
]);

const UploadAttachmentSchema = z.object({
  companyId:      z.string().min(1),
  dealId:         z.string().min(1),
  category:       AttachmentCategorySchema,
  fileName:       z.string().trim().min(1).max(180),
  contentType:    z.enum(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
  base64:         z.string().min(1).max(15_000_000),
  buyerClientId:  z.string().max(120).optional(),
  paymentAmount:  z.number().int().min(0).max(100_000_000_000).optional(),
  paymentDate:    z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  note:           z.string().trim().max(500).optional(),
});

const ATTACHMENT_LABELS: Record<DealAttachmentCategory, string> = {
  buyer_identification: 'Documento de identidad del comprador',
  benefit_authorization: 'Autorización de bono o descuento',
  referral_evidence: 'Evidencia del referido',
  separation_payment: 'Soporte de pago de separación',
};

function safeAttachmentName(name: string): string {
  return name.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 120) || 'soporte';
}

export const uploadDealAttachment = onCall(
  { region: 'us-central1', timeoutSeconds: 120, memory: '512MiB' },
  async (request) => {
    const ctx = requireAuth(request);
    requireRole(ctx, WRITE_ROLES);
    const data = parseInput(UploadAttachmentSchema, request.data, 'subir el soporte');
    assertCompany(ctx, data.companyId);
    const { ref, deal } = await loadDeal(ctx, data.companyId, data.dealId);

    const buyer = data.buyerClientId
      ? deal.buyers.find((item) => item.clientId === data.buyerClientId)
      : undefined;
    if (data.category === 'buyer_identification' && !buyer) {
      throw new HttpsError('invalid-argument', 'Selecciona el comprador al que pertenece el documento.');
    }
    if (data.category === 'separation_payment' && (!data.paymentAmount || !data.paymentDate)) {
      throw new HttpsError('invalid-argument', 'El soporte de separación necesita valor y fecha del pago.');
    }

    const buffer = Buffer.from(data.base64, 'base64');
    if (!buffer.length || buffer.length > 10 * 1024 * 1024) {
      throw new HttpsError('invalid-argument', 'El archivo debe pesar máximo 10 MB.');
    }

    const id = ref.collection('_attachment_ids').doc().id;
    const storagePath = `companies/${data.companyId}/deals/${deal.id}/attachments/${id}-${safeAttachmentName(data.fileName)}`;
    await storage.bucket().file(storagePath).save(buffer, {
      contentType: data.contentType,
      resumable: false,
      metadata: { cacheControl: 'private, max-age=0, no-store' },
    });

    const actor = await userDisplayName(data.companyId, ctx.uid);
    const buyerName = buyer
      ? (deal.buyerNames?.[Math.max(0, buyer.order - 1)] || `Comprador ${buyer.order}`)
      : undefined;
    const now = Timestamp.now();
    const attachment: DealAttachment = {
      id,
      category: data.category,
      fileName: data.fileName,
      contentType: data.contentType,
      size: buffer.length,
      storagePath,
      ...(buyer ? { buyerClientId: buyer.clientId, buyerName } : {}),
      ...(data.paymentAmount ? { paymentAmount: data.paymentAmount } : {}),
      ...(data.paymentDate ? { paymentDate: data.paymentDate } : {}),
      ...(data.note ? { note: data.note } : {}),
      ...(deal.lot ? { lot: lotSnapshot(deal.lot) } : {}),
      uploadedAt: now,
      uploadedBy: ctx.uid,
      uploadedByName: actor.name,
    };

    const attLines = [
      ATTACHMENT_LABELS[data.category],
      ...(buyerName ? [`Comprador: ${buyerName}`] : []),
      ...(data.paymentAmount ? [`Pago: $ ${data.paymentAmount.toLocaleString('es-CO')} · ${data.paymentDate}`] : []),
      `Archivo: ${data.fileName}`,
      ...(data.note ? [`Nota: ${data.note}`] : []),
    ];
    try {
      await db.runTransaction(async (tx) => {
        const currentSnap = await tx.get(ref);
        const current = currentSnap.data() as Deal;
        tx.update(ref, { attachments: [...(current.attachments ?? []), attachment], updatedAt: now });
        tx.set(dealActivityRef(data.companyId, deal.leadId), dealActivityDoc({
          companyId: data.companyId,
          leadId: deal.leadId,
          dealId: deal.id,
          actorId: ctx.uid,
          actorName: actor.name,
          event: 'attachment_uploaded',
          title: 'Soporte agregado al negocio',
          lines: attLines,
          createdAt: now,
        }));
      });
    } catch (err) {
      await storage.bucket().file(storagePath).delete({ ignoreNotFound: true }).catch(() => {});
      throw err;
    }

    await syncDealActivityToLead({
      companyId: data.companyId,
      leadId: deal.leadId,
      dealId: deal.id,
      actorId: ctx.uid,
      actorName: actor.name,
      event: 'attachment_uploaded',
      title: 'Soporte agregado al negocio',
      lines: attLines,
      createdAt: now,
    });

    return { attachment: { ...attachment, uploadedAt: now.toMillis() } };
  },
);

const AttachmentSchema = z.object({
  companyId:    z.string().min(1),
  dealId:       z.string().min(1),
  attachmentId: z.string().min(1),
});

export const downloadDealAttachment = onCall(
  { region: 'us-central1', timeoutSeconds: 60, memory: '512MiB' },
  async (request) => {
    const ctx = requireAuth(request);
    requireRole(ctx, WRITE_ROLES);
    const data = parseInput(AttachmentSchema, request.data, 'descargar el soporte');
    assertCompany(ctx, data.companyId);
    const { deal } = await loadDeal(ctx, data.companyId, data.dealId);
    const attachment = (deal.attachments ?? []).find((item) => item.id === data.attachmentId);
    if (!attachment) throw new HttpsError('not-found', 'Soporte no encontrado.');
    const [buffer] = await storage.bucket().file(attachment.storagePath).download();
    return { fileName: attachment.fileName, contentType: attachment.contentType, base64: buffer.toString('base64') };
  },
);

export const deleteDealAttachment = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(AttachmentSchema, request.data, 'eliminar el soporte');
  assertCompany(ctx, data.companyId);
  const { ref, deal } = await loadDeal(ctx, data.companyId, data.dealId);
  const attachment = (deal.attachments ?? []).find((item) => item.id === data.attachmentId);
  if (!attachment) return { ok: true as const };
  if (!isAdmin(ctx) && attachment.uploadedBy !== ctx.uid) {
    throw new HttpsError('permission-denied', 'Solo quien subió el soporte o un administrador puede eliminarlo.');
  }

  const actor = await userDisplayName(data.companyId, ctx.uid);
  const now = Timestamp.now();
  const delLines = [ATTACHMENT_LABELS[attachment.category], `Archivo: ${attachment.fileName}`];
  await db.runTransaction(async (tx) => {
    const currentSnap = await tx.get(ref);
    const current = currentSnap.data() as Deal;
    tx.update(ref, {
      attachments: (current.attachments ?? []).filter((item) => item.id !== attachment.id),
      updatedAt: now,
    });
    tx.set(dealActivityRef(data.companyId, deal.leadId), dealActivityDoc({
      companyId: data.companyId,
      leadId: deal.leadId,
      dealId: deal.id,
      actorId: ctx.uid,
      actorName: actor.name,
      event: 'attachment_deleted',
      title: 'Soporte eliminado del negocio',
      lines: delLines,
      createdAt: now,
    }));
  });
  await storage.bucket().file(attachment.storagePath).delete({ ignoreNotFound: true });
  await syncDealActivityToLead({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'attachment_deleted',
    title: 'Soporte eliminado del negocio',
    lines: delLines,
    createdAt: now,
  });
  return { ok: true as const };
});

// ─── Anular ──────────────────────────────────────────────────────────────────

const CancelDealSchema = z.object({
  companyId: z.string().min(1),
  dealId:    z.string().min(1),
  reason:    z.string().trim().min(3).max(500),
});

export const cancelDeal = onCall({ region: 'us-central1', timeoutSeconds: 60 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(CancelDealSchema, request.data, 'anular el negocio');
  assertCompany(ctx, data.companyId);

  const { ref, deal } = await loadDeal(ctx, data.companyId, data.dealId);
  if (deal.status === 'anulado') return { ok: true as const };
  // Con documentos en firma o firmados, anular es decisión administrativa (y se anula también en DocuBlock).
  if (!EDITABLE_STATUSES.includes(deal.status) && !isAdmin(ctx)) {
    throw new HttpsError('permission-denied', 'Este negocio ya tiene documentos; solo un administrador puede anularlo.');
  }

  const now = Timestamp.now();
  const actor = await userDisplayName(data.companyId, ctx.uid);
  const docs = deal.documents ?? [];
  const extras = deal.extraSignatures ?? [];
  const hadPendingSignatures = docs.some((d) => d.docublockDocumentId && isPendingSignature(d.signatureStatus));
  const hadPendingExtras = extras.some((e) => e.docublockDocumentId && isPendingSignature(e.signatureStatus));
  const cancelledDocs = docs.map((d) =>
    d.docublockDocumentId && isPendingSignature(d.signatureStatus)
      ? { ...d, signatureStatus: 'anulado' as const }
      : d,
  );
  const cancelledExtras = extras.map((e) =>
    e.docublockDocumentId && isPendingSignature(e.signatureStatus)
      ? { ...e, signatureStatus: 'anulado' as const }
      : e,
  );

  const updateDeal: Record<string, unknown> = {
    status: 'anulado',
    cancelReason: data.reason,
    cancelledBy: ctx.uid,
    cancelledAt: now,
    signaturePending: false,
    updatedAt: now,
    ...(hadPendingSignatures ? { documents: cancelledDocs } : {}),
    ...(hadPendingExtras ? { extraSignatures: cancelledExtras } : {}),
    ...(deal.planApproval?.status === 'pending'
      ? {
          'planApproval.status': 'cancelled',
          'planApproval.resolvedAt': now,
          'planApproval.resolvedBy': actor.name,
          'planApproval.responseNotes': `Negocio anulado: ${data.reason}`,
        }
      : {}),
  };

  const batch = db.batch();
  batch.update(ref, updateDeal);
  if (deal.planApproval?.status === 'pending' && deal.planApproval.id) {
    const apprRef = db.collection('companies').doc(data.companyId).collection('dealApprovals').doc(deal.planApproval.id);
    batch.set(apprRef, {
      status: 'cancelled',
      resolvedAt: now,
      resolvedBy: actor.name,
      responseNotes: `Negocio anulado: ${data.reason}`,
    }, { merge: true });
  }
  const cancelLines = [
    `Motivo: ${data.reason}`,
    ...(hadPendingSignatures ? ['Se detuvo el seguimiento de firma en el CRM (anula también en el panel de DocuBlock si siguen vigentes)'] : []),
  ];
  batch.set(dealActivityRef(data.companyId, deal.leadId), dealActivityDoc({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'cancelled',
    title: 'Negocio anulado',
    lines: cancelLines,
    createdAt: now,
  }));
  await batch.commit();
  await syncDealActivityToLead({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'cancelled',
    title: 'Negocio anulado',
    lines: cancelLines,
    createdAt: now,
  });

  // Devolver el lote al inventario (solo si sigue apartado por este negocio; nunca un VENDIDO).
  if (deal.lot) {
    await releaseLot(deal.lot.inventoryLotId, deal.id, actor)
      .catch((err) => logger.warn('[Deals] No se pudo liberar el lote al anular', { dealId: deal.id, error: String(err) }));
  }

  // Si este negocio marcó el lead como Vendido (closed) y no hay otro negocio cerrado, revertir a qualified.
  try {
    const lRef = leadRef(data.companyId, deal.leadId);
    const lSnap = await lRef.get();
    if (lSnap.exists && lSnap.get('status') === 'closed' && lSnap.get('closedByDealId') === deal.id) {
      const otherDealsSnap = await dealsCol(data.companyId).where('leadId', '==', deal.leadId).get();
      const hasOtherSigned = otherDealsSnap.docs.some((d) => d.id !== deal.id && d.get('status') === 'promesa_firmada');
      if (!hasOtherSigned) {
        await lRef.update({ status: 'qualified', closedByDealId: null, updatedAt: now });
      }
    }
  } catch (leadErr) {
    logger.warn('[Deals] No se pudo revisar el estado del lead al anular', { dealId: deal.id, error: String(leadErr) });
  }

  logger.info('[Deals] Negocio anulado', { companyId: data.companyId, dealId: data.dealId });
  return { ok: true as const };
});

// ─── Borrar borrador ─────────────────────────────────────────────────────────

const DeleteDraftDealSchema = z.object({
  companyId: z.string().min(1),
  dealId:    z.string().min(1),
});

function collectDealStoragePaths(deal: Partial<Deal>): string[] {
  const paths: Array<string | undefined | null> = [];
  for (const doc of deal.documents ?? []) {
    paths.push(
      doc.docxStoragePath,
      doc.dataStoragePath,
      doc.pdfStoragePath,
      doc.signedPdfStoragePath,
      doc.docxStoragePath ? doc.docxStoragePath.replace(/\.docx$/, '.pdf') : null,
    );
  }
  for (const extra of deal.extraSignatures ?? []) {
    paths.push(extra.pdfStoragePath, extra.signedPdfStoragePath);
  }
  for (const att of deal.attachments ?? []) {
    paths.push(att.storagePath);
  }
  return Array.from(new Set(paths.filter((p): p is string => Boolean(p))));
}

/**
 * Elimina definitivamente un negocio previo a firma (`borrador` o `plan_listo`).
 * Libera el lote si estaba apartado por este negocio, cancela aprobaciones
 * pendientes y limpia archivos de Storage que no estén referenciados por otros negocios.
 */
export const deleteDraftDeal = onCall({ region: 'us-central1', timeoutSeconds: 60 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(DeleteDraftDealSchema, request.data, 'borrar el negocio');
  assertCompany(ctx, data.companyId);

  const { ref, deal } = await loadDeal(ctx, data.companyId, data.dealId);
  if (!EDITABLE_STATUSES.includes(deal.status)) {
    throw new HttpsError('failed-precondition', 'Solo se pueden borrar negocios en borrador o plan listo.');
  }

  const hasSignedOrPending = [
    ...(deal.documents ?? []).map((d) => d.signatureStatus),
    ...(deal.extraSignatures ?? []).map((e) => e.signatureStatus),
  ].some((status) => status === 'firmado' || isPendingSignature(status));
  if (hasSignedOrPending) {
    throw new HttpsError(
      'failed-precondition',
      'Este negocio tiene documentos firmados o en firma; anúlalo en lugar de borrarlo.',
    );
  }

  const now = Timestamp.now();
  const actor = await userDisplayName(data.companyId, ctx.uid);

  if (deal.lot) {
    await releaseLot(deal.lot.inventoryLotId, deal.id, actor)
      .catch((err) => logger.warn('[Deals] No se pudo liberar el lote al borrar borrador', { dealId: deal.id, error: String(err) }));
  }

  // Solo borramos archivos en Storage si ningún otro negocio del mismo lead los reutiliza.
  const ownPaths = collectDealStoragePaths(deal);
  if (ownPaths.length > 0) {
    const otherDealsSnap = await dealsCol(data.companyId).where('leadId', '==', deal.leadId).get();
    const sharedPaths = new Set<string>();
    for (const otherDoc of otherDealsSnap.docs) {
      if (otherDoc.id === deal.id) continue;
      for (const p of collectDealStoragePaths(otherDoc.data() as Partial<Deal>)) {
        sharedPaths.add(p);
      }
    }
    const dealPrefix = `companies/${data.companyId}/deals/${deal.id}/`;
    const bucket = storage.bucket();
    await Promise.all(
      ownPaths
        .filter((p) => p.startsWith(dealPrefix) && !sharedPaths.has(p))
        .map((filePath) =>
          bucket.file(filePath).delete({ ignoreNotFound: true }).catch((err) =>
            logger.warn('[Deals] No se pudo eliminar archivo de Storage al borrar borrador', { dealId: deal.id, filePath, error: String(err) }),
          ),
        ),
    );
  }

  const deleteLines = [
    ...(deal.buyerNames?.length ? [`Compradores: ${deal.buyerNames.join(', ')}`] : []),
    ...(deal.lot
      ? [`Lote liberado: ${deal.lot.sector} · Lote ${deal.lot.lotNumber}${deal.lot.lotCode ? ` (${deal.lot.lotCode})` : ''}`]
      : ['Sin lote asignado']),
  ];

  const batch = db.batch();
  batch.delete(ref);
  if (deal.planApproval?.status === 'pending' && deal.planApproval.id) {
    const apprRef = db.collection('companies').doc(data.companyId).collection('dealApprovals').doc(deal.planApproval.id);
    batch.set(apprRef, {
      status: 'cancelled',
      resolvedAt: now,
      resolvedBy: actor.name,
      responseNotes: 'Borrador de negocio eliminado',
    }, { merge: true });
  }
  batch.set(dealActivityRef(data.companyId, deal.leadId), dealActivityDoc({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'deleted',
    title: 'Borrador de negocio eliminado',
    lines: deleteLines,
    createdAt: now,
  }));
  await batch.commit();

  await syncDealActivityToLead({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'deleted',
    title: 'Borrador de negocio eliminado',
    lines: deleteLines,
    createdAt: now,
  });

  logger.info('[Deals] Borrador de negocio eliminado', { companyId: data.companyId, dealId: data.dealId });
  return { ok: true as const };
});

const ListActivitySchema = z.object({
  companyId: z.string().min(1),
  dealId:    z.string().min(1),
});

/** Lista el historial de auditoría (`deal_activity`) registrado para este negocio. */
export const listDealActivity = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(ListActivitySchema, request.data, 'consultar la bitácora del negocio');
  assertCompany(ctx, data.companyId);

  const { deal } = await loadDeal(ctx, data.companyId, data.dealId);
  const snap = await leadRef(data.companyId, deal.leadId)
    .collection('notes')
    .where('dealId', '==', deal.id)
    .get();

  const activities = snap.docs
    .map((doc) => {
      const raw = doc.data();
      const createdAt = (raw.createdAt as Timestamp | undefined)?.toMillis?.() ?? 0;
      return {
        id: doc.id,
        dealEvent: String(raw.dealEvent ?? ''),
        text: String(raw.text ?? ''),
        authorName: String(raw.authorName ?? 'Sistema'),
        createdAt,
      };
    })
    .filter((entry) => entry.text.length > 0)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 100);

  return { activities };
});

const ReassignDealAdvisorSchema = z.object({
  companyId: z.string().min(1),
  dealId:    z.string().min(1),
  advisorId: z.string().min(1),
});

/** Reasigna el asesor responsable de un negocio (solo administración). */
export const reassignDealAdvisor = onCall({ region: 'us-central1', timeoutSeconds: 60 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, ADMIN_ROLES);
  const data = parseInput(ReassignDealAdvisorSchema, request.data, 'reasignar el asesor del negocio');
  assertCompany(ctx, data.companyId);

  const { ref, deal } = await loadDeal(ctx, data.companyId, data.dealId);
  if (deal.status === 'anulado') {
    throw new HttpsError('failed-precondition', 'No se puede reasignar un negocio anulado.');
  }

  const targetUserSnap = await db.collection('companies').doc(data.companyId).collection('users').doc(data.advisorId).get();
  const targetUser = targetUserSnap.data();
  if (!targetUserSnap.exists || !targetUser || targetUser.active === false || targetUser.role === 'viewer') {
    throw new HttpsError('failed-precondition', 'El usuario seleccionado no puede gestionar negocios.');
  }

  if (deal.advisorId === data.advisorId) {
    return { ok: true as const, advisorName: String(targetUser.displayName || targetUser.email || 'Asesor') };
  }

  const [prevAdvisor, actor] = await Promise.all([
    userDisplayName(data.companyId, deal.advisorId),
    userDisplayName(data.companyId, ctx.uid),
  ]);
  const nextAdvisorName = String(targetUser.displayName || targetUser.email || 'Asesor');
  const now = Timestamp.now();

  const batch = db.batch();
  batch.update(ref, { advisorId: data.advisorId, updatedAt: now });
  batch.set(dealActivityRef(data.companyId, deal.leadId), dealActivityDoc({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'advisor_reassigned',
    title: 'Asesor del negocio reasignado',
    lines: [`${prevAdvisor.name} → ${nextAdvisorName}`],
    createdAt: now,
  }));
  await batch.commit();
  await syncDealActivityToLead({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'advisor_reassigned',
    title: 'Asesor del negocio reasignado',
    lines: [`${prevAdvisor.name} → ${nextAdvisorName}`],
    createdAt: now,
  });

  if (data.advisorId !== ctx.uid) {
    const lotDesc = deal.lot ? `${deal.lot.sector} · Lote ${deal.lot.lotNumber}` : 'Negocio sin lote';
    await sendAdvisorPush(data.companyId, data.advisorId, {
      title: 'Negocio asignado',
      body: `${lotDesc} ahora está a tu cargo.`,
      url: `/dashboard/deals/${deal.id}`,
      type: 'deal_reassigned',
      leadId: deal.leadId,
    }).catch((err) => logger.warn('[Deals] Error enviando push de reasignación', { err }));
  }

  logger.info('[Deals] Asesor reasignado', { companyId: data.companyId, dealId: deal.id, from: deal.advisorId, to: data.advisorId });
  return { ok: true as const, advisorName: nextAdvisorName };
});

const BenefitExemptionSchema = z.object({
  companyId: z.string().min(1),
  dealId:    z.string().min(1),
  waived:    z.boolean(),
  reason:    z.string().trim().max(160).optional(),
});

/**
 * Permite a administración definir si el bono/descuento del negocio requiere o no
 * archivo de autorización (p. ej. bonos de evento o campaña como Black Friday).
 */
export const setDealBenefitExemption = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, ADMIN_ROLES);
  const data = parseInput(BenefitExemptionSchema, request.data, 'actualizar requisito de soporte del bono');
  assertCompany(ctx, data.companyId);

  const { ref, deal } = await loadDeal(ctx, data.companyId, data.dealId);
  if (deal.status === 'anulado') {
    throw new HttpsError('failed-precondition', 'No se puede actualizar un negocio anulado.');
  }

  const actor = await userDisplayName(data.companyId, ctx.uid);
  const now = Timestamp.now();
  const reason = data.reason?.trim() || 'Bono por evento / campaña';
  const exemption: DealBenefitExemption | null = data.waived
    ? {
        waived: true,
        reason,
        updatedAt: now,
        updatedBy: ctx.uid,
        updatedByName: actor.name,
      }
    : null;

  const title = data.waived
    ? 'Bono exonerado de soporte (por evento)'
    : 'Soporte de bono marcado como requerido';
  const lines = data.waived ? [`Motivo: ${reason}`] : ['Se vuelve a solicitar archivo de autorización de bono.'];

  const batch = db.batch();
  batch.update(ref, { benefitExemption: exemption, updatedAt: now });
  batch.set(dealActivityRef(data.companyId, deal.leadId), dealActivityDoc({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'benefit_exemption',
    title,
    lines,
    createdAt: now,
  }));
  await batch.commit();
  await syncDealActivityToLead({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'benefit_exemption',
    title,
    lines,
    createdAt: now,
  });

  return {
    benefitExemption: exemption ? { ...exemption, updatedAt: now.toMillis() } : null,
  };
});

const UpdateDealFuenteSchema = z.object({
  companyId:       z.string().min(1),
  dealId:          z.string().min(1),
  fuenteUbicacion: z.string().trim().min(2).max(120),
});

/**
 * Permite actualizar o corregir la fuente de ubicación del negocio (p. ej. cuando el
 * cliente entró por pauta desde otro teléfono y el contacto se creó manualmente con
 * "Trabajo de campo"). Si el dato ya tenía una fuente automática/no genérica de ingreso,
 * `fuenteUbicacionInicial` nunca se sobrescribe para no perder el origen por el que entró.
 */
export const updateDealFuente = onCall({ region: 'us-central1', timeoutSeconds: 30 }, async (request) => {
  const ctx = requireAuth(request);
  requireRole(ctx, WRITE_ROLES);
  const data = parseInput(UpdateDealFuenteSchema, request.data, 'actualizar la fuente de ubicación');
  assertCompany(ctx, data.companyId);

  const { ref, deal } = await loadDeal(ctx, data.companyId, data.dealId);
  if (deal.status === 'anulado') {
    throw new HttpsError('failed-precondition', 'No se puede modificar la fuente de un negocio anulado.');
  }
  if (deal.status === 'promesa_firmada' && !isAdmin(ctx)) {
    throw new HttpsError('permission-denied', 'Solo administración puede corregir la fuente de un negocio con promesa firmada.');
  }

  const nextFuente = data.fuenteUbicacion.replace(/\s+/g, ' ').trim();
  const [actor, leadSnap] = await Promise.all([
    userDisplayName(data.companyId, ctx.uid),
    leadRef(data.companyId, deal.leadId).get(),
  ]);
  const leadData = leadSnap.exists ? (leadSnap.data() as LeadSourceSnapshot) : null;
  const clean = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();
  const prevEntry = clean(deal.fuenteUbicacionInicial) || resolveLeadEntryFuente(leadData);
  const prevCurrent = clean(deal.fuenteUbicacion) || resolveLeadCurrentFuente(leadData) || prevEntry;
  const prevWasGeneric = isGenericManualFuente(
    prevEntry,
    deal.leadSource || leadData?.firstTouch?.source || leadData?.source,
  );
  const shouldReplaceInitial = prevWasGeneric || Boolean(deal.fuenteUbicacionCorregida);
  const nextEntry = shouldReplaceInitial ? nextFuente : prevEntry;

  if (prevCurrent === nextFuente && clean(deal.fuenteUbicacionInicial) === nextEntry) {
    return {
      ok: true as const,
      fuenteUbicacion: nextFuente,
      fuenteUbicacionInicial: nextEntry,
    };
  }

  const now = Timestamp.now();
  const lines = [
    `Fuente: “${prevCurrent || 'Sin registrar'}” → “${nextFuente}”`,
    ...(!shouldReplaceInitial && nextEntry && nextEntry !== nextFuente
      ? [`Fuente original de ingreso conservada: ${nextEntry}`]
      : []),
  ];

  const batch = db.batch();
  batch.set(ref, {
    fuenteUbicacion: nextFuente,
    fuenteUbicacionInicial: nextEntry,
    fuenteUbicacionManual: true,
    ...(shouldReplaceInitial ? { fuenteUbicacionCorregida: true } : {}),
    updatedAt: now,
  }, { merge: true });

  if (leadSnap.exists) {
    const leadPatch: Record<string, unknown> = {
      fuenteUbicacion: nextFuente,
      'metadata.fuenteUbicacion': nextFuente,
      updatedAt: now,
    };
    const leadEntry = resolveLeadEntryFuente(leadData);
    const leadWasGeneric = isGenericManualFuente(leadEntry, leadData?.firstTouch?.source || leadData?.source);
    if (leadWasGeneric || deal.fuenteUbicacionCorregida) {
      leadPatch.fuenteUbicacionInicial = nextFuente;
      leadPatch['metadata.fuenteUbicacionInicial'] = nextFuente;
    } else if (leadEntry && !clean(leadData?.fuenteUbicacionInicial)) {
      leadPatch.fuenteUbicacionInicial = leadEntry;
      leadPatch['metadata.fuenteUbicacionInicial'] = leadEntry;
    }
    batch.update(leadRef(data.companyId, deal.leadId), leadPatch);
  }

  batch.set(dealActivityRef(data.companyId, deal.leadId), dealActivityDoc({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'source_updated',
    title: 'Fuente de ubicación actualizada',
    lines,
    createdAt: now,
  }));

  await batch.commit();
  await syncDealActivityToLead({
    companyId: data.companyId,
    leadId: deal.leadId,
    dealId: deal.id,
    actorId: ctx.uid,
    actorName: actor.name,
    event: 'source_updated',
    title: 'Fuente de ubicación actualizada',
    lines,
    createdAt: now,
  });

  logger.info('[Deals] Fuente de ubicación actualizada', {
    companyId: data.companyId,
    dealId: deal.id,
    fuenteUbicacion: nextFuente,
    fuenteUbicacionInicial: nextEntry,
  });

  return {
    ok: true as const,
    fuenteUbicacion: nextFuente,
    fuenteUbicacionInicial: nextEntry,
  };
});
