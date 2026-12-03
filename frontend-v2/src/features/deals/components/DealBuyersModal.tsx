import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, Loader2, Plus, Search, Trash2, UserRound, Users } from 'lucide-react';
import { Button } from '@/shared/components/Button';
import { CountryPhoneInput } from '@/shared/components/CountryPhoneInput';
import { InfoTip, Tooltip } from '@/shared/components/Tooltip';
import {
  buildInternationalPhone,
  detectCountryFromInput,
  getCountryByIso,
} from '@/features/inbox/services/contacts.service';
import type { Lead } from '@/features/inbox/types';
import {
  findClientByIdentification,
  GENDER_LABELS,
  IDENTIFICATION_LABELS,
  MARITAL_LABELS,
  MAX_BUYERS,
  missingClientFields,
  normalizeMobile,
  saveDealBuyers,
  type ClientInput,
  type ClientProfile,
  type DealSummary,
  type IdentificationKind,
} from '../services/deals.service';
import { useDocuBlockPlaces } from '../hooks/useDocuBlockCities';
import { PlaceSelect } from './PlaceSelect';
import { DealField as Field, DealSheet, DealSheetFooter, dealInputCls as inputCls } from './DealSheet';

interface DealBuyersModalProps {
  companyId:       string;
  deal:            DealSummary;
  /** Lead del negocio (para prellenar el titular). Desde Negocios puede no estar cargado aún. */
  lead?:           Pick<Lead, 'name' | 'phone' | 'metadata'> | null;
  /** Compradores de otro negocio del mismo cliente para prellenar si este negocio está vacío. */
  fallbackBuyers?: ClientProfile[];
  onClose:         () => void;
  onSaved:         () => void | Promise<void>;
}

const EMPTY_BUYER: ClientInput = {
  personKind: 'natural',
  firstNames: '',
  lastNames: '',
  residenceCity: '',
  address: '',
  identificationKind: 'CC',
  identificationNumber: '',
  expeditionCity: '',
  expeditionDate: '',
  mobile: '',
  email: '',
};

export function profileToInput(p: ClientProfile): ClientInput {
  const { id: _id, leadIds: _leads, createdAt: _c, updatedAt: _u, ...input } = p;
  return { ...EMPTY_BUYER, ...input };
}

/** Primer comprador a partir del lead: "Carlos Andrés Prueba Uno" → 2 nombres + apellidos. */
function buyerFromLead(lead: Partial<Pick<Lead, 'name' | 'phone' | 'metadata'>>): ClientInput {
  const words = (lead.name ?? '').trim().split(/\s+/).filter(Boolean);
  const cut = words.length >= 3 ? 2 : Math.min(1, words.length);
  const email = typeof lead.metadata?.email === 'string' ? lead.metadata.email : '';
  return {
    ...EMPTY_BUYER,
    firstNames: words.slice(0, cut).join(' ').toUpperCase(),
    lastNames: words.slice(cut).join(' ').toUpperCase(),
    mobile: lead.phone?.startsWith('+') ? lead.phone : '',
    email,
  };
}

/** Comprador en edición con una llave estable (para abrir/cerrar y quitar sin mezclar fichas). */
interface BuyerDraft { key: number; data: ClientInput }

