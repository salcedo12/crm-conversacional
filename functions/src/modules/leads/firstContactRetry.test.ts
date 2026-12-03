import { describe, it, expect } from 'vitest';
import {
  NO_ALTERNATE_RETRY_MIN_MS,
  noAlternateRetryAtMs,
  isReassignRetryPending,
} from './firstContactRetry';

describe('noAlternateRetryAtMs', () => {
  it('con un tiempo de primer contacto corto espera al menos el mínimo', () => {
    expect(noAlternateRetryAtMs(1_000, 60_000)).toBe(1_000 + NO_ALTERNATE_RETRY_MIN_MS);
  });

  it('con un tiempo de primer contacto largo espera ese tiempo', () => {
    const hour = 60 * 60_000;
    expect(noAlternateRetryAtMs(1_000, hour)).toBe(1_000 + hour);
  });
});

describe('isReassignRetryPending', () => {
  it('sin marca se puede intentar ya', () => {
    expect(isReassignRetryPending(undefined, 5_000)).toBe(false);
  });

  it('antes de la marca no toca; desde la marca sí', () => {
    expect(isReassignRetryPending(10_000, 5_000)).toBe(true);
    expect(isReassignRetryPending(10_000, 10_000)).toBe(false);
    expect(isReassignRetryPending(10_000, 15_000)).toBe(false);
  });
});
