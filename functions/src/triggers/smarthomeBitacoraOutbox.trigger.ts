import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { FieldValue } from 'firebase-admin/firestore';
import { logger } from '../utils/logger';
import { leadsRepository } from '../modules/leads/leads.repository';
import { postLeadSmartHomeBitacora } from '../modules/smarthome/smarthomeEvents.service';

/**
 * Envía a SmartHome, en segundo plano, las bitácoras que encolan los callables
 * (p. ej. updateLead) en `companies/{c}/leads/{l}/smarthomeOutbox`.
 *
 * Por qué existe: ubicar el prospecto en SmartHome barre TODO el BI por páginas
 * (findSmartHomeBiProspectsByPhone) y, si el lead no está en SmartHome, puede
 * tardar 30+ s. Hacerlo dentro del callable dejaba al asesor con un 504 aunque
 * el lead SÍ se había guardado. Aquí no hay nadie esperando la respuesta.
 *
 * Lee el lead fresco (ya con el teléfono/campos actualizados) y deja el
 * resultado en el mismo documento: sent | no_prospect | failed.
 */
export const onSmartHomeBitacoraOutbox = onDocumentCreated(
  {
    document:       'companies/{companyId}/leads/{leadId}/smarthomeOutbox/{entryId}',
    region:         'us-central1',
    timeoutSeconds: 180,
  },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const entry = snap.data() as { content?: string; status?: string };
    if (entry.status && entry.status !== 'pending') return;

    const { companyId, leadId } = event.params;
    const content = String(entry.content ?? '').trim();
    if (!content) {
      await snap.ref.update({ status: 'failed', error: 'sin contenido', processedAt: FieldValue.serverTimestamp() });
      return;
    }

    try {
      const lead = await leadsRepository.findById(companyId, leadId);
      if (!lead) {
        await snap.ref.update({ status: 'failed', error: 'lead no encontrado', processedAt: FieldValue.serverTimestamp() });
        return;
      }

      const posted = await postLeadSmartHomeBitacora({ ...lead, companyId, id: leadId }, content);
      await snap.ref.update({
        status:      posted ? 'sent' : 'no_prospect',
        processedAt: FieldValue.serverTimestamp(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // warn (no error): un fallo puntual de SmartHome no debe disparar la alerta de Cloud.
      logger.warn('[smartHome] No se pudo enviar bitácora encolada', { companyId, leadId, error: message });
      await snap.ref.update({ status: 'failed', error: message.slice(0, 300), processedAt: FieldValue.serverTimestamp() })
        .catch(() => { /* noop */ });
    }
  }
);
