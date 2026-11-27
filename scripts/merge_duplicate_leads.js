/**
 * Une un lead duplicado dentro del original: copia sus mensajes (mismos IDs), pasa el
 * teléfono si el original no tiene, actualiza las fechas de último mensaje, deja una
 * nota en el chat y borra el duplicado. Antes de escribir guarda un respaldo JSON.
 *
 * Los mensajes entrantes copiados van con aiProcessed:true para que el trigger no
 * mande push al asesor ni cancele seguimientos (ya pasaron).
 *
 *   node scripts/merge_duplicate_leads.js <companyId> <leadOriginal> <leadDuplicado> <carpetaRespaldo>           → simulación
 *   node scripts/merge_duplicate_leads.js <companyId> <leadOriginal> <leadDuplicado> <carpetaRespaldo> --apply   → aplica
 */
const fs = require('fs');
const path = require('path');
process.env.GOOGLE_APPLICATION_CREDENTIALS = 'c:/crm-conversacional/service-account.json';
const admin = require('c:/crm-conversacional/functions/node_modules/firebase-admin');
const sa = require('c:/crm-conversacional/service-account.json');
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });
// Antes de usar Firestore: lib/admin llama db.settings(), que falla si ya se usó.
const { computeStatsFromMessages } = require('c:/crm-conversacional/functions/lib/modules/leads/leadStats.service.js');
const db = admin.firestore();
const { Timestamp, FieldValue } = admin.firestore;

const [companyId, keepId, dupId, backupDir] = process.argv.slice(2);
const APPLY = process.argv.includes('--apply');
if (!companyId || !keepId || !dupId || !backupDir) {
  console.error('Uso: node scripts/merge_duplicate_leads.js <companyId> <leadOriginal> <leadDuplicado> <carpetaRespaldo> [--apply]');
  process.exit(1);
}

const ms = (t) => (t && typeof t.toMillis === 'function' ? t.toMillis() : 0);
const later = (a, b) => (ms(a) >= ms(b) ? a : b);
const toJson = (v) => JSON.parse(JSON.stringify(v, (_k, x) =>
  x && typeof x === 'object' && typeof x.toDate === 'function' ? { __ts: x.toDate().toISOString() } : x));

async function main() {
  const leads = db.collection('companies').doc(companyId).collection('leads');
  const keepRef = leads.doc(keepId);
  const dupRef = leads.doc(dupId);
  const [keepSnap, dupSnap] = await Promise.all([keepRef.get(), dupRef.get()]);
  if (!keepSnap.exists || !dupSnap.exists) throw new Error('No existe uno de los dos leads.');
  const keep = keepSnap.data();
  const dup = dupSnap.data();

  const subcols = (await dupRef.listCollections()).map((c) => c.id);
  if (subcols.some((c) => c !== 'messages')) {
    throw new Error(`El duplicado tiene otras subcolecciones (${subcols.join(', ')}); unir a mano.`);
  }
  const dupMsgs = (await dupRef.collection('messages').orderBy('createdAt', 'asc').get()).docs;
  const keepMsgIds = new Set((await keepRef.collection('messages').select().get()).docs.map((d) => d.id));
  const clash = dupMsgs.filter((m) => keepMsgIds.has(m.id));
  if (clash.length) throw new Error(`IDs de mensaje repetidos: ${clash.map((m) => m.id).join(', ')}`);

  const takePhone = !keep.phone && dup.phone;
  const patch = {
    ...(takePhone ? { phone: dup.phone, normalizedPhone: dup.normalizedPhone, ...(dup.phoneTail ? { phoneTail: dup.phoneTail } : {}) } : {}),
    lastMessageAt: later(keep.lastMessageAt, dup.lastMessageAt),
    lastMessageText: ms(dup.lastMessageAt) > ms(keep.lastMessageAt) ? dup.lastMessageText : keep.lastMessageText,
    ...(dup.lastInboundAt ? { lastInboundAt: later(keep.lastInboundAt, dup.lastInboundAt) } : {}),
    ...(dup.lastAdvisorMessageAt ? { lastAdvisorMessageAt: later(keep.lastAdvisorMessageAt, dup.lastAdvisorMessageAt) } : {}),
    updatedAt: Timestamp.now(),
  };

  console.log(`Original:  ${keepId} ${keep.name} tel="${keep.phone || ''}" (${keepMsgIds.size} mensajes)`);
  console.log(`Duplicado: ${dupId} ${dup.name} tel="${dup.phone || ''}" (${dupMsgs.length} mensajes)`);
  console.log(`Teléfono para el original: ${takePhone ? dup.phone : '(se conserva el suyo)'}`);
  console.log('Último mensaje:', patch.lastMessageAt.toDate().toISOString(), '|', String(patch.lastMessageText || '').slice(0, 60));
  if (!APPLY) {
    console.log('\nSimulación: nada se escribió. Usa --apply para aplicar.');
    return;
  }

  // 1) Respaldo completo del duplicado.
  fs.mkdirSync(backupDir, { recursive: true });
  const backupFile = path.join(backupDir, `lead_${dupId}_antes_de_unir.json`);
  fs.writeFileSync(backupFile, JSON.stringify({
    companyId, lead: { id: dupId, ...toJson(dup) },
    messages: dupMsgs.map((m) => ({ id: m.id, ...toJson(m.data()) })),
  }, null, 2));
  console.log('Respaldo:', backupFile);

  // 2) Copiar mensajes al original (mismos IDs).
  for (const m of dupMsgs) {
    const data = m.data();
    await keepRef.collection('messages').doc(m.id).set({
      ...data,
      leadId: keepId,
      ...(data.direction === 'inbound' ? { aiProcessed: true } : {}),
      metadata: { ...(data.metadata || {}), mergedFromLeadId: dupId },
    });
  }

  // 3) Datos del original + nota en el chat.
  await keepRef.update(patch);
  if (takePhone && dup.normalizedPhone) {
    await db.collection('companies').doc(companyId).collection('leadIndex')
      .doc(`phone_${dup.normalizedPhone}`).set({ leadId: keepId, createdAt: Timestamp.now() });
  }
  await keepRef.collection('messages').add({
    companyId, leadId: keepId, direction: 'outbound', senderType: 'system', channel: 'whatsapp', status: 'sent',
    content: `🔗 Chat unido: se trajeron ${dupMsgs.length} mensajes del WhatsApp del asesor que habían quedado en un lead duplicado${takePhone ? ` y se guardó el número ${dup.phone}` : ''}.`,
    aiProcessed: true,
    createdAt: Timestamp.now(),
  });

  // 4) Borrar el duplicado (mensajes y documento).
  const batch = db.batch();
  dupMsgs.forEach((m) => batch.delete(m.ref));
  batch.delete(dupRef);
  await batch.commit();
  console.log(`Unidos ${dupMsgs.length} mensajes y borrado el duplicado.`);

  // 5) Recalcular los contadores del lead cuando los triggers terminen.
  await new Promise((r) => setTimeout(r, 30_000));
  const all = (await keepRef.collection('messages').orderBy('createdAt', 'asc').get()).docs.map((d) => d.data());
  await keepRef.update({ stats: { ...computeStatsFromMessages(all), updatedAt: Timestamp.now() } });
  console.log('Contadores del lead recalculados.');
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(err);
  process.exit(1);
});
