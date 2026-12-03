/**
 * Espera mínima antes de volver a buscar asesor alterno para un lead cuando en el
 * intento anterior no había ninguno disponible. Sin ella, con un tiempo de primer
 * contacto corto (p. ej. 1 min) el job consultaba y registraba el mismo lead en
 * cada corrida, para siempre.
 */
export const NO_ALTERNATE_RETRY_MIN_MS = 15 * 60_000;

/**
 * Momento (ms) a partir del cual se vuelve a intentar la reasignación de un lead
 * que no tuvo asesor alterno: lo que sea mayor entre el tiempo de primer contacto
 * configurado y la espera mínima.
 */
export function noAlternateRetryAtMs(nowMs: number, timeoutMs: number): number {
  return nowMs + Math.max(timeoutMs, NO_ALTERNATE_RETRY_MIN_MS);
}

/** ¿Todavía no toca reintentar? (`retryAtMs` ausente = se puede intentar ya). */
export function isReassignRetryPending(retryAtMs: number | undefined, nowMs: number): boolean {
  return retryAtMs !== undefined && retryAtMs > nowMs;
}
