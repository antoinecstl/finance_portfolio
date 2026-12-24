'use client';

import { useEffect, useMemo, useState } from 'react';
import { LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid, ResponsiveContainer, Legend } from 'recharts';
import { Search, TrendingUp, X } from 'lucide-react';
import { calculateModifiedDietzPerformance, type PortfolioHistoryPoint } from '@/lib/portfolio-calculator';
import type { HistoricalQuote } from '@/lib/stock-api';
import type { Transaction } from '@/lib/types';
import type { FxRateMap } from '@/lib/fx';
import { benchmarkQuotesStart, buildBenchmarkIndex } from '@/lib/benchmark-index';
import { buildNiceYAxisScale } from '@/lib/chart-axis';
import { useEvenXTicks } from '@/lib/use-even-x-ticks';
import { formatNumber } from '@/lib/utils';
import { BENCHMARKS, DEFAULT_BENCHMARK, isPresetBenchmark, type BenchmarkKey } from '@/lib/benchmarks';
import { useStockSearch } from '@/lib/hooks';
import { ChartUnavailable } from './ChartUnavailable';
import { fetchJsonShared } from '@/lib/shared-fetch';

type PeriodOption = '1S' | '1M' | '3M' | '6M' | '1A' | 'YTD' | 'Max';

const PERIODS: PeriodOption[] = ['1S', '1M', '3M', '6M', 'YTD', '1A', 'Max'];

function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function periodCutoff(period: PeriodOption): string | null {
  if (period === 'Max') return null;
  const now = new Date();
  if (period === 'YTD') {
    return formatLocalDate(new Date(now.getFullYear(), 0, 1));
  }
  const d = new Date(now);
  if (period === '1S') {
    d.setDate(d.getDate() - 7);
    return formatLocalDate(d);
  }

  const months = ({ '1M': 1, '3M': 3, '6M': 6, '1A': 12 } as Record<string, number>)[period];
  d.setMonth(d.getMonth() - months);
  return formatLocalDate(d);
}

const fmtPct = (n: number) => `${n >= 0 ? '+' : ''}${formatNumber(n, 2)}%`;

// Multi-devise détecté → on ajoute un badge "valeurs en EUR" mais le graphe
// reste affiché : la conversion FX est appliquée en amont par calculatePortfolioHistory.
function hasMultiCurrency(transactions: Transaction[]): boolean {
  const currencies = new Set<string>();
  for (const tx of transactions) {
    currencies.add((tx.currency ?? 'EUR').toUpperCase());
    if (tx.target_currency) currencies.add(tx.target_currency.toUpperCase());
  }
  return currencies.size > 1;
}

// Computes a Modified Dietz index (base 100), matching the annual performance card.
function buildPortfolioDietzIndex(
  history: PortfolioHistoryPoint[],
  transactions: Transaction[],
  startDate: string,
  fxRates: FxRateMap
): Array<{ date: string; index: number }> {
  if (history.length === 0) return [];

  const sortedHistory = [...history].sort((a, b) => a.date.localeCompare(b.date));
  const visibleHistory = sortedHistory.filter((point) => point.date >= startDate);

  return visibleHistory.map((point, index) => {
    if (index === 0) {
      return { date: point.date, index: 100 };
    }

    const performance = calculateModifiedDietzPerformance(
      sortedHistory,
      transactions,
      startDate,
      point.date,
      'stocksValue',
      fxRates
    );

    return {
      date: point.date,
      index: 100 + performance.gainLossPercent,
    };
  });
}

