import { httpsCallable } from 'firebase/functions';
import { functions } from '@/config/firebase';

/** Lotes vendidos en SmartHome (copia diaria en el CRM; ver syncSmartHomeSales en functions). */

export type SmartHomeExtraFileCategory =
  | 'separation_payment'
  | 'buyer_identification'
  | 'benefit_authorization'
  | 'other';

export interface SmartHomeSaleFileItem {
  id: string;
  title: string;
  copied: boolean;
  missing?: boolean;
  fromLot?: string;
  manual?: boolean;
  category?: SmartHomeExtraFileCategory;
  paymentAmount?: number;
  paymentDate?: string;
  note?: string;
  uploadedAtMs?: number;
  uploadedByName?: string;
}

export interface SmartHomeSale {
  id: string;                    // moduleId de SmartHome
  smartHomeProjectCode: string;
  smartHomeProjectId: string;
  crmProjectId: string;          // laguna-mar, cañon-arizona, llano-grande, sobre-montañas, rio-claro
  sector: string;
  lotNumber: string;
  lotName: string;
  areaM2: number;
  unitStatusLabel: string;
  prospectId: string;
  buyerName: string;
  identificationNumber: string;
  mobileNumber: string;
  email: string;
  city: string;
  value: number;
  deposit: number;
  saleCycleName: string;
  stageName: string;
  ownerId: string;
  advisorName: string;
  createdDate: string | null;
  closeDate: string | null;
  /**
   * copied = ya hay copia en el Storage del CRM (se descarga sin SmartHome).
   * missing = SmartHome lo lista pero el archivo ya no existe allá (no se puede recuperar).
   * fromLot = el archivo se subió en otro lote del mismo comprador.
   * manual = soporte cargado directamente en el CRM para este lote.
   */
  files: SmartHomeSaleFileItem[];
  allowManualUpload?: boolean;
  ignored: boolean;
  syncedAt: number | null;
  /** Estado del mismo lote en la disponibilidad (VENDIDO, DISPONIBLE, TRAMITE…); null si no está. */
  inventoryStatus?: string | null;
  /** ok = vendido en ambos · mismatch = la disponibilidad no lo da por vendido · missing = no está en la disponibilidad. */
  inventoryMatch?: 'ok' | 'mismatch' | 'missing';
}

/** Lote que la disponibilidad da por vendido pero en SmartHome sigue sin vender. */
export interface InventoryOnlySale {
  crmProjectId: string;
  sector: string;
  lotNumber: string;
  lotName: string;
  smartHomeStatus: string;
}

export interface SmartHomeSalesResult {
  enabled: boolean;
  sales: SmartHomeSale[];
  lastSyncAt: number | null;
  inventoryCheckedAt: number | null;
  inventoryOnly: InventoryOnlySale[];
}

const _list = httpsCallable<{ companyId: string }, SmartHomeSalesResult>(functions, 'listSmartHomeSales');
export interface SmartHomeSyncResult {
  total: number;
  removed: number;
  /** Proyectos que SmartHome no respondió (sus ventas quedan como estaban). */
  failedProjects: string[];
  files: { copied: number; failed: number; remaining: number };
}

// La sync puede tardar varios minutos (SmartHome lento + copia de archivos): el
// SDK corta a los 70 s por defecto.
const _sync = httpsCallable<{ companyId: string }, SmartHomeSyncResult>(functions, 'syncSmartHomeSalesNow', { timeout: 540_000 });
const _download = httpsCallable<
  { companyId: string; fileId: string },
  { fileName: string; contentType: string; base64: string }
>(functions, 'downloadSmartHomeFile');
const _ignore = httpsCallable<{ companyId: string; moduleId: string; ignored: boolean }, { ok: true }>(functions, 'setSmartHomeSaleIgnored');

const _uploadExtraFile = httpsCallable<
  {
    companyId: string;
    moduleId: string;
    category: SmartHomeExtraFileCategory;
    fileName: string;
    contentType: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';
    base64: string;
    paymentAmount?: number;
    paymentDate?: string;
    note?: string;
  },
  { file: SmartHomeSaleFileItem }
>(functions, 'uploadSmartHomeSaleFile', { timeout: 120_000 });

const _deleteExtraFile = httpsCallable<
  { companyId: string; moduleId: string; fileId: string },
  { ok: true }
