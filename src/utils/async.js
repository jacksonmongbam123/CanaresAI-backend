import { AppError, ERROR_CODES } from '../constants/errors.js';

/**
 * Races a promise against a wall-clock timeout. The underlying work is not cancelled
 * (fetch/DB clients here don't reliably support abort), so on timeout it may still
 * complete in the background — the caller simply stops waiting and treats it as
 * failed. Mirrors the same helper already used privately in gemini.adapter.js for
 * model calls; this copy is for anything else that needs the same bound (tool
 * handler execution, in particular — see orchestrator.js and delegate.tools.js).
 */
export function withTimeout(promise, timeoutMs, onTimeoutMessage) {
  if (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new AppError(504, ERROR_CODES.AI_PROVIDER_ERROR, onTimeoutMessage)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
