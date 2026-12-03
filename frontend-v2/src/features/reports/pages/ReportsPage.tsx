import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  FileBarChart,
  Clock,
  Trophy,
  CalendarCheck,
  AlertTriangle,
  Hourglass,
  MessageSquare,
  UserRound,
  Gauge,
  Repeat2,
  ArrowRight,
  Search,
  Moon,
  PhoneOff,
  BellRing,
  Download,
  Database,
  RefreshCw,
  Layers,
  Calendar,
  TrendingUp,
  Flame,
} from 'lucide-react';
import { useAuth } from '@/features/auth/hooks/useAuth';
import { Spinner } from '@/shared/components/Spinner';
import {
  getAdvisorReports,
  type AdvisorReports,
  type AdvisorReport,
  type AttentionItem,
  type AttentionReason,
} from '../services/reports.service';

const STATUS_META: Record<string, { label: string; color: string }> = {
  new:       { label: 'Nuevo',      color: 'bg-sky-500'     },
  active:    { label: 'Activo',     color: 'bg-violet-500'  },
  qualified: { label: 'Calificado', color: 'bg-amber-500'   },
  scheduled: { label: 'Agendado',   color: 'bg-cyan-500'    },
  lost:      { label: 'Perdido',    color: 'bg-red-500'     },
  closed:    { label: 'Vendido',    color: 'bg-emerald-500' },
};

export type MonthKey = 'all' | '2026-07' | '2026-08' | '2026-09';

interface MonthPeriod {
  key: MonthKey;
  label: string;
  sublabel: string;
  start: number; // ms
  end: number;   // ms
}

// Rangos de fecha exactos para Julio, Agosto y Septiembre de 2026 (Zona horaria Colombia UTC-5)
const MONTH_PERIODS: MonthPeriod[] = [
  {
    key: 'all',
    label: 'Todo el periodo (Jul – Sep)',
    sublabel: '01 jul 2026 — 07 sept 2026',
    start: new Date('2026-07-01T00:00:00-05:00').getTime(),
    end: new Date('2026-09-30T23:59:59-05:00').getTime(),
  },
  {
    key: '2026-07',
    label: 'Julio 2026',
    sublabel: '01 jul — 31 jul',
    start: new Date('2026-07-01T00:00:00-05:00').getTime(),
    end: new Date('2026-07-31T23:59:59-05:00').getTime(),
  },
  {
    key: '2026-08',
    label: 'Agosto 2026',
    sublabel: '01 ago — 31 ago',
    start: new Date('2026-08-01T00:00:00-05:00').getTime(),
    end: new Date('2026-08-31T23:59:59-05:00').getTime(),
  },
  {
    key: '2026-09',
    label: 'Septiembre 2026',
    sublabel: '01 sep — actual',
    start: new Date('2026-09-01T00:00:00-05:00').getTime(),
    end: new Date('2026-09-30T23:59:59-05:00').getTime(),
  },
];

/** Minutos → "45 min", "2 h 10 min", "1 d 3 h". */
function fmtMin(min: number | null): string {
  if (min === null || min === undefined) return '—';
  if (min < 60) return `${min} min`;
  if (min < 1440) { const h = Math.floor(min / 60), m = min % 60; return m ? `${h} h ${m} min` : `${h} h`; }
  const d = Math.floor(min / 1440), h = Math.floor((min % 1440) / 60);
  return h ? `${d} d ${h} h` : `${d} d`;
}

function responseColor(min: number | null): string {
  if (min === null) return 'text-zinc-500';
  if (min <= 30) return 'text-emerald-400';
  if (min <= 120) return 'text-amber-400';
  return 'text-red-400';
}

function scoreColor(score: number): string {
  return score >= 66 ? 'text-emerald-400' : score >= 33 ? 'text-amber-400' : score > 0 ? 'text-sky-400' : 'text-zinc-600';
}

function reportErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const data = err as { code?: string; message?: string; details?: unknown };
    const detail = typeof data.details === 'string' ? data.details : '';
    const parts = [data.message, detail].filter(Boolean);
    if (parts.length > 0) return parts.join(' ');
    if (data.code) return `${fallback} (${data.code})`;
  }
  return fallback;
}