>(functions, 'deleteSmartHomeSaleExtraFile');

export interface SandboxBuyerInput {
  personKind:           'natural' | 'juridica';
  firstNames:           string;
  lastNames:            string;
  identificationKind:   'CC' | 'CE' | 'NIT' | 'PAS' | 'PPT' | 'TI';
  identificationNumber: string;
  expeditionCity:       string;
  expeditionCountry?:    string;
  expeditionDate:       string;
  maritalStatus?:       'soltero' | 'casado' | 'union_libre' | 'divorciado' | 'viudo' | 'separado';
  residenceCity:        string;
  residenceCountry?:    string;
  address:              string;
  mobile:               string;
  email:                string;
}

/** Datos del contrato de prueba (los mismos sirven para preventa y promesa). */
export interface SandboxInput {
  advisorName: string;
  issuedDate?: string;
  lot: {
    projectId: string;
    sector:    string;
    lotNumber: string;
    lotCode:   string;
    areaM2:    number;
    corner:    boolean;
  };
  buyers: SandboxBuyerInput[];
  plan: {
    landValue:  number;
    termMonths: number;
    benefit:    number;
    severance:  { fundName: string; amount: number } | null;
    rows:       Array<{ kind: 'separacion' | 'ordinaria' | 'extraordinaria' | 'bono'; count: number; amount: number; firstDate: string }>;
    referredBy?: string;
    notes?:      string;
  };
  /** Permite replicar un contrato real cuyo plan no cuadra. */
  allowUnbalanced?: boolean;
}

export type TestDocKind = 'preventa' | 'promesa';

export interface GenerateSmartHomeTestDocInput extends SandboxInput {
  companyId: string;
  kind:      TestDocKind;
  format:    'pdf' | 'docx';
}

/** Preventa y promesa de prueba guardadas en la tarjeta de una venta. */
export interface SmartHomeTestDocs {
  moduleId:   string;
  input:      SandboxInput;
  difference: number;
  files:      Array<{ kind: TestDocKind; fileName: string; hasPdf: boolean }>;
  updatedAt:  number | null;
  byName:     string;
}

const _saveTestDocs = httpsCallable<SandboxInput & { companyId: string; moduleId: string }, { ok: true; difference: number }>(functions, 'saveSmartHomeTestDocs', { timeout: 180_000 });
const _listTestDocs = httpsCallable<{ companyId: string }, { docs: SmartHomeTestDocs[] }>(functions, 'listSmartHomeTestDocs');
const _downloadTestDoc = httpsCallable<
  { companyId: string; moduleId: string; kind: TestDocKind; format: 'pdf' | 'docx' },
  { fileName: string; mimeType: string; base64: string }
>(functions, 'downloadSmartHomeTestDoc');

export async function saveSmartHomeTestDocs(companyId: string, moduleId: string, input: SandboxInput): Promise<void> {
  await _saveTestDocs({ companyId, moduleId, ...input });
}

export async function listSmartHomeTestDocs(companyId: string): Promise<SmartHomeTestDocs[]> {
  return (await _listTestDocs({ companyId })).data.docs;
}

export async function fetchSmartHomeTestDoc(companyId: string, moduleId: string, kind: TestDocKind, format: 'pdf' | 'docx'): Promise<SmartHomeFileBlob> {
  const { fileName, mimeType, base64 } = (await _downloadTestDoc({ companyId, moduleId, kind, format })).data;
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return { blob: new Blob([bytes], { type: mimeType }), fileName, contentType: mimeType, kind: previewKind(mimeType, fileName) };
}

const _generateTestDoc = httpsCallable<
  GenerateSmartHomeTestDocInput,
  { fileName: string; mimeType: string; base64: string }
>(functions, 'generateSmartHomeTestDocument', { timeout: 120_000 });

export async function generateSmartHomeTestDocument(input: GenerateSmartHomeTestDocInput): Promise<SmartHomeFileBlob> {
  const { fileName, mimeType, base64 } = (await _generateTestDoc(input)).data;
  const kind = previewKind(mimeType, fileName);
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return { blob: new Blob([bytes], { type: mimeType }), fileName, contentType: mimeType, kind };
}

export async function listSmartHomeSales(companyId: string): Promise<SmartHomeSalesResult> {
  return (await _list({ companyId })).data;
}

