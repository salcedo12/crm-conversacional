import { Timestamp } from 'firebase-admin/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { db } from '../lib/admin';
import { logger } from '../utils/logger';
import { dealsCol } from '../modules/deals/dealAccess';
import type { Deal } from '../modules/deals/deals.types';
import { bogotaDateOffset, findSeparationDueForDate } from '../modules/deals/separationProgress';
import { notifyAdvisorSeparationDueTomorrow } from '../modules/deals/separationReminderNotifier.service';

/**
 * Revisa una empresa y notifica a los asesores de los negocios cuya cuota de separación
 * vence mañana (1 día antes) y aún tienen saldo pendiente sin cubrir con comprobantes.
 */
export async function dispatchCompanySeparationReminders(
  companyId: string,
  targetDate = bogotaDateOffset(1),
): Promise<{ checked: number; notified: number }> {
  const snap = await dealsCol(companyId).get();
  let checked = 0;
  let notified = 0;

  for (const doc of snap.docs) {
    const deal = { id: doc.id, ...doc.data() } as Deal;
    if (deal.status === 'anulado' || !deal.plan || !deal.advisorId) continue;
    checked += 1;

    const due = findSeparationDueForDate(deal, targetDate);
    if (!due) continue;

    const markerRef = doc.ref.collection('separationReminders').doc(targetDate);
    const markerSnap = await markerRef.get();
    if (markerSnap.exists) continue;

    try {
      const delivery = await notifyAdvisorSeparationDueTomorrow({ companyId, deal, due });
      await markerRef.set({
        dueDate: targetDate,
        advisorId: deal.advisorId,
        pendingForDate: due.pendingForDate,
        paidTotal: due.paidTotal,
        requiredTotal: due.requiredTotal,
        ...delivery,
        sentAt: Timestamp.now(),
      });
      notified += 1;
    } catch (err) {
      logger.error('[SeparationReminders] Error enviando recordatorio de separación', {
        companyId,
        dealId: deal.id,
        dueDate: targetDate,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { checked, notified };
}

/**
 * Cron diario a las 8:05 AM (hora Colombia): avisa 1 día antes al asesor cuando un negocio
 * tiene un pago de separación próximo a vencer y aún tiene saldo pendiente.
 */
export const processSeparationReminders = onSchedule(
  {
    schedule: '5 8 * * *',
    timeZone: 'America/Bogota',
    region: 'us-central1',
    timeoutSeconds: 180,
    memory: '512MiB',
  },
  async () => {
    const targetDate = bogotaDateOffset(1);
    const companiesSnap = await db.collection('companies').get();
    let totalChecked = 0;
    let totalNotified = 0;

    for (const compDoc of companiesSnap.docs) {
      try {
        const res = await dispatchCompanySeparationReminders(compDoc.id, targetDate);
        totalChecked += res.checked;
        totalNotified += res.notified;
      } catch (err) {
        logger.error('[SeparationReminders] Error procesando compañía', {
          companyId: compDoc.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    logger.info('[SeparationReminders] Ejecución diaria completada', {
      targetDate,
      totalChecked,
      totalNotified,
    });
  },
);
