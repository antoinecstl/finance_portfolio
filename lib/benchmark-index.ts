import { findClosestQuote, type HistoricalQuote } from './stock-api';

/**
 * Marge de cours demandée avant le début de la période : couvre week-ends, jours
 * fériés et séances manquantes chez le fournisseur (ex. WPEA.PA, 29/12/2025 au 02/01/2026).
 */
export const BENCHMARK_LOOKBACK_DAYS = 15;

function shiftDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function benchmarkQuotesStart(startDate: string): string {
  return shiftDays(startDate, -BENCHMARK_LOOKBACK_DAYS);
}

/**
 * Indice base 100 de la référence, aligné sur le Dietz du portefeuille : quand le
 * portefeuille a un point avant la période, les deux partent de la dernière valeur
 * connue avant `windowStart` (en YTD, la clôture du 31/12) ; sinon, du premier point.
 * Le premier point vaut 100, comme celui du portefeuille.
 */
export function buildBenchmarkIndex(
  quotes: HistoricalQuote[],
  dates: string[],
  windowStart: string,
  hasPreviousPoint: boolean
): Map<string, number> {
  const index = new Map<string, number>();
  if (quotes.length === 0 || dates.length === 0) return index;

  const baseDate = hasPreviousPoint ? shiftDays(windowStart, -1) : dates[0];
  const base = findClosestQuote(quotes, baseDate)?.close ?? 0;
  if (base <= 0) return index;

  dates.forEach((date, i) => {
    const close = findClosestQuote(quotes, date)?.close ?? base;
    index.set(date, i === 0 ? 100 : (close / base) * 100);
  });
  return index;
}
