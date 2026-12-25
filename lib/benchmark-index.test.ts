import { afterEach, describe, expect, it, vi } from 'vitest';
import { benchmarkQuotesStart, buildBenchmarkIndex } from './benchmark-index';
import { getHistoricalQuotes, type HistoricalQuote } from './stock-api';

const quote = (date: string, close: number): HistoricalQuote => ({
  date, close, open: close, high: close, low: close, adjustedClose: close, volume: 0, currency: 'EUR',
});

describe('buildBenchmarkIndex', () => {
  it('part de la dernière clôture avant la période, même avec des séances manquantes', () => {
    // Cas réel WPEA.PA : aucune ligne du 29/12 au 02/01.
    const quotes = [quote('2025-12-24', 6.12), quote('2026-01-05', 6.18), quote('2026-12-23', 7.19), quote('2026-12-24', 7.24)];
    const index = buildBenchmarkIndex(quotes, ['2026-01-01', '2026-01-05', '2026-12-24'], '2026-01-01', true);
    expect(index.get('2026-01-01')).toBe(100);
    expect(index.get('2026-01-05')).toBeCloseTo(100.98, 2);
    expect(index.get('2026-12-24')).toBeCloseTo(118.3, 1);
  });

  it('ne prend pas la clôture du premier jour comme base quand un point précède la période', () => {
    const quotes = [quote('2026-03-02', 100), quote('2026-03-03', 110), quote('2026-03-04', 121)];
    const index = buildBenchmarkIndex(quotes, ['2026-03-03', '2026-03-04'], '2026-03-03', true);
    expect(index.get('2026-03-04')).toBeCloseTo(121);
  });

  it('part du premier point quand le portefeuille n’a pas d’historique avant', () => {
    const quotes = [quote('2026-03-02', 100), quote('2026-03-03', 110), quote('2026-03-04', 121)];
    const index = buildBenchmarkIndex(quotes, ['2026-03-03', '2026-03-04'], '2026-03-03', false);
    expect(index.get('2026-03-04')).toBeCloseTo(110);
  });

  it('rend un indice vide sans cours', () => {
    expect(buildBenchmarkIndex([], ['2026-01-01'], '2026-01-01', true).size).toBe(0);
  });

  it('demande quinze jours de cours avant la période', () => {
    expect(benchmarkQuotesStart('2026-01-01')).toBe('2025-12-17');
  });
});

describe('getHistoricalQuotes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('inclut la date de fin, sans déborder sur le lendemain', async () => {
    const at = (iso: string) => Date.parse(iso) / 1000;
    const fetchMock = vi.fn(async (...args: unknown[]) => {
      void args;
      return new Response(JSON.stringify({ chart: { result: [{
        meta: { currency: 'EUR' },
        timestamp: [at('2026-12-23T08:00:00Z'), at('2026-12-24T08:00:00Z'), at('2026-12-25T00:00:00Z')],
        indicators: { quote: [{ close: [7.19, 7.24, 7.3] }] },
      }] } }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const quotes = await getHistoricalQuotes('WPEA.PA', '2026-12-23', '2026-12-24');
    expect(String(fetchMock.mock.calls[0][0])).toContain(`period2=${at('2026-12-25T00:00:00Z')}`);
    expect(quotes.map((q) => q.date)).toEqual(['2026-12-23', '2026-12-24']);
  });

  const stubLastSession = (regularMarketTime: string) => {
    const at = (iso: string) => Date.parse(iso) / 1000;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ chart: { result: [{
      meta: { currency: 'EUR', regularMarketPrice: 7.238, regularMarketTime: at(regularMarketTime) },
      timestamp: [at('2026-12-22T08:00:00Z'), at('2026-12-23T08:00:00Z'), at('2026-12-24T08:00:00Z')],
      indicators: { quote: [{ close: [null, 7.191, null] }] },
    }] } }))));
  };

  it('complète la clôture vide de la dernière séance avec le dernier cours', async () => {
    stubLastSession('2026-12-24T13:00:27Z');
    const quotes = await getHistoricalQuotes('WPEA.PA', '2026-12-22', '2026-12-25');
    expect(quotes.map((q) => [q.date, q.close, q.adjustedClose])).toEqual([
      ['2026-12-23', 7.191, 7.191],
      ['2026-12-24', 7.238, 7.238],
    ]);
  });

  it('laisse vide une séance dont le dernier cours ne date pas du même jour', async () => {
    stubLastSession('2026-12-23T16:35:00Z');
    const quotes = await getHistoricalQuotes('WPEA.PA', '2026-12-22', '2026-12-25');
    expect(quotes.map((q) => q.date)).toEqual(['2026-12-23']);
  });
});
