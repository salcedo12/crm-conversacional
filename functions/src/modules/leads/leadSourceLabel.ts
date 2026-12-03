/**
 * Resolución y preservación de la fuente de ubicación de un prospecto (lead).
 *
 * `fuenteUbicacionInicial` guarda la fuente exacta con la que entró el dato por
 * primera vez al CRM para que nunca se pierda aunque luego alguien reclasifique
 * `fuenteUbicacion` o vuelva a registrar el contacto manualmente.
 */

export interface LeadBitacoraLike {
  type?: string | null;
  action?: string | null;
  description?: string | null;
}

export interface LeadSourceSnapshot {
  fuenteUbicacionInicial?: string | null;
  fuenteUbicacion?: string | null;
  source?: string | null;
  inbox?: string | null;
  channel?: string | null;
  sourceMeta?: { headline?: string | null } | null;
  firstTouch?: { source?: string | null; campaign?: string | null } | null;
  bitacoras?: unknown;
  metadata?: Record<string, unknown> | null;
}

const clean = (value: unknown): string => String(value ?? '').replace(/\s+/g, ' ').trim();

const IGNORED_PREVIOUS_VALUES = new Set(['', 'vacio', 'vacío', 'sin especificar', 'n/a', 'null', 'undefined']);
const GENERIC_MANUAL_FUENTES = new Set([
  'trabajo de campo',
  'contacto manual',
  'whatsapp asesor directo',
  'outbound_propio',
]);

function normalizeKey(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

function isMeaningfulFuente(value: string): boolean {
  return Boolean(value) && !IGNORED_PREVIOUS_VALUES.has(value.toLowerCase());
}

/**
 * Indica si una fuente corresponde únicamente al valor por defecto de creación manual / outbound
 * (y no a una pauta, feria, referido, sala de ventas o canal entrante real).
 */
export function isGenericManualFuente(fuente: unknown, source?: unknown): boolean {
  const cleaned = clean(fuente);
  if (!isMeaningfulFuente(cleaned)) return true;
  const src = clean(source).toLowerCase();
  const isManualChannel = !src || src === 'manual' || src === 'advisor_whatsapp';
  return isManualChannel && GENERIC_MANUAL_FUENTES.has(normalizeKey(cleaned));
}

export function isGenericManualLead(lead?: LeadSourceSnapshot | null): boolean {
  if (!lead) return true;
  const entry = resolveLeadEntryFuente(lead);
  return isGenericManualFuente(entry, lead.firstTouch?.source || lead.source);
}

export function leadSourcePriority(lead?: LeadSourceSnapshot | null): number {
  if (!lead) return 0;
  const entry = resolveLeadEntryFuente(lead);
  if (!isMeaningfulFuente(entry)) return 0;
  if (isGenericManualLead(lead)) return 1;
  const src = clean(lead.firstTouch?.source || lead.source).toLowerCase();
  if (
    src === 'meta_ads' ||
    src === 'google_ads' ||
    src === 'tiktok_ads' ||
    src === 'web' ||
    /pauta|leads?\s*ad/i.test(entry)
  ) {
    return 4;
  }
  if (
    src === 'whatsapp' ||
    src === 'facebook' ||
    src === 'instagram' ||
    /whatsapp\s*(317|ia)/i.test(entry)
  ) {
    return 3;
  }
  return 2;
}

/**
 * Si el lead principal del negocio fue creado manualmente con la fuente genérica por defecto
 * ("Trabajo de campo") pero alguno de los compradores del negocio tiene un lead entrante
 * (pauta Meta/Google, WhatsApp 317, feria, etc.), recupera ese lead para no perder la pauta.
 */
export function pickBestDealLeadSource(
  primaryLead?: LeadSourceSnapshot | null,
  buyerLeads: Array<LeadSourceSnapshot | null | undefined> = [],
): LeadSourceSnapshot | null {
  if (primaryLead && !isGenericManualLead(primaryLead)) {
    return primaryLead;
  }
  let best: LeadSourceSnapshot | null = null;
  let bestScore = 1;
  for (const candidate of buyerLeads) {
    const score = leadSourcePriority(candidate);
    if (score > bestScore && candidate) {
      bestScore = score;
      best = candidate;
    }
  }
  return best ?? primaryLead ?? null;
}

/**
 * Si la fuente de un lead fue editada antes de existir `fuenteUbicacionInicial`,
 * recupera el valor anterior del primer cambio de fuente registrado en bitácora.
 * Las bitácoras se guardan de más reciente a más antigua, por eso se recorre de atrás hacia adelante.
 */
function extractOriginalFuenteFromBitacoras(lead: LeadSourceSnapshot): string {
  const meta = (lead.metadata && typeof lead.metadata === 'object' ? lead.metadata : {}) as Record<string, unknown>;
  const lists = [lead.bitacoras, meta.smarthomeBitacoras];
  const entries: LeadBitacoraLike[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && typeof item === 'object') entries.push(item as LeadBitacoraLike);
    }
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    const desc = clean(entry.description);
    if (!desc) continue;
    // Formato leadAudit.service.ts: Fuente/Medio actualizado por ...: De "X" a "Y" el ...
    const adminMatch = /Fuente\/Medio actualizado[^:]*:\s*De\s+"([^"]+)"\s+a\s+"([^"]+)"/i.exec(desc);
    if (adminMatch && isMeaningfulFuente(clean(adminMatch[1]))) {
      return clean(adminMatch[1]);
    }
    // Formato updateLead.function.ts: Fuente: “X” → “Y”
    const fichaMatch = /(?:^|·\s*)Fuente:\s*[“"]([^”"]+)[”"]\s*→\s*[“"]([^”"]+)[”"]/i.exec(desc);
    if (fichaMatch && isMeaningfulFuente(clean(fichaMatch[1]))) {
      return clean(fichaMatch[1]);
    }
  }
  return '';
}