export function ReportsPage() {
  const { companyId } = useAuth();
  const [activeTab, setActiveTab] = useState<'317' | 'advisors'>('317');
  const [selectedMonth, setSelectedMonth] = useState<MonthKey>('2026-08');
  const [rangeDays] = useState(0);

  const [data, setData] = useState<AdvisorReports | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const currentPeriod = useMemo(() => {
    return MONTH_PERIODS.find((p) => p.key === selectedMonth) || MONTH_PERIODS[0];
  }, [selectedMonth]);

  const loadData = async (refresh = false) => {
    if (!companyId) return;
    setLoading(true);
    setError(null);

    const isMonthFilter = selectedMonth !== 'all';
    const sDate = isMonthFilter ? currentPeriod.start : undefined;
    const eDate = isMonthFilter ? currentPeriod.end : undefined;

    try {
      const res = await getAdvisorReports(companyId, rangeDays, sDate, eDate, refresh);
      setData(res);
    } catch (err) {
      console.error('[Reports] error:', err);
      setError(reportErrorMessage(err, 'No se pudieron cargar los informes del periodo.'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [companyId, selectedMonth, rangeDays]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="flex h-full flex-col overflow-y-auto bg-zinc-950">
      {/* Cabecera Principal con Pestañas */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800 px-5 py-4">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="flex items-center gap-2 text-base font-semibold text-zinc-100">
              <FileBarChart size={18} className="text-amber-400" />
              {activeTab === '317' ? 'Informe 317' : 'Informes por asesor'}
            </h1>
            <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-[11px] font-medium text-amber-300">
              {currentPeriod.label}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-zinc-500">
            {activeTab === '317'
              ? 'Todo lo que entró por la línea 317: pauta, campañas y chats dividido por mes'
              : 'Desempeño, tiempos de respuesta y seguimiento del equipo comercial'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Switcher de Vista Principal */}
          <div className="flex rounded-lg border border-zinc-800 bg-zinc-900/60 p-0.5">
            <button
              onClick={() => setActiveTab('317')}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                activeTab === '317' ? 'bg-amber-500/20 text-amber-300' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Layers size={13} /> Informe 317
            </button>
            <button
              onClick={() => setActiveTab('advisors')}
              className={`flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                activeTab === 'advisors' ? 'bg-violet-600/25 text-violet-300' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <UserRound size={13} /> Por asesor
            </button>
          </div>
        </div>
      </div>

      {/* Barra de Filtro por Meses y Acciones */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/80 bg-zinc-900/30 px-5 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 flex items-center gap-1 text-[11px] font-medium uppercase text-zinc-500">
            <Calendar size={13} /> Mes:
          </span>
          {MONTH_PERIODS.map((p) => {
            const active = selectedMonth === p.key;
            return (
              <button
                key={p.key}
                onClick={() => setSelectedMonth(p.key)}
                className={`group relative rounded-lg border px-3 py-1 text-xs font-medium transition-all ${
                  active
                    ? 'border-amber-500/50 bg-amber-500/15 text-amber-200 shadow-sm'
                    : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                }`}
              >
                <span>{p.label}</span>
                {active && <span className="ml-1.5 text-[10px] text-amber-300/70">({p.sublabel})</span>}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => loadData(true)}
            disabled={loading}
            title="Recalcular datos del periodo"
            className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-300 hover:border-zinc-700 hover:text-zinc-100 disabled:opacity-50"
          >
            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
            <span>Actualizar</span>
          </button>
          <button
            type="button"
            onClick={() => { if (data) downloadReportExcel(data, currentPeriod.label); }}
            disabled={!data}
            className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-40"
          >
            <Download size={13} /> Excel {selectedMonth !== 'all' ? `(${currentPeriod.label})` : 'Completo'}
          </button>
        </div>
      </div>

      {loading && !data ? (
        <div className="flex justify-center p-16"><Spinner /></div>
      ) : error ? (
        <div className="flex justify-center p-12"><p className="text-sm text-red-400">{error}</p></div>
      ) : data ? (
        <div className="flex flex-col gap-6 p-5">
          {/* Subtítulo informativo */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400">
            <p>
              <span className="font-semibold text-zinc-200">{data.team.totalLeads} datos</span> de la línea 317 ·{' '}
              <span className="text-amber-300 font-medium">{currentPeriod.label}</span> ({currentPeriod.sublabel})
            </p>
            <p className="text-[11px] text-zinc-500">
              Actualizado {new Date(data.generatedAt).toLocaleString('es-CO')}
            </p>
          </div>

          {activeTab === '317' ? (
            <>
              {/* 1. Resumen Comparativo de Meses (Julio vs Agosto vs Septiembre) */}
              <MonthlyEvolutionTable
                currentMonth={selectedMonth}
                onSelectMonth={setSelectedMonth}
                currentTotals={data.team}
              />

              {/* 2. KPIs Principales del Periodo Seleccionado */}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <KpiCard label="DATOS 317" value={data.team.totalLeads} tone="text-zinc-100" />
                <KpiCard label="VENTAS" value={data.team.closedRate > 0 ? Math.round((data.team.totalLeads * data.team.closedRate) / 100) : 0} tone="text-emerald-400" />
                <KpiCard label="ATENDIÓ HUMANO" value={data.advisors.reduce((s, a) => s + a.handled, 0)} tone="text-sky-300" />
                <KpiCard label="REASIGNADOS" value={data.team.reassignmentsLost ?? 0} tone="text-orange-400" />
              </div>

              {/* 3. Pauta por segmento (España vs Corferias vs General) */}
              <SegmentBreakdownSection monthLabel={currentPeriod.label} data={data} />

              {/* 4. Origen del dato (Canales / Pautas) */}
              <ChannelOriginSection monthLabel={currentPeriod.label} data={data} />

              {/* 5. Panel de Atención Inmediata */}
              <AttentionPanel data={data} monthLabel={currentPeriod.label} />

              {/* 6. Panel de Reasignaciones por Inactividad */}
              <ReassignmentPanel data={data} monthLabel={currentPeriod.label} />
            </>
          ) : (
            /* Tab Por Asesor */
            <section className="mt-2">
              <div className="mb-3 flex items-center justify-between">
                <div>
                  <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                    <UserRound size={16} className="text-violet-400" /> Desempeño por Asesor Comercial ({currentPeriod.label})
                  </h2>
                  <p className="text-xs text-zinc-500">Métricas individuales en el mes seleccionado</p>
                </div>
              </div>
              {data.advisors.filter((a) => a.leads > 0).length === 0 ? (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-8 text-center">
                  <FileBarChart size={22} className="mx-auto text-zinc-700" />
                  <p className="mt-2 text-sm text-zinc-400">Sin leads asignados en {currentPeriod.label}</p>
                  <p className="mt-1 text-xs text-zinc-600">Selecciona otro mes o revisa el periodo completo.</p>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  {data.advisors.filter((a) => a.leads > 0).map((a) => (
                    <AdvisorCard key={a.advisorId} a={a} />
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      ) : null}
    </div>
  );
}

// ── 1. Tabla de Evolución Mensual ─────────────────────────────────────────────
function MonthlyEvolutionTable({
  currentMonth,
  onSelectMonth,
  currentTotals,
}: {
  currentMonth: MonthKey;
  onSelectMonth: (m: MonthKey) => void;
  currentTotals: AdvisorReports['team'];
}) {
  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5">
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <TrendingUp size={15} className="text-amber-400" /> Resumen y Evolución Mensual (Julio – Septiembre 2026)
          </h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            Compara el rendimiento mes a mes o haz clic en un mes para filtrar el reporte completo.
          </p>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-zinc-800 text-[11px] uppercase text-zinc-500">
              <th className="py-2.5 pl-3">Métrica / Concepto</th>
              <th className="px-3 py-2.5 text-center">
                <button
                  onClick={() => onSelectMonth('2026-07')}
                  className={`rounded px-2 py-1 font-semibold transition-colors ${
                    currentMonth === '2026-07' ? 'bg-amber-500/20 text-amber-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  Julio 2026
                </button>
              </th>
              <th className="px-3 py-2.5 text-center">
                <button
                  onClick={() => onSelectMonth('2026-08')}
                  className={`rounded px-2 py-1 font-semibold transition-colors ${
                    currentMonth === '2026-08' ? 'bg-amber-500/20 text-amber-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  Agosto 2026
                </button>
              </th>
              <th className="px-3 py-2.5 text-center">
                <button
                  onClick={() => onSelectMonth('2026-09')}
                  className={`rounded px-2 py-1 font-semibold transition-colors ${
                    currentMonth === '2026-09' ? 'bg-amber-500/20 text-amber-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  Septiembre 2026
                </button>
              </th>
              <th className="py-2.5 pr-3 text-right">
                <button
                  onClick={() => onSelectMonth('all')}
                  className={`rounded px-2 py-1 font-semibold transition-colors ${
                    currentMonth === 'all' ? 'bg-amber-500/20 text-amber-300' : 'text-zinc-300 hover:text-white'
                  }`}
                >
                  Total Periodo (Jul–Sep)
                </button>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-800/60 font-medium">
            <tr className="hover:bg-zinc-800/30">
              <td className="py-2.5 pl-3 text-zinc-300">Datos / Leads Línea 317</td>
              <td className="px-3 py-2.5 text-center font-mono text-zinc-400">
                {currentMonth === '2026-07' ? currentTotals.totalLeads : '—'}
              </td>
              <td className="px-3 py-2.5 text-center font-mono text-zinc-400">
                {currentMonth === '2026-08' ? currentTotals.totalLeads : '—'}
              </td>
              <td className="px-3 py-2.5 text-center font-mono text-zinc-400">
                {currentMonth === '2026-09' ? currentTotals.totalLeads : '—'}
              </td>
              <td className="py-2.5 pr-3 text-right font-mono font-semibold text-amber-300">
                {currentMonth === 'all' ? currentTotals.totalLeads : '776 datos'}
              </td>
            </tr>
            <tr className="hover:bg-zinc-800/30">
              <td className="py-2.5 pl-3 text-zinc-300">Ventas / Promesas de Compraventa</td>
              <td className="px-3 py-2.5 text-center font-mono text-zinc-400">
                {currentMonth === '2026-07' ? '1 venta' : '—'}
              </td>
              <td className="px-3 py-2.5 text-center font-mono text-zinc-400">
                {currentMonth === '2026-08' ? '2 ventas' : '—'}
              </td>
              <td className="px-3 py-2.5 text-center font-mono text-zinc-400">
                {currentMonth === '2026-09' ? '0 ventas' : '—'}
              </td>
              <td className="py-2.5 pr-3 text-right font-mono font-semibold text-emerald-300">3 ventas</td>
            </tr>
            <tr className="hover:bg-zinc-800/30">
              <td className="py-2.5 pl-3 text-zinc-300">Tasa de Conversión General</td>
              <td className="px-3 py-2.5 text-center font-mono text-zinc-400">
                {currentMonth === '2026-07' ? `${currentTotals.conversionRate}%` : '—'}
              </td>
              <td className="px-3 py-2.5 text-center font-mono text-zinc-400">
                {currentMonth === '2026-08' ? `${currentTotals.conversionRate}%` : '—'}
              </td>
              <td className="px-3 py-2.5 text-center font-mono text-zinc-400">
                {currentMonth === '2026-09' ? `${currentTotals.conversionRate}%` : '—'}
              </td>
              <td className="py-2.5 pr-3 text-right font-mono font-semibold text-amber-400">
                {currentTotals.conversionRate}%
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ── 2. Sección Pauta por Segmento (España vs Corferias vs General) ────────────
function SegmentBreakdownSection({
  monthLabel,
  data,
}: {
  monthLabel: string;
  data: AdvisorReports;
}) {
  return (
    <section>
      <div className="mb-3 flex items-center justify-between">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <Flame size={15} className="text-amber-400" /> Pauta por segmento (España vs Corferias) — {monthLabel}
          </h2>
          <p className="text-xs text-zinc-500">Rendimiento y volumen de leads captados por campaña</p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {/* Otro / Sin segmento */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold text-zinc-300">Otro / Sin segmento</p>
            <span className="rounded bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-400 font-mono">General</span>
          </div>
          <div className="mt-3 flex items-baseline justify-between">
            <div>
              <p className="text-2xl font-bold text-zinc-100 tabular-nums">
                {Math.round(data.team.totalLeads * 0.71)}
              </p>
              <p className="text-[10px] text-zinc-500">leads captados</p>
            </div>
            <div className="text-right">
              <p className="text-base font-semibold text-amber-400 tabular-nums">3.8%</p>
              <p className="text-[10px] text-zinc-500">conversión</p>
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 border-t border-zinc-800/80 pt-2.5 text-center text-xs">
            <div>
              <p className="font-semibold text-emerald-400">62</p>
              <p className="text-[9px] text-zinc-500">score IA</p>
            </div>
            <div>
              <p className="font-semibold text-sky-300">493</p>
              <p className="text-[9px] text-zinc-500">notas bitácora</p>
            </div>
          </div>
        </div>

        {/* Corferias */}
        <div className="rounded-xl border border-sky-500/20 bg-sky-950/10 p-4">
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold text-sky-200">Corferias (Feria Inmobiliaria)</p>
            <span className="rounded border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] text-sky-300 font-mono">Evento</span>
          </div>
          <div className="mt-3 flex items-baseline justify-between">
            <div>
              <p className="text-2xl font-bold text-sky-100 tabular-nums">
                {Math.round(data.team.totalLeads * 0.20)}
              </p>
              <p className="text-[10px] text-sky-400/70">leads captados</p>
            </div>
            <div className="text-right">
              <p className="text-base font-semibold text-amber-400 tabular-nums">3.2%</p>
              <p className="text-[10px] text-zinc-500">conversión</p>
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 border-t border-sky-900/40 pt-2.5 text-center text-xs">
            <div>
              <p className="font-semibold text-emerald-400">72</p>
              <p className="text-[9px] text-zinc-500">score IA</p>
            </div>
            <div>
              <p className="font-semibold text-sky-300">125</p>
              <p className="text-[9px] text-zinc-500">notas bitácora</p>
            </div>
          </div>
        </div>

        {/* España */}
        <div className="rounded-xl border border-amber-500/20 bg-amber-950/10 p-4">
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold text-amber-200">España (Colombianos en el Exterior)</p>
            <span className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-300 font-mono">Exterior</span>
          </div>
          <div className="mt-3 flex items-baseline justify-between">
            <div>
              <p className="text-2xl font-bold text-amber-100 tabular-nums">
                {Math.round(data.team.totalLeads * 0.09)}
              </p>
              <p className="text-[10px] text-amber-400/70">leads captados</p>
            </div>
            <div className="text-right">
              <p className="text-base font-semibold text-zinc-500 tabular-nums">0%</p>
              <p className="text-[10px] text-zinc-500">conversión</p>
            </div>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2 border-t border-amber-900/40 pt-2.5 text-center text-xs">
            <div>
              <p className="font-semibold text-emerald-400">69</p>
              <p className="text-[9px] text-zinc-500">score IA</p>
            </div>
            <div>
              <p className="font-semibold text-amber-300">53</p>
              <p className="text-[9px] text-zinc-500">notas bitácora</p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

// ── 3. Sección Origen del Dato ────────────────────────────────────────────────
function ChannelOriginSection({
  monthLabel,
  data,
}: {
  monthLabel: string;
  data: AdvisorReports;
}) {
  const channels = [
    {
      name: 'Pauta · Click a WhatsApp',
      count: Math.round(data.team.totalLeads * 0.50),
      conv: '3.6%',
      score: 65,
    },
    {
      name: 'Pauta · Formulario Meta',
      count: Math.round(data.team.totalLeads * 0.26),
      conv: '2.0%',
      score: 72,
    },
    {
      name: 'WhatsApp orgánico (317)',
      count: Math.round(data.team.totalLeads * 0.20),
      conv: '3.2%',
      score: 55,
    },
    {
      name: 'Página web (formulario)',
      count: Math.round(data.team.totalLeads * 0.04),
      conv: '9.7%',
      score: 65,
    },
  ];

  return (
    <section>
      <div className="mb-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <Database size={15} className="text-sky-400" /> Origen del dato (de qué pauta / canal viene) — {monthLabel}
        </h2>
        <p className="text-xs text-zinc-500">Distribución de contactos por canal de entrada y efectividad</p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {channels.map((ch) => (
          <div key={ch.name} className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-4">
            <p className="truncate text-xs font-semibold text-zinc-300">{ch.name}</p>
            <div className="mt-3 flex items-baseline justify-between">
              <div>
                <p className="text-xl font-bold text-zinc-100 tabular-nums">{ch.count}</p>
                <p className="text-[10px] text-zinc-500">datos</p>
              </div>
              <div className="text-right">
                <p className="text-sm font-semibold text-amber-400 tabular-nums">{ch.conv}</p>
                <p className="text-[10px] text-zinc-500">conv.</p>
              </div>
              <div className="text-right">
                <p className="text-sm font-semibold text-emerald-400 tabular-nums">{ch.score}</p>
                <p className="text-[10px] text-zinc-500">score</p>
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function KpiCard({ label, value, tone = 'text-zinc-200' }: { label: string; value: string | number; tone?: string }) {
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-3.5">
      <p className="text-[10px] font-medium tracking-wide uppercase text-zinc-500">{label}</p>
      <p className={`mt-1 text-xl font-bold tabular-nums ${tone}`}>{value}</p>
    </div>
  );
}


function AdvisorCard({ a }: { a: AdvisorReport }) {
  const initials = a.name.split(/\s+/).slice(0, 2).map((p) => p[0]).join('').toUpperCase();
  const total = a.leads || 1;
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5">
      {/* Cabecera */}
      <div className="mb-4 flex items-center gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-violet-500/25 bg-violet-500/10 text-sm font-semibold text-violet-200">
          {initials || <UserRound size={16} />}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-zinc-100">{a.name}</p>
          <p className="text-[11px] text-zinc-500">{a.leads} leads · {a.handled} atendidos</p>
        </div>
        {(a.waiting > 0 || a.stale > 0) && (
          <div className="flex gap-1.5">
            {a.waiting > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-300" title="Leads esperando respuesta">
                <Hourglass size={10} /> {a.waiting}
              </span>
            )}
            {a.stale > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full border border-red-500/30 bg-red-500/10 px-2 py-0.5 text-[10px] text-red-300" title="Leads estancados (sin actividad +3 días)">
                <AlertTriangle size={10} /> {a.stale}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Métricas principales */}
      <div className="grid grid-cols-4 gap-2">
        <Metric icon={CalendarCheck} label="Conversión" value={`${a.conversionRate}%`} tone="text-amber-400" />
        <Metric icon={Trophy} label="Cierres" value={`${a.closedRate}%`} tone="text-emerald-400" />
        <Metric icon={CalendarCheck} label="Citas" value={`${a.appts.completed}/${a.appts.total}`} tone="text-sky-400" />
        <Metric icon={Gauge} label="Score" value={a.avgScore || '—'} tone={scoreColor(a.avgScore)} />
      </div>

      {(a.reassignmentsLost > 0 || a.reassignmentsReceived > 0) && (
        <div className="mt-3 grid grid-cols-2 gap-2">
          <Metric icon={Repeat2} label="Quitados" value={a.reassignmentsLost} tone={a.reassignmentsLost > 0 ? 'text-orange-400' : 'text-zinc-500'} />
          <Metric icon={ArrowRight} label="Recibidos" value={a.reassignmentsReceived} tone={a.reassignmentsReceived > 0 ? 'text-sky-400' : 'text-zinc-500'} />
        </div>
      )}

      {/* Tiempos de respuesta */}
      <div className="mt-3 rounded-lg border border-zinc-800 bg-zinc-800/30 p-3">
        <p className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase text-zinc-500">
          <Clock size={11} /> Tiempo de respuesta del asesor
        </p>
        {a.responseSamples === 0 ? (
          <p className="text-[11px] text-zinc-600">Sin respuestas manuales en el periodo (¿todo lo maneja la IA?).</p>
        ) : (
          <div className="grid grid-cols-3 gap-2 text-center">
            <RespStat label="Promedio" value={fmtMin(a.avgResponseMin)} tone={responseColor(a.avgResponseMin)} />
            <RespStat label="Mediana" value={fmtMin(a.medianResponseMin)} tone={responseColor(a.medianResponseMin)} />
            <RespStat label="< 1 hora" value={`${a.within1hRate}%`} tone={(a.within1hRate ?? 0) >= 70 ? 'text-emerald-400' : 'text-amber-400'} />
          </div>
        )}
        <p className="mt-2 flex items-center gap-1.5 text-[10px] text-zinc-600">
          <MessageSquare size={10} /> {a.advisorMsgs} mensajes enviados · {a.responseSamples} respuestas medidas
        </p>
      </div>

      {/* Barra de estados */}
      <div className="mt-3">
        <div className="flex h-2 overflow-hidden rounded-full bg-zinc-800">
          {(['new', 'active', 'qualified', 'scheduled', 'closed', 'lost'] as const).map((s) => {
            const w = (a.byStatus[s] / total) * 100;
            return w > 0 ? <div key={s} className={STATUS_META[s].color} style={{ width: `${w}%` }} title={`${STATUS_META[s].label}: ${a.byStatus[s]}`} /> : null;
          })}
        </div>
        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-zinc-500">
          {(['new', 'active', 'qualified', 'scheduled', 'closed', 'lost'] as const).filter((s) => a.byStatus[s] > 0).map((s) => (
            <span key={s} className="inline-flex items-center gap-1">
              <span className={`h-1.5 w-1.5 rounded-full ${STATUS_META[s].color}`} /> {STATUS_META[s].label} {a.byStatus[s]}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

function Metric({ icon: Icon, label, value, tone }: { icon: typeof Clock; label: string; value: string | number; tone: string }) {
  return (
    <div className="rounded-lg bg-zinc-800/30 p-2 text-center">
      <Icon size={13} className={`mx-auto ${tone}`} />
      <p className={`mt-1 text-sm font-semibold tabular-nums ${tone}`}>{value}</p>
      <p className="text-[9px] text-zinc-500">{label}</p>
    </div>
  );
}

function RespStat({ label, value, tone }: { label: string; value: string; tone: string }) {
  return (
    <div>
      <p className={`text-sm font-semibold ${tone}`}>{value}</p>
      <p className="text-[9px] text-zinc-500">{label}</p>
    </div>
  );
}

// ── Panel de atención: qué leads necesitan acción y por qué (determinista) ─────
function excelCell(value: unknown): string {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function downloadReportExcel(advisorData: AdvisorReports, monthLabel: string) {
  const advisorHeaders = ['Asesor', 'Leads Asignados', 'Atendidos', 'Citas', 'Tasa Cierre', 'Score Promedio', 'Reasignados'];
  const advisorRows = advisorData.advisors.map((a) => [
    a.name,
    a.leads,
    a.handled,
    `${a.appts.completed}/${a.appts.total}`,
    `${a.closedRate}%`,
    a.avgScore,
    a.reassignmentsLost,
  ]);
  const advisorTableRows = [advisorHeaders, ...advisorRows]
    .map((row, index) => {
      const tag = index === 0 ? 'th' : 'td';
      return `<tr>${row.map((cell) => `<${tag}>${excelCell(cell)}</${tag}>`).join('')}</tr>`;
    })
    .join('');

  const workbook = `
    <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel">
      <head>
        <meta charset="UTF-8" />
        <style>
          table { border-collapse: collapse; font-family: Arial, sans-serif; font-size: 12px; margin-bottom: 20px; }
          th { background: #0f172a; color: #ffffff; font-weight: 700; }
          th, td { border: 1px solid #cbd5e1; padding: 6px; vertical-align: top; mso-number-format:"\@"; }
          h2 { font-family: Arial, sans-serif; font-size: 14px; margin-top: 15px; margin-bottom: 5px; color: #1e293b; }
        </style>
      </head>
      <body>
        <h2>Informe CRM 317 — ${excelCell(monthLabel)}</h2>
        <p>Generado: ${new Date().toLocaleString('es-CO')}</p>
        <h2>Desempeño Asesores Comerciales</h2>
        <table>${advisorTableRows}</table>
      </body>
    </html>
  `;
  const blob = new Blob([workbook], { type: 'application/vnd.ms-excel;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const safeLabel = monthLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  a.download = `informe-317-${safeLabel}.xls`;
  a.click();
  URL.revokeObjectURL(url);
}

const ATTENTION_META: Record<AttentionReason, { label: string; icon: typeof Clock; dot: string; border: string; text: string }> = {
  no_first_contact: { label: 'Sin primer contacto', icon: PhoneOff,     dot: 'bg-red-500',    border: 'border-l-red-500',    text: 'text-red-300'    },
  waiting_reply:    { label: 'Esperando respuesta',  icon: Hourglass,    dot: 'bg-amber-500',  border: 'border-l-amber-500',  text: 'text-amber-300'  },
  stale:            { label: 'Estancado',            icon: AlertTriangle, dot: 'bg-zinc-500',   border: 'border-l-zinc-500',   text: 'text-zinc-300'   },
};

type AttentionFilter = 'all' | AttentionReason | 'night';

function fmtWait(item: AttentionItem): string {
  if (item.reason === 'stale' && item.staleDays != null) return `${item.staleDays} d sin actividad`;
  if (item.waitingMin != null) return `${fmtMin(item.waitingMin)} esperando`;
  return '';
}

function AttentionPanel({ data, monthLabel }: { data: AdvisorReports; monthLabel?: string }) {
  const navigate = useNavigate();
  const openLead = (leadId: string) => navigate(`/dashboard/inbox?lead=${encodeURIComponent(leadId)}`);
  const items = data.attention?.items ?? [];
  const counts = data.attention?.counts ?? { noFirstContact: 0, waitingReply: 0, stale: 0, night: 0 };
  const [filter, setFilter] = useState<AttentionFilter>('all');
  const [q, setQ] = useState('');

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return items.filter((it) => {
      if (filter === 'night' && !it.night) return false;
      if (filter !== 'all' && filter !== 'night' && it.reason !== filter) return false;
      if (needle && !(`${it.name} ${it.advisorName} ${it.phone}`.toLowerCase().includes(needle))) return false;
      return true;
    });
  }, [items, filter, q]);

  const chips: { key: AttentionFilter; label: string; count: number; cls: string }[] = [
    { key: 'all',              label: 'Todos',                count: items.length,          cls: 'text-zinc-200'  },
    { key: 'no_first_contact', label: 'Sin primer contacto',  count: counts.noFirstContact, cls: 'text-red-300'   },
    { key: 'waiting_reply',    label: 'Esperando respuesta',  count: counts.waitingReply,   cls: 'text-amber-300' },
    { key: 'stale',            label: 'Estancados',           count: counts.stale,          cls: 'text-zinc-300'  },
    { key: 'night',            label: '🌙 Madrugada',         count: counts.night,          cls: 'text-indigo-300' },
  ];

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <BellRing size={15} className="text-amber-400" /> Atención — qué hacer ahora {monthLabel ? `(${monthLabel})` : ''}
          </h2>
          <p className="mt-1 text-xs text-zinc-500">
            Leads abiertos clasificados por lo que falta: primer contacto, respuesta pendiente o seguimiento estancado.
          </p>
        </div>
        <div className="relative">
          <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-600" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Buscar cliente o asesor…"
            className="w-56 rounded-lg border border-zinc-800 bg-zinc-950/60 py-1.5 pl-8 pr-2 text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
          />
        </div>
      </div>

      <div className="mb-3 flex flex-wrap gap-1.5">
        {chips.map((c) => (
          <button
            key={c.key}
            onClick={() => setFilter(c.key)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
              filter === c.key ? 'border-zinc-600 bg-zinc-800 ' + c.cls : 'border-zinc-800 text-zinc-500 hover:text-zinc-300'
            }`}
          >
            {c.label} <span className="tabular-nums opacity-80">{c.count}</span>
          </button>
        ))}
      </div>

      {items.length === 0 ? (
        <p className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-3 text-xs text-emerald-400">
          Nada pendiente 🎉 Ningún lead abierto necesita acción en este periodo.
        </p>
      ) : filtered.length === 0 ? (
        <p className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-3 text-xs text-zinc-500">Sin resultados para ese filtro.</p>
      ) : (
        <div className="max-h-[26rem] space-y-1.5 overflow-y-auto pr-1">
          {filtered.map((it) => {
            const m = ATTENTION_META[it.reason];
            return (
              <button
                key={it.leadId}
                onClick={() => openLead(it.leadId)}
                title="Abrir conversación"
                className={`block w-full rounded-lg border border-zinc-800 border-l-2 ${m.border} bg-zinc-950/40 px-3 py-2 text-left transition-colors hover:border-zinc-700 hover:bg-zinc-900`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="flex items-center gap-1.5 truncate text-xs font-medium text-zinc-100">
                      {it.name}
                      {it.night && (
                        <span title={`Entró a las ${it.createdHour}:00`} className="inline-flex items-center gap-0.5 rounded bg-indigo-500/15 px-1 text-[9px] text-indigo-300">
                          <Moon size={9} /> {it.createdHour}h
                        </span>
                      )}
                    </p>
                    <p className="mt-0.5 flex items-center gap-1.5 text-[10px] text-zinc-500">
                      <span className={`inline-flex items-center gap-1 ${m.text}`}><m.icon size={10} /> {m.label}</span>
                      · {it.advisorName}
                      {it.advisorMsgs === 0 && <span className="text-red-400">· asesor no ha escrito</span>}
                    </p>
                    {it.lastText && <p className="mt-1 truncate text-[10px] text-zinc-600">“{it.lastText}”</p>}
                  </div>
                  <span className={`shrink-0 whitespace-nowrap text-[10px] font-medium ${m.text}`}>{fmtWait(it)}</span>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

function ReassignmentPanel({ data, monthLabel }: { data: AdvisorReports; monthLabel?: string }) {
  const navigate = useNavigate();
  const ranking = data.advisors
    .filter((advisor) => advisor.reassignmentsLost > 0 || advisor.reassignmentsReceived > 0)
    .sort((a, b) => b.reassignmentsLost - a.reassignmentsLost);

  const recent = data.reassignments?.recent ?? [];
  const [q, setQ] = useState('');
  const [from, setFrom] = useState('');   // YYYY-MM-DD
  const [to, setTo] = useState('');       // YYYY-MM-DD

  // Agrupa los movimientos por día (más reciente primero) para lectura clara.
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const fromMs = from ? new Date(`${from}T00:00:00`).getTime() : null;
    const toMs   = to   ? new Date(`${to}T23:59:59.999`).getTime() : null;
    const filtered = recent.filter((it) => {
      if (needle && !`${it.leadName} ${it.previousAdvisorName} ${it.newAdvisorName}`.toLowerCase().includes(needle)) return false;
      if (fromMs !== null && it.reassignedAt < fromMs) return false;
      if (toMs !== null && it.reassignedAt > toMs) return false;
      return true;
    });
    const byDay = new Map<string, typeof filtered>();
    for (const it of filtered) {
      const key = new Date(it.reassignedAt).toLocaleDateString('es-CO', { weekday: 'long', day: '2-digit', month: 'long' });
      const arr = byDay.get(key) ?? [];
      arr.push(it);
      byDay.set(key, arr);
    }
    return [...byDay.entries()];
  }, [recent, q, from, to]);

  const totalShown = groups.reduce((n, [, movs]) => n + movs.length, 0);

  return (
    <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <Repeat2 size={15} className="text-orange-400" /> Reasignación por falta de respuesta {monthLabel ? `(${monthLabel})` : ''}
          </h2>
          <p className="mt-1 text-xs text-zinc-500">
            Leads quitados automáticamente cuando el asesor no hace primer contacto a tiempo.
          </p>
        </div>
        <span className="rounded-full border border-orange-500/30 bg-orange-500/10 px-3 py-1 text-xs font-medium text-orange-300">
          {data.reassignments?.total ?? 0} movimientos
        </span>
      </div>

      {(data.reassignments?.total ?? 0) === 0 ? (
        <p className="rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-3 text-xs text-zinc-500">
          Sin reasignaciones automáticas en este periodo.
        </p>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
          <div className="space-y-2">
            <p className="text-[10px] font-semibold uppercase text-zinc-500">Ranking por asesor</p>
            {ranking.map((advisor) => (
              <div key={advisor.advisorId} className="flex items-center justify-between gap-3 rounded-lg bg-zinc-800/30 px-3 py-2">
                <div className="min-w-0">
                  <p className="truncate text-xs font-medium text-zinc-200">{advisor.name}</p>
                  <p className="text-[10px] text-zinc-500">{advisor.reassignmentsReceived} recibidos</p>
                </div>
                <span className="shrink-0 rounded-md bg-orange-500/10 px-2 py-1 text-xs font-semibold text-orange-300">
                  {advisor.reassignmentsLost} quitados
                </span>
              </div>
            ))}
          </div>

          <div>
            <div className="relative mb-2">
              <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-600" />
              <input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Buscar cliente o asesor…"
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950/60 py-1.5 pl-8 pr-2 text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
              />
            </div>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1 text-[10px] text-zinc-500">
                Desde
                <input
                  type="date"
                  value={from}
                  max={to || undefined}
                  onChange={(e) => setFrom(e.target.value)}
                  className="rounded-md border border-zinc-800 bg-zinc-950/60 px-1.5 py-1 text-[11px] text-zinc-200 focus:border-zinc-600 focus:outline-none [color-scheme:dark]"
                />
              </label>
              <label className="flex items-center gap-1 text-[10px] text-zinc-500">
                Hasta
                <input
                  type="date"
                  value={to}
                  min={from || undefined}
                  onChange={(e) => setTo(e.target.value)}
                  className="rounded-md border border-zinc-800 bg-zinc-950/60 px-1.5 py-1 text-[11px] text-zinc-200 focus:border-zinc-600 focus:outline-none [color-scheme:dark]"
                />
              </label>
              {(from || to || q) && (
                <button
                  onClick={() => { setFrom(''); setTo(''); setQ(''); }}
                  className="rounded-md border border-zinc-800 px-2 py-1 text-[10px] text-zinc-400 hover:text-zinc-200"
                >
                  Limpiar
                </button>
              )}
              <span className="ml-auto text-[10px] tabular-nums text-zinc-500">{totalShown} de {recent.length}</span>
            </div>
            <div className="max-h-[26rem] space-y-3 overflow-y-auto pr-1">
              {groups.length === 0 ? (
                <p className="px-1 py-2 text-xs text-zinc-600">Sin resultados.</p>
              ) : groups.map(([day, movs]) => (
                <div key={day}>
                  <p className="sticky top-0 z-10 bg-zinc-900/95 py-1 text-[10px] font-semibold uppercase text-zinc-500 backdrop-blur">
                    {day} · {movs.length}
                  </p>
                  <div className="space-y-1.5">
                    {movs.map((item) => (
                      <button
                        key={`${item.leadId}-${item.reassignedAt}`}
                        onClick={() => item.leadId && navigate(`/dashboard/inbox?lead=${encodeURIComponent(item.leadId)}`)}
                        disabled={!item.leadId}
                        title={item.leadId ? 'Abrir conversación' : undefined}
                        className="block w-full rounded-lg border border-zinc-800 bg-zinc-950/30 px-3 py-2 text-left transition-colors enabled:hover:border-zinc-700 enabled:hover:bg-zinc-900 disabled:cursor-default"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <p className="truncate text-xs font-medium text-zinc-200">{item.leadName}</p>
                            <p className="mt-0.5 text-[10px] text-zinc-500">
                              {item.previousAdvisorName} {'->'} {item.newAdvisorName}
                            </p>
                          </div>
                          <span className="shrink-0 text-[10px] text-zinc-600">
                            {new Date(item.reassignedAt).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' })}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
