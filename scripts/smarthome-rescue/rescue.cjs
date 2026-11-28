/**
 * Rescate de datos de SmartHome antes del corte (2026-11).
 *
 * Guarda las respuestas CRUDAS de la API (sin transformar, para no perder campos)
 * en backups/smarthome-<fecha>/ — carpeta ignorada por git: contiene datos de clientes.
 *
 * Uso (desde la raíz del repo):
 *   node scripts/smarthome-rescue/rescue.cjs base     → empresa, usuarios, proyectos, ciclos, ventas y unidades
 *   node scripts/smarthome-rescue/rescue.cjs bi       → todos los prospectos del BI (todas las páginas)
 *   node scripts/smarthome-rescue/rescue.cjs events   → bitácora de cada prospecto (reanudable)
 *   node scripts/smarthome-rescue/rescue.cjs files <prospectId:fileId>...  → descarga archivos puntuales
 *
 * Solo LEE de SmartHome; no escribe nada en SmartHome ni en Firestore.
 */
const fs = require('fs');
const path = require('path');

const API = 'https://api.smart-home.com.co';
const BI = 'https://manage.smart-home.com.co';
const STORAGE = 'https://storage.smart-home.com.co';
const COMPANY = 'ac00771c';
const BI_USER = 'e4995136-7a0a-433c-8df6-b612a3e07c38';

const OUT = path.resolve(__dirname, '../../backups', `smarthome-${process.env.RESCUE_DATE || '2026-11-28'}`);
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, { timeoutMs = 90_000, tries = 3 } = {}) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      await sleep(1500 * i);
    } finally {
      clearTimeout(t);
    }
  }
  throw lastErr;
}

const save = (name, data) => {
  fs.writeFileSync(path.join(OUT, name), JSON.stringify(data, null, 1));
  console.log('guardado', name);
};

async function companyId() {
  const data = await getJson(`${API}/api/v1/getCompany/${COMPANY}`);
  return data.company?.[0]?.companyId;
}

async function base() {
  const company = await getJson(`${API}/api/v1/getCompany/${COMPANY}`);
  save('empresa.json', company);
  save('usuarios.json', await getJson(`${API}/api/v1/getUsers/${COMPANY}/`));
  const projects = await getJson(`${API}/api/v1/getProjects/${COMPANY}/`);
  save('proyectos.json', projects);
  try {
    save('ciclos-venta.json', await getJson(`${API}/api/v1/GetSaleCycle/${COMPANY}/`));
  } catch (err) {
    console.warn('ciclos de venta no disponibles:', err.message);
  }
  for (const p of projects.project ?? []) {
    if (!p.code) continue;
    save(`ventas-${p.code}.json`, await getJson(`${API}/api/v1/getSales/${COMPANY}/${p.code}`, { timeoutMs: 180_000 }));
    save(`unidades-${p.code}.json`, await getJson(`${API}/api/v1/getUnits/${COMPANY}/${p.code}`, { timeoutMs: 180_000 }));
  }
}

async function bi() {
  const key = Buffer.from(`${await companyId()};${BI_USER}`, 'utf8').toString('base64');
  const all = [];
  let pages = 1;
  for (let page = 1; page <= pages && page <= 200; page++) {
    const data = await getJson(`${BI}/api/bi/getProspectDetail/${key}/?page=${page}&records=1000&createdDate=2000-01-01`, { timeoutMs: 120_000 });
    if (!Array.isArray(data.records)) throw new Error(`BI página ${page} sin records: ${JSON.stringify(data).slice(0, 200)}`);
    pages = Number(data.pages || pages);
    all.push(...data.records);
    console.log(`BI página ${page}/${pages}: ${data.records.length} (total ${all.length})`);
  }
  save('prospectos-bi.json', all);
}