function fallbackLabelFromChannel(lead: LeadSourceSnapshot): string {
  const meta = (lead.metadata && typeof lead.metadata === 'object' ? lead.metadata : {}) as Record<string, unknown>;
  const rawSource = clean(lead.firstTouch?.source || lead.source).toLowerCase();
  const inbox = clean(lead.inbox).toLowerCase();
  const channel = clean(lead.channel).toLowerCase();

  if (rawSource === 'meta_ads') return 'PAUTA WHATSAPP 317';
  if (rawSource === 'google_ads') return 'PAUTA GOOGLE 317';
  if (rawSource === 'advisor_whatsapp' || inbox === 'advisor_direct' || clean(meta.advisorWhatsappMirror) === 'true') {
    return 'WhatsApp Asesor Directo';
  }
  if (rawSource === 'web') return 'Página Web';
  if (rawSource === 'facebook' || rawSource === 'instagram' || channel === 'messenger' || channel === 'instagram') {
    return 'Redes Sociales';
  }
  if (rawSource === 'manual') return 'Trabajo de campo';
  if (rawSource === 'whatsapp' || inbox === 'central_317') return 'Línea WhatsApp 317';
  return '';
}

/**
 * Fuente de ubicación por la cual entró originalmente el dato al sistema.
 * Nunca se pierde aunque luego cambien `fuenteUbicacion`.
 */
export function resolveLeadEntryFuente(lead?: LeadSourceSnapshot | null): string {
  if (!lead) return '';
  const meta = (lead.metadata && typeof lead.metadata === 'object' ? lead.metadata : {}) as Record<string, unknown>;

  const explicitInitial = clean(lead.fuenteUbicacionInicial) || clean(meta.fuenteUbicacionInicial);
  if (isMeaningfulFuente(explicitInitial)) return explicitInitial;

  const smarthomeOriginal = clean(meta.smarthomeFuenteOriginal);
  if (isMeaningfulFuente(smarthomeOriginal)) return smarthomeOriginal;

  const auditedInitial = extractOriginalFuenteFromBitacoras(lead);
  if (isMeaningfulFuente(auditedInitial)) return auditedInitial;

  const current = clean(lead.fuenteUbicacion) || clean(meta.fuenteUbicacion);
  if (isMeaningfulFuente(current)) return current;

  if (clean(lead.source).toLowerCase() === 'meta_ads') {
    const headline = clean(lead.sourceMeta?.headline) || clean(meta.metaCampaignName) || clean(meta.metaAdName);
    if (isMeaningfulFuente(headline)) return headline;
  }

  const firstCampaign = clean(lead.firstTouch?.campaign);
  if (isMeaningfulFuente(firstCampaign)) return firstCampaign;

  return fallbackLabelFromChannel(lead);
}

/** Fuente de ubicación vigente del lead (con respaldo a su fuente de ingreso inicial). */
export function resolveLeadCurrentFuente(lead?: LeadSourceSnapshot | null): string {
  if (!lead) return '';
  const meta = (lead.metadata && typeof lead.metadata === 'object' ? lead.metadata : {}) as Record<string, unknown>;
  const current = clean(lead.fuenteUbicacion) || clean(meta.fuenteUbicacion);
  if (isMeaningfulFuente(current)) return current;
  return resolveLeadEntryFuente(lead);
}