export function DealBuyersModal({ companyId, deal, lead, fallbackBuyers, onClose, onSaved }: DealBuyersModalProps) {
  // Ciudades con el nombre exacto de DocuBlock (si no coinciden, la firma falla).
  const docublock = useDocuBlockPlaces(companyId);
  const nextKey = useRef(0);
  const initialProfiles = deal.buyerProfiles.length
    ? deal.buyerProfiles
    : fallbackBuyers && fallbackBuyers.length
    ? fallbackBuyers
    : null;

  const [buyers, setBuyers] = useState<BuyerDraft[]>(() =>
    (initialProfiles
      ? initialProfiles.map(profileToInput)
      : [buyerFromLead(lead ?? { name: deal.leadName })]
    ).map((data) => ({ key: nextKey.current++, data })),
  );
  // Abiertos al empezar: los que tienen datos pendientes (o el titular si todo está completo).
  const [open, setOpen] = useState<Set<number>>(() => {
    const pending = buyers.filter((b) => missingClientFields(b.data).length > 0).map((b) => b.key);
    return new Set(pending.length ? pending : [buyers[0]!.key]);
  });
  const [found, setFound] = useState<Record<number, ClientProfile | null>>({});
  const [searching, setSearching] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const update = (key: number, patch: Partial<ClientInput>) =>
    setBuyers((prev) => prev.map((b) => (b.key === key ? { ...b, data: { ...b.data, ...patch } } : b)));

  const toggle = (key: number) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const lookup = async (key: number) => {
    const b = buyers.find((x) => x.key === key)?.data;
    if (!b || b.identificationNumber.trim().length < 3) return;
    setSearching(key);
    try {
      const client = await findClientByIdentification(companyId, b.identificationKind, b.identificationNumber);
      setFound((prev) => ({ ...prev, [key]: client }));
    } catch {
      setFound((prev) => ({ ...prev, [key]: null }));
    } finally {
      setSearching(null);
    }
  };

  const addBuyer = () => {
    const key = nextKey.current++;
    setBuyers((prev) => [...prev, { key, data: { ...EMPTY_BUYER } }]);
    setOpen((prev) => new Set(prev).add(key));
    // Llevar al nuevo comprador a la vista (en celular queda debajo del pliegue).
    window.setTimeout(() => document.getElementById(`buyer-${key}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
  };

  const removeBuyer = (key: number, label: string) => {
    if (!window.confirm(`¿Quitar a ${label} de este negocio?`)) return;
    setBuyers((prev) => prev.filter((b) => b.key !== key));
  };

  const missing = buyers.map((b) => missingClientFields(b.data));
  const pendingCount = missing.filter((m) => m.length > 0).length;
  const canSave = pendingCount === 0;
  const hasContractsOrSignature =
    !['borrador', 'plan_listo'].includes(deal.status) || (deal.documents?.length ?? 0) > 0;
  const hasPendingSignature = (deal.documents ?? []).some(
    (d) => d.signatureStatus === 'en_firma' || d.signatureStatus === 'firmado_parcial',
  );

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await saveDealBuyers(companyId, deal.id, buyers.map(({ data: b }) => ({
        ...b,
        mobile: normalizeMobile(b.mobile),
        ...(b.personKind === 'juridica'
          ? {
              birthDate: undefined,
              maritalStatus: undefined,
              gender: undefined,
              businessName: b.firstNames.trim() || undefined,
              identificationRepLegal: b.identificationRepLegal?.trim() || undefined,
            }
          : { businessName: undefined, identificationRepLegal: undefined }),
      })));
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudieron guardar los compradores.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <DealSheet
      title="Compradores del negocio"
      subtitle="Pasan a la preventa, promesa y firma digital de este negocio (quitar o cambiar aquí no afecta otros lotes)."
      icon={<Users size={18} />}
      onClose={onClose}
      width="lg"
      bodyClassName="space-y-3"
      footer={
        <DealSheetFooter
          error={error}
          info={canSave
            ? <span className="flex items-center gap-1 text-emerald-300"><CheckCircle2 size={13} /> {buyers.length} {buyers.length === 1 ? 'comprador' : 'compradores'} · datos completos</span>
            : <span className="text-amber-300/90">Faltan datos en {pendingCount === 1 ? '1 comprador' : `${pendingCount} compradores`}</span>}
          actions={<>
            <Button variant="ghost" onClick={onClose} className="h-11 sm:h-auto sm:px-3 sm:py-1.5 sm:text-xs">Cancelar</Button>
            <Button onClick={handleSave} loading={saving} disabled={!canSave} className="h-11 sm:h-auto sm:px-3 sm:py-1.5 sm:text-xs">
              Guardar compradores
            </Button>
          </>}
        />
      }
    >
      {hasContractsOrSignature && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
          <AlertTriangle size={16} className="mt-0.5 shrink-0 text-amber-400" />
          <div className="space-y-1">
            <p className="font-semibold text-amber-100">Este negocio ya tiene contratos generados o en firma</p>
            <p className="text-[11px] leading-relaxed text-amber-200/90">
              Guardar aquí actualiza la ficha de los compradores en el CRM, pero <strong>no modifica automáticamente</strong> los documentos ya creados ni los firmantes enviados a DocuBlock.
              {hasPendingSignature
                ? ' Para que el cambio quede en el contrato, marca como anulado el envío en firma actual y vuelve a generar Preventa y Promesa desde la pestaña Contratos.'
                : ' Para que el cambio aparezca en los contratos, vuelve a generar la Preventa (y luego la Promesa) desde la pestaña Contratos.'}
            </p>
          </div>
        </div>
      )}

      {buyers.map(({ key, data: b }, i) => {
        const natural = b.personKind === 'natural';
        const match = found[key];
        const isOpen = open.has(key);
        const label = i === 0 ? 'Comprador titular' : `Comprador ${i + 1}`;
        const fullName = `${b.firstNames} ${natural ? b.lastNames : ''}`.trim();
        const pending = missing[i]!;
        return (
          <section key={key} id={`buyer-${key}`} className="scroll-mt-2 rounded-xl border border-zinc-800 bg-zinc-950/40">
            {/* Encabezado plegable: nombre, documento y si le faltan datos. */}
            <button
              type="button"
              onClick={() => toggle(key)}
              aria-expanded={isOpen}
              className={`flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-zinc-900/60 ${isOpen ? 'rounded-t-xl' : 'rounded-xl'}`}
            >
              <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${pending.length ? 'bg-amber-500/10 text-amber-300' : 'bg-emerald-500/10 text-emerald-300'}`}>
                {pending.length ? <UserRound size={16} /> : <CheckCircle2 size={16} />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[11px] font-semibold uppercase tracking-wider text-zinc-500">{label}</span>
                <span className="block truncate text-sm font-semibold text-zinc-100">{fullName || 'Sin nombre'}</span>
                <span className="block truncate text-xs text-zinc-500">
                  {b.identificationNumber ? `${b.identificationKind} ${b.identificationNumber}` : 'Sin documento'}
                  {pending.length > 0 && <span className="text-amber-300/90"> · faltan {pending.length} dato{pending.length === 1 ? '' : 's'}</span>}
                </span>
              </span>
              <ChevronDown size={18} className={`shrink-0 text-zinc-500 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
            </button>

            {isOpen && (
              <div className="space-y-4 border-t border-zinc-800 px-4 pb-4 pt-3">
                <Group
                  title="Identificación"
                  tip="Escribe la cédula o NIT y pulsa la lupa para autocompletar si el cliente ya tiene ficha en el CRM."
                >
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <Field label="Tipo de cliente">
                      <select className={inputCls} value={b.personKind} onChange={(e) => update(key, { personKind: e.target.value as ClientInput['personKind'] })}>
                        <option value="natural">Persona natural</option>
                        <option value="juridica">Persona jurídica</option>
                      </select>
                    </Field>
                    <Field label="Tipo de identificación">
                      <select
                        className={inputCls}
                        value={b.identificationKind}
                        onChange={(e) => update(key, { identificationKind: e.target.value as IdentificationKind })}
                      >
                        {Object.entries(IDENTIFICATION_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                      </select>
                    </Field>
                    <Field label="Número de identificación">
                      <div className="flex gap-2 sm:gap-1.5">
                        <input
                          className={inputCls}
                          value={b.identificationNumber}
                          onChange={(e) => update(key, { identificationNumber: e.target.value })}
                          onBlur={() => lookup(key)}
                          inputMode={b.identificationKind === 'PAS' ? 'text' : 'numeric'}
                          autoComplete="off"
                        />
                        <Tooltip content="Buscar ficha guardada en el CRM">
                          <button
                            type="button"
                            onClick={() => lookup(key)}
                            className="flex h-full w-11 shrink-0 items-center justify-center rounded-lg border border-zinc-700 text-zinc-400 hover:text-zinc-200 sm:w-8 sm:rounded-md"
                            aria-label="Buscar ficha guardada"
                          >
                            {searching === key ? <Loader2 size={15} className="animate-spin" /> : <Search size={15} />}
                          </button>
                        </Tooltip>
                      </div>
                    </Field>
                  </div>

                  {match && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-200 sm:text-[11px]">
                      <span>Ya existe una ficha de {match.firstNames} {match.lastNames}.</span>
                      <button
                        type="button"
                        onClick={() => { update(key, profileToInput(match)); setFound((prev) => ({ ...prev, [key]: null })); }}
                        className="rounded-md bg-emerald-500/20 px-3 py-1.5 font-semibold hover:bg-emerald-500/30"
                      >
                        Usar esa ficha
                      </button>
                    </div>
                  )}
                </Group>

                <Group title={natural ? 'Datos personales' : 'Empresa'}>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field label={natural ? 'Nombres' : 'Razón social'}>
                      <input className={inputCls} value={b.firstNames} autoCapitalize="characters" autoComplete="off"
                        onChange={(e) => update(key, { firstNames: e.target.value })} />
                    </Field>
                    {natural ? (
                      <Field label="Apellidos">
                        <input className={inputCls} value={b.lastNames} autoCapitalize="characters" autoComplete="off"
                          onChange={(e) => update(key, { lastNames: e.target.value })} />
                      </Field>
                    ) : (
                      <Field label="Cédula representante legal (opcional)">
                        <input className={inputCls} value={b.identificationRepLegal ?? ''} inputMode="numeric" autoComplete="off"
                          placeholder="Ej: 1019234567"
                          onChange={(e) => update(key, { identificationRepLegal: e.target.value })} />
                      </Field>
                    )}
                  </div>
                  {natural && (
                    <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                      <Field label="Fecha de nacimiento" className="col-span-2 sm:col-span-1">
                        <input type="date" className={inputCls} value={b.birthDate ?? ''} onChange={(e) => update(key, { birthDate: e.target.value || undefined })} />
                      </Field>
                      <Field label="Estado civil">
                        <select className={inputCls} value={b.maritalStatus ?? ''} onChange={(e) => update(key, { maritalStatus: (e.target.value || undefined) as ClientInput['maritalStatus'] })}>
                          <option value="">Seleccionar</option>
                          {Object.entries(MARITAL_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                        </select>
                      </Field>
                      <Field label="Género">
                        <select className={inputCls} value={b.gender ?? ''} onChange={(e) => update(key, { gender: (e.target.value || undefined) as ClientInput['gender'] })}>
                          <option value="">Seleccionar</option>
                          {Object.entries(GENDER_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                        </select>
                      </Field>
                    </div>
                  )}
                </Group>

                <Group
                  title="Expedición y residencia"
                  tip="Las ciudades deben seleccionarse de la lista oficial de DocuBlock para que la firma digital no sea rechazada."
                >
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <Field label="País y ciudad de expedición">
                      <PlaceSelect places={docublock} country={b.expeditionCountry} city={b.expeditionCity} className={inputCls} onChange={(v) => update(key, { expeditionCountry: v.country, expeditionCity: v.city })} />
                    </Field>
                    <Field label="Fecha de expedición">
                      <input type="date" className={inputCls} value={b.expeditionDate} onChange={(e) => update(key, { expeditionDate: e.target.value })} />
                    </Field>
                    <Field label="País y ciudad de residencia">
                      <PlaceSelect places={docublock} country={b.residenceCountry} city={b.residenceCity} className={inputCls} onChange={(v) => update(key, { residenceCountry: v.country, residenceCity: v.city })} />
                    </Field>
                  </div>
                </Group>

                <Group title="Contacto">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <Field label="Dirección">
                      <input className={inputCls} value={b.address} autoComplete="off" onChange={(e) => update(key, { address: e.target.value })} />
                    </Field>
                    <Field label="Correo">
                      <input type="email" inputMode="email" autoCapitalize="none" autoCorrect="off" autoComplete="off" className={inputCls} value={b.email}
                        onChange={(e) => update(key, { email: e.target.value })} />
                    </Field>
                  </div>
                  <div className="mt-3">
                    <Field
                      label={
                        <span className="inline-flex items-center gap-1">
                          Celular
                          <InfoTip text="El prefijo se ajusta con el selector de país para que DocuBlock envíe la firma internacional por WhatsApp o SMS correctamente." />
                        </span>
                      }
                    >
                      <BuyerMobileInput
                        value={b.mobile}
                        residenceCountry={b.residenceCountry}
                        docublockCountries={docublock.countries.map((c) => c.name)}
                        onChange={(mobile) => update(key, { mobile })}
                      />
                    </Field>
                  </div>
                </Group>

                {pending.length > 0 && (
                  <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200 sm:text-[11px]">
                    Falta: {pending.join(', ')}.
                  </p>
                )}

                {buyers.length > 1 && (
                  <button
                    type="button"
                    onClick={() => removeBuyer(key, fullName || label)}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-1 text-xs text-red-400 hover:text-red-300 sm:min-h-0 sm:text-[11px]"
                  >
                    <Trash2 size={13} /> Quitar este comprador
                  </button>
                )}
              </div>
            )}
          </section>
        );
      })}

      {buyers.length < MAX_BUYERS && (
        <button
          type="button"
          onClick={addBuyer}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-zinc-700 px-3 py-3 text-sm text-zinc-300 hover:border-emerald-500/60 hover:text-emerald-300 sm:w-auto sm:justify-start sm:py-2 sm:text-xs"
        >
          <Plus size={15} /> Agregar comprador
        </button>
      )}
    </DealSheet>
  );
}

function Group({ title, tip, children }: { title: string; tip?: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-zinc-300 sm:text-[11px]">
        <span>{title}</span>
        {tip && <InfoTip text={tip} size={12} />}
      </p>
      {children}
    </div>
  );
}

const normCountry = (v: string) =>
  v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

function splitMobile(raw: string): { iso: string; localDigits: string } {
  const normalized = normalizeMobile(raw || '');
  if (!normalized) return { iso: 'co', localDigits: '' };
  if (normalized.startsWith('+')) return detectCountryFromInput(normalized, 'co');
  return { iso: 'co', localDigits: normalized.replace(/\D/g, '') };
}

function BuyerMobileInput({ value, residenceCountry, docublockCountries, onChange }: {
  value: string;
  residenceCountry?: string;
  docublockCountries: string[];
  onChange: (mobile: string) => void;
}) {
  const [{ iso, localDigits }, setState] = useState(() => splitMobile(value));
  const isoRef = useRef(iso);
  isoRef.current = iso;

  useEffect(() => {
    const built = buildInternationalPhone(iso, localDigits).fullPhone;
    const normalized = normalizeMobile(value || '');
    if (normalized !== built && !(normalized === '' && localDigits === '')) {
      const next = splitMobile(value);
      isoRef.current = next.iso;
      setState(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  const selected = getCountryByIso(iso);
  const currentRes = residenceCountry || 'Colombia';
  const countryMismatch =
    Boolean(localDigits) &&
    normCountry(selected.name) !== normCountry(currentRes) &&
    !(selected.iso === 'us' && normCountry(currentRes).includes('estados unidos'));
  // País del celular que DocuBlock no tiene (p. ej. Bélgica): no se puede escoger como residencia.
  const phoneCountryInDocuBlock =
    docublockCountries.length === 0 ||
    docublockCountries.some((name) => normCountry(name) === normCountry(selected.name));

  return (
    <div>
      <CountryPhoneInput
        countryIso={iso}
        phone={localDigits}
        required={false}
        onCountryChange={(nextIso) => {
          isoRef.current = nextIso;
          const max = getCountryByIso(nextIso).maxDigits;
          const nextLocal = localDigits.replace(/\D/g, '').slice(0, max);
          setState({ iso: nextIso, localDigits: nextLocal });
          onChange(buildInternationalPhone(nextIso, nextLocal).fullPhone);
        }}
        onPhoneChange={(nextLocal) => {
          const activeIso = isoRef.current;
          setState({ iso: activeIso, localDigits: nextLocal });
          onChange(buildInternationalPhone(activeIso, nextLocal).fullPhone);
        }}
      />
      {countryMismatch && (
        <p className="mt-1 text-[11px] text-amber-300/90">
          {phoneCountryInDocuBlock
            ? <>Para firma en DocuBlock, el prefijo sigue el país de residencia ({currentRes}). Si el comprador reside en {selected.name}, selecciónalo arriba también.</>
            : <>{selected.name} todavía no existe en DocuBlock, por eso no aparece en país de residencia. Hay que pedirle a DocuBlock que lo cree (con sus ciudades); mientras tanto la firma le llegaría a este celular con el prefijo de {currentRes}.</>}
        </p>
      )}
    </div>
  );
}
