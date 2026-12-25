import { StockQuote } from './types';
import { preferredInstrumentName } from './instrument-names';
import { parseChartResponse, type ParsedChart } from './market/chart-data';
import {
  fundamentalsSeriesTypes,
  parseQuoteSummary,
  parseTimeseriesResponse,
  type QuoteSummaryData,
  type SeriesMap,
} from './market/fundamentals';
import { parseProviderNews, type NewsItem } from './market/news';
import { industryScreenerQuery, parseRecommendations, parseScreener, type SimilarItem } from './market/similar';

const MARKET_DATA_TIMEOUT_MS = 5_000;
const MARKET_DATA_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'application/json',
  'Accept-Language': 'en-US,en;q=0.9',
};
const MARKET_DATA_PROVIDER = 'ya' + 'hoo';
const MARKET_DATA_DOMAIN = `finance.${MARKET_DATA_PROVIDER}.com`;
const MARKET_DATA_CHART_URL = `https://query1.${MARKET_DATA_DOMAIN}/v8/finance/chart`;
const MARKET_DATA_SEARCH_URL = `https://query2.${MARKET_DATA_DOMAIN}/v1/finance/search`;
const MARKET_DATA_TIMESERIES_URL = `https://query1.${MARKET_DATA_DOMAIN}/ws/fundamentals-timeseries/v1/finance/timeseries`;
const MARKET_DATA_SUMMARY_URL = `https://query2.${MARKET_DATA_DOMAIN}/v10/finance/quoteSummary`;
const MARKET_DATA_CRUMB_URL = `https://query1.${MARKET_DATA_DOMAIN}/v1/test/getcrumb`;
const MARKET_DATA_COOKIE_URL = `https://fc.${MARKET_DATA_PROVIDER}.com`;
const MARKET_DATA_RECOMMENDATIONS_URL = `https://query2.${MARKET_DATA_DOMAIN}/v6/finance/recommendationsbysymbol`;
const MARKET_DATA_SCREENER_URL = `https://query1.${MARKET_DATA_DOMAIN}/v1/finance/screener`;

