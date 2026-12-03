import type { ClientProfile, DealSignatureSigner, SignatureStatus } from '../../modules/deals/deals.types';

/**
 * Reglas puras de la firma con DocuBlock (sin red), para poder probarlas.
 *
 * Lo que se ve en los documentos que ya envía SmartHome (GET /api/documents/{id}):
 *   - `signatureProgress`: 1 = en firma, 3 = firmado por todos.
 *   - `endorsement[].checked`: 1 = ese firmante ya firmó; `order` = su turno (iteración).
 *   - `versions[0].expirationSign`: vence el link de firma (~5 días).
 */

export const DOCUBLOCK_ORGANIZATION_ID = '68276a30ec9007c33d6f9b97'; // GRUPO CONSTRUCTOR MERAKI S.A.S. ZOMAC
const COMPLETED_PROGRESS = 3;

/** Firmante tal como lo pide `create-pdf-base64` (endorsementInput). */
export interface EndorsementInput {
  firstName:          string;
  lastName:           string;
  identification:     string;
  reqDocument:        boolean;
  expeditionDate:     string;
  expeditionCity:     string;
  identificationKind: string;
  email:              string;
  city:               string;
  country:            string;
  cellphone:          string;
  principalSigner:    boolean;
  typeSign:           string;
  iteration:          number;
  kindPerson:         string;
  businessName?:      string;
  identificationRepLegal?: string;
}

/** Usuario de DocuBlock (administrativos de Meraki) tal como llega de /api/users/get-all. */
export interface DocuBlockUser {
  _id:                 string;
  names?:              string;
  surNames?:           string;
  email?:              string;
  phone?:              string;
  identificationType?: string | { _id?: string; abbreviation?: string; name?: string };
  identification?:     string;
  expeditionDate?:     string;
  expeditionCity?:     string | { _id?: string; name?: string };
  city?:               string | { _id?: string; name?: string };
  country?:            string | { _id?: string; name?: string; abbreviation?: string };
  organizations?:      Array<{ organization?: string | { _id?: string }; role?: string | { name?: string } }>;
}

export interface DocuBlockEndorsement {
  _id?:      string;
  checked?:  number;
  order?:    number;
  typeSign?: string;
  identity?: { _id?: string; signer?: { _id?: string; firstName?: string; lastName?: string; email?: string } };
}

export interface DocuBlockVersionEntry {
  path?:              string;
  url?:               string;
  file?:              string;
  expirationSign?:    string;
  signatureProgress?: string | number;
  version?:           number;
  number?:            number;
  createdAt?:         string;
  updatedAt?:         string;
  signedPath?:        string;
  certificatePath?:   string;
}

export interface DocuBlockDocument {
  _id:                string;
  name?:              string;
  path?:              string;
  signedPath?:        string;
  certificatePath?:   string;
  certificate?:       string | { path?: string; url?: string };
  state?:             number;
  signatureProgress?: number;
  currentOrder?:      number;
  endorsement?:       DocuBlockEndorsement[];
  versions?:          Array<DocuBlockVersionEntry & { _doc?: DocuBlockVersionEntry }>;
}

const clean = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();

const CALLING_CODE_BY_ISO: Record<string, string> = {
  CO: '57', US: '1', CA: '1', DO: '1', PR: '1',
  ES: '34', MX: '52', PA: '507', EC: '593', PE: '51',
  CL: '56', AR: '54', CR: '506', BR: '55', GB: '44',
  FR: '33', DE: '49', IT: '39', CH: '41', AU: '61',
  AE: '971', BO: '591', PY: '595', UY: '598', VE: '58',
  GT: '502', HN: '504', NI: '505', SV: '503', PT: '351',
  // Abreviaturas propias de DocuBlock y demás países de su lista (2026-11-29).
  UK: '44', RD: '1', NL: '31', BE: '32', AT: '43', PL: '48', TR: '90',
  RO: '40', RU: '7', IL: '972', CN: '86', NZ: '64', AW: '297', CW: '599', BQ: '599',
};

/**
 * '+573022911626' (CO) → '3022911626', '+13139772852' (US) → '3139772852'.
 * DocuBlock pide el celular local sin indicativo; cuando se conoce el país (`countryIso`),
 * retira ese indicativo aunque no sea Colombia.
 */
