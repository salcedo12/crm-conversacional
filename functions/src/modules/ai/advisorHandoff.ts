import { Timestamp } from 'firebase-admin/firestore';
import type { Message } from '../messages/messages.types';

/**
 * "Momento de entrar": señales de que el cliente que atiende Victoria ya necesita a una persona
 * (revisión del 17-nov: en 27 chats llegó ese momento y en 9 nadie entró, en 10 entraron tarde).
 */
export type HandoffReason = 'cita' | 'llamada' | 'cotizacion' | 'lote' | 'visita' | 'confianza' | 'precio';

export const HANDOFF_LABELS: Record<HandoffReason, string> = {
  cita:       'agendó una cita',
  llamada:    'pidió una llamada o hablar con un asesor',
  cotizacion: 'recibió una cotización',
  lote:       'marcó un terreno en el plano',
  visita:     'quiere visitar el proyecto',
  confianza:  'pregunta por escrituras, licencias o entrega',
  precio:     'pidió precio después de ver el brochure o el plano',
};

const PRIORITY: Record<HandoffReason, number> = {
  cita: 7, llamada: 6, cotizacion: 5, lote: 4, visita: 3, confianza: 2, precio: 1,
};

/** Lo que Victoria dice que el asesor le va a ayudar a revisar. */
const INTRO_TOPIC: Record<Exclude<HandoffReason, 'cita'>, string> = {
  llamada:    'atenderle personalmente',
  cotizacion: 'revisar su cotización con usted',
  lote:       'revisar con usted el terreno que eligió',
  visita:     'coordinar su visita',
  confianza:  'resolverle personalmente sus dudas sobre la documentación',
  precio:     'darle los valores y las formas de pago',
};

export interface AdvisorHandoffState {
  status:       'pending' | 'attended' | 'expired' | 'declined';
  reason:       HandoffReason;
  label:        string;
  /** Primer momento detectado: desde aquí se cuentan los 30 min para escalar. */
  at:           Timestamp;
  advisorId?:   string;
  notifiedReasons: HandoffReason[];
  escalatedAt?: Timestamp;
  attendedAt?:  Timestamp;
  /** Minutos hábiles que tardó el asesor en entrar. */
  attendedMinutes?: number;
}

const BOGOTA_OFFSET_MS = 5 * 3600_000;
export const HANDOFF_FROM_HOUR = 8;
export const HANDOFF_UNTIL_HOUR = 19;
export const HANDOFF_ESCALATE_MINUTES = 30;

function bogotaHour(ms: number): number {
  return new Date(ms - BOGOTA_OFFSET_MS).getUTCHours();
}

/** Minutos entre a y b que caen en horario de asesores (8:00 a. m. – 7:00 p. m. Bogotá). */
export function businessMinutesBetween(a: number, b: number): number {
  if (b <= a) return 0;
  let total = 0;
  const end = Math.min(b, a + 7 * 86400_000);
  for (let t = a; t < end; t += 60_000) {
    const h = bogotaHour(t);
    if (h >= HANDOFF_FROM_HOUR && h < HANDOFF_UNTIL_HOUR) total++;
  }
  return total;
}

