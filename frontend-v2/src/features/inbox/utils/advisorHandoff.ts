import type { Lead } from '../types';

/** El cliente llegó a un momento de compra mientras lo atendía la IA y nadie le ha escrito. */
export function isHandoffPending(lead: Pick<Lead, 'advisorHandoff'>): boolean {
  return lead.advisorHandoff?.status === 'pending';
}

export interface HandoffBadge {
  short:     string;
  title:     string;
  overdue:   boolean;
  sinceMs:   number;
}

export function getHandoffBadge(lead: Pick<Lead, 'advisorHandoff'>, nowMs = Date.now()): HandoffBadge | null {
  const h = lead.advisorHandoff;
  if (!h || h.status !== 'pending') return null;
  const sinceMs = h.at?.toMillis?.() ?? nowMs;
  const minutes = Math.max(0, Math.round((nowMs - sinceMs) / 60_000));
  const wait = minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  const overdue = !!h.escalatedAt;
  return {
    short:   overdue ? `🔥 Sin asesor · ${wait}` : `🔥 Entra ya · ${wait}`,
    title:   `Momento de entrar: el cliente ${h.label} (hace ${wait}). Victoria le dijo que lo vas a atender.`,
    overdue,
    sinceMs,
  };
}
