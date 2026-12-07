// Requêtes vers les sources : délai maximal, nouvel essai sur 429 / 5xx,
// erreurs d'authentification traduites pour l'utilisateur.

import { SyncUserError } from '../types';

export interface JsonRequest {
  url: string;
  init?: RequestInit;
  /** Délai par requête (ms). */
  timeoutMs?: number;
  /** Nom de la source pour les messages (« Binance »). */
  source: string;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function fetchJson<T>(fetcher: typeof fetch, req: JsonRequest, attempts = 4): Promise<T> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? 15_000);
    try {
      const res = await fetcher(req.url, { ...req.init, signal: controller.signal });
      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`${req.source} ${res.status}`);
        const retryAfter = Number(res.headers.get('retry-after'));
        // Limite de débit : attente croissante (1,5 s, 3 s, 6 s), ou celle demandée par la source.
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 10_000) : 1_500 * 2 ** attempt);
        continue;
      }
      const text = await res.text();
      if (res.status === 401 || res.status === 403) {
        throw new SyncUserError(`${req.source} refuse l'accès : vérifiez la clé API et ses droits de lecture.`, 'unauthorized');
      }
      if (!res.ok) {
        console.warn(`[sync] ${req.source} HTTP ${res.status}: ${text.slice(0, 300)}`);
        throw new Error(`${req.source} HTTP ${res.status}`);
      }
      return (text ? JSON.parse(text) : null) as T;
    } catch (error) {
      if (error instanceof SyncUserError) throw error;
      lastError = error;
      if (attempt < attempts - 1) await sleep(500 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`${req.source} indisponible`);
}

export function outOfTime(deadline: number, marginMs = 3_000): boolean {
  return Date.now() > deadline - marginMs;
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}
