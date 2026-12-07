import 'server-only';
import { getStockQuotes, searchStocks } from '@/lib/stock-api';
import { cached, DAY } from '@/lib/market/sources/cache';
import type { ResolverDeps } from './resolve-securities';
import type { SecurityCandidate } from './security-resolver';

// Accès réseau du résolveur de titres : recherche du fournisseur (gardée 30
// jours, partagée entre instances : un ISIN ou un libellé ne change pas de
// titre) et vérification des tickers écrits par une cotation.
export const resolverDeps: ResolverDeps = {
  async search(query: string): Promise<SecurityCandidate[]> {
    const entry = await cached<SecurityCandidate[]>(
      `import:search:v1:${query.trim().toUpperCase()}`,
      { freshMs: 30 * DAY, staleMs: 180 * DAY },
      () => searchStocks(query, { fallback: false })
    );
    return entry?.data ?? [];
  },
  async verify(symbols: string[]): Promise<Map<string, string>> {
    const quotes = await getStockQuotes(symbols);
    return new Map(quotes.map((q) => [q.symbol.toUpperCase(), q.name]));
  },
};
