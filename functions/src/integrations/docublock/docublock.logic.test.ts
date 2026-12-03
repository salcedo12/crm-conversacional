import { test, expect } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import {
  buyerEndorsement,
  documentProgress,
  localCellphone,
  signerCellphone,
  mergeSignerProgress,
  missingSignerData,
  userEndorsement,
  userRoleName,
  DOCUBLOCK_ORGANIZATION_ID,
} from './docublock.logic';
import { buyersSignedBothContracts, signatureDealStatus, formatSignatureStopActivity } from '../../modules/deals/dealSignature.logic';
import { tramiteFields } from '../../modules/inventory/inventory.logic';
import type { ClientProfile, DealDocument } from '../../modules/deals/deals.types';

const client: ClientProfile = {
  id: 'c1', companyId: 'co', personKind: 'natural', firstNames: ' Ana  María ', lastNames: 'Pérez Gómez',
  residenceCity: 'Ibagué', address: 'Calle 1', identificationKind: 'CC', identificationNumber: '452245414',
  expeditionCity: 'Ibagué', expeditionDate: '2021-07-27', mobile: '+573022911626', email: 'Ana@Correo.com',
  leadIds: [], createdAt: Timestamp.now(), updatedAt: Timestamp.now(),
};

test('comprador → firmante de DocuBlock (celular sin indicativo, correo en minúscula)', () => {
  const e = buyerEndorsement(client, { typeSign: 'PROMITENTE COMPRADOR', iteration: 1, principal: true, requirePhoto: true });
  expect(e).toMatchObject({
    firstName: 'Ana María', lastName: 'Pérez Gómez', identification: '452245414', cellphone: '3022911626',
    email: 'ana@correo.com', expeditionDate: '2021-07-27', identificationKind: 'CC', principalSigner: true,
    reqDocument: true, iteration: 1, kindPerson: 'Persona Natural', country: 'Colombia',
  });
  expect(missingSignerData(e)).toEqual([]);
  expect(localCellphone('3001234567')).toBe('3001234567');
  expect(localCellphone('+13139772852', 'US')).toBe('3139772852');
  expect(localCellphone('+34641357991', 'ES')).toBe('641357991');
  expect(localCellphone('+525512345678', 'MX')).toBe('5512345678');
  expect(localCellphone('+32465820228', 'BE')).toBe('465820228');
  expect(localCellphone('+447700900123', 'UK')).toBe('7700900123');
});

test('celular extranjero con residencia de otro país se manda con indicativo', () => {
  expect(signerCellphone('+32466334973', 'CO')).toBe('+32466334973');
  expect(signerCellphone('+32466334973', 'BE')).toBe('466334973');
  expect(signerCellphone('+573001112233', 'CO')).toBe('3001112233');
  expect(signerCellphone('3001112233', 'CO')).toBe('3001112233');
  expect(signerCellphone('+13139772852', 'US')).toBe('3139772852');
  expect(signerCellphone('', 'CO')).toBe('');
});

test('usuario de Meraki en DocuBlock → firmante (secuencia 2, sin foto)', () => {
  const user = {
    _id: 'u1', names: 'JHON ESPER', surNames: 'TOLEDO CASTAÑEDA', email: 'jhon@meraki.co', phone: '+573001112233',
    identificationType: 'CC', identification: '12207629', expeditionDate: '1990-01-01T00:00:00.000Z',
    organizations: [{ organization: { _id: DOCUBLOCK_ORGANIZATION_ID }, role: { name: 'Administrador' } }],
  };
  const e = userEndorsement(user, { typeSign: 'PROMITENTE VENDEDOR', iteration: 2 });
  expect(e).toMatchObject({ firstName: 'JHON ESPER', identification: '12207629', expeditionDate: '1990-01-01', reqDocument: false, iteration: 2, cellphone: '3001112233' });
  const oidUser = {
    ...user,
    identificationType: '661a27059d979c2242a463a5',
    city: { _id: 'c1', name: 'Ibagué' },
    country: { _id: '661a1fb2a0e9e20423fe6cc8', name: 'Colombia' },
  };
  expect(userEndorsement(oidUser, { typeSign: 'PROMITENTE VENDEDOR', iteration: 2 })).toMatchObject({
    identificationKind: 'CC',
    city: 'Ibagué',
    country: 'Colombia',
  });
  expect(userRoleName(user)).toBe('Administrador');
  expect(missingSignerData({ ...e, email: '', identification: '' })).toEqual(['número de documento', 'correo']);
});

