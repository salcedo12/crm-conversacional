import { test, expect } from 'vitest';
import { isSmartHomeManualUploadAllowed } from './smarthomeSales.logic';

test('habilita carga manual de documentos solo en los 10 lotes autorizados', () => {
  const allowed = [
    { crmProjectId: 'laguna-mar', sector: 'MAR SANTORINI', lotNumber: '61', lotName: '' },
    { crmProjectId: 'laguna-mar', sector: 'MAR SANTORINI', lotNumber: '257', lotName: '' },
    { crmProjectId: 'laguna-mar', sector: 'MAR SANTORINI', lotNumber: '258', lotName: '' },
    { crmProjectId: 'laguna-mar', sector: 'MAR CANARIAS', lotNumber: '28', lotName: '' },
    { crmProjectId: 'laguna-mar', sector: 'MAR CANARIAS', lotNumber: '135', lotName: '' },
    { crmProjectId: 'laguna-mar', sector: 'MAR SANTORINI', lotNumber: '07B', lotName: '' },
    { crmProjectId: 'laguna-mar', sector: 'MAR CANARIAS', lotNumber: '26', lotName: '' },
    { crmProjectId: 'cañon-arizona', sector: 'LOS ANGELES', lotNumber: '01', lotName: '' },
    { crmProjectId: 'cañon-arizona', sector: 'TEXAS', lotNumber: '25', lotName: '' },
    { crmProjectId: 'llano-grande', sector: 'SAN ANTONIO - LLANO GRANDE', lotNumber: '41', lotName: '' },
  ];
  for (const lot of allowed) {
    expect(isSmartHomeManualUploadAllowed(lot)).toBe(true);
  }
  expect(isSmartHomeManualUploadAllowed({ crmProjectId: 'laguna-mar', sector: 'MAR SANTORINI', lotNumber: '7', lotName: '' })).toBe(false);
  expect(isSmartHomeManualUploadAllowed({ crmProjectId: 'llano-grande', sector: 'SAN ANTONIO', lotNumber: '43', lotName: '' })).toBe(false);
  expect(isSmartHomeManualUploadAllowed({ crmProjectId: 'cañon-arizona', sector: 'LOS ANGELES', lotNumber: '2', lotName: '' })).toBe(false);
});