export function BenchmarkComparisonChart({
  portfolioHistory,
  transactions,
  loading,
  error = null,
  onRetry,
  currentPortfolioValue,
  fxRates = {},
}: {
  portfolioHistory: PortfolioHistoryPoint[];
  transactions: Transaction[];
  loading?: boolean;
  /** Échec du chargement de l'historique du portefeuille. */
  error?: string | null;
  onRetry?: () => void;
  currentPortfolioValue?: number;
  fxRates?: FxRateMap;
}) {
  const [selectedBenchmark, setSelectedBenchmark] = useState<string>(DEFAULT_BENCHMARK);
  const [selectedBenchmarkLabel, setSelectedBenchmarkLabel] = useState<string>(BENCHMARKS[DEFAULT_BENCHMARK].label);
  const [assetQuery, setAssetQuery] = useState('');
  const { results: assetResults, loading: assetSearchLoading, search: searchAssets } = useStockSearch();
  const [selectedPeriod, setSelectedPeriod] = useState<PeriodOption>('YTD');
  const [benchmarkQuotes, setBenchmarkQuotes] = useState<Record<string, HistoricalQuote[]>>({});
  const [benchmarkLoading, setBenchmarkLoading] = useState(false);
  const [benchmarkError, setBenchmarkError] = useState<string | null>(null);
  const isMultiCurrency = useMemo(
    () => hasMultiCurrency(transactions),
    [transactions]
  );
  // Évite le warning Recharts width(-1)/height(-1) au rendu SSR : on attend
  // que le DOM soit monté pour que ResponsiveContainer puisse mesurer.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (assetQuery.trim().length >= 2) searchAssets(assetQuery.trim());
    }, 300);
    return () => clearTimeout(timer);
  }, [assetQuery, searchAssets]);

  const selectBenchmark = (symbol: string, label: string) => {
    setSelectedBenchmark(symbol);
    setSelectedBenchmarkLabel(label);
    setAssetQuery('');
  };

  const performanceHistory = useMemo(() => {
    // Multi-devise : on garde le dernier point historique (déjà FX-converti)
    // plutôt que d'écraser avec currentPortfolioValue (sommation EUR+USDC
    // non FX-aware côté Dashboard).
    const skipOverride = isMultiCurrency || currentPortfolioValue === undefined;
    if (skipOverride || portfolioHistory.length === 0) {
      return portfolioHistory;
    }

    const today = formatLocalDate(new Date());
    const lastPoint = portfolioHistory[portfolioHistory.length - 1];
    const updatedLastPoint = {
      ...lastPoint,
      date: lastPoint.date < today ? today : lastPoint.date,
      stocksValue: currentPortfolioValue,
      totalValue: lastPoint.totalValue + (currentPortfolioValue - lastPoint.stocksValue),
    };

    if (lastPoint.date < today) {
      return [...portfolioHistory, updatedLastPoint];
    }

    return portfolioHistory.map((point, index) =>
      index === portfolioHistory.length - 1 ? updatedLastPoint : point
    );
  }, [portfolioHistory, currentPortfolioValue, isMultiCurrency]);

  const filteredHistory = useMemo(() => {
    const cutoff = periodCutoff(selectedPeriod);
    if (!cutoff) return performanceHistory;
    return performanceHistory.filter((p) => p.date >= cutoff);
  }, [performanceHistory, selectedPeriod]);

  const { startDate, endDate } = useMemo(() => {
    if (filteredHistory.length === 0) {
      const today = formatLocalDate(new Date());
      return { startDate: today, endDate: today };
    }
    return {
      startDate: filteredHistory[0].date,
      endDate: filteredHistory[filteredHistory.length - 1].date,
    };
  }, [filteredHistory]);

  useEffect(() => {
    if (filteredHistory.length === 0) return;
    let cancelled = false;
    (async () => {
      setBenchmarkLoading(true);
      setBenchmarkError(null);
      try {
        const data = await fetchJsonShared<Record<string, HistoricalQuote[]>>(
          `/api/stocks/history?symbols=${encodeURIComponent(selectedBenchmark)}&startDate=${benchmarkQuotesStart(startDate)}&endDate=${endDate}&interval=1d`
        );
        if (!cancelled) setBenchmarkQuotes(data);
      } catch (e) {
        if (!cancelled) setBenchmarkError(e instanceof Error ? e.message : 'Erreur');
      } finally {
        if (!cancelled) setBenchmarkLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedBenchmark, startDate, endDate, filteredHistory.length]);

  // Portfolio index based on the same Modified Dietz method as annual performance.
  const chartData = useMemo(() => {
    if (filteredHistory.length === 0) return [];

    const quotes = benchmarkQuotes[selectedBenchmark] ?? [];
    if (quotes.length === 0) return [];

    // Build the same Modified Dietz return used by the annual performance card.
    const windowStart = periodCutoff(selectedPeriod) ?? filteredHistory[0].date;
    const dietzIndex = buildPortfolioDietzIndex(performanceHistory, transactions, windowStart, fxRates);
    if (dietzIndex.length === 0) return [];

    const dietzMap = new Map<string, number>();
    for (const point of dietzIndex) {
      dietzMap.set(point.date, point.index);
    }

    const benchmarkIndex = buildBenchmarkIndex(
      quotes,
      filteredHistory.map((p) => p.date),
      windowStart,
      performanceHistory.some((p) => p.date < windowStart)
    );
    if (benchmarkIndex.size === 0) return [];

    return filteredHistory.map((p) => {
      const portfolioVal = dietzMap.get(p.date);
      const benchValue = benchmarkIndex.get(p.date) ?? 100;
      return {
        date: p.date,
        portfolio: portfolioVal !== undefined ? Number(portfolioVal.toFixed(2)) : 100,
        benchmark: Number(benchValue.toFixed(2)),
      };
    });
  }, [filteredHistory, performanceHistory, transactions, benchmarkQuotes, selectedBenchmark, selectedPeriod, fxRates]);

  const finalPerf = useMemo(() => {
    if (chartData.length === 0) return { portfolio: 0, benchmark: 0, delta: 0 };
    const last = chartData[chartData.length - 1];
    return {
      portfolio: last.portfolio - 100,
      benchmark: last.benchmark - 100,
      delta: last.portfolio - last.benchmark,
    };
  }, [chartData]);

  const isLoading = loading || benchmarkLoading;
  // Repères X réguliers (premier et dernier point inclus) : la grille verticale
  // suit ces repères jusqu'au bout du graphique.
  const xTickValues = useMemo(() => chartData.map((point) => point.date), [chartData]);
  const xTicks = useEvenXTicks(xTickValues);

  const yAxisScale = useMemo(() => buildNiceYAxisScale(
    chartData.flatMap((point) => [point.portfolio, point.benchmark]),
  ), [chartData]);

  return (
    // Carte en colonne : le graphique occupe la hauteur restante quand la carte
    // est étirée à la hauteur de sa voisine (grille deux colonnes).
    <div className="flex flex-col bg-white dark:bg-zinc-900 rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 sm:p-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-0 mb-3 sm:mb-4">
        <div className="flex flex-wrap items-center gap-2">
          <TrendingUp className="h-4 w-4 sm:h-5 sm:w-5 text-blue-600" />
          <h3 className="font-semibold text-sm sm:text-base text-zinc-900 dark:text-zinc-100">
            Performance (hors apports) vs Benchmark
          </h3>
          {isMultiCurrency && (
            <span
              className="text-[10px] sm:text-xs px-2 py-0.5 rounded-full bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300"
              title="Les buckets non-EUR (USDC, USD, …) sont convertis en EUR au taux de marché du jour. Les stablecoins sont peggés 1:1 sur leur fiat."
            >
              Valeurs converties en EUR
            </span>
          )}
        </div>

        {/* Sélecteur de période — même format que les autres graphs */}
        <div className="flex gap-1">
          {PERIODS.map((period) => (
            <button
              key={period}
              onClick={() => setSelectedPeriod(period)}
              className={`px-2 py-1 text-[10px] sm:text-xs rounded transition-colors ${
                selectedPeriod === period
                  ? 'bg-[color:var(--ink)] text-[color:var(--paper)]'
                  : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700'
              }`}
            >
              {period}
            </button>
          ))}
        </div>
      </div>

      {/* Sélecteur de benchmark et recherche dans toute la source de cours. */}
      <div className="mb-4 flex flex-col sm:flex-row sm:items-start gap-2">
        <label htmlFor="benchmark-select" className="text-xs text-zinc-500 dark:text-zinc-400">
          Référence :
        </label>
        <select
          id="benchmark-select"
          value={selectedBenchmark}
          onChange={(e) => {
            const symbol = e.target.value as BenchmarkKey;
            selectBenchmark(symbol, BENCHMARKS[symbol].label);
          }}
          className="px-2.5 py-1 text-xs rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-blue-500"
        >
          {!isPresetBenchmark(selectedBenchmark) && (
            <option value={selectedBenchmark}>{selectedBenchmarkLabel}</option>
          )}
          {(Object.keys(BENCHMARKS) as BenchmarkKey[]).map((key) => (
            <option key={key} value={key}>
              {BENCHMARKS[key].label}
            </option>
          ))}
        </select>
        <span className="hidden sm:inline text-xs text-zinc-400 pt-1">ou</span>
        <div className="relative w-full sm:max-w-xs">
          <Search className="absolute left-2.5 top-2 h-3.5 w-3.5 text-zinc-400" />
          <input
            type="search"
            value={assetQuery}
            onChange={(event) => setAssetQuery(event.target.value)}
            placeholder="Rechercher un titre ou un indice…"
            aria-label="Rechercher un actif de référence"
            className="w-full rounded-md border border-zinc-200 bg-white py-1.5 pl-8 pr-8 text-xs text-zinc-900 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
          />
          {assetQuery && (
            <button type="button" onClick={() => setAssetQuery('')} aria-label="Effacer la recherche" className="absolute right-2 top-1.5 text-zinc-400 hover:text-zinc-700">
              <X className="h-4 w-4" />
            </button>
          )}
          {assetQuery.trim().length >= 2 && (
            <div className="absolute z-20 mt-1 max-h-52 w-full overflow-y-auto rounded-md border border-zinc-200 bg-white shadow-lg dark:border-zinc-700 dark:bg-zinc-800">
              {assetSearchLoading ? (
                <p className="px-3 py-2 text-xs text-zinc-500">Recherche…</p>
              ) : assetResults.length > 0 ? assetResults.map((asset) => (
                <button key={asset.symbol} type="button" onClick={() => selectBenchmark(asset.symbol, asset.name)} className="block w-full border-b border-zinc-100 px-3 py-2 text-left last:border-0 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:bg-zinc-700">
                  <span className="block text-xs font-medium text-zinc-900 dark:text-zinc-100">{asset.symbol}</span>
                  <span className="block truncate text-[11px] text-zinc-500">{asset.name}{asset.exchange ? ` · ${asset.exchange}` : ''}</span>
                </button>
              )) : (
                <p className="px-3 py-2 text-xs text-zinc-500">Aucun actif trouvé.</p>
              )}
            </div>
          )}
        </div>
      </div>

      {benchmarkError && chartData.length > 0 && (
        <div className="mb-3 p-2 rounded-lg bg-red-50 dark:bg-red-900/30 text-xs text-red-700 dark:text-red-300">
          Le cours de la référence n’a pas pu être mis à jour.
        </div>
      )}

      {chartData.length > 0 && (
        <div className="grid grid-cols-3 gap-2 sm:gap-4 mb-4">
          <div>
            <p className="text-[10px] sm:text-xs text-zinc-500 dark:text-zinc-400">Mon portefeuille</p>
            <p className={`text-sm sm:text-base font-semibold ${finalPerf.portfolio >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
              {fmtPct(finalPerf.portfolio)}
            </p>
          </div>
          <div>
            <p className="text-[10px] sm:text-xs text-zinc-500 dark:text-zinc-400">{selectedBenchmarkLabel}</p>
            <p className={`text-sm sm:text-base font-semibold ${finalPerf.benchmark >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
              {fmtPct(finalPerf.benchmark)}
            </p>
          </div>
          <div>
            <p className="text-[10px] sm:text-xs text-zinc-500 dark:text-zinc-400">Écart avec la référence</p>
            <p className={`text-sm sm:text-base font-semibold ${finalPerf.delta >= 0 ? 'text-emerald-600' : 'text-red-600'}`}>
              {fmtPct(finalPerf.delta)}
            </p>
          </div>
        </div>
      )}

      <div className="relative min-h-60 w-full flex-1 sm:min-h-72">
        {/* Enfant absolu : hauteur définie, que la carte soit étirée (deux colonnes)
            ou non (mobile, où la hauteur minimale s'applique). */}
        <div className="absolute inset-0">
          {!mounted || isLoading ? (
            <div className="flex h-full items-center justify-center text-xs sm:text-sm text-zinc-500 dark:text-zinc-400">
              Chargement…
            </div>
          ) : chartData.length === 0 && (error || benchmarkError) ? (
            <div className="flex h-full items-center justify-center">
              <ChartUnavailable onRetry={onRetry} className="py-4" />
            </div>
          ) : chartData.length === 0 ? (
            <div className="flex h-full items-center justify-center text-xs sm:text-sm text-zinc-500 dark:text-zinc-400">
              Pas encore assez de données pour comparer.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%" onResize={xTicks.onResize}>
              <LineChart data={chartData} margin={{ top: 5, right: 24, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--rule)" />
                <XAxis
                  dataKey="date"
                  tick={{ fontSize: 11 }}
                  tickFormatter={(d) => d.slice(5)}
                  ticks={xTicks.ticks}
                  interval={0}
                />
                <YAxis
                  tick={{ fontSize: 11 }}
                  domain={yAxisScale.domain}
                  ticks={yAxisScale.ticks}
                />
                <Tooltip
                  formatter={(v, name) => [
                    `${typeof v === 'number' ? v.toFixed(2) : v} (base 100)`,
                    String(name),
                  ]}
                  labelFormatter={(d) => `Date: ${d}`}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Line
                  type="monotone"
                  dataKey="portfolio"
                  name="Portefeuille (hors apports)"
                  stroke="var(--gain)"
                  strokeWidth={2}
                  dot={false}
                />
                <Line
                  type="monotone"
                  dataKey="benchmark"
                  name={selectedBenchmarkLabel}
                  stroke={isPresetBenchmark(selectedBenchmark) ? BENCHMARKS[selectedBenchmark].color : 'var(--chart-3)'}
                  strokeWidth={2}
                  strokeDasharray="5 5"
                  dot={false}
                />
              </LineChart>
            </ResponsiveContainer>
          )}
  </div>
      </div>
    </div>
  );
}