function norm(text: string | null | undefined): string {
  return String(text ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}

// Pedir una llamada, no mencionarla ("por la llamada de Kelly con Carolina" no es un pedido).
const RX_LLAMADA = /\b(LLAMEME|LLAMENME|LLAMARME|ME (PUEDE|PUEDEN|PODRIA|PODRIAN|PUEDES) LLAMAR|(QUIERO|PREFIERO|NECESITO|AGENDAR|AGENDEMOS|PROGRAMAR|SOLICITO|PIDO) (UNA )?LLAMADA|(QUE|PARA QUE) ME LLAMEN|HABLAR CON (UN|UNA|EL|LA|SU) (ASESOR|ASESORA|PERSONA|AGENTE|HUMANO)|UN ASESOR|UNA ASESORA|ASESOR HUMANO|PERSONA REAL)\b/;
const RX_VISITA = /\b(VISITAR|VISITARLOS|VISITA|IR A VER|IR A CONOCER|IRLO A VER|PASAR A VER|CONOCER EL (PROYECTO|CLUB|TERRENO|LOTE|CONDOMINIO)|CONOCERLO|RECORRIDO|SALA DE VENTAS)\b/;
const RX_CONFIANZA = /\b(ESCRITURA|ESCRITURAS|ESCRITURAR|ESCRITURACION|LICENCIA|LICENCIAS|MATRICULA|DESENGLOBAD[OA]S?|CERTIFICADO DE TRADICION|FIDUCIA|CONFIABLE|ESTAFA|GARANTIA|QUE CONSTRUCTORA|FECHA DE ENTREGA|ENTREGA DE (LOS )?(LOTES|TERRENOS)|CUANDO (LOS |LO )?ENTREGAN|DOCUMENTOS|PROMESA DE COMPRAVENTA)\b/;
const RX_PRECIO = /\b(PRECIO|PRECIOS|VALOR|VALORES|CUESTA|CUESTAN|CUANTO(?! (TIEMPO|DEMORA|QUEDA|HORAS?|MINUTOS|KM|KILOMETROS))|COSTO|COSTOS|CUOTA|CUOTAS|FINANCIACION|FINANCIAMIENTO|FINANCIAN|FORMA DE PAGO|FORMAS DE PAGO|COTIZACION|COTIZAR|COTICE)\b/;
const RX_RECHAZO = /\b(NO GRACIAS|NO QUIERO|NO ME INTERESA|NO ESTOY INTERESAD[OA]|NO ME ALCANZA|NO ME ALCAZA|(MUY|DEMASIADO|DEMASIADOS|SUPER|BASTANTE) (CAR[OA]S?|COSTOS[OA]S?)|INFERIOR A \d{1,2} MILLONES|SE (ME )?SALE (DE|DEL) (MI )?PRESUPUESTO|NO TENGO (DINERO|PLATA|PRESUPUESTO)|NO ME LLAMEN|NO ME ESCRIBAN)\b/;

function ms(m: Pick<Message, 'createdAt'>): number {
  return m.createdAt?.toMillis?.() ?? 0;
}

function isLead(m: Message): boolean {
  return m.direction === 'inbound' && m.senderType === 'lead';
}

function aiOrigin(m: Message): string {
  return m.senderType === 'ai' ? String(m.metadata?.origin ?? '') : '';
}

/**
 * Mensajes del lead de este turno: el actual y los anteriores sin respuesta de la IA en medio
 * (con el debounce, la IA contesta varios mensajes juntos).
 */
export function leadTurnMessages(history: Message[], messageId: string): Message[] {
  const idx = history.findIndex((m) => m.id === messageId);
  if (idx < 0) return [];
  const out: Message[] = [];
  for (let i = idx; i >= 0; i--) {
    const m = history[i];
    if (m.senderType === 'ai' || m.senderType === 'advisor') break;
    if (isLead(m)) out.unshift(m);
  }
  return out;
}

/**
 * ¿Este turno es un momento para que entre el asesor? Devuelve el motivo más fuerte o null.
 * history en orden cronológico; incluye las respuestas que la IA ya dio en este turno.
 */
export function detectHandoffMoment(
  history: Message[],
  messageId: string,
  opts: { appointmentThisTurn?: boolean } = {}
): HandoffReason | null {
  const turn = leadTurnMessages(history, messageId);
  if (!turn.length) return null;
  const turnStart = ms(turn[0]);
  const found: HandoffReason[] = [];
  if (opts.appointmentThisTurn) found.push('cita');

  const text = norm(turn.map((m) => `${m.content ?? ''} ${String(m.metadata?.transcription ?? '')}`).join(' '));
  const rejects = RX_RECHAZO.test(text);

  const before = history.filter((m) => ms(m) < turnStart);
  const after = history.filter((m) => ms(m) >= turnStart);
  const planoBefore = before.some((m) => aiOrigin(m) === 'ai_plano');
  const materialBefore = before.some((m) => ['ai_plano', 'ai_portafolio'].includes(aiOrigin(m)));
  const planoNow = after.some((m) => aiOrigin(m) === 'ai_plano');

  if (after.some((m) => aiOrigin(m) === 'ai_cotizacion') && !rejects) found.push('cotizacion');
  if (!rejects) {
    if (RX_LLAMADA.test(text)) found.push('llamada');
    if (planoBefore && turn.some((m) => String(m.mediaType ?? m.metadata?.mediaType ?? '').startsWith('image/'))) found.push('lote');
    if (RX_VISITA.test(text)) found.push('visita');
    if (RX_CONFIANZA.test(text)) found.push('confianza');
    if (RX_PRECIO.test(text) && (materialBefore || planoNow)) found.push('precio');
  }
  if (!found.length) return null;
  return found.sort((a, b) => PRIORITY[b] - PRIORITY[a])[0];
}

/** ¿Hay que avisar? Solo con un motivo nuevo y más fuerte que los ya avisados. */
export function shouldNotifyHandoff(state: AdvisorHandoffState | undefined | null, reason: HandoffReason): boolean {
  if (!state || state.status !== 'pending') return true;
  if (state.notifiedReasons?.includes(reason)) return false;
  const best = Math.max(0, ...(state.notifiedReasons ?? [state.reason]).map((r) => PRIORITY[r] ?? 0));
  return PRIORITY[reason] > best;
}

/** Nombre corto del asesor para que Victoria lo presente ("Claudia Patricia\tBolaños" → "Claudia"). */
export function advisorFirstName(displayName: string | null | undefined): string | null {
  const first = String(displayName ?? '').trim().split(/\s+/)[0] ?? '';
  if (!/^[A-Za-zÁÉÍÓÚÑáéíóúñü]{3,}$/.test(first)) return null;
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}

/** Cuándo le va a escribir el asesor, según la hora (los asesores atienden de 8:00 a. m. a 7:00 p. m.). */
export function handoffWhen(nowMs: number): string {
  const h = bogotaHour(nowMs);
  if (h < HANDOFF_FROM_HOUR) return 'hoy a partir de las 8:00 a. m.';
  if (h >= HANDOFF_UNTIL_HOUR) return 'mañana a primera hora';
  return 'en unos minutos';
}

/** Victoria presenta al asesor. null para la cita (ya dijo que el asesor lo llamará). */
export function buildHandoffIntro(advisorName: string | null, reason: HandoffReason, nowMs: number): string | null {
  if (!advisorName || reason === 'cita') return null;
  return `Le cuento que *${advisorName}*, de nuestro equipo comercial, ya está al tanto y le escribirá ${handoffWhen(nowMs)} para ${INTRO_TOPIC[reason]} 😊`;
}
