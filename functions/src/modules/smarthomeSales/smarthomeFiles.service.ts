import { Timestamp } from 'firebase-admin/firestore';
import { db } from '../../lib/admin';

/**
 * Copias (en Firebase Storage) de los archivos que los clientes tenían en SmartHome.
 * Ya no hay conexión con SmartHome: lo copiado es lo que queda (solo consulta).
 *
 * 1 doc por archivo en `smarthomeFiles/{fileId}`; los que quedaron `failed` o
 * `missing` ya no se pueden recuperar.
 */

export const smartHomeFilesCol = (companyId: string) =>
  db.collection('companies').doc(companyId).collection('smarthomeFiles');

export interface SmartHomeFileDoc {
  fileId:       string;
  prospectId:   string;
  moduleId:     string;
  crmProjectId: string;
  title:        string;
  /** missing = SmartHome lo lista pero el archivo ya no existe allá (no se puede recuperar). */
  status:       'copied' | 'failed' | 'missing';
  attempts:     number;
  storagePath?: string;
  fileName?:    string;
  contentType?: string;
  size?:        number;
  lastError?:   string;
  copiedAt?:    Timestamp;
  updatedAt:    Timestamp;
}