async function fetchWithTimeout(url: string, ms = MARKET_DATA_TIMEOUT_MS, revalidate = 60): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, {
      headers: MARKET_DATA_HEADERS,
      signal: controller.signal,
      next: { revalidate },
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Récupère les cours d'actions depuis l'endpoint chart (plus fiable)
 * Note: Pour les actions françaises, ajoutez .PA (ex: MC.PA pour LVMH)
 * Pour les actions américaines, utilisez le symbole directement (ex: AAPL)
 */
export async function getStockQuotes(symbols: string[]): Promise<StockQuote[]> {
  if (symbols.length === 0) return [];

  const results = await Promise.all(
    symbols.map(async symbol => {
      try {
        return await getStockQuoteFromChart(symbol);
      } catch (error) {
        console.error(`Error fetching quote for ${symbol}:`, error);
        return null;
      }
    })
  );

  return results.filter((q): q is StockQuote => q !== null);
}

/**
 * Récupère le cours d'une action via l'endpoint chart (v8)
 */
async function getStockQuoteFromChart(symbol: string): Promise<StockQuote | null> {
  try {
    const encodedSymbol = encodeURIComponent(symbol);
    const response = await fetchWithTimeout(
      `${MARKET_DATA_CHART_URL}/${encodedSymbol}?interval=1d&range=2d`
    );

    if (!response.ok) {
      console.error(`Chart API error for ${symbol}: ${response.status}`);
      return null;
    }

    const data = await response.json();
    const result = data.chart?.result?.[0];

    if (!result) {
      return null;
    }

    const meta = result.meta;
    const quote = result.indicators?.quote?.[0];
    const timestamps = result.timestamp || [];
    
    // Obtenir les dernières valeurs
    const lastIndex = timestamps.length - 1;
    const prevIndex = lastIndex > 0 ? lastIndex - 1 : 0;
    
    const currentPrice = meta.regularMarketPrice || quote?.close?.[lastIndex] || 0;
    const previousClose = meta.previousClose || meta.chartPreviousClose || quote?.close?.[prevIndex] || currentPrice;
    const change = currentPrice - previousClose;
    const changePercent = previousClose > 0 ? (change / previousClose) * 100 : 0;
    const regularPeriod = meta.currentTradingPeriod?.regular;

    return {
      symbol: meta.symbol || symbol,
      name: preferredInstrumentName(meta.shortName, meta.longName) || symbol,
      price: currentPrice,
      change,
      changePercent,
      previousClose,
      open: meta.regularMarketOpen || quote?.open?.[lastIndex] || 0,
      high: meta.regularMarketDayHigh || quote?.high?.[lastIndex] || 0,
      low: meta.regularMarketDayLow || quote?.low?.[lastIndex] || 0,
      volume: meta.regularMarketVolume || quote?.volume?.[lastIndex] || 0,
      marketCap: undefined,
      currency: meta.currency || 'EUR',
      regularMarketStart: regularPeriod?.start,
      regularMarketEnd: regularPeriod?.end,
    };
  } catch (error) {
    console.error(`Error fetching chart for ${symbol}:`, error);
    return null;
  }
}

/**
 * Récupère un seul cours d'action
 */
export async function getStockQuote(symbol: string): Promise<StockQuote | null> {
  const quotes = await getStockQuotes([symbol]);
  return quotes[0] || null;
}

export type MarketChartResult =
  | { status: 'ok'; chart: ParsedChart }
  | { status: 'not_found' }
  | { status: 'error' };

/**
 * Historique complet pour l'explorateur de marchés : OHLC, volume, métadonnées
 * de cotation et, sur demande, dividendes et splits. `not_found` distingue un
 * symbole inconnu d'une panne du fournisseur.
 */
export async function getMarketChart(
  symbol: string,
  options: { range: string; interval: string; events?: boolean; revalidate?: number }
): Promise<MarketChartResult> {
  const params = new URLSearchParams({ range: options.range, interval: options.interval, includePrePost: 'false' });
  if (options.events) params.set('events', 'div,split');
  try {
    const response = await fetchWithTimeout(
      `${MARKET_DATA_CHART_URL}/${encodeURIComponent(symbol)}?${params.toString()}`,
      10_000,
      options.revalidate ?? 60
    );
    if (response.status === 404) return { status: 'not_found' };
    if (!response.ok) {
      console.error(`Market chart error for ${symbol}: ${response.status}`);
      return { status: 'error' };
    }
    const chart = parseChartResponse(await response.json(), symbol);
    return chart ? { status: 'ok', chart } : { status: 'not_found' };
  } catch (error) {
    console.error(`Error fetching market chart for ${symbol}:`, error);
    return { status: 'error' };
  }
}

/**
 * Recherche d'actions par nom ou symbole
 */
export async function searchStocks(
  query: string,
  // fallback: false → l'erreur est levée au lieu de la liste locale (résultats mis en cache).
  options: { includeIndices?: boolean; fallback?: boolean } = {}
): Promise<Array<{ symbol: string; name: string; exchange: string }>> {
  if (!query || query.length < 2) return [];

  try {
    const response = await fetchWithTimeout(
      `${MARKET_DATA_SEARCH_URL}?q=${encodeURIComponent(query)}&quotesCount=10&newsCount=0&enableFuzzyQuery=false`
    );

    if (!response.ok) {
      if (options.fallback === false) throw new Error(`search ${response.status}`);
      console.warn(`Search API returned ${response.status}, using local fallback`);
      return localFallbackSearch(query);
    }

    const data = await response.json();
    
    return (data.quotes || [])
      .filter((q: { quoteType?: string }) =>
        q.quoteType === 'EQUITY' || q.quoteType === 'ETF' || q.quoteType === 'CRYPTOCURRENCY'
        || (options.includeIndices && q.quoteType === 'INDEX')
      )
      .map((q: { symbol: string; shortname?: string; longname?: string; exchange?: string; quoteType?: string }) => ({
        symbol: q.symbol,
        name: preferredInstrumentName(q.shortname, q.longname) || q.symbol,
        exchange: q.exchange || (q.quoteType === 'CRYPTOCURRENCY' ? 'Crypto' : ''),
      }));
  } catch (error) {
    if (options.fallback === false) throw error;
    console.error('Error searching stocks:', error);
    // Fallback local : actions FR + cryptos populaires.
    return localFallbackSearch(query);
  }
}

function localFallbackSearch(query: string): Array<{ symbol: string; name: string; exchange: string }> {
  const q = query.toLowerCase();
  // Actions et ETF : les ETF éligibles au PEA sont parmi les titres les plus détenus.
  const stocks = [...POPULAR_FRENCH_STOCKS, ...POPULAR_ETFS]
    .filter(s => s.symbol.toLowerCase().includes(q) || s.name.toLowerCase().includes(q))
    .map(s => ({ ...s, exchange: 'Paris' }));
  const cryptos = POPULAR_CRYPTOS
    .filter(c => c.symbol.toLowerCase().includes(q) || c.name.toLowerCase().includes(q))
    .map(c => ({ ...c, exchange: 'Crypto' }));
  return [...stocks, ...cryptos];
}

/**
 * Symboles courants pour les actions françaises (Euronext Paris)
 */
export const FRENCH_STOCK_SUFFIXES = {
  EURONEXT_PARIS: '.PA',
};

/**
 * Exemples de symboles d'actions françaises populaires
 */
export const POPULAR_FRENCH_STOCKS = [
  { symbol: 'MC.PA', name: 'LVMH' },
  { symbol: 'OR.PA', name: "L'Oréal" },
  { symbol: 'TTE.PA', name: 'TotalEnergies' },
  { symbol: 'SAN.PA', name: 'Sanofi' },
  { symbol: 'AIR.PA', name: 'Airbus' },
  { symbol: 'BNP.PA', name: 'BNP Paribas' },
  { symbol: 'AI.PA', name: 'Air Liquide' },
  { symbol: 'SU.PA', name: 'Schneider Electric' },
  { symbol: 'KER.PA', name: 'Kering' },
  { symbol: 'DG.PA', name: 'Vinci' },
  { symbol: 'CS.PA', name: 'AXA' },
  { symbol: 'CAP.PA', name: 'Capgemini' },
  { symbol: 'RI.PA', name: 'Pernod Ricard' },
  { symbol: 'HO.PA', name: 'Thales' },
  { symbol: 'DSY.PA', name: 'Dassault Systèmes' },
];

/**
 * ETFs populaires pour PEA
 */
export const POPULAR_ETFS = [
  { symbol: 'CW8.PA', name: 'Amundi MSCI World' },
  { symbol: 'EWLD.PA', name: 'Lyxor MSCI World' },
  { symbol: 'PANX.PA', name: 'Amundi Nasdaq-100' },
  { symbol: 'ESE.PA', name: 'BNP S&P 500' },
  { symbol: 'PAEEM.PA', name: 'Amundi Emerging Markets' },
  { symbol: 'WPEA.PA', name: 'iShares MSCI World Swap PEA' },
  { symbol: 'DCAM.PA', name: 'Amundi PEA Monde (MSCI World)' },
];

/**
 * Cryptos populaires (paires de marché, valorisation USD).
 */
export const POPULAR_CRYPTOS = [
  { symbol: 'BTC-USD', name: 'Bitcoin' },
  { symbol: 'ETH-USD', name: 'Ethereum' },
  { symbol: 'SOL-USD', name: 'Solana' },
  { symbol: 'BNB-USD', name: 'BNB' },
  { symbol: 'XRP-USD', name: 'XRP' },
  { symbol: 'ADA-USD', name: 'Cardano' },
];

/**
 * Récupère les cours historiques d'une action
 * @param symbol - Symbole de l'action (ex: MC.PA)
 * @param startDate - Date de début (format YYYY-MM-DD)
 * @param endDate - Date de fin incluse (format YYYY-MM-DD)
 * @param interval - Intervalle: '1d' (jour), '1wk' (semaine), '1mo' (mois)
 */
export interface HistoricalQuote {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  adjustedClose: number;
  currency?: string;
}

export async function getHistoricalQuotes(
  symbol: string,
  startDate: string,
  endDate: string,
  interval: '1d' | '1wk' | '1mo' = '1d'
): Promise<HistoricalQuote[]> {
  try {
    const encodedSymbol = encodeURIComponent(symbol);
    // Convertir les dates en timestamps Unix
    const period1 = Math.floor(new Date(startDate).getTime() / 1000);
    // period2 est exclusif côté fournisseur : minuit du lendemain pour inclure endDate.
    const period2 = Math.floor(new Date(endDate).getTime() / 1000) + 86_400;

    const response = await fetchWithTimeout(
      `${MARKET_DATA_CHART_URL}/${encodedSymbol}?period1=${period1}&period2=${period2}&interval=${interval}`,
      10_000
    );

    if (!response.ok) {
      console.error(`Historical API error for ${symbol}: ${response.status}`);
      return [];
    }

    const data = await response.json();
    const result = data.chart?.result?.[0];

    if (!result) {
      return [];
    }

    const currency = result.meta?.currency || 'EUR';
    const timestamps = result.timestamp || [];
    const quotes = result.indicators?.quote?.[0] || {};
    const adjClose = result.indicators?.adjclose?.[0]?.adjclose || [];

    const historicalData: HistoricalQuote[] = [];

    // Après la séance, le fournisseur peut laisser la clôture du jour vide pendant
    // des heures : on prend alors le dernier cours coté, s'il date du même jour.
    const lastPrice = result.meta?.regularMarketPrice;
    const lastPriceTime = result.meta?.regularMarketTime;
    const lastPriceDate = interval === '1d' && lastPrice > 0 && lastPriceTime
      ? new Date(lastPriceTime * 1000).toISOString().split('T')[0]
      : null;

    for (let i = 0; i < timestamps.length; i++) {
      const date = new Date(timestamps[i] * 1000).toISOString().split('T')[0];
      const close = quotes.close?.[i] ?? (date === lastPriceDate ? lastPrice : null);
      // Ignorer les entrées avec des valeurs nulles
      if (close != null && date <= endDate) {
        historicalData.push({
          date,
          open: quotes.open?.[i] || 0,
          high: quotes.high?.[i] || 0,
          low: quotes.low?.[i] || 0,
          close,
          volume: quotes.volume?.[i] || 0,
          adjustedClose: adjClose?.[i] || close,
          currency,
        });
      }
    }

    return historicalData;
  } catch (error) {
    console.error(`Error fetching historical quotes for ${symbol}:`, error);
    return [];
  }
}

/**
 * Récupère les cours historiques pour plusieurs actions
 * Retourne un objet avec les symboles comme clés
 */
export async function getMultipleHistoricalQuotes(
  symbols: string[],
  startDate: string,
  endDate: string,
  interval: '1d' | '1wk' | '1mo' = '1d'
): Promise<Record<string, HistoricalQuote[]>> {
  const results: Record<string, HistoricalQuote[]> = {};

  // Récupérer en parallèle mais avec une limite
  const batchSize = 5;
  for (let i = 0; i < symbols.length; i += batchSize) {
    const batch = symbols.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      batch.map(symbol => getHistoricalQuotes(symbol, startDate, endDate, interval))
    );
    
    batch.forEach((symbol, index) => {
      results[symbol] = batchResults[index];
    });
  }

  return results;
}

