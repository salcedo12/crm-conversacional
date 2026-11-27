import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { db } from '../../lib/admin';
import { logger } from '../../utils/logger';
import { leadsRepository } from '../leads/leads.repository';
import { messagesRepository } from '../messages/messages.repository';
import { sendAdvisorPush } from '../messages/pushNotifications.service';
import type { Lead } from '../leads/leads.types';
import { saveAndSendAiResponse } from './aiOrchestrator.service';
import {
  HANDOFF_ESCALATE_MINUTES,
  HANDOFF_LABELS,
  advisorFirstName,
  buildHandoffIntro,
  businessMinutesBetween,
  detectHandoffMoment,
  shouldNotifyHandoff,
  type AdvisorHandoffState,
} from './advisorHandoff';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function leadLabel(lead: Pick<Lead, 'name' | 'phone'>): string {
  return lead.name?.trim() || lead.phone || 'Un cliente';
}

async function userDisplayName(companyId: string, userId: string | undefined): Promise<string | null> {
  if (!userId) return null;
  const snap = await db.collection('companies').doc(companyId).collection('users').doc(userId).get().catch(() => null);
  const u = snap?.data() as { displayName?: string; name?: string; fullName?: string } | undefined;
  return u ? (u.displayName || u.name || u.fullName || null) : null;
}

/**
 * Después de que Victoria responde: si el cliente llegó a un momento de compra, avisa al asesor
 * con una notificación distinta a la de cada mensaje y Victoria le presenta al asesor (una vez).
 */
export async function evaluateAdvisorHandoff(companyId: string, leadId: string, messageId: string): Promise<void> {
  const lead = await leadsRepository.findById(companyId, leadId);
  if (!lead) return;
  // El cliente dijo que no: la alerta pendiente se cierra (ya no hay que entrar corriendo).
  if (declinedAfterHandoff(lead)) {
    await closeHandoffAsDeclined(companyId, leadId, lead);
    return;
  }
  // Solo mientras la IA atiende: si el asesor ya tomó el chat o el lead dijo que no, no aplica.
  if (lead.aiEnabled === false || lead.aiNoInterest?.definitive) return;

  const history = await messagesRepository.getRecent(companyId, leadId, 40);
  const current = history.find((m) => m.id === messageId);
  if (!current) return;
  const turnStartMs = current.createdAt?.toMillis?.() ?? 0;
  // La IA tuvo que contestar este turno (los leads fuera del piloto no cuentan).
  if (!history.some((m) => m.senderType === 'ai' && (m.createdAt?.toMillis?.() ?? 0) >= turnStartMs)) return;

  const apptSnap = await db.collection('companies').doc(companyId).collection('appointments')
    .where('leadId', '==', leadId).get().catch(() => null);
  const appointmentThisTurn = !!apptSnap?.docs.some((d) => {
    const createdMs = (d.data().createdAt as Timestamp | undefined)?.toMillis?.() ?? 0;
    return d.data().source === 'ai' && createdMs >= turnStartMs;
  });

  const reason = detectHandoffMoment(history, messageId, { appointmentThisTurn });
  if (!reason) return;

  const prev = (lead as { advisorHandoff?: AdvisorHandoffState }).advisorHandoff;
  if (!shouldNotifyHandoff(prev, reason)) return;

  const now = Timestamp.now();
  const isNew = !prev || prev.status !== 'pending';
  const state: AdvisorHandoffState = {
    status: 'pending',
    reason,
    label: HANDOFF_LABELS[reason],
    at: isNew ? now : prev.at,
    ...(lead.assignedTo ? { advisorId: lead.assignedTo } : {}),
    notifiedReasons: isNew ? [reason] : [...(prev.notifiedReasons ?? []), reason],
    ...(!isNew && prev.escalatedAt ? { escalatedAt: prev.escalatedAt } : {}),
  };
  await leadsRepository.update(companyId, leadId, { advisorHandoff: state } as Partial<Lead>);

  const name = leadLabel(lead);
  await sendAdvisorPush(companyId, lead.assignedTo, {
    title: `🔥 Momento de entrar: ${name}`,
    body:  `${name} ${HANDOFF_LABELS[reason]}. Escríbele ya: Victoria le dijo que lo vas a atender.`,
    url:   `/dashboard/inbox?lead=${leadId}`,
    type:  'advisor-handoff',
    leadId,
  }).catch((err) => logger.warn('[Handoff] No se pudo enviar el push al asesor', { leadId, err: String(err) }));

  logger.info('[Handoff] Momento de entrar', { leadId, reason, advisorId: lead.assignedTo, isNew });

  // Victoria presenta al asesor una sola vez por lead.
  if ((lead as { advisorHandoffIntroAt?: Timestamp }).advisorHandoffIntroAt) return;
  const intro = buildHandoffIntro(advisorFirstName(await userDisplayName(companyId, lead.assignedTo)), reason, Date.now());
  if (!intro) return;
  await sleep(2500);
  const latest = await messagesRepository.getRecent(companyId, leadId, 10);
  const lastLead = [...latest].reverse().find((m) => m.direction === 'inbound' && m.senderType === 'lead');
  if (lastLead && lastLead.id !== messageId) return; // el cliente siguió escribiendo: se presenta en el próximo turno
  if (latest.some((m) => m.senderType === 'advisor' && (m.createdAt?.toMillis?.() ?? 0) >= turnStartMs)) return;
  await saveAndSendAiResponse(companyId, leadId, lead, intro, { origin: 'ai_handoff_intro' });
  await leadsRepository.update(companyId, leadId, { advisorHandoffIntroAt: Timestamp.now() } as Partial<Lead>);
}

