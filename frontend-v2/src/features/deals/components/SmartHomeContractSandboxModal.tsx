import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, Eye, FileText, FlaskConical, Plus, Save, Trash2, Users, X } from 'lucide-react';
import { Button } from '@/shared/components/Button';
import { DealField as Field, DealSheet, DealSheetFooter, dealInputCls as inputCls } from './DealSheet';
import {
  IDENTIFICATION_LABELS,
  MARITAL_LABELS,
  PROJECT_NAMES,
  type IdentificationKind,
  type MaritalStatus,
} from '../services/deals.service';
import {
  generateSmartHomeTestDocument,
  saveBlob,
  saveSmartHomeTestDocs,
  type SandboxBuyerInput,
  type SandboxInput,
  type SmartHomeFileBlob,
  type SmartHomeSale,
} from '../services/smarthomeSales.service';
import {
  addMonths,
  formatPesos,
  parsePesos,
  summarizePlan,
  type InstallmentKind,
  type PlanRow,
} from '../utils/paymentPlan';

const todayISO = () => new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);

interface Props {
  companyId: string;
  sale:      SmartHomeSale;
  isAdmin:   boolean;
  /** Datos con los que se guardaron los documentos de la tarjeta; si hay, el simulador abre con ellos. */
  saved?:    SandboxInput | null;
  onSaved:   () => void;
  onClose:   () => void;
}

const KIND_LABELS: Record<InstallmentKind, string> = {
  separacion:     'Separación',
  ordinaria:      'Cuota ordinaria',
  extraordinaria: 'Cuota extraordinaria',
  bono:           'Bono descuento',
};

function splitFullName(fullName: string): { firstNames: string; lastNames: string } {
  const parts = fullName.trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
  if (parts.length <= 1) return { firstNames: parts[0] ?? '', lastNames: '' };
  if (parts.length === 2) return { firstNames: parts[0]!, lastNames: parts[1]! };
  return { firstNames: parts.slice(0, -2).join(' '), lastNames: parts.slice(-2).join(' ') };
}

function isoDateOr(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const m = /^\d{4}-\d{2}-\d{2}/.exec(raw.trim());
  if (m) return m[0];
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? fallback : d.toISOString().slice(0, 10);
}

function defaultRowsForSale(sale: SmartHomeSale, landValue: number, termMonths: number, benefit: number, severanceAmount: number): PlanRow[] {
  const sepDate = isoDateOr(sale.createdDate, todayISO());
  const ordDate = addMonths(sepDate, 1);
  const sep = Math.max(0, Math.round(sale.deposit || 0));
  const netTarget = Math.max(0, landValue - benefit - severanceAmount);
  const effectiveSep = Math.min(sep, netTarget);
  const remainder = Math.max(0, netTarget - effectiveSep);
  const out: PlanRow[] = [];
  if (effectiveSep > 0) {
    out.push({ kind: 'separacion', count: 1, amount: effectiveSep, firstDate: sepDate });
  }
  if (remainder > 0) {
    if (termMonths <= 1) {
      out.push({ kind: 'ordinaria', count: 1, amount: remainder, firstDate: effectiveSep > 0 ? ordDate : sepDate });
    } else {
      const base = Math.floor(remainder / termMonths);
      const first = base + (remainder - base * termMonths);
      if (first === base) {
        out.push({ kind: 'ordinaria', count: termMonths, amount: base, firstDate: effectiveSep > 0 ? ordDate : sepDate });
      } else {
        out.push({ kind: 'ordinaria', count: 1, amount: first, firstDate: effectiveSep > 0 ? ordDate : sepDate });
        out.push({ kind: 'ordinaria', count: termMonths - 1, amount: base, firstDate: addMonths(effectiveSep > 0 ? ordDate : sepDate, 1) });
      }
    }
  }
  if (benefit > 0) {
    out.push({ kind: 'bono', count: 1, amount: benefit, firstDate: addMonths(ordDate, Math.max(0, termMonths - 1)) });
  }
  return out.length ? out : [{ kind: 'separacion', count: 1, amount: Math.max(1, landValue), firstDate: sepDate }];
}