export async function syncSmartHomeSalesNow(companyId: string): Promise<SmartHomeSyncResult> {
  return (await _sync({ companyId })).data;
}

export interface SmartHomeFileBlob {
  blob: Blob;
  fileName: string;
  contentType: string;
  /** image = se ve en <img>, pdf = en <iframe>; other = solo descarga. */
  kind: 'image' | 'pdf' | 'other';
}

const IMAGE_EXT = /\.(jpe?g|jfif|png|gif|webp|bmp|heic)$/i;

function previewKind(contentType: string, fileName: string): SmartHomeFileBlob['kind'] {
  if (contentType === 'application/pdf' || /\.pdf$/i.test(fileName)) return 'pdf';
  if (contentType.startsWith('image/') || IMAGE_EXT.test(fileName)) return 'image';
  return 'other';
}

/** Trae la copia del CRM de un archivo de SmartHome (para verla o descargarla). */
export async function fetchSmartHomeFile(companyId: string, fileId: string): Promise<SmartHomeFileBlob> {
  const { fileName, contentType, base64 } = (await _download({ companyId, fileId })).data;
  const kind = previewKind(contentType, fileName);
  // Los .jfif llegan a veces con un tipo genérico: el navegador solo los muestra como image/jpeg.
  const type = kind === 'image' && !contentType.startsWith('image/') ? 'image/jpeg' : kind === 'pdf' ? 'application/pdf' : contentType;
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return { blob: new Blob([bytes], { type }), fileName, contentType: type, kind };
}

export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Descarga la copia del CRM de un archivo de SmartHome. */
export async function downloadSmartHomeFile(companyId: string, fileId: string): Promise<void> {
  const file = await fetchSmartHomeFile(companyId, fileId);
  saveBlob(file.blob, file.fileName);
}

export async function setSmartHomeSaleIgnored(companyId: string, moduleId: string, ignored: boolean): Promise<void> {
  await _ignore({ companyId, moduleId, ignored });
}

type AllowedMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';

const EXTRA_MIME_BY_EXT: Record<string, AllowedMime> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  pdf: 'application/pdf',
};

function resolveExtraContentType(file: File): AllowedMime {
  if (file.type === 'image/jpeg' || file.type === 'image/png' || file.type === 'image/webp' || file.type === 'application/pdf') {
    return file.type;
  }
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const mapped = EXTRA_MIME_BY_EXT[ext];
  if (mapped) return mapped;
  throw new Error('Formato no permitido. Sube un archivo PDF, JPG, PNG o WEBP.');
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('No se pudo leer el archivo seleccionado.'));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      if (comma < 0) return reject(new Error('Contenido inválido del archivo.'));
      resolve(result.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

export async function uploadSmartHomeSaleFile(input: {
  companyId: string;
  moduleId: string;
  category: SmartHomeExtraFileCategory;
  file: File;
  paymentAmount?: number;
  paymentDate?: string;
  note?: string;
}): Promise<SmartHomeSaleFileItem> {
  if (input.file.size > 10 * 1024 * 1024) {
    throw new Error('El archivo debe pesar máximo 10 MB.');
  }
  const contentType = resolveExtraContentType(input.file);
  const base64 = await fileToBase64(input.file);
  const { file } = (await _uploadExtraFile({
    companyId: input.companyId,
    moduleId: input.moduleId,
    category: input.category,
    fileName: input.file.name,
    contentType,
    base64,
    ...(input.paymentAmount ? { paymentAmount: input.paymentAmount } : {}),
    ...(input.paymentDate ? { paymentDate: input.paymentDate } : {}),
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
  })).data;
  return file;
}

export async function deleteSmartHomeSaleExtraFile(companyId: string, moduleId: string, fileId: string): Promise<void> {
  await _deleteExtraFile({ companyId, moduleId, fileId });
}

/** Gestor de archivos del cliente en SmartHome (requiere sesión iniciada en SmartHome). */
export function smartHomeFilesUrl(sale: Pick<SmartHomeSale, 'smartHomeProjectId' | 'prospectId'>): string {
  return `https://smart-home.com.co/FileManagerModal.aspx?projectId=${encodeURIComponent(sale.smartHomeProjectId)}&prospectId=${encodeURIComponent(sale.prospectId)}`;
}