/** ¿El lead dijo que no después de que se abrió la alerta? */
function declinedAfterHandoff(lead: Lead): boolean {
  const h = lead.advisorHandoff;
  if (h?.status !== 'pending') return false;
  const atMs = h.at?.toMillis?.() ?? 0;
  const noMs = lead.aiNoInterest?.definitive ? (lead.aiNoInterest.at?.toMillis?.() ?? 0) : 0;
  const rejMs = lead.aiRejectedAt?.toMillis?.() ?? 0;
  return Math.max(noMs, rejMs) >= atMs;
}

async function closeHandoffAsDeclined(companyId: string, leadId: string, lead: Lead): Promise<void> {
  if (lead.advisorHandoff?.status !== 'pending') return;
  await leadsRepository.update(companyId, leadId, {
    'advisorHandoff.status': 'declined',
  } as unknown as Partial<Lead>);
  logger.info('[Handoff] El cliente dijo que no — alerta cerrada', { leadId });
}

/** El asesor escribió: se cierra la alerta y se guarda cuánto tardó (minutos hábiles). */
export async function markAdvisorHandoffAttended(companyId: string, leadId: string): Promise<void> {
  const lead = await leadsRepository.findById(companyId, leadId);
  const state = (lead as { advisorHandoff?: AdvisorHandoffState } | null)?.advisorHandoff;
  if (!state || state.status !== 'pending') return;
  const minutes = businessMinutesBetween(state.at.toMillis(), Date.now());
  await leadsRepository.update(companyId, leadId, {
    'advisorHandoff.status': 'attended',
    'advisorHandoff.attendedAt': Timestamp.now(),
    'advisorHandoff.attendedMinutes': minutes,
  } as unknown as Partial<Lead>);
  logger.info('[Handoff] El asesor entró', { leadId, minutes });
}

/**
 * Cada 5 min: alertas sin atender. A los 30 min hábiles se avisa otra vez al asesor y a los
 * administradores; a los 3 días la alerta caduca.
 */
export async function checkAdvisorHandoffSla(companyId: string): Promise<number> {
  const snap = await db.collection('companies').doc(companyId).collection('leads')
    .where('advisorHandoff.status', '==', 'pending').get();
  if (snap.empty) return 0;

  let admins: string[] | null = null;
  let escalated = 0;
  const nowMs = Date.now();
  for (const doc of snap.docs) {
    const lead = { id: doc.id, ...doc.data() } as Lead & { advisorHandoff: AdvisorHandoffState };
    const state = lead.advisorHandoff;
    const atMs = state.at?.toMillis?.() ?? nowMs;
    if (declinedAfterHandoff(lead)) {
      await doc.ref.update({ 'advisorHandoff.status': 'declined' });
      continue;
    }
    if (nowMs - atMs > 3 * 86400_000) {
      await doc.ref.update({ 'advisorHandoff.status': 'expired' });
      continue;
    }
    if (state.escalatedAt) continue;
    const minutes = businessMinutesBetween(atMs, nowMs);
    if (minutes < HANDOFF_ESCALATE_MINUTES) continue;

    if (admins === null) {
      const a = await db.collection('companies').doc(companyId).collection('users')
        .where('role', 'in', ['admin', 'manager', 'director']).get().catch(() => null);
      admins = a ? a.docs.filter((d) => d.data().active !== false).map((d) => d.id) : [];
    }
    const name = leadLabel(lead);
    const advisor = (await userDisplayName(companyId, lead.assignedTo))?.split(/\s+/).slice(0, 2).join(' ') || 'el asesor';
    const payload = {
      url:    `/dashboard/inbox?lead=${lead.id}`,
      type:   'advisor-handoff-overdue',
      leadId: lead.id,
    };
    await sendAdvisorPush(companyId, lead.assignedTo, {
      ...payload,
      title: `⏰ ${name} sigue esperando`,
      body:  `${name} ${state.label} hace ${minutes} min y aún no le has escrito.`,
    }).catch(() => { /* best-effort */ });
    for (const adminId of admins.filter((id) => id !== lead.assignedTo)) {
      await sendAdvisorPush(companyId, adminId, {
        ...payload,
        title: `⚠️ Sin asesor: ${name}`,
        body:  `${name} ${state.label} hace ${minutes} min y ${advisor} no ha entrado.`,
      }).catch(() => { /* best-effort */ });
    }
    await doc.ref.update({ 'advisorHandoff.escalatedAt': FieldValue.serverTimestamp() });
    escalated++;
    logger.info('[Handoff] Escalado: nadie entró a tiempo', { leadId: lead.id, minutes, advisorId: lead.assignedTo });
  }
  return escalated;
}
