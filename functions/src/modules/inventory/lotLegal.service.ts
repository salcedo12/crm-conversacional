import { HttpsError } from 'firebase-functions/v2/https';
import { logger } from '../../utils/logger';
import { getProjectLegalProfile, normalizeProjectId } from '../deals/legalProfiles';
import { inventoryDb } from './inventory.client';
import { findLotByNumber, lotLegalData, type InventoryLotDoc, type LotLegalData } from './inventory.logic';

/**
 * Matrícula inmobiliaria y ficha catastral del lote, tal como están hoy en la
 * disponibilidad (tour-meraki → "Matrícula y ficha catastral"). Solo la ficha catastral se
 * completa con la del predio matriz.
 *
 * Si la disponibilidad no responde, o el lote no aparece o no tiene matrícula, se
 * detiene: un contrato con la matrícula equivocada es peor que no generarlo.
 */
export async function getLotLegalData(lot: {
  projectId:      string;
  sector:         string;
  lotNumber:      string;
  inventoryLotId?: string;
}): Promise<LotLegalData> {
  const registry = getProjectLegalProfile(lot.projectId)?.registry;
  // Los demás proyectos llevan sus datos registrales escritos en su propio texto.
  if (!registry) return { matricula: '', fichaCatastral: '' };
  let doc: InventoryLotDoc | undefined;
  try {
    const col = inventoryDb().collection('inventario');
    if (lot.inventoryLotId) doc = (await col.doc(lot.inventoryLotId).get()).data() as InventoryLotDoc | undefined;
    if (!doc) {
      const id = normalizeProjectId(lot.projectId);
      const project = INVENTORY_IDS[id] ?? lot.projectId;
      const snap = await col.where('proyecto', '==', project).get();
      doc = findLotByNumber(snap.docs.map((item) => item.data() as InventoryLotDoc), lot.sector, lot.lotNumber);
    }
  } catch (err) {
    logger.error('[LotLegal] No se pudo leer la disponibilidad', { lot, error: String(err) });
    throw new HttpsError('unavailable', 'No se pudo leer la matrícula del lote en la disponibilidad. Intenta de nuevo.');
  }
  const legal = lotLegalData(doc, registry);
  if (!doc) {
    throw new HttpsError('failed-precondition', `El lote ${lot.lotNumber} del sector ${lot.sector} no aparece en la disponibilidad: revisa que el sector y el número estén escritos igual. Sin él no se puede poner la matrícula en la promesa.`);
  }
  if (!String(doc.matricula ?? '').trim()) {
    throw new HttpsError('failed-precondition', `El lote ${lot.lotNumber} del sector ${lot.sector} no tiene matrícula en la disponibilidad. Cárgala en "Matrícula y ficha catastral" y vuelve a generar.`);
  }
  return legal;
}

/** El inventario guarda los proyectos con ñ. */
const INVENTORY_IDS: Record<string, string> = {
  'canon-arizona': 'cañon-arizona',
  'sobre-montanas': 'sobre-montañas',
};