/**
 * Trouve le cours de clôture le plus proche d'une date donnée
 */
export function findClosestQuote(
  historicalQuotes: HistoricalQuote[],
  targetDate: string
): HistoricalQuote | null {
  if (historicalQuotes.length === 0) return null;

  // Chercher la date exacte ou la plus récente avant
  for (let i = historicalQuotes.length - 1; i >= 0; i--) {
    if (historicalQuotes[i].date <= targetDate) {
      return historicalQuotes[i];
    }
  }

  // Si aucune date avant, retourner la première
  return historicalQuotes[0];
}

// ── Fondamentaux et actualités de l'explorateur de marchés ──────────────────

/**
 * Comptes annuels, 12 mois glissants et ratios publiés, par l'endpoint de
 * séries temporelles (sans jeton de session). Mis en cache 6 h.
 */
export async function getFundamentalsSeries(symbol: string): Promise<SeriesMap | null> {
  const now = Math.floor(Date.now() / 1000);
  const params = new URLSearchParams({
    symbol,
    type: fundamentalsSeriesTypes().join(','),
    period1: String(now - 20 * 365 * 86_400),
    period2: String(now + 86_400),
  });
  try {
    const response = await fetchWithTimeout(
      `${MARKET_DATA_TIMESERIES_URL}/${encodeURIComponent(symbol)}?${params.toString()}`,
      10_000,
      6 * 3600
    );
    if (!response.ok) {
      console.error(`Fundamentals error for ${symbol}: ${response.status}`);
      return null;
    }
    return parseTimeseriesResponse(await response.json());
  } catch (error) {
    console.error(`Error fetching fundamentals for ${symbol}:`, error);
    return null;
  }
}

