/**
 * Carga el respaldo de SmartHome (backups/smarthome-<fecha>/) como ARCHIVO HISTÓRICO
 * de solo consulta en Firestore:
 *
 *   companies/{c}/smarthomeArchive/{prospectId}               → datos del prospecto (BI)
 *   companies/{c}/smarthomeArchive/{prospectId}/events/{id}   → bitácora con su FECHA ORIGINAL
 *
 * Reglas (para no afectar el seguimiento actual):
 *  - NO escribe en `leads` ni en sus notas/bitácoras/fichas, ni en lastFollowUpAt,
 *    smartHomeLastBitacoraAt, advisorAssignedAt ni ningún campo que usen los informes.
 *  - Cada evento conserva la fecha de SmartHome (hora Bogotá). `archivedAt` es la
 *    fecha FIJA del respaldo, no "ahora": volver a correr el script no hace que
 *    nada parezca reciente.
 *  - Idempotente: ids deterministas (prospectId / eventId) → re-correr sobrescribe
 *    lo mismo, no duplica.
 *
 * Uso:
 *   Emulador:   set FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 && node scripts/smarthome-rescue/import-archive.cjs --project demo-crm-local [--limit 200]
 *   Producción: node scripts/smarthome-rescue/import-archive.cjs --prod   (usa service-account.json)
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const admin = require('../../functions/node_modules/firebase-admin');

const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const PROD = args.includes('--prod');
const COMPANY_ID = arg('--company', 'grupo_meraki_real');
const LIMIT = Number(arg('--limit', '0')) || 0;
const BACKUP_DATE = arg('--date', '2026-11-28');
const DIR = path.resolve(__dirname, '../../backups', `smarthome-${BACKUP_DATE}`);

if (PROD) {
  if (process.env.FIRESTORE_EMULATOR_HOST) throw new Error('--prod con FIRESTORE_EMULATOR_HOST definido: aborto por seguridad');
  admin.initializeApp({ credential: admin.credential.cert(require('../../service-account.json')) });
} else {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Sin --prod se exige FIRESTORE_EMULATOR_HOST (emulador)');
  admin.initializeApp({ projectId: arg('--project', 'demo-crm-local') });
}
const db = admin.firestore();
const { Timestamp } = admin.firestore;

/** SmartHome entrega fechas sin zona en hora de Bogotá (UTC-5). */
function shDate(value) {
  const s = String(value ?? '').trim();
  if (!s || s.startsWith('0001')) return null;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}-05:00`;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Timestamp.fromMillis(t) : null;
}
const phoneKey = (v) => String(v ?? '').replace(/\D/g, '').slice(-10);
const lower = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

const ARCHIVED_AT = Timestamp.fromDate(new Date(`${BACKUP_DATE}T12:00:00-05:00`));

class Writer {
  constructor() { this.batch = db.batch(); this.n = 0; this.total = 0; }
  async set(ref, data) {
    this.batch.set(ref, data);
    if (++this.n >= 400) await this.flush();
  }
  async flush() {
    if (!this.n) return;
    await this.batch.commit();
    this.total += this.n;
    this.batch = db.batch();
    this.n = 0;
  }
}

async function main() {
  const users = JSON.parse(fs.readFileSync(path.join(DIR, 'usuarios.json'), 'utf8'));
  const userName = new Map((users.users ?? users.user ?? []).map((u) => [u.userId, `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim()]));

  // Prospectos BI agrupados por prospectId (11 aparecen con 2 módulos).
  const bi = JSON.parse(fs.readFileSync(path.join(DIR, 'prospectos-bi.json'), 'utf8'));
  const byProspect = new Map();
  for (const r of bi) {
    const id = r.ProspectId;
    if (!id) continue;
    if (!byProspect.has(id)) byProspect.set(id, []);
    byProspect.get(id).push(r);
  }

  const col = db.collection('companies').doc(COMPANY_ID).collection('smarthomeArchive');
  const w = new Writer();
  let prospects = 0, events = 0, skippedEvents = 0;
  const seen = new Set();

  // 1) Eventos (bitácora) — se leen línea a línea; por prospecto se guarda la última línea ok.
  const evByProspect = new Map();
  const rl = readline.createInterface({ input: fs.createReadStream(path.join(DIR, 'bitacoras.jsonl')) });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const j = JSON.parse(line);
    if (j.ok) evByProspect.set(j.prospectId, j.results);
  }

  const ids = new Set([...byProspect.keys(), ...evByProspect.keys()]);
  for (const id of ids) {
    if (LIMIT && prospects >= LIMIT) break;
    const rows = byProspect.get(id) ?? [];
    const r = rows[0] ?? {};
    const results = evByProspect.get(id) ?? [];

    const evList = [];
    for (const res of results) {
      for (const e of res.raw?.events ?? []) {
        if (!e.eventId || seen.has(e.eventId)) continue;
        seen.add(e.eventId);
        const date = shDate(e.date || e.startTime);
        if (!date) { skippedEvents++; continue; }
        evList.push({ e, date, projectCode: res.projectCode });
      }
    }
    evList.sort((a, b) => a.date.toMillis() - b.date.toMillis());

    const phones = [...new Set(rows.flatMap((x) => [x.Celular, x.Telefono]).map(phoneKey).filter((p) => p.length >= 7))];
    const docRef = col.doc(id);
    await w.set(docRef, {
      prospectId:     id,
      customerId:     r.CustomerId || null,
      name:           r.Nombre_del_Cliente || '',
      nameLower:      lower(r.Nombre_del_Cliente),
      documentNumber: String(r.Numero_Identificacion || '').trim() || null,
      phoneKeys:      phones,
      email:          r.Email || null,
      project:        r.Proyecto || null,
      modules:        rows.map((x) => x.Modulo).filter(Boolean),
      advisor:        r.Asesor || null,
      saleCycle:      r.Ciclo_de_Venta || null,
      stage:          r.Etapa_del_Ciclo || null,
      createdAtSh:    shDate(r.Fecha_de_Creacion),
      closedAtSh:     shDate(r.Fecha_de_Cierre),
      offeredValue:   Number(r.Valor_Ofertado) || null,
      eventCount:     evList.length,
      firstEventAt:   evList[0]?.date ?? null,
      lastEventAt:    evList[evList.length - 1]?.date ?? null,
      biRecords:      rows,              // registro(s) BI completos, tal cual vinieron
      source:         'smarthome_archivo',
      archivedAt:     ARCHIVED_AT,       // fecha fija del respaldo (no "ahora")
    });
    prospects++;

    for (const { e, date, projectCode } of evList) {
      await w.set(docRef.collection('events').doc(e.eventId), {
        date,                                         // fecha ORIGINAL en SmartHome
        action:      e.action || '',
        content:     e.content || '',
        system:      /evento del sistema/i.test(e.action || ''),
        eventType:   e.eventType ?? null,
        status:      e.status ?? null,
        userId:      e.userId || null,
        userName:    userName.get(e.userId) || null,
        projectCode: projectCode || null,
        raw:         e,
      });
      events++;
    }
    if (prospects % 1000 === 0) console.log(`prospectos ${prospects} · eventos ${events}`);
  }
  await w.flush();
  console.log(`LISTO (${PROD ? 'PRODUCCIÓN' : 'emulador'}) empresa ${COMPANY_ID}: prospectos ${prospects} · eventos ${events} · eventos sin fecha omitidos ${skippedEvents} · escrituras ${w.total}`);
}

main().catch((err) => { console.error('ERROR', err); process.exit(1); });