function prospectIdsWithProject() {
  const projects = JSON.parse(fs.readFileSync(path.join(OUT, 'proyectos.json'), 'utf8')).project ?? [];
  const byName = new Map(projects.map((p) => [String(p.name || '').trim().toLowerCase(), p.code]));
  const ids = new Map();
  const add = (id, code) => { if (id && !ids.has(id)) ids.set(id, code || null); };

  const bi = JSON.parse(fs.readFileSync(path.join(OUT, 'prospectos-bi.json'), 'utf8'));
  for (const r of bi) {
    const name = String(r.projectName || r.ProjectName || r.project || r.Proyecto || '').trim().toLowerCase();
    add(r.prospectId || r.ProspectId, r.projectCode || r.ProjectCode || byName.get(name));
  }
  for (const f of fs.readdirSync(OUT).filter((n) => /^ventas-.+\.json$/.test(n))) {
    const code = f.slice(7, -5);
    const data = JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8'));
    const walk = (v) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (v && typeof v === 'object') {
        if (v.prospectId || v.ProspectId) add(v.prospectId || v.ProspectId, code);
        Object.values(v).forEach(walk);
      }
    };
    walk(data);
  }
  return { ids, codes: projects.map((p) => p.code).filter(Boolean) };
}

async function events() {
  const { ids, codes } = prospectIdsWithProject();
  const file = path.join(OUT, 'bitacoras.jsonl');
  const done = new Set();
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const j = JSON.parse(line); if (j.ok) done.add(j.prospectId); } catch { /* línea cortada */ }
    }
  }
  const pending = [...ids.entries()].filter(([id]) => !done.has(id));
  console.log(`prospectos: ${ids.size} · ya rescatados: ${done.size} · pendientes: ${pending.length}`);
  const outStream = fs.createWriteStream(file, { flags: 'a' });

  let n = 0, withEvents = 0, failed = 0;
  const worker = async () => {
    while (pending.length) {
      const [id, hint] = pending.shift();
      const order = [hint, ...codes].filter((c, i, a) => c && a.indexOf(c) === i);
      const found = [];
      let errors = 0;
      for (const code of order) {
        try {
          const raw = await getJson(`${API}/api/v1/getProspectEvents/${COMPANY}/${code}/${id}`, { timeoutMs: 45_000, tries: 2 });
          if (raw.returnCode && raw.returnCode !== 'SUCCESS') throw new Error(raw.returnDesc || raw.returnCode);
          const hasEvents = Array.isArray(raw.events) && raw.events.length > 0;
          if (hasEvents) found.push({ projectCode: code, raw });
          if (hasEvents && code === hint) break;
        } catch {
          errors++;
        }
      }
      const ok = errors === 0 || found.length > 0;
      if (!ok) failed++;
      if (found.length) withEvents++;
      outStream.write(JSON.stringify({ prospectId: id, ok, at: new Date().toISOString(), results: found }) + '\n');
      if (++n % 200 === 0) console.log(`${n}/${n + pending.length} · con bitácora ${withEvents} · fallidos ${failed}`);
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  outStream.end();
  console.log(`FIN events: procesados ${n} · con bitácora ${withEvents} · fallidos ${failed} (se reintentan al volver a correr)`);
}

async function files(pairs) {
  const dir = path.join(OUT, 'archivos');
  fs.mkdirSync(dir, { recursive: true });
  for (const pair of pairs) {
    const [prospectId, fileId] = pair.split(':');
    const res = await fetch(`${STORAGE}/FileHandler.ashx?action=download&prospectId=${encodeURIComponent(prospectId)}&fileId=${encodeURIComponent(fileId)}`);
    const disp = res.headers.get('content-disposition') || '';
    const name = (/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disp)?.[1] || `${fileId}.bin`).replace(/[\\/:*?"<>|]/g, '_');
    const buf = Buffer.from(await res.arrayBuffer());
    let safeName = name;
    try { safeName = decodeURIComponent(name); } catch { /* nombre con % literal */ }
    fs.writeFileSync(path.join(dir, `${fileId}__${safeName.replace(/[\\/:*?"<>|]/g, '_')}`), buf);
    console.log(res.status, res.headers.get('content-type'), disp ? 'adjunto' : 'SIN adjunto', buf.length, 'bytes', name);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const run = { base, bi, events, files: () => files(rest) }[cmd];
if (!run) { console.error('comando: base | bi | events | files'); process.exit(1); }
run().catch((err) => { console.error('ERROR', err.message); process.exit(1); });