// Le module « résumé » exige un cookie de session et un jeton associé. Ils sont
// gardés 30 min en mémoire ; après un échec, on attend 10 min avant de réessayer
// pour ne pas solliciter le fournisseur à chaque fiche ouverte.
let providerSession: { cookie: string; crumb: string; expires: number } | null = null;
let providerSessionRetryAt = 0;

async function getProviderSession(force = false): Promise<{ cookie: string; crumb: string } | null> {
  if (!force && providerSession && providerSession.expires > Date.now()) return providerSession;
  if (!force && Date.now() < providerSessionRetryAt) return null;
  providerSession = null;
  try {
    const first = await fetch(MARKET_DATA_COOKIE_URL, {
      headers: { 'User-Agent': MARKET_DATA_HEADERS['User-Agent'] },
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(MARKET_DATA_TIMEOUT_MS),
    });
    const cookie = first.headers.getSetCookie().map((c) => c.split(';')[0]).filter(Boolean).join('; ');
    if (!cookie) throw new Error('no session cookie');
    const crumbResponse = await fetch(MARKET_DATA_CRUMB_URL, {
      headers: { ...MARKET_DATA_HEADERS, Accept: 'text/plain', Cookie: cookie },
      cache: 'no-store',
      signal: AbortSignal.timeout(MARKET_DATA_TIMEOUT_MS),
    });
    const crumb = (await crumbResponse.text()).trim();
    if (!crumbResponse.ok || !crumb || crumb.length > 64 || /[\s<{]/.test(crumb)) throw new Error(`crumb ${crumbResponse.status}`);
    providerSession = { cookie, crumb, expires: Date.now() + 30 * 60_000 };
    return providerSession;
  } catch (error) {
    console.warn('Market data session unavailable:', error);
    providerSessionRetryAt = Date.now() + 10 * 60_000;
    return null;
  }
}

const SUMMARY_MODULES = ['assetProfile', 'summaryDetail', 'defaultKeyStatistics', 'financialData', 'calendarEvents', 'earningsTrend', 'earnings', 'earningsHistory'];
const summaryCache = new Map<string, { data: QuoteSummaryData | null; expires: number }>();

/**
 * Réponse brute du module « résumé » pour une liste de sous-modules (profil
 * d'ETF, données crypto…). Null si la session ou la source est indisponible.
 */
export async function getQuoteSummaryRaw(symbol: string, modules: string[]): Promise<unknown | null> {
  for (const force of [false, true]) {
    const session = await getProviderSession(force);
    if (!session) return null;
    try {
      const params = new URLSearchParams({ modules: modules.join(','), crumb: session.crumb });
      const response = await fetch(`${MARKET_DATA_SUMMARY_URL}/${encodeURIComponent(symbol)}?${params.toString()}`, {
        headers: { ...MARKET_DATA_HEADERS, Cookie: session.cookie },
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 401 || response.status === 403) continue; // jeton expiré : une nouvelle session
      return response.ok ? await response.json() : null;
    } catch (error) {
      console.error(`Error fetching summary for ${symbol}:`, error);
      return null;
    }
  }
  return null;
}

/**
 * Profil, consensus des analystes et statistiques de marché. Facultatif : la
 * fiche reste complète sans (null), les ratios étant calculés par Fi-Hub.
 */
export async function getQuoteSummary(symbol: string): Promise<QuoteSummaryData | null> {
  const cached = summaryCache.get(symbol);
  if (cached && cached.expires > Date.now()) return cached.data;
  const json = await getQuoteSummaryRaw(symbol, SUMMARY_MODULES);
  const data = json ? parseQuoteSummary(json) : null;
  if (summaryCache.size > 300) summaryCache.clear();
  summaryCache.set(symbol, { data, expires: Date.now() + (data ? 6 * 3600_000 : 600_000) });
  return data;
}

/** Titres souvent consultés avec celui-ci (sans jeton). Null si la source ne répond pas. */
export async function getRecommendedSymbols(symbol: string): Promise<string[] | null> {
  try {
    const response = await fetchWithTimeout(`${MARKET_DATA_RECOMMENDATIONS_URL}/${encodeURIComponent(symbol)}`, MARKET_DATA_TIMEOUT_MS, 24 * 3600);
    return response.ok ? parseRecommendations(await response.json()) : null;
  } catch (error) {
    console.error(`Error fetching recommendations for ${symbol}:`, error);
    return null;
  }
}

/**
 * Actions d'un secteur d'activité dans une région, par capitalisation
 * décroissante (filtre de titres, session + jeton). Null si indisponible.
 */
export async function screenIndustry(industry: string, region: string, size = 12): Promise<Array<SimilarItem & { marketCap: number | null }> | null> {
  for (const force of [false, true]) {
    const session = await getProviderSession(force);
    if (!session) return null;
    try {
      const params = new URLSearchParams({ crumb: session.crumb, lang: 'en-US', region: 'US' });
      const response = await fetch(`${MARKET_DATA_SCREENER_URL}?${params.toString()}`, {
        method: 'POST',
        headers: { ...MARKET_DATA_HEADERS, 'Content-Type': 'application/json', Cookie: session.cookie },
        body: JSON.stringify(industryScreenerQuery(industry, region, size)),
        cache: 'no-store',
        signal: AbortSignal.timeout(MARKET_DATA_TIMEOUT_MS),
      });
      if (response.status === 401 || response.status === 403) continue; // jeton expiré : une nouvelle session
      return response.ok ? parseScreener(await response.json()) : null;
    } catch (error) {
      console.error(`Error screening ${industry} (${region}):`, error);
      return null;
    }
  }
  return null;
}

/** Derniers articles liés au symbole selon la recherche du fournisseur. */
export async function getProviderNews(symbol: string): Promise<NewsItem[]> {
  try {
    const response = await fetchWithTimeout(
      `${MARKET_DATA_SEARCH_URL}?q=${encodeURIComponent(symbol)}&quotesCount=0&newsCount=10`,
      MARKET_DATA_TIMEOUT_MS,
      1800
    );
    return response.ok ? parseProviderNews(await response.json()) : [];
  } catch (error) {
    console.error(`Error fetching provider news for ${symbol}:`, error);
    return [];
  }
}
