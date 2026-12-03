import { db } from '../../lib/admin';

/**
 * Lotes vendidos que se copiaron de SmartHome (SOLO CONSULTA).
 *
 * Ya no hay conexión con SmartHome (se terminó la licencia en dic-2026): la
 * colección `smarthomeSales` es la última copia que hizo la sincronización y no
 * se vuelve a actualizar. Se conserva para consultar ventas y archivos históricos.
 */

export const smartHomeSalesCol = (companyId: string) =>
  db.collection('companies').doc(companyId).collection('smarthomeSales');
export const smartHomeSalesStateRef = (companyId: string) =>
  db.collection('companies').doc(companyId).collection('syncState').doc('smarthomeSales');

/** La empresa tenía SmartHome (flag `smartHomeEnabled`): solo entonces hay historial que mostrar. */
export async function smartHomeEnabledForCompany(companyId: string): Promise<boolean> {
  const snap = await db.collection('companies').doc(companyId).get();
  return snap.data()?.smartHomeEnabled === true;
}

/**
 * Usuario de SmartHome del asesor, tal como quedó guardado en su perfil
 * (`smartHomeUserId`) cuando había conexión. Con él se filtran "sus" ventas
 * históricas. Sin conexión ya no se puede emparejar a nadie nuevo.
 */
export async function resolveOwnerId(companyId: string, advisorUid: string): Promise<{ ownerId: string | null }> {
  const userSnap = await db.collection('companies').doc(companyId).collection('users').doc(advisorUid).get();
  const ownerId = (userSnap.data() as { smartHomeUserId?: string } | undefined)?.smartHomeUserId;
  return { ownerId: ownerId || null };
}
