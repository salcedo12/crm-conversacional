/**
 * Repara los leads a los que pausar la IA (o el traspaso de la IA al asesor) les movió
 * `advisorAssignedAt` a la hora del traspaso. Como esa fecha es el corte del muro de
 * privacidad del chat, el asesor dejaba de ver lo que la IA habló con el cliente.
 *
 * Para cada lead afectado:
 *   firstContactClockAt = advisorAssignedAt actual   (el reloj de primer contacto no cambia)
 *   advisorAssignedAt   = hora real de la asignación (creación o última reasignación automática)
 *
 * Correr SOLO después de desplegar las functions con `firstContactClockAt`: con el código
 * viejo, devolver advisorAssignedAt haría que el lead se reasignara de inmediato.
 *
 *   node scripts/fix_ai_handoff_assigned_at.js            → simulación (no escribe)
 *   node scripts/fix_ai_handoff_assigned_at.js --apply    → aplica los cambios
 */
const admin = require('c:/crm-conversacional/functions/node_modules/firebase-admin');
const sa = require('c:/crm-conversacional/service-account.json');
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
const db = admin.firestore();

const APPLY = process.argv.includes('--apply');
// Un día antes del lanzamiento de la IA (2026-11-10) para cubrir los leads de prueba.
const SINCE = admin.firestore.Timestamp.fromDate(new Date('2026-11-09T00:00:00-05:00'));
const SLACK_MS = 2 * 60_000; // la asignación por turno ocurre segundos después de crear el lead

const ms = (t) => (t && typeof t.toMillis === 'function' ? t.toMillis() : 0);
const fmt = (t) => (ms(t) ? new Date(ms(t)).toLocaleString('es-CO', { timeZone: 'America/Bogota' }) : '—');

async function main() {
  const companies = await db.collection('companies').listDocuments();
  let fixed = 0;
  let skipped = 0;

  for (const companyRef of companies) {
    const leads = await companyRef.collection('leads').where('createdAt', '>=', SINCE).get();
    for (const doc of leads.docs) {
      const lead = doc.data();
      const assignedMs = ms(lead.advisorAssignedAt);
      const createdMs = ms(lead.createdAt);
      if (!assignedMs || !createdMs || lead.firstContactClockAt) continue;

      // Hora real de la asignación: la creación o la última reasignación automática.
      const realAssignedMs = Math.max(createdMs, ms(lead.lastAutoReassignedAt));
      if (assignedMs - realAssignedMs <= SLACK_MS) continue; // no se movió

      const msgs = await doc.ref.collection('messages').orderBy('createdAt', 'asc').get();
      const aiBefore = msgs.docs.some((m) => m.get('senderType') === 'ai' && ms(m.get('createdAt')) < assignedMs);
      if (!aiBefore) continue; // la IA no atendió antes del corte: no es este caso

      const label = `${companyRef.id}/${doc.id} ${lead.name || lead.phone || ''}`.trim();
      const advisorBefore = msgs.docs.some(
        (m) => m.get('senderType') === 'advisor' && ms(m.get('createdAt')) < assignedMs
      );
      if (lead.previousAdvisorId || advisorBefore) {
        // Hubo traslado manual u otro asesor escribió antes: no se sabe la hora real.
        console.log(`OMITIDO  ${label} — traslado manual o asesor previo; revisar a mano`);
        skipped++;
        continue;
      }

      const realAssigned = admin.firestore.Timestamp.fromMillis(realAssignedMs);
      console.log(
        `${APPLY ? 'REPARADO' : 'REPARAR '} ${label} — asignado ${fmt(lead.advisorAssignedAt)} → ${fmt(realAssigned)}`
      );
      if (APPLY) {
        await doc.ref.update({
          firstContactClockAt: lead.advisorAssignedAt,
          advisorAssignedAt: realAssigned,
        });
      }
      fixed++;
    }
  }

  console.log(`\n${APPLY ? 'Reparados' : 'Por reparar'}: ${fixed} · Omitidos: ${skipped}`);
  if (!APPLY && fixed) console.log('Simulación: nada se escribió. Usa --apply para aplicar.');
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(err);
  process.exit(1);
});
