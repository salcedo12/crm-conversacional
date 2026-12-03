/**
 * Lotes que quedaron VENDIDOS en SmartHome (copia histórica de solo consulta en
 * `smarthomeSales`). Ya no hay conexión con SmartHome: aquí solo quedan los tipos
 * y las reglas que usa la pantalla de consulta (ventas de prueba ocultas y carga
 * manual de soportes en lotes autorizados).
 */

/**
 * Ventas de prueba que quedaron en SmartHome como vendidas. Se ocultan por
 * defecto; un admin puede mostrarlas u ocultar otras (campo `ignored` del doc).
 */
export const DEFAULT_IGNORED_PROSPECT_IDS = new Set([
  '4a8f4248-a440-4496-8587-5e84f8516686', // CRISITA — Aldea 1 Gavilán, Sobre Montañas
  '6a79ea7c-ca55-46d9-aafb-4ee580a3493b', // CHESPIRITO GONZALEZ — Lote 02 Valle de Aburrá, Llano Grande
]);

export interface SmartHomeSaleDoc {
  moduleId:             string;
  smartHomeProjectCode: string;
  smartHomeProjectId:   string;
  crmProjectId:         string;
  sector:               string;
  lotNumber:            string;
  lotName:              string;
  areaM2:               number;
  unitStatus:           number;
  unitStatusLabel:      string;
  prospectId:           string;
  customerId:           string;
  buyerName:            string;
  identificationNumber: string;
  mobileNumber:         string;
  email:                string;
  city:                 string;
  value:                number;
  deposit:              number;
  saleCycleName:        string;
  stageName:            string;
  ownerId:              string;
  advisorName:          string;
  createdDate:          string | null;
  closeDate:            string | null;
  /**
   * Archivos del cliente. Si el lote no tiene propios pero el mismo comprador
   * subió soportes en otro de sus lotes, se muestran esos: `prospectId` es el
   * registro que los tiene (para descargarlos) y `fromLot` de qué lote vienen.
   */
  files:                SmartHomeSaleFile[];
  /** Estado del mismo lote en la disponibilidad (VENDIDO, DISPONIBLE, TRAMITE…); null si no está. */
  inventoryStatus?:     string | null;
  inventoryMatch?:      InventoryMatch;
}

// ─── Cruce con la disponibilidad ──────────────────────────────────────────────
// Se empareja por sector + número de lote: los códigos no sirven (Laguna y Río
// Claro no lo traen en SmartHome y Arizona 1/2 usan códigos cortos repetidos).

const SECTOR_ALIAS: Record<string, string> = { HTAMARINDO: 'HATICOTAMARINDO' };

function sectorKey(sector: unknown): string {
  const key = plain(sector)
    .replace(/-\s*(LLANO GRANDE|GRAND ARIZONA|CANON DE ARIZONA)\s*$/, '')
    .replace(/\s+ARIZONA\s*[12]\s*$/, '')
    .replace(/[^A-Z]/g, '');
  return SECTOR_ALIAS[key] ?? key;
}

/** "07B" → "7B" (el 7 y el 7B son lotes distintos). */
function lotNumberKey(value: unknown): string {
  return plain(value).replace(/[^0-9A-Z]/g, '').replace(/^0+(?=\d)/, '');
}

/**
 * Clave común entre los dos sistemas. Sobre Montañas va solo por número: sus
 * sectores se escriben distinto en cada lado ("AVEJA CACATUA"…).
 */
export function inventoryKey(sector: unknown, number: unknown): string {
  const sec = sectorKey(sector);
  return `${sec === 'SOBREMONTANAS' ? 'SOBREMONTANAS' : sec}|${lotNumberKey(number)}`;
}

/** Cómo quedó el lote frente a la disponibilidad (inventario de tour-meraki). */
export type InventoryMatch = 'ok' | 'mismatch' | 'missing';

export interface SmartHomeSaleFile {
  id:          string;
  title:       string;
  prospectId?: string;
  fromLot?:    string;
}

export type SmartHomeExtraFileCategory =
  | 'separation_payment'
  | 'buyer_identification'
  | 'benefit_authorization'
  | 'other';

export interface SmartHomeExtraFile {
  id:             string;
  title:          string;
  fileName:       string;
  contentType:    string;
  size:           number;
  category:       SmartHomeExtraFileCategory;
  paymentAmount?: number;
  paymentDate?:   string;
  note?:          string;
  uploadedAtMs:   number;
  uploadedByUid:  string;
  uploadedByName: string;
}

/**
 * Lotes vendidos en SmartHome habilitados para subir soportes pendientes
 * (p. ej. cuotas faltantes de separación o documentos del comprador) directo en el CRM.
 */
const MANUAL_UPLOAD_ALLOWED_LOTS = new Set([
  'laguna-mar|MARSANTORINI|61',
  'laguna-mar|MARSANTORINI|257',
  'laguna-mar|MARSANTORINI|258',
  'laguna-mar|MARSANTORINI|7B',
  'laguna-mar|MARCANARIAS|28',
  'laguna-mar|MARCANARIAS|135',
  'laguna-mar|MARCANARIAS|26',
  'canon-arizona|LOSANGELES|1',
  'canon-arizona|TEXAS|25',
  'llano-grande|SANANTONIO|41',
]);

export function smartHomeManualUploadLotKey(
  sale: Pick<SmartHomeSaleDoc, 'crmProjectId' | 'sector' | 'lotNumber' | 'lotName'>,
): string {
  const project = plain(sale.crmProjectId).toLowerCase().replace(/[^a-z0-9-]+/g, '');
  const lotKey = inventoryKey(sale.sector, clean(sale.lotNumber) || sale.lotName);
  return `${project}|${lotKey}`;
}

export function isSmartHomeManualUploadAllowed(
  sale: Pick<SmartHomeSaleDoc, 'crmProjectId' | 'sector' | 'lotNumber' | 'lotName'>,
): boolean {
  return MANUAL_UPLOAD_ALLOWED_LOTS.has(smartHomeManualUploadLotKey(sale));
}

const clean = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();
const plain = (value: unknown) => clean(value).normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();

