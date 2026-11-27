import { useState } from 'react';
import { Ban, CheckCircle2, Clock, FilePlus2, Loader2, PenLine, RefreshCw, Send } from 'lucide-react';
import {
  fetchDealExtraSignaturePdf,
  markDealSignatureCancelled,
  refreshDealSignature,
  resendDealSignature,
  type DealDocumentInfo,
  type DealDocumentKind,
  type DealSignatureInfo,
  type DealSummary,
  type SignatureStatus,
} from '../services/deals.service';
import { DealDocumentPreview } from './DealDocumentPreview';
import { SendToSignatureModal } from './SendToSignatureModal';
import { latestCurrentDocument } from '../utils/documentLot';

const LABELS: Record<DealDocumentKind, string> = { preventa: 'Preventa', promesa: 'Promesa' };

const STATUS: Record<SignatureStatus, { label: string; cls: string }> = {
  generado:        { label: 'Sin enviar', cls: 'border-zinc-700 text-zinc-400' },
  en_firma:        { label: 'En firma', cls: 'border-amber-500/40 bg-amber-500/10 text-amber-300' },
  firmado_parcial: { label: 'Firmando', cls: 'border-amber-500/40 bg-amber-500/10 text-amber-300' },
  firmado:         { label: 'Firmado', cls: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300' },
  rechazado:       { label: 'Rechazado', cls: 'border-red-500/30 bg-red-500/10 text-red-300' },
  vencido:         { label: 'Vencido', cls: 'border-red-500/30 bg-red-500/10 text-red-300' },
  anulado:         { label: 'Anulado', cls: 'border-red-500/30 bg-red-500/10 text-red-300' },
};

const pending = (s: SignatureStatus) => s === 'en_firma' || s === 'firmado_parcial';

interface SignatureCardItem {
  key:                  string;
  title:                string;
  subtitle?:            string;
  signatureStatus:      SignatureStatus;
  signature?:           DealSignatureInfo;
  signedPdfStoragePath?: string;
  target:               DealDocumentKind | { extraId: string };
  onViewSigned?:        () => Promise<void>;
  onViewOriginal?:      () => Promise<void>;
}

/**
 * Firma con DocuBlock dentro del negocio: avance de cada firmante (se actualiza solo cada
 * 10 min), reenviar invitación, ver PDFs firmados y enviar contratos o documentos adicionales.
 */
export function DealSignatureStatus({ companyId, deal, canManage, canSend, onChanged, onViewSigned }: {
  companyId: string;
  deal: DealSummary;
  /** Permisos administrativos sobre firmas (marcar anulada, descargar PDF). */
  canManage: boolean;
  /** Permiso para enviar documentos a firma y reenviar invitaciones (asesores y admins). */
  canSend?: boolean;
  onChanged: () => void;
  onViewSigned: (doc: DealDocumentInfo) => Promise<void>;
}) {
  const sendAllowed = canSend ?? canManage;
  const [modalMode, setModalMode] = useState<'contracts' | 'extra' | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cancelingKey, setCancelingKey] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [extraPreview, setExtraPreview] = useState<{ title: string; pdf: { fileName: string; blob: Blob } } | null>(null);

  const latest = (kind: DealDocumentKind) => latestCurrentDocument(deal, kind);
  const sentDocs = (['preventa', 'promesa'] as DealDocumentKind[]).map(latest).filter((d): d is DealDocumentInfo => !!d?.docublockDocumentId);
  const extras = deal.extraSignatures ?? [];

  const canSendContracts = sendAllowed && deal.status !== 'anulado' && deal.status !== 'borrador' && !!latest('preventa')
    && (['preventa', 'promesa'] as DealDocumentKind[]).some((k) => { const s = latest(k)?.signatureStatus; return !s || (!pending(s) && s !== 'firmado'); });
  const canSendExtra = sendAllowed && deal.status !== 'anulado' && deal.status !== 'borrador' && deal.buyers.length > 0 && !!deal.lot;

  if (!sentDocs.length && !extras.length && !canSendContracts && !canSendExtra) return null;

  const items: SignatureCardItem[] = [
    ...sentDocs.map((doc): SignatureCardItem => ({
      key: doc.kind,
      title: `${LABELS[doc.kind]} · v${doc.version}`,
      signatureStatus: doc.signatureStatus,
      signature: doc.signature,
      signedPdfStoragePath: doc.signedPdfStoragePath,
      target: doc.kind,
      onViewSigned: () => onViewSigned(doc),
    })),
    ...extras.map((ex): SignatureCardItem => ({
      key: `extra-${ex.id}`,
      title: ex.name,
      subtitle: ex.fileName,
      signatureStatus: ex.signatureStatus,
      signature: ex.signature,
      signedPdfStoragePath: ex.signedPdfStoragePath,
      target: { extraId: ex.id },
      onViewSigned: async () => {
        const pdf = await fetchDealExtraSignaturePdf(companyId, deal.id, ex.id, true);
        setExtraPreview({ title: `${ex.name} · FIRMADO`, pdf });
      },
      onViewOriginal: async () => {
        const pdf = await fetchDealExtraSignaturePdf(companyId, deal.id, ex.id, false);
        setExtraPreview({ title: ex.name, pdf });
      },
    })),
  ];

  const run = async (key: string, action: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await action();
      if (ok) setNotice(ok);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo completar la acción.');
    } finally {
      setBusy(null);
    }
  };

  const hasPending = items.some((i) => pending(i.signatureStatus));
  const hasSigned = items.some((i) => i.signatureStatus === 'firmado');

  return (
    <div className="mt-4 rounded-xl border border-emerald-500/30 bg-emerald-950/20 p-4 sm:p-5 shadow-lg space-y-4">
      <div className="flex flex-col gap-3">
        <div className="flex items-start gap-3">
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-emerald-400 shrink-0">
            <PenLine size={22} />
          </div>
          <div>
            <h4 className="text-sm font-bold text-zinc-100 sm:text-base">Firma Digital (DocuBlock)</h4>
            <p className="mt-0.5 text-xs text-zinc-400">
              Envía los contratos y documentos adicionales a firma electrónica para compradores y representantes legales.
            </p>
          </div>
        </div>

        {(canSendContracts || canSendExtra) && (
          <div className="flex flex-wrap gap-2">
            {canSendContracts && (
              <button
                type="button"
                disabled={!!busy}
                onClick={() => setModalMode('contracts')}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-lg shadow-emerald-950/50 hover:bg-emerald-500 transition disabled:opacity-50"
              >
                <PenLine size={14} />
                {sentDocs.length ? 'Enviar a firma de nuevo' : 'Enviar contrato a firma digital'}
              </button>
            )}
            {canSendExtra && (
              <button
                type="button"
                disabled={!!busy}
                onClick={() => setModalMode('extra')}
                className="inline-flex items-center justify-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2 text-xs font-bold text-emerald-300 hover:bg-emerald-500/20 transition disabled:opacity-50"
              >
                <FilePlus2 size={14} />
                Enviar otro documento (PDF)
              </button>
            )}
          </div>
        )}
      </div>

      {items.map((item) => {
        const st = STATUS[item.signatureStatus] ?? STATUS.generado;
        const sig = item.signature;
        return (
          <div key={item.key} className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2 border-b border-zinc-800/80 pb-2">
              <div className="min-w-0">
                <p className="truncate text-xs font-bold text-zinc-100">{item.title}</p>
                {item.subtitle && <p className="truncate text-[10px] text-zinc-500">{item.subtitle}</p>}
              </div>
              <span className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${st.cls}`}>{st.label}</span>
            </div>
            {sig && (
              <ul className="space-y-1.5">
                {[...sig.signers].sort((a, b) => a.iteration - b.iteration).map((s) => (
                  <li key={`${s.source}-${s.refId}`} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-zinc-900/50 px-2.5 py-1.5 text-xs">
                    <span className={`flex min-w-0 items-center gap-1.5 ${s.signed ? 'text-emerald-300 font-medium' : 'text-zinc-300'}`}>
                      {s.signed ? <CheckCircle2 size={13} className="text-emerald-400 shrink-0" /> : <Clock size={13} className="text-amber-400 shrink-0" />}
                      <span className="truncate">{s.name}</span>
                      <span className="shrink-0 text-zinc-500">({s.typeSign})</span>
                    </span>
                    {sendAllowed && !s.signed && pending(item.signatureStatus) && s.docublockSignerId && (
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => run(`re-${item.key}-${s.refId}`, () => resendDealSignature(companyId, deal.id, item.target, s.docublockSignerId!), `Invitación reenviada a ${s.name}`)}
                        className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/20"
                      >
                        {busy === `re-${item.key}-${s.refId}` ? <Loader2 size={11} className="animate-spin" /> : <Send size={11} />} Reenviar invitación
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {sig?.expiresAt && pending(item.signatureStatus) && (
              <p className="text-[11px] text-zinc-500">Vence: {new Date(sig.expiresAt).toLocaleString('es-CO', { day: '2-digit', month: 'short', hour: 'numeric', minute: '2-digit' })}</p>
            )}
            {sig?.lastError && <p className="text-[11px] text-amber-300">Última consulta: {sig.lastError}</p>}
            <div className="flex flex-wrap gap-2 pt-1">
              {item.signatureStatus === 'firmado' && item.signedPdfStoragePath && item.onViewSigned && (
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => run(`see-${item.key}`, item.onViewSigned!)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/50 bg-emerald-500/20 px-3.5 py-1.5 text-xs font-bold text-emerald-200 hover:bg-emerald-500/30"
                >
                  {busy === `see-${item.key}` ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />} Ver documento firmado
                </button>
              )}
              {item.onViewOriginal && item.signatureStatus !== 'firmado' && (
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => run(`orig-${item.key}`, item.onViewOriginal!)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 px-3 py-1.5 text-xs font-semibold text-zinc-300 hover:bg-zinc-800"
                >
                  {busy === `orig-${item.key}` ? <Loader2 size={12} className="animate-spin" /> : null} Ver PDF
                </button>
              )}
              {canManage && pending(item.signatureStatus) && cancelingKey !== item.key && (
                <button
                  type="button"
                  disabled={!!busy}
                  onClick={() => { setCancelingKey(item.key); setCancelReason(''); }}
                  className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 px-2.5 py-1 text-xs text-red-400 hover:bg-red-500/10"
                >
                  <Ban size={12} /> Marcar anulada
                </button>
              )}
            </div>
            {canManage && pending(item.signatureStatus) && cancelingKey === item.key && (
              <div className="mt-2 space-y-2 rounded-lg border border-red-500/30 bg-red-950/20 p-2.5">
                <p className="text-[11px] font-medium text-red-200">
                  Motivo de anulación para "{item.title}" (recuerda anularla también en el panel de DocuBlock):
                </p>
                <input
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  placeholder="Ej: Error en correo del comprador / cambio de fecha..."
                  className="w-full rounded-md border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-red-400"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={!!busy || cancelReason.trim().length < 3}
                    onClick={() => {
                      const clean = cancelReason.trim();
                      setCancelingKey(null);
                      setCancelReason('');
                      void run(`cancel-${item.key}`, () => markDealSignatureCancelled(companyId, deal.id, item.target, clean));
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-red-500/40 bg-red-500/20 px-2.5 py-1 text-[11px] font-semibold text-red-200 hover:bg-red-500/30 disabled:opacity-40"
                  >
                    <Ban size={11} /> Confirmar anulación
                  </button>
                  <button
                    type="button"
                    onClick={() => { setCancelingKey(null); setCancelReason(''); }}
                    className="px-2 py-1 text-[11px] text-zinc-400 hover:text-zinc-200"
                  >
                    Cancelar
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}

      {(hasPending || hasSigned) && (
        <div className="flex flex-wrap gap-2 pt-1">
          {hasPending && (
            <button
              type="button"
              disabled={!!busy}
              onClick={() => run('refresh', () => refreshDealSignature(companyId, deal.id))}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-300 hover:bg-zinc-800"
            >
              {busy === 'refresh' ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Actualizar estado de firmas
            </button>
          )}
          {hasSigned && (
            <button
              type="button"
              disabled={!!busy}
              onClick={() => run('resync', () => refreshDealSignature(companyId, deal.id, true), 'PDF firmado actualizado desde DocuBlock')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-300 hover:bg-zinc-800"
            >
              {busy === 'resync' ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Re-sincronizar PDF firmado
            </button>
          )}
        </div>
      )}

      {notice && <p className="text-xs text-emerald-300 font-medium">{notice}</p>}
      {error && <p className="text-xs text-red-300 font-medium">{error}</p>}
      {modalMode && (
        <SendToSignatureModal
          companyId={companyId}
          deal={deal}
          initialMode={modalMode}
          onClose={() => setModalMode(null)}
          onSent={onChanged}
        />
      )}
      {extraPreview && (
        <DealDocumentPreview
          title={extraPreview.title}
          pdf={extraPreview.pdf}
          allowPdfDownload={canManage}
          onClose={() => setExtraPreview(null)}
        />
      )}
    </div>
  );
}