test('estado de DocuBlock: en firma, parcial, firmado y vencido', () => {
  const signer = (checked: number, order: number) => ({ checked, order, typeSign: 'X', identity: { signer: { _id: `s${order}`, firstName: 'A', lastName: 'B', email: `s${order}@x.co` } } });
  const future = '2099-01-01T00:00:00.000Z';
  expect(documentProgress({ _id: 'd', signatureProgress: 1, endorsement: [signer(0, 1), signer(0, 2)], versions: [{ expirationSign: future }] }).status).toBe('en_firma');
  expect(documentProgress({ _id: 'd', signatureProgress: 1, endorsement: [signer(1, 1), signer(0, 2)], versions: [{ expirationSign: future }] }).status).toBe('firmado_parcial');
  const done = documentProgress({ _id: 'd', signatureProgress: 3, endorsement: [signer(1, 1), signer(1, 2)], versions: [{ path: 'https://s3/firmado.pdf', expirationSign: future }] });
  expect(done).toMatchObject({ status: 'firmado', fileUrl: 'https://s3/firmado.pdf' });
  expect(done.signers.map((s) => s.endorsementId)).toEqual(['s1', 's2']);
  expect(documentProgress({ _id: 'd', signatureProgress: 1, endorsement: [signer(1, 1), signer(0, 2)], versions: [{ expirationSign: '2020-01-01T00:00:00.000Z' }] }).status).toBe('vencido');
  const wrapped = documentProgress({
    _id: 'd',
    signatureProgress: 1,
    endorsement: [signer(0, 1)],
    versions: [{ path: 'https://s3/signed.pdf', _doc: { expirationSign: future } }],
  });
  expect(wrapped).toMatchObject({ status: 'en_firma', fileUrl: 'https://s3/signed.pdf', expiresAt: future });
});

test('estado del negocio con preventa y promesa enviadas a la vez', () => {
  const doc = (kind: 'preventa' | 'promesa', signatureStatus: DealDocument['signatureStatus']) => ({ kind, version: 1, signatureStatus } as DealDocument);
  expect(signatureDealStatus({ status: 'plan_listo', documents: [doc('preventa', 'en_firma'), doc('promesa', 'en_firma')] })).toBe('preventa_en_firma');
  expect(signatureDealStatus({ status: 'preventa_en_firma', documents: [doc('preventa', 'firmado'), doc('promesa', 'firmado_parcial')] })).toBe('promesa_en_firma');
  expect(signatureDealStatus({ status: 'promesa_en_firma', documents: [doc('preventa', 'firmado'), doc('promesa', 'firmado')] })).toBe('promesa_firmada');
  // La promesa puede terminar antes que la preventa: sigue "preventa en firma".
  expect(signatureDealStatus({ status: 'preventa_en_firma', documents: [doc('preventa', 'firmado_parcial'), doc('promesa', 'firmado')] })).toBe('preventa_en_firma');
  expect(signatureDealStatus({ status: 'preventa_en_firma', documents: [doc('preventa', 'anulado'), doc('promesa', 'anulado')] })).toBe('plan_listo');
  expect(signatureDealStatus({ status: 'anulado', documents: [doc('preventa', 'en_firma')] })).toBe('anulado');
});

test('venta = compradores firmaron preventa y promesa (sin esperar a Meraki)', () => {
  const s = (source: 'buyer' | 'docublock_user', signed: boolean) => ({ source, signed } as DealDocument['signature'] extends infer T ? T extends { signers: Array<infer S> } ? S : never : never);
  const doc = (kind: 'preventa' | 'promesa', signatureStatus: DealDocument['signatureStatus'], signers: ReturnType<typeof s>[]) =>
    ({ kind, version: 1, signatureStatus, docublockDocumentId: `${kind}-1`, signature: { signers } } as unknown as DealDocument);
  const both = [s('buyer', true), s('buyer', true), s('docublock_user', false)];
  // María Andrea / Juan Pablo: firmaron los dos compradores ambos documentos; falta Meraki → venta.
  expect(buyersSignedBothContracts({ status: 'preventa_en_firma', documents: [doc('preventa', 'firmado_parcial', both), doc('promesa', 'firmado_parcial', both)] })).toBe(true);
  // Los Ángeles 54: Edgar no ha firmado la promesa → todavía no.
  expect(buyersSignedBothContracts({ status: 'preventa_en_firma', documents: [doc('preventa', 'firmado_parcial', both), doc('promesa', 'firmado_parcial', [s('buyer', true), s('buyer', false)])] })).toBe(false);
  // Solo preventa enviada → no.
  expect(buyersSignedBothContracts({ status: 'preventa_en_firma', documents: [doc('preventa', 'firmado', both)] })).toBe(false);
  // Anulado o documento anulado → no.
  expect(buyersSignedBothContracts({ status: 'anulado', documents: [doc('preventa', 'firmado', both), doc('promesa', 'firmado', both)] })).toBe(false);
  expect(buyersSignedBothContracts({ status: 'plan_listo', documents: [doc('preventa', 'anulado', both), doc('promesa', 'firmado_parcial', both)] })).toBe(false);
  expect(buyersSignedBothContracts({ status: 'promesa_firmada', documents: [doc('preventa', 'firmado', []), doc('promesa', 'firmado', [])] })).toBe(true);
});

