import { describe, expect, it } from 'vitest';
import {
  advisorFirstName,
  buildHandoffIntro,
  businessMinutesBetween,
  detectHandoffMoment,
  shouldNotifyHandoff,
  type AdvisorHandoffState,
} from './advisorHandoff';
import type { Message } from '../messages/messages.types';

const T0 = Date.parse('2026-11-17T16:00:00Z'); // 11:00 a. m. Bogotá
let seq = 0;
function m(who: 'lead' | 'ai' | 'advisor', min: number, content = '', extra: Record<string, unknown> = {}): Message {
  seq += 1;
  return {
    id: `m${seq}`,
    direction: who === 'lead' ? 'inbound' : 'outbound',
    senderType: who,
    content,
    createdAt: { toMillis: () => T0 + min * 60_000 },
    metadata: {},
    ...extra,
  } as unknown as Message;
}
const origin = (o: string) => ({ metadata: { origin: o } });

describe('momento de entrar', () => {
  it('Claudia Varon: pide precios después del brochure y la IA manda el plano', () => {
    const h = [
      m('lead', 0, 'Mi nombre es claudia me gustaría revisar el proyecto de alvarado'),
      m('ai', 1, 'BROCHURE', origin('ai_portafolio')),
      m('ai', 1, 'Claro, Claudia… ¿Le gustaría revisar el plano?'),
    ];
    const a = m('lead', 2, 'si porfavor');
    const b = m('lead', 2, 'precios por favor');
    h.push(a, b, m('ai', 3, '', origin('ai_plano')), m('ai', 3, '¿En cuál terreno y sector está interesado?'));
    expect(detectHandoffMoment(h, b.id)).toBe('precio');
  });

  it('el precio en el primer mensaje (sin material) no es momento: Victoria lo atiende', () => {
    const q = m('lead', 0, 'Hola, quiero conocer precios de los lotes');
    expect(detectHandoffMoment([q, m('ai', 1, 'Con mucho gusto…')], q.id)).toBeNull();
  });

  it('cotización enviada en el turno', () => {
    const h = [m('ai', 0, '', origin('ai_plano'))];
    const q = m('lead', 1, 'El 294');
    h.push(q, m('ai', 2, '', origin('ai_cotizacion')), m('ai', 2, 'Le compartí la cotización…'));
    expect(detectHandoffMoment(h, q.id)).toBe('cotizacion');
  });

  it('un "no gracias" tras la cotización no dispara la alerta', () => {
    const h = [m('ai', 0, '', origin('ai_cotizacion'))];
    const q = m('lead', 1, 'Ok gracias, se me sale del presupuesto');
    h.push(q, m('ai', 2, 'Le entiendo…'));
    expect(detectHandoffMoment(h, q.id)).toBeNull();
  });

  it('dudas de confianza, llamada, visita y cita', () => {
    const c = m('lead', 0, '¿Cada predio tiene matrícula inmobiliaria? ¿con qué documentos los entregan?');
    expect(detectHandoffMoment([c, m('ai', 1, 'Sí…')], c.id)).toBe('confianza');
    const l = m('lead', 0, 'Me puede llamar por favor');
    expect(detectHandoffMoment([l, m('ai', 1, 'Claro…')], l.id)).toBe('llamada');
    const v = m('lead', 0, 'Quisiera ir a conocer el proyecto este sábado');
    expect(detectHandoffMoment([v, m('ai', 1, 'Claro…')], v.id)).toBe('visita');
    const k = m('lead', 0, 'Martes a las 8 am');
    expect(detectHandoffMoment([k, m('ai', 1, '✅ ¡Listo!')], k.id, { appointmentThisTurn: true })).toBe('cita');
  });

  it('una imagen después del plano es un terreno marcado', () => {
    const h = [m('ai', 0, '', origin('ai_plano'))];
    const img = m('lead', 1, '', { mediaType: 'image/jpeg' });
    h.push(img, m('ai', 2, 'Veo que marcó…'));
    expect(detectHandoffMoment(h, img.id)).toBe('lote');
  });

  it('"cuánto tiempo" y "vale" no son preguntas de precio', () => {
    const h = [m('ai', 0, '', origin('ai_portafolio'))];
    const q = m('lead', 1, 'Vale. ¿Cuánto tiempo hay desde Bogotá?');
    h.push(q, m('ai', 2, 'Unas 2 horas…'));
    expect(detectHandoffMoment(h, q.id)).toBeNull();
  });

  it('solo se vuelve a avisar con un motivo más fuerte', () => {
    const st = { status: 'pending', reason: 'precio', notifiedReasons: ['precio'] } as unknown as AdvisorHandoffState;
    expect(shouldNotifyHandoff(undefined, 'precio')).toBe(true);
    expect(shouldNotifyHandoff(st, 'precio')).toBe(false);
    expect(shouldNotifyHandoff(st, 'cotizacion')).toBe(true);
    expect(shouldNotifyHandoff({ ...st, reason: 'cita', notifiedReasons: ['cita'] }, 'precio')).toBe(false);
    expect(shouldNotifyHandoff({ ...st, status: 'attended' }, 'precio')).toBe(true);
  });

  it('minutos hábiles: de noche no cuentan', () => {
    const night = Date.parse('2026-11-17T02:00:00Z'); // 9:00 p. m. del 16
    const next830 = Date.parse('2026-11-17T13:30:00Z'); // 8:30 a. m.
    expect(businessMinutesBetween(night, next830)).toBe(30);
    expect(businessMinutesBetween(T0, T0 + 45 * 60_000)).toBe(45);
  });

  it('Victoria presenta al asesor según la hora', () => {
    expect(advisorFirstName('Claudia Patricia\tBolaños')).toBe('Claudia');
    expect(advisorFirstName('juana maría ávila')).toBe('Juana');
    expect(advisorFirstName('')).toBeNull();
    expect(buildHandoffIntro('Juana', 'precio', T0)).toMatch(/\*Juana\*.*en unos minutos.*valores/);
    expect(buildHandoffIntro('Juana', 'precio', Date.parse('2026-11-17T02:00:00Z'))).toMatch(/mañana a primera hora/);
    expect(buildHandoffIntro('Juana', 'precio', Date.parse('2026-11-17T10:00:00Z'))).toMatch(/a partir de las 8:00/);
    expect(buildHandoffIntro('Juana', 'cita', T0)).toBeNull();
    expect(buildHandoffIntro(null, 'precio', T0)).toBeNull();
  });
});