export function localCellphone(mobile: string, countryIso?: string): string {
  const raw = String(mobile ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (countryIso) {
    const code = CALLING_CODE_BY_ISO[countryIso.trim().toUpperCase()];
    if (code && digits.startsWith(code) && digits.length - code.length >= 7) {
      return digits.slice(code.length);
    }
  }
  return digits.length === 12 && digits.startsWith('57') ? digits.slice(2) : digits;
}

/**
 * Celular para el firmante. Si el indicativo del celular coincide con el país de residencia
 * se manda local (como siempre ha funcionado). Si es de otro país (p. ej. +32 Bélgica con
 * residencia Colombia) se manda con su indicativo, como pide la doc oficial ("+573001112233");
 * sin indicativo DocuBlock le antepone el del país y el enlace llega a un número equivocado.
 */
export function signerCellphone(mobile: string, countryIso?: string): string {
  const raw = String(mobile ?? '').trim();
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  const code = CALLING_CODE_BY_ISO[(countryIso || 'CO').trim().toUpperCase()];
  if (raw.startsWith('+') && code && !digits.startsWith(code)) return `+${digits}`;
  return localCellphone(mobile, countryIso);
}

/** Fecha 'YYYY-MM-DD' (DocuBlock la guarda así); acepta ISO completo. */
const isoDate = (value: unknown) => clean(value).slice(0, 10);

export function buyerEndorsement(
  client: ClientProfile,
  opts: { typeSign: string; iteration: number; principal: boolean; requirePhoto: boolean },
): EndorsementInput {
  const isJuridica = client.personKind === 'juridica';
  const businessName = clean(client.businessName || client.firstNames);
  const identificationRepLegal = clean(client.identificationRepLegal);
  return {
    firstName: clean(client.firstNames),
    lastName: clean(client.lastNames),
    identification: clean(client.identificationNumber),
    reqDocument: opts.requirePhoto,
    expeditionDate: isoDate(client.expeditionDate),
    expeditionCity: clean(client.expeditionCity),
    identificationKind: client.identificationKind,
    email: clean(client.email).toLowerCase(),
    city: clean(client.residenceCity),
    country: clean(client.residenceCountry) || 'Colombia',
    cellphone: localCellphone(client.mobile),
    principalSigner: opts.principal,
    typeSign: opts.typeSign,
    iteration: opts.iteration,
    kindPerson: isJuridica ? 'Persona Juridica' : 'Persona Natural',
    ...(isJuridica && businessName ? { businessName } : {}),
    ...(isJuridica && identificationRepLegal ? { identificationRepLegal } : {}),
  };
}

/** Extrae nombre/texto de un campo que en la API puede venir como string u objeto poblado de Mongoose. */
function fieldText(v: unknown, preferAbbrev = false): string {
  if (typeof v === 'string') return clean(v);
  if (v && typeof v === 'object') {
    const obj = v as { abbreviation?: string; name?: string; _id?: string };
    return clean(preferAbbrev ? (obj.abbreviation ?? obj.name ?? obj._id) : (obj.name ?? obj.abbreviation ?? obj._id));
  }
  return '';
}

const VALID_ID_KINDS = new Set(['CC', 'CE', 'NIT', 'PAS', 'PA', 'PPT', 'TI', 'RUT']);

function normalizeUserIdKind(v: unknown): string {
  const raw = fieldText(v, true).toUpperCase();
  if (VALID_ID_KINDS.has(raw)) return raw === 'PA' ? 'PAS' : raw;
  if (raw.includes('EXTRANJER')) return 'CE';
  if (raw.includes('PASAPORT')) return 'PAS';
  if (raw.includes('NIT')) return 'NIT';
  // Si viene como ObjectId (ej. 661a27059d979c2242a463a5 = CC en DocuBlock) o vacío, usar 'CC'.
  return 'CC';
}

export function userEndorsement(user: DocuBlockUser, opts: { typeSign: string; iteration: number }): EndorsementInput {
  const city = fieldText(user.city);
  const expCity = fieldText(user.expeditionCity) || city;
  return {
    firstName: clean(user.names),
    lastName: clean(user.surNames),
    identification: clean(user.identification),
    reqDocument: false,
    expeditionDate: isoDate(user.expeditionDate),
    expeditionCity: expCity,
    identificationKind: normalizeUserIdKind(user.identificationType),
    email: clean(user.email).toLowerCase(),
    city,
    country: fieldText(user.country) || 'Colombia',
    cellphone: localCellphone(user.phone ?? ''),
    principalSigner: false,
    typeSign: opts.typeSign,
    iteration: opts.iteration,
    kindPerson: 'Persona Natural',
  };
}

/** Qué le falta a un firmante para que DocuBlock lo acepte (se avisa antes de enviar). */
export function missingSignerData(signer: EndorsementInput): string[] {
  const missing: string[] = [];
  if (signer.kindPerson === 'Persona Juridica') {
    if (!signer.firstName && !signer.businessName) missing.push('razón social');
  } else if (!signer.firstName || !signer.lastName) {
    missing.push('nombre completo');
  }
  if (!signer.identification) missing.push('número de documento');
  if (!signer.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(signer.email)) missing.push('correo');
  if (!signer.cellphone) missing.push('celular');
  if (!signer.typeSign) missing.push('tipo de firmante');
  return missing;
}

export const userFullName = (user: DocuBlockUser) => clean(`${user.names ?? ''} ${user.surNames ?? ''}`);

export function userRoleName(user: DocuBlockUser): string {
  const membership = (user.organizations ?? []).find((o) => (typeof o.organization === 'string' ? o.organization : o.organization?._id) === DOCUBLOCK_ORGANIZATION_ID);
  const role = membership?.role;
  return clean(typeof role === 'string' ? role : role?.name);
}

export const isMerakiUser = (user: DocuBlockUser) =>
  (user.organizations ?? []).some((o) => (typeof o.organization === 'string' ? o.organization : o.organization?._id) === DOCUBLOCK_ORGANIZATION_ID);

export interface SignerProgress {
  endorsementId: string;
  name:          string;
  email:         string;
  typeSign:      string;
  order:         number;
  signed:        boolean;
}

export interface DocumentProgress {
  status:    SignatureStatus;
  signers:   SignerProgress[];
  /** Archivo principal candidato en DocuBlock (al terminar, la última versión firmada). */
  fileUrl:   string | null;
  /** URLs candidatas ordenadas de más reciente/firmada a respaldo (evita quedar en versión 1). */
  fileUrls:  string[];
  expiresAt: string | null;
}

function unwrapVersion(entry: DocuBlockVersionEntry & { _doc?: DocuBlockVersionEntry }): DocuBlockVersionEntry {
  return entry._doc ? { ...entry._doc, ...entry } : entry;
}

function versionSortScore(v: DocuBlockVersionEntry, originalIndex: number): number {
  const num = typeof v.version === 'number' ? v.version : typeof v.number === 'number' ? v.number : NaN;
  if (Number.isFinite(num)) return num * 1_000_000_000_000;
  const ts = Date.parse(v.updatedAt || v.createdAt || '');
  if (Number.isFinite(ts)) return ts;
  return originalIndex;
}

function asHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

/** Estado del documento para el CRM a partir de la respuesta de DocuBlock. */
export function documentProgress(doc: DocuBlockDocument, now = new Date()): DocumentProgress {
  const signers: SignerProgress[] = (doc.endorsement ?? []).map((e) => ({
    endorsementId: e.identity?.signer?._id ?? e._id ?? '',
    name: clean(`${e.identity?.signer?.firstName ?? ''} ${e.identity?.signer?.lastName ?? ''}`),
    email: clean(e.identity?.signer?.email),
    typeSign: clean(e.typeSign),
    order: e.order ?? 1,
    signed: e.checked === 1,
  }));

  const rawVersions = (doc.versions ?? []).map((entry, idx) => ({ v: unwrapVersion(entry), idx }));
  const sortedVersions = [...rawVersions].sort((a, b) => versionSortScore(b.v, b.idx) - versionSortScore(a.v, a.idx));
  const latestVersion = sortedVersions[0]?.v ?? rawVersions[rawVersions.length - 1]?.v;
  const expiresAt = latestVersion?.expirationSign ?? rawVersions.find((r) => r.v.expirationSign)?.v.expirationSign ?? null;
  const allSigned = signers.length > 0 && signers.every((s) => s.signed);

  // Si signatureProgress viene explícito en DocuBlock (1 = en firma, 3 = terminado con hoja de firmas),
  // esperamos a signatureProgress === 3 antes de darlo por cerrado para no capturar la v1 antes de que
  // DocuBlock genere la v2 con la hoja de firmas.
  const isCompletedByProgress = doc.signatureProgress === COMPLETED_PROGRESS;
  const isCompleted = doc.signatureProgress === undefined ? allSigned : isCompletedByProgress;

  let status: SignatureStatus;
  if (isCompleted) status = 'firmado';
  else if (expiresAt && new Date(expiresAt).getTime() < now.getTime()) status = 'vencido';
  else if (allSigned || signers.some((s) => s.signed)) status = 'firmado_parcial';
  else status = 'en_firma';

  const certUrl = typeof doc.certificate === 'string'
    ? asHttpUrl(doc.certificate)
    : asHttpUrl(doc.certificate?.url ?? doc.certificate?.path);

  const candidates = [
    ...sortedVersions.flatMap(({ v }) => [asHttpUrl(v.signedPath), asHttpUrl(v.path), asHttpUrl(v.url), asHttpUrl(v.file), asHttpUrl(v.certificatePath)]),
    asHttpUrl(doc.signedPath),
    asHttpUrl(doc.path),
    certUrl,
    asHttpUrl(doc.certificatePath),
    // Respaldo: primero la primera y última versión crudas por si el orden venía invertido sin campo version/fecha
    ...(rawVersions.length ? [asHttpUrl(rawVersions[0].v.path), asHttpUrl(rawVersions[rawVersions.length - 1].v.path)] : []),
  ].filter((u): u is string => Boolean(u));

  const fileUrls = [...new Set(candidates)];

  return { status, signers, fileUrl: fileUrls[0] ?? null, fileUrls, expiresAt };
}

/**
 * Empareja el avance reportado por DocuBlock (`documentProgress().signers`) con los firmantes
 * guardados en el negocio, conservando `docublockSignerId` para poder reenviar invitaciones.
 */
export function mergeSignerProgress(
  signers: DealSignatureSigner[],
  progressSigners: SignerProgress[],
): DealSignatureSigner[] {
  if (!progressSigners.length) return signers;
  return signers.map((s) => {
    // DocuBlock conserva el correo que ya tenía la persona (si estaba registrada por su cédula),
    // así que se empareja por tipo de firmante (único en el documento, salvo "Avalador"), luego por correo o nombre.
    const sameType = progressSigners.filter((p) => placeKey(p.typeSign) === placeKey(s.typeSign));
    const match = (sameType.length === 1 ? sameType[0] : undefined)
      ?? progressSigners.find((p) => p.email && p.email.toLowerCase() === s.email.toLowerCase())
      ?? sameType.find((p) => placeKey(p.name) === placeKey(s.name));
    return match ? { ...s, signed: match.signed, docublockSignerId: match.endorsementId || s.docublockSignerId } : s;
  });
}

// ─── Ciudades y países: deben ir escritos EXACTAMENTE como en DocuBlock ───────
// (SmartHome fallaba con "Ibague" frente a "Ibagué"). Se busca sin tildes ni mayúsculas
// y se envía el nombre de DocuBlock.

export const COLOMBIA_ID = '661a1fb2a0e9e20423fe6cc8';

export interface DocuBlockCity { _id: string; name: string; country: string | { _id?: string } }
export interface DocuBlockCountry { _id: string; name: string; abbreviation?: string }

export const placeKey = (value: unknown) =>
  String(value ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

const cityCountryId = (city: DocuBlockCity) => (typeof city.country === 'string' ? city.country : city.country?._id ?? '');

export interface PlaceMatch { city: string; country: string }

/**
 * Código del país como lo exige create-pdf-base64 en producción: la abreviatura ("CO").
 * Con el nombre ("Colombia") o el id responde "Pais de X no encontrado" (probado 2026-10-29).
 */
export function countryCode(countryName: string | undefined, countries: DocuBlockCountry[]): string {
  const found = countries.find((c) => placeKey(c.name) === placeKey(countryName || 'Colombia'));
  return found?.abbreviation || (countries.find((c) => c._id === COLOMBIA_ID)?.abbreviation ?? 'CO');
}

/**
 * Ciudad de la ficha → nombre exacto de DocuBlock (primero en Colombia). Con nombres
 * repetidos (p. ej. "Sahagun"/"Sahagún") se prefiere el que lleva tilde.
 */
export function matchCity(name: string, cities: DocuBlockCity[], countries: DocuBlockCountry[], countryName?: string): PlaceMatch | null {
  const cleanId = String(name ?? '').trim();
  const byId = /^[a-f0-9]{24}$/i.test(cleanId) ? cities.find((c) => c._id === cleanId) : undefined;
  if (byId) {
    const cid = cityCountryId(byId);
    const country = countries.find((c) => c._id === cid)?.name ?? 'Colombia';
    return { city: byId.name, country };
  }
  const key = placeKey(name);
  if (!key) return null;
  const same = cities.filter((c) => placeKey(c.name) === key);
  if (!same.length) return null;
  const accented = (c: DocuBlockCity) => Number(/[^\u0000-\u007f]/.test(c.name));
  const pick = (list: DocuBlockCity[]) => [...list].sort((a, b) => accented(b) - accented(a))[0];
  // Primero en el país de la ficha (por defecto Colombia), luego en cualquiera.
  const countryId = countries.find((c) => placeKey(c.name) === placeKey(countryName || 'Colombia'))?._id ?? COLOMBIA_ID;
  const inCountry = same.filter((c) => cityCountryId(c) === countryId);
  const city = pick(inCountry.length ? inCountry : same)!;
  const country = countries.find((c) => c._id === cityCountryId(city))?.name ?? 'Colombia';
  return { city: city.name, country };
}

/** Hasta 3 nombres parecidos de DocuBlock para sugerir cuando no hay coincidencia. */
export function suggestCities(name: string, cities: DocuBlockCity[]): string[] {
  const key = placeKey(name);
  if (!key) return [];
  const colombian = cities.filter((c) => cityCountryId(c) === COLOMBIA_ID);
  const hits = colombian.filter((c) => { const k = placeKey(c.name); return k.includes(key) || key.includes(k); });
  return [...new Set(hits.map((c) => c.name))].slice(0, 3);
}