test('lote en firma: TRAMITE sin vencimiento y marcado para que liberarLotes no lo suelte', () => {
  expect(tramiteFields(new Date('2026-10-29T12:00:00Z'), { dealId: 'd1', companyId: 'co', advisorName: 'Ana' })).toMatchObject({
    status: 'TRAMITE', fechaVencimiento: '', crmDealId: 'd1', crmSignature: true,
  });
});

test('ciudades: se envía el nombre exacto de DocuBlock (con tildes) y se sugieren parecidas', async () => {
  const { matchCity, suggestCities, COLOMBIA_ID } = await import('./docublock.logic');
  const cities = [
    { _id: '1', name: 'Ibagué', country: COLOMBIA_ID },
    { _id: '2', name: 'Bogotá', country: { _id: COLOMBIA_ID } },
    { _id: '3', name: 'Sahagun', country: COLOMBIA_ID },
    { _id: '4', name: 'Sahagún', country: COLOMBIA_ID },
    { _id: '5', name: 'El Espinal', country: COLOMBIA_ID },
    { _id: '6', name: 'Madrid', country: 'es' },
  ];
  const countries = [{ _id: COLOMBIA_ID, name: 'Colombia' }, { _id: 'es', name: 'España' }];
  expect(matchCity('IBAGUE', cities, countries)).toEqual({ city: 'Ibagué', country: 'Colombia' });
  expect(matchCity(' bogota ', cities, countries)?.city).toBe('Bogotá');
  expect(matchCity('Sahagun', cities, countries)?.city).toBe('Sahagún');
  expect(matchCity('Madrid', cities, countries)).toEqual({ city: 'Madrid', country: 'España' });
  expect(matchCity('Espinal', cities, countries)).toBeNull();
  expect(suggestCities('Espinal', cities)).toEqual(['El Espinal']);
});

test('país: DocuBlock lo pide como abreviatura ("CO")', async () => {
  const { countryCode, COLOMBIA_ID } = await import('./docublock.logic');
  const countries = [{ _id: COLOMBIA_ID, name: 'Colombia', abbreviation: 'CO' }, { _id: 'es', name: 'España', abbreviation: 'ES' }];
  expect(countryCode('Colombia', countries)).toBe('CO');
  expect(countryCode('españa', countries)).toBe('ES');
  expect(countryCode(undefined, countries)).toBe('CO');
  expect(countryCode('Narnia', countries)).toBe('CO');
});

test('persona jurídica: envía businessName e identificationRepLegal sin exigir apellidos', () => {
  const empresa: ClientProfile = {
    id: 'NIT-900123456-7',
    companyId: 'co',
    personKind: 'juridica',
    firstNames: 'INVERSIONES ABC S.A.S',
    lastNames: '',
    identificationRepLegal: '1019234567',
    residenceCity: 'Ibagué',
    address: 'Cra 5 # 10-20',
    identificationKind: 'NIT',
    identificationNumber: '900123456-7',
    expeditionCity: 'Ibagué',
    expeditionDate: '2015-06-01',
    mobile: '+573001112233',
    email: 'gerencia@abc.com',
    leadIds: [],
    createdAt: Timestamp.now(),
    updatedAt: Timestamp.now(),
  };
  const e = buyerEndorsement(empresa, { typeSign: 'PROMITENTE COMPRADOR', iteration: 1, principal: true, requirePhoto: false });
  expect(e).toMatchObject({
    kindPerson: 'Persona Juridica',
    businessName: 'INVERSIONES ABC S.A.S',
    identificationRepLegal: '1019234567',
    identificationKind: 'NIT',
    identification: '900123456-7',
  });
  expect(missingSignerData(e)).toEqual([]);
});

