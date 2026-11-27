import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';

// ── Fakes de Firestore/FCM: tokens por usuario y lista de admins ───────────────
const state = vi.hoisted(() => ({
  tokensByUser: {} as Record<string, string[]>,
  admins: [] as string[],
  sent: [] as { tokens: string[]; title: string; body: string; type: string }[],
}));

vi.mock('../../lib/admin', () => {
  const tokenRef = { set: async () => undefined, delete: async () => undefined };
  const usersCol = {
    where: () => ({
      where: () => ({ get: async () => ({ docs: state.admins.map((id) => ({ id })) }) }),
    }),
    doc: (uid: string) => ({
      collection: () => ({
        get: async () => ({
          docs: (state.tokensByUser[uid] ?? []).map((token, i) => ({
            id: `${uid}-${i}`,
            data: () => ({ token, platform: 'android-native' }),
          })),
        }),
        doc: () => tokenRef,
      }),
    }),
  };
  return {
    db: { collection: () => ({ doc: () => ({ collection: () => usersCol }) }) },
    messaging: {
      sendEachForMulticast: async (msg: { tokens: string[]; notification: { title: string; body: string }; data: { type: string } }) => {
        state.sent.push({ tokens: msg.tokens, title: msg.notification.title, body: msg.notification.body, type: msg.data.type });
        return {
          successCount: msg.tokens.length,
          failureCount: 0,
          responses: msg.tokens.map(() => ({ success: true })),
        };
      },
    },
  };
});

vi.mock('../../lib/authContext', () => ({ ADMIN_ROLES: ['admin', 'manager', 'platformAdmin'] }));

import { sendInboundLeadPush, sendNewLeadPush } from './pushNotifications.service';
import type { Lead } from '../leads/leads.types';
import type { Message } from './messages.types';

function lead(over: Partial<Lead> = {}): Lead {
  return {
    id: 'lead1', companyId: 'c1', phone: '+573001112233', name: 'Ana Pérez',
    source: 'meta_ads', status: 'new', createdAt: Timestamp.now(),
    ...over,
  } as Lead;
}

function inbound(at: Timestamp, content = 'Hola, quiero info'): Message {
  return { direction: 'inbound', senderType: 'lead', content, createdAt: at } as Message;
}

beforeEach(() => {
  state.tokensByUser = { adv1: ['tok-adv1'], adm1: ['tok-adm1'], adm2: ['tok-adm2'] };
  state.admins = ['adm1', 'adm2'];
  state.sent = [];
});

describe('sendNewLeadPush', () => {
  it('formulario de pauta: avisa al asesor asignado con título de lead nuevo', async () => {
    await sendNewLeadPush('c1', lead({ assignedTo: 'adv1', fuenteUbicacion: 'Campaña Arizona' }), { kind: 'form' });
    expect(state.sent).toHaveLength(1);
    expect(state.sent[0].tokens).toEqual(['tok-adv1']);
    expect(state.sent[0].title).toBe('🆕 Nuevo lead de pauta (formulario): Ana Pérez');
    expect(state.sent[0].body).toContain('Campaña Arizona');
    expect(state.sent[0].type).toBe('new-lead');
  });

  it('lead sin asesor: avisa a todos los admins', async () => {
    await sendNewLeadPush('c1', lead({ assignedTo: undefined }), { kind: 'web' });
    expect(state.sent.map((s) => s.tokens[0]).sort()).toEqual(['tok-adm1', 'tok-adm2']);
    expect(state.sent[0].type).toBe('new-lead-unassigned');
  });

  it('reingreso del formulario: título de "volvió a dejar sus datos"', async () => {
    await sendNewLeadPush('c1', lead({ assignedTo: 'adv1' }), { kind: 'form', reentry: true });
    expect(state.sent[0].title).toBe('🔁 Ana Pérez volvió a dejar sus datos');
    expect(state.sent[0].type).toBe('lead-reentry');
  });
});

describe('sendInboundLeadPush', () => {
  it('primer mensaje de un lead recién creado al 317 se notifica como lead nuevo', async () => {
    const now = Timestamp.now();
    await sendInboundLeadPush('c1', lead({ assignedTo: 'adv1', createdAt: now }), inbound(now));
    expect(state.sent[0].title).toBe('🆕 Nuevo lead de pauta 317: Ana Pérez');
    expect(state.sent[0].body).toContain('Hola, quiero info');
  });

  it('lead nuevo del 317 sin asesor: avisa a admins (antes no avisaba a nadie)', async () => {
    const now = Timestamp.now();
    await sendInboundLeadPush('c1', lead({ assignedTo: undefined, createdAt: now }), inbound(now));
    expect(state.sent).toHaveLength(2);
  });

  it('mensaje de un lead antiguo: notificación normal de mensaje', async () => {
    const old = Timestamp.fromMillis(Date.now() - 3 * 864e5);
    await sendInboundLeadPush('c1', lead({ assignedTo: 'adv1', createdAt: old }), inbound(Timestamp.now()));
    expect(state.sent[0].title).toBe('Meraki CRM - Ana Pérez');
    expect(state.sent[0].type).toBe('inbound-message');
  });
});