const emptyBuyer = (): SandboxBuyerInput => ({
  personKind: 'natural',
  firstNames: '',
  lastNames: '',
  identificationKind: 'CC',
  identificationNumber: '',
  expeditionCity: 'IBAGUÉ',
  expeditionCountry: 'Colombia',
  expeditionDate: '2010-01-01',
  maritalStatus: 'soltero',
  residenceCity: 'BOGOTÁ',
  residenceCountry: 'Colombia',
  address: 'Por definir en ficha',
  mobile: '+573000000000',
  email: 'prueba@meraki.co',
});

/**
 * Simulador aislado para generar Preventa y Promesa con los datos de una venta real
 * de SmartHome sin tocar inventario, negocios ni DocuBlock. Un admin puede dejar los
 * documentos guardados en la tarjeta de la venta para analizarlos.
 */
export function SmartHomeContractSandboxModal({ companyId, sale, isAdmin, saved, onSaved, onClose }: Props) {
  const [projectId, setProjectId] = useState(saved?.lot.projectId ?? sale.crmProjectId);
  const [sector, setSector] = useState(saved?.lot.sector ?? sale.sector);
  const [lotNumber, setLotNumber] = useState(saved?.lot.lotNumber ?? sale.lotNumber);
  const [lotCode, setLotCode] = useState(saved?.lot.lotCode ?? sale.lotNumber);
  const [areaM2, setAreaM2] = useState(saved?.lot.areaM2 ?? (sale.areaM2 || 0));
  const [corner, setCorner] = useState(saved?.lot.corner ?? /\besquiner/i.test(sale.lotName));
  const [advisorName, setAdvisorName] = useState(saved?.advisorName ?? (sale.advisorName || 'Asesor'));
  const [issuedDate, setIssuedDate] = useState(() => saved?.issuedDate ?? isoDateOr(sale.closeDate, todayISO()));

  const [buyers, setBuyers] = useState<SandboxBuyerInput[]>(() => {
    if (saved) return saved.buyers;
    const { firstNames, lastNames } = splitFullName(sale.buyerName);
    return [{
      personKind: 'natural',
      firstNames: firstNames || 'COMPRADOR PRUEBA',
      lastNames,
      identificationKind: 'CC',
      identificationNumber: sale.identificationNumber || '1000000000',
      expeditionCity: sale.city || 'IBAGUÉ',
      expeditionCountry: 'Colombia',
      expeditionDate: '2010-01-01',
      maritalStatus: 'soltero',
      residenceCity: sale.city || 'IBAGUÉ',
      residenceCountry: 'Colombia',
      address: 'Por definir en ficha',
      mobile: sale.mobileNumber || '+573000000000',
      email: sale.email || 'prueba@meraki.co',
    }];
  });

  const [landValue, setLandValue] = useState(() => saved?.plan.landValue ?? Math.max(0, Math.round(sale.value || 0)));
  const [termMonths, setTermMonths] = useState(() => saved?.plan.termMonths ?? (sale.deposit && sale.value && sale.deposit >= sale.value ? 0 : 36));
  const [benefit, setBenefit] = useState(saved?.plan.benefit ?? 0);
  const [severanceAmount, setSeveranceAmount] = useState(saved?.plan.severance?.amount ?? 0);
  const [severanceFund, setSeveranceFund] = useState(saved?.plan.severance?.fundName ?? '');
  const [referredBy, setReferredBy] = useState(saved?.plan.referredBy ?? '');
  const [notes, setNotes] = useState(saved?.plan.notes ?? '');
  const [allowUnbalanced, setAllowUnbalanced] = useState(saved?.allowUnbalanced ?? false);
  const [rows, setRows] = useState<PlanRow[]>(() =>
    saved?.plan.rows ?? defaultRowsForSale(sale, Math.max(0, Math.round(sale.value || 0)), sale.deposit && sale.value && sale.deposit >= sale.value ? 0 : 36, 0, 0),
  );

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<(SmartHomeFileBlob & { url: string; label: string }) | null>(null);

  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.url); }, [preview]);

  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setPreview(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [preview]);

  const severance = severanceAmount > 0 ? { fundName: severanceFund || 'Porvenir', amount: severanceAmount } : null;
  const summary = useMemo(
    () => summarizePlan({ landValue, benefit, severance, rows }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [landValue, benefit, severanceAmount, severanceFund, JSON.stringify(rows)],
  );

  const autoBalance = () => {
    setRows(defaultRowsForSale(sale, landValue, termMonths, benefit, severanceAmount));
  };

  const updateBuyer = (i: number, patch: Partial<SandboxBuyerInput>) => {
    setBuyers((prev) => prev.map((b, idx) => (idx === i ? { ...b, ...patch } : b)));
  };

  const buildInput = (): SandboxInput => ({
    advisorName: advisorName.trim() || 'Asesor',
    issuedDate,
    lot: {
      projectId,
      sector: sector.trim() || 'GENERAL',
      lotNumber: lotNumber.trim() || '1',
      lotCode: lotCode.trim(),
      areaM2: Number(areaM2) || 0,
      corner,
    },
    buyers: buyers.map((b) => ({
      ...b,
      firstNames: b.firstNames.trim() || 'COMPRADOR',
      lastNames: b.lastNames.trim(),
      identificationNumber: b.identificationNumber.trim() || '0',
      expeditionCity: b.expeditionCity.trim() || 'IBAGUÉ',
      residenceCity: b.residenceCity.trim(),
      address: b.address.trim() || 'Por definir',
      mobile: b.mobile.trim() || '+573000000000',
      email: b.email.trim() || 'prueba@meraki.co',
    })),
    plan: {
      landValue,
      termMonths,
      benefit,
      severance,
      rows,
      ...(referredBy.trim() ? { referredBy: referredBy.trim() } : {}),
      ...(notes.trim() ? { notes: notes.trim() } : {}),
    },
    allowUnbalanced: allowUnbalanced && summary.difference !== 0,
  });

  const saveToCard = async () => {
    setBusyKey('save');
    setError(null);
    try {
      await saveSmartHomeTestDocs(companyId, sale.id, buildInput());
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudieron guardar los documentos.');
    } finally {
      setBusyKey(null);
    }
  };

  const runDoc = async (kind: 'preventa' | 'promesa', format: 'pdf' | 'docx') => {
    setBusyKey(`${kind}:${format}`);
    setError(null);
    try {
      const file = await generateSmartHomeTestDocument({ companyId, kind, format, ...buildInput() });
      if (format === 'docx') {
        saveBlob(file.blob, file.fileName);
      } else {
        setPreview({
          ...file,
          url: URL.createObjectURL(file.blob),
          label: kind === 'preventa' ? 'Preventa de prueba' : 'Promesa de prueba',
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo generar el documento de prueba.');
    } finally {
      setBusyKey(null);
    }
  };

  const otherIssues = summary.issues.filter((issue) => !/^(Faltan \d+ pesos|Las cuotas superan)/.test(issue));
  const planOk = allowUnbalanced ? otherIssues.length === 0 : summary.issues.length === 0;
  const canGenerate = landValue > 0 && planOk && buyers.every((b) => b.firstNames.trim() && b.identificationNumber.trim());

  return (
    <>
      <DealSheet
        layer="top"
        width="xl"
        title="Probar contrato y promesa (Simulador)"
        subtitle={`Venta SmartHome: ${sale.sector} · Lote ${sale.lotNumber} — solo para comparar plantillas`}
        icon={<FlaskConical size={18} />}
        onClose={onClose}
        bodyClassName="space-y-4"
        footer={
          <DealSheetFooter
            error={error}
            info={
              summary.difference === 0
                ? <span className="font-semibold text-emerald-300">Cuadra exacto ({formatPesos(summary.totalLand)})</span>
                : <span className="font-semibold text-amber-300">Diferencia: {formatPesos(Math.abs(summary.difference))} {summary.difference > 0 ? 'por asignar' : 'sobrante'} — pulsa Auto-cuadrar</span>
            }
            actions={
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="ghost" onClick={onClose} className="h-9 px-3 text-xs">Cerrar</Button>
                <Button
                  type="button"
                  disabled={!canGenerate || busyKey !== null}
                  loading={busyKey === 'preventa:pdf'}
                  onClick={() => void runDoc('preventa', 'pdf')}
                  className="h-9 px-3 text-xs"
                >
                  <Eye size={13} /> Ver Preventa (PDF)
                </Button>
                <Button
                  type="button"
                  disabled={!canGenerate || busyKey !== null}
                  loading={busyKey === 'promesa:pdf'}
                  onClick={() => void runDoc('promesa', 'pdf')}
                  className="h-9 px-3 text-xs bg-sky-600 hover:bg-sky-500 text-white"
                >
                  <FileText size={13} /> Ver Promesa (PDF)
                </Button>
                {isAdmin && (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={!canGenerate || busyKey !== null}
                      loading={busyKey === 'preventa:docx'}
                      onClick={() => void runDoc('preventa', 'docx')}
                      className="h-9 px-2.5 text-xs"
                    >
                      <Download size={12} /> Preventa .docx
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={!canGenerate || busyKey !== null}
                      loading={busyKey === 'promesa:docx'}
                      onClick={() => void runDoc('promesa', 'docx')}
                      className="h-9 px-2.5 text-xs"
                    >
                      <Download size={12} /> Promesa .docx
                    </Button>
                  </>
                )}
              </div>
            }
          />
        }
      >
        <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 px-3.5 py-2.5 text-xs text-sky-200">
          <strong>Modo prueba aislado:</strong> no modifica inventario, ni crea negocios reales, ni envía datos a SmartHome o DocuBlock. Como SmartHome no expone fecha de expedición, dirección o cuotas detalladas en esta vista, prellenamos lo disponible para que ajustes lo que falte antes de comparar.
          {isAdmin && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                disabled={!canGenerate || busyKey !== null}
                loading={busyKey === 'save'}
                onClick={() => void saveToCard()}
                className="h-8 px-3 text-xs"
              >
                <Save size={13} /> Guardar en la tarjeta
              </Button>
              <span className="text-[11px] text-sky-300/80">Deja la preventa y la promesa dentro de esta venta, como documentos de prueba{saved ? ' (reemplaza las guardadas)' : ''}.</span>
            </div>
          )}
        </div>

        {/* 1. Lote y fecha */}
        <section className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950/50 p-3.5">
          <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-300">1. Lote y emisión</h3>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="Proyecto">
              <select className={inputCls} value={projectId} onChange={(e) => setProjectId(e.target.value)}>
                {Object.entries(PROJECT_NAMES).map(([id, label]) => (
                  <option key={id} value={id}>{label}</option>
                ))}
              </select>
            </Field>
            <Field label="Sector">
              <input className={inputCls} value={sector} onChange={(e) => setSector(e.target.value)} />
            </Field>
            <Field label="Número de lote">
              <input className={inputCls} value={lotNumber} onChange={(e) => setLotNumber(e.target.value)} />
            </Field>
            <Field label="Código de lote">
              <input className={inputCls} value={lotCode} onChange={(e) => setLotCode(e.target.value)} />
            </Field>
            <Field label="Área (m²)">
              <input type="number" step="0.01" className={inputCls} value={areaM2} onChange={(e) => setAreaM2(Number(e.target.value) || 0)} />
            </Field>
            <Field label="Fecha emisión contrato">
              <input type="date" className={inputCls} value={issuedDate} onChange={(e) => setIssuedDate(e.target.value)} />
            </Field>
            <Field label="Asesor / Broker">
              <input className={inputCls} value={advisorName} onChange={(e) => setAdvisorName(e.target.value)} />
            </Field>
            <div className="flex items-end pb-1">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-zinc-200">
                <input type="checkbox" checked={corner} onChange={(e) => setCorner(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
                Lote esquinero
              </label>
            </div>
          </div>
        </section>

        {/* 2. Compradores */}
        <section className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950/50 p-3.5">
          <div className="flex items-center justify-between">
            <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-zinc-300">
              <Users size={13} className="text-emerald-400" /> 2. Compradores ({buyers.length})
            </h3>
            <button
              type="button"
              onClick={() => setBuyers((prev) => [...prev, emptyBuyer()])}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-bold text-emerald-300 hover:bg-emerald-500/20"
            >
              <Plus size={12} /> Agregar comprador
            </button>
          </div>
          <div className="space-y-3">
            {buyers.map((b, i) => (
              <div key={i} className="space-y-2.5 rounded-lg border border-zinc-800 bg-zinc-900/50 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold text-zinc-400">
                    {i === 0 ? 'Comprador titular' : `Co-propietario ${i + 1}`}
                  </span>
                  {buyers.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setBuyers((prev) => prev.filter((_, idx) => idx !== i))}
                      className="inline-flex items-center gap-1 text-[11px] text-red-400 hover:text-red-300"
                    >
                      <Trash2 size={12} /> Quitar
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-4">
                  <Field label="Tipo documento">
                    <select className={inputCls} value={b.identificationKind} onChange={(e) => updateBuyer(i, { identificationKind: e.target.value as IdentificationKind })}>
                      {Object.entries(IDENTIFICATION_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                    </select>
                  </Field>
                  <Field label="Número documento">
                    <input className={inputCls} value={b.identificationNumber} onChange={(e) => updateBuyer(i, { identificationNumber: e.target.value })} />
                  </Field>
                  <Field label="Ciudad expedición">
                    <input className={inputCls} value={b.expeditionCity} onChange={(e) => updateBuyer(i, { expeditionCity: e.target.value })} />
                  </Field>
                  <Field label="Fecha expedición">
                    <input type="date" className={inputCls} value={b.expeditionDate} onChange={(e) => updateBuyer(i, { expeditionDate: e.target.value })} />
                  </Field>
                  <Field label="Nombres" className="sm:col-span-2">
                    <input className={inputCls} value={b.firstNames} onChange={(e) => updateBuyer(i, { firstNames: e.target.value })} />
                  </Field>
                  <Field label="Apellidos" className="sm:col-span-2">
                    <input className={inputCls} value={b.lastNames} onChange={(e) => updateBuyer(i, { lastNames: e.target.value })} />
                  </Field>
                  <Field label="Estado civil">
                    <select className={inputCls} value={b.maritalStatus ?? 'soltero'} onChange={(e) => updateBuyer(i, { maritalStatus: e.target.value as MaritalStatus })}>
                      {Object.entries(MARITAL_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                    </select>
                  </Field>
                  <Field label="Ciudad residencia">
                    <input className={inputCls} value={b.residenceCity} onChange={(e) => updateBuyer(i, { residenceCity: e.target.value })} />
                  </Field>
                  <Field label="Dirección" className="sm:col-span-2">
                    <input className={inputCls} value={b.address} onChange={(e) => updateBuyer(i, { address: e.target.value })} />
                  </Field>
                  <Field label="Celular">
                    <input className={inputCls} value={b.mobile} onChange={(e) => updateBuyer(i, { mobile: e.target.value })} />
                  </Field>
                  <Field label="Correo" className="sm:col-span-2">
                    <input className={inputCls} value={b.email} onChange={(e) => updateBuyer(i, { email: e.target.value })} />
                  </Field>
                  <Field label="Tipo persona">
                    <select className={inputCls} value={b.personKind} onChange={(e) => updateBuyer(i, { personKind: e.target.value as SandboxBuyerInput['personKind'] })}>
                      <option value="natural">Persona natural</option>
                      <option value="juridica">Persona jurídica</option>
                    </select>
                  </Field>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* 3. Plan financiero */}
        <section className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950/50 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-300">3. Plan financiero y cuotas</h3>
            <button
              type="button"
              onClick={autoBalance}
              className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-bold text-emerald-300 hover:bg-emerald-500/20"
            >
              Auto-cuadrar cuotas ({termMonths} meses)
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
            <Field label="Valor terreno">
              <input
                className={inputCls}
                value={formatPesos(landValue)}
                onChange={(e) => setLandValue(parsePesos(e.target.value))}
              />
            </Field>
            <Field label="Plazo (meses)">
              <input
                type="number"
                min={0}
                max={240}
                className={inputCls}
                value={termMonths}
                onChange={(e) => setTermMonths(Math.max(0, Number(e.target.value) || 0))}
              />
            </Field>
            <Field label="Bono descuento">
              <input
                className={inputCls}
                value={formatPesos(benefit)}
                onChange={(e) => setBenefit(parsePesos(e.target.value))}
              />
            </Field>
            <Field label="Cesantías">
              <input
                className={inputCls}
                value={formatPesos(severanceAmount)}
                onChange={(e) => setSeveranceAmount(parsePesos(e.target.value))}
              />
            </Field>
            <Field label="Referido por">
              <input className={inputCls} value={referredBy} placeholder="Opcional" onChange={(e) => setReferredBy(e.target.value)} />
            </Field>
          </div>
          {severanceAmount > 0 && (
            <Field label="Fondo de cesantías">
              <input className={inputCls} value={severanceFund} placeholder="Ej: Porvenir" onChange={(e) => setSeveranceFund(e.target.value)} />
            </Field>
          )}

          <Field label="Observaciones">
            <input className={inputCls} value={notes} placeholder="Opcional" onChange={(e) => setNotes(e.target.value)} />
          </Field>
          {summary.difference !== 0 && (
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-amber-300">
              <input type="checkbox" checked={allowUnbalanced} onChange={(e) => setAllowUnbalanced(e.target.checked)} className="h-4 w-4 accent-amber-500" />
              Replicar el contrato firmado aunque el plan no cuadre (solo pruebas)
            </label>
          )}

          <div className="space-y-2 pt-1">
            {rows.map((r, i) => (
              <div key={i} className="grid grid-cols-2 gap-2 rounded-lg border border-zinc-800 bg-zinc-900/40 p-2 sm:grid-cols-[1.2fr_0.6fr_1.2fr_1.1fr_32px] sm:items-center">
                <select
                  className={inputCls}
                  value={r.kind}
                  onChange={(e) => setRows((prev) => prev.map((x, j) => (j === i ? { ...x, kind: e.target.value as InstallmentKind } : x)))}
                >
                  {Object.entries(KIND_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
                <input
                  type="number"
                  min={1}
                  className={inputCls}
                  value={r.count}
                  onChange={(e) => setRows((prev) => prev.map((x, j) => (j === i ? { ...x, count: Math.max(0, Number(e.target.value) || 0) } : x)))}
                />
                <input
                  className={inputCls}
                  value={formatPesos(r.amount)}
                  onChange={(e) => setRows((prev) => prev.map((x, j) => (j === i ? { ...x, amount: parsePesos(e.target.value) } : x)))}
                />
                <input
                  type="date"
                  className={inputCls}
                  value={r.firstDate}
                  onChange={(e) => setRows((prev) => prev.map((x, j) => (j === i ? { ...x, firstDate: e.target.value } : x)))}
                />
                <button
                  type="button"
                  onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-800 hover:text-red-300"
                  aria-label="Quitar fila"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
            <button
              type="button"
              onClick={() => setRows((prev) => [...prev, { kind: 'ordinaria', count: 1, amount: 0, firstDate: todayISO() }])}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 px-2.5 py-1 text-[11px] font-semibold text-zinc-300 hover:bg-zinc-800"
            >
              <Plus size={12} /> Agregar fila de pago
            </button>
          </div>
        </section>
      </DealSheet>

      {preview && createPortal(
        <div
          className="fixed inset-0 z-[1200] flex flex-col gap-2.5 bg-black/85 p-3 backdrop-blur-sm"
          onMouseDown={(e) => { if (e.target === e.currentTarget) setPreview(null); }}
        >
          <header className="mx-auto flex w-full max-w-5xl items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900 px-4 py-2.5 shadow-xl">
            <div className="min-w-0 flex-1">
              <p className="text-[10px] font-bold uppercase tracking-wider text-sky-400">{preview.label} (comparación SmartHome)</p>
              <p className="truncate text-sm font-semibold text-zinc-100">{preview.fileName}</p>
            </div>
            <button
              type="button"
              onClick={() => saveBlob(preview.blob, preview.fileName)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20"
            >
              <Download size={13} /> Descargar PDF
            </button>
            <button
              type="button"
              onClick={() => setPreview(null)}
              title="Cerrar"
              className="rounded-lg p-2 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X size={18} />
            </button>
          </header>
          <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-1 items-center justify-center overflow-hidden rounded-xl border border-zinc-800 bg-white shadow-2xl">
            <iframe src={preview.url} title={preview.fileName} className="h-full w-full" />
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