test('mergeSignerProgress conserva docublockSignerId al crear o sincronizar', () => {
  const merged = mergeSignerProgress(
    [{ source: 'buyer', refId: 'c1', name: 'Ana María', email: 'ana@correo.com', typeSign: 'PROMITENTE COMPRADOR', iteration: 1, signed: false }],
    [{ endorsementId: 'signer-abc', name: 'Ana María', email: 'otro@correo.com', typeSign: 'PROMITENTE COMPRADOR', order: 1, signed: false }],
  );
  expect(merged[0]).toMatchObject({ docublockSignerId: 'signer-abc', signed: false });
});

test('formatSignatureStopActivity: mensajes claros al anular, rechazar o vencer sin tecnicismos', () => {
  expect(formatSignatureStopActivity({
    status: 'anulado',
    documentLabel: 'Preventa',
    version: 1,
    source: 'docublock',
    hasPendingOthers: false,
    lotReturnedToReserve: true,
  })).toEqual({
    title: 'Preventa: documento anulado en DocuBlock',
    lines: [
      'Versión 1 · El proceso de firma fue cancelado directamente en DocuBlock',
      'Sin firmas activas · El lote volvió a reserva (NEGOCIACIÓN) y ya puedes enviar una nueva versión',
    ],
  });

  expect(formatSignatureStopActivity({
    status: 'anulado',
    documentLabel: 'Promesa',
    version: 2,
    source: 'crm',
    reason: 'Error en el correo del comprador',
    hasPendingOthers: true,
    lotReturnedToReserve: false,
  })).toEqual({
    title: 'Promesa: documento anulado en el CRM',
    lines: [
      'Versión 2 · Motivo: Error en el correo del comprador',
      'Otros documentos siguen pendientes de firma · El lote continúa en TRÁMITE',
    ],
  });

  expect(formatSignatureStopActivity({
    status: 'rechazado',
    documentLabel: 'Preventa',
    version: 1,
    source: 'docublock',
    signerEmail: 'comprador@correo.com',
    hasPendingOthers: false,
    lotReturnedToReserve: false,
  })).toEqual({
    title: 'Preventa: firma rechazada',
    lines: [
      'Versión 1 · comprador@correo.com rechazó firmar el documento en DocuBlock',
      'Ya puedes enviar una nueva versión a firma si lo necesitas',
    ],
  });

  expect(formatSignatureStopActivity({
    status: 'vencido',
    documentLabel: 'Otrosí No. 1',
    source: 'docublock',
    hasPendingOthers: false,
    lotReturnedToReserve: false,
  })).toEqual({
    title: 'Otrosí No. 1: enlace de firma vencido',
    lines: [
      'El plazo para firmar venció sin completarse en DocuBlock',
      'Ya puedes enviar una nueva versión a firma si lo necesitas',
    ],
  });
});

test('documentProgress: espera signatureProgress=3 y prioriza versión más reciente o certificado', () => {
  const signer = (checked: number, order: number) => ({ checked, order, typeSign: 'X', identity: { signer: { _id: `s${order}`, firstName: 'A', lastName: 'B', email: `s${order}@x.co` } } });
  const future = '2099-01-01T00:00:00.000Z';

  // Todos firmaron (checked=1) pero DocuBlock sigue en signatureProgress=1 generando la v2 con hoja de firmas:
  // NO debe marcarse 'firmado' todavía para no descargar la v1 sin firmas.
  const waitingV2 = documentProgress({
    _id: 'd',
    signatureProgress: 1,
    endorsement: [signer(1, 1), signer(1, 2)],
    versions: [{ path: 'https://s3/v1-sin-firmas.pdf', version: 1, expirationSign: future }],
  });
  expect(waitingV2.status).toBe('firmado_parcial');

  // Versiones ordenadas descendente ([v2, v1]) o con _doc wrapper: elige v2 primero y conserva candidatas.
  const descVersions = documentProgress({
    _id: 'd',
    signatureProgress: 3,
    path: 'https://s3/doc-path.pdf',
    endorsement: [signer(1, 1), signer(1, 2)],
    versions: [
      { _doc: { path: 'https://s3/v2-con-hoja-firmas.pdf', version: 2, expirationSign: future } },
      { _doc: { path: 'https://s3/v1-sin-firmas.pdf', version: 1, expirationSign: future } },
    ],
  });
  expect(descVersions.status).toBe('firmado');
  expect(descVersions.fileUrl).toBe('https://s3/v2-con-hoja-firmas.pdf');
  expect(descVersions.fileUrls).toEqual([
    'https://s3/v2-con-hoja-firmas.pdf',
    'https://s3/v1-sin-firmas.pdf',
    'https://s3/doc-path.pdf',
  ]);
});
