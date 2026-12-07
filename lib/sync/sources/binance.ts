// Binance : clé API en lecture seule (HMAC-SHA256). Dépôts, retraits,
// achats par carte, dépôts / retraits en euros, conversions, ordres au
// comptant et récompenses (Earn, distributions). Les historiques datés sont
// lus par fenêtres, des plus anciennes aux plus récentes ; tout ce qui est
// rendu s'arrête au même instant (`until`), pour garder un début complet.

import { createHmac } from 'node:crypto';
import { fetchJson, mapLimit, outOfTime } from './http';
import { legsToMovements, type Leg } from '../swaps';
import { SyncUserError, type SourceContext, type SourceResult, type SyncSource } from '../types';

const API = 'https://api.binance.com';
const START = Date.UTC(2017, 6, 1);
const CONVERT_START = Date.UTC(2020, 0, 1);
const DAY = 86_400_000;
const WINDOW = 90 * DAY;
const QUOTES = ['USDT', 'USDC', 'FDUSD', 'EUR', 'BTC', 'ETH', 'BNB', 'BUSD'];
/** Actifs courants essayés même s'ils n'apparaissent nulle part ailleurs (achetés puis revendus). */
const COMMON = ['BTC', 'ETH', 'BNB', 'SOL', 'XRP', 'ADA', 'DOGE', 'DOT', 'AVAX', 'LINK', 'MATIC', 'POL', 'LTC', 'TRX', 'SHIB', 'ATOM', 'UNI', 'PEPE', 'SUI', 'TON', 'NEAR', 'APT', 'ARB', 'OP'];

type Params = Record<string, string | number | undefined>;

async function signed<T>(ctx: SourceContext, path: string, params: Params = {}): Promise<T> {
  const { apiKey, apiSecret } = ctx.credentials ?? {};
  if (!apiKey || !apiSecret) throw new SyncUserError('Clé API Binance manquante.', 'unauthorized');
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) query.set(k, String(v));
  query.set('recvWindow', '30000');
  query.set('timestamp', String(Date.now()));
  const signature = createHmac('sha256', apiSecret).update(query.toString()).digest('hex');
  try {
    return await fetchJson<T>(ctx.fetch, { url: `${API}${path}?${query}&signature=${signature}`, source: 'Binance', init: { headers: { 'X-MBX-APIKEY': apiKey } } });
  } catch (error) {
    if (error instanceof Error && /HTTP 451/.test(error.message)) {
      throw new SyncUserError('Binance n\'est pas joignable depuis notre serveur pour le moment.', 'unavailable');
    }
    throw error;
  }
}

interface Deposit { id: string; amount: string; coin: string; insertTime: number; status: number; txId?: string }
interface Withdrawal { id: string; amount: string; transactionFee: string; coin: string; applyTime: string; completeTime?: string; status: number }
interface FiatOrder { orderNo: string; fiatCurrency: string; indicatedAmount: string; amount: string; totalFee: string; status: string; createTime: number }
interface FiatPayment { orderNo: string; sourceAmount: string; fiatCurrency: string; obtainAmount: string; cryptoCurrency: string; totalFee: string; status: string; createTime: number }
interface ConvertFlow { orderId: number | string; orderStatus: string; fromAsset: string; fromAmount: string; toAsset: string; toAmount: string; createTime: number }
interface Dividend { id: number | string; tranId?: number | string; amount: string; asset: string; divTime: number; enInfo?: string }
interface Trade { id: number; symbol: string; orderId: number; price: string; qty: string; quoteQty: string; commission: string; commissionAsset: string; time: number; isBuyer: boolean }

const iso = (ms: number) => new Date(ms).toISOString();
const utc = (s: string) => Date.parse(`${s.replace(' ', 'T')}Z`);

interface BinanceCursor {
  /** Instant (ms) jusqu'où tout est lu. */
  until?: number;
  /** Paires échangées (base/quote) et dernier ordre lu par paire. */
  trades?: Record<string, number>;
  assets?: string[];
}

export const binanceSource: SyncSource = {
  kind: 'binance',
  async fetchMovements(ctx): Promise<SourceResult> {
    const cursor = ctx.cursor as BinanceCursor;
    const now = Date.now();
    const begin = cursor.until ?? START;
    const legs: Leg[] = [];
    const assets = new Set<string>(cursor.assets ?? []);

    // 1. Historiques datés, fenêtre par fenêtre.
    let until = begin;
    let complete = true;
    while (until < now) {
      const start = until;
      const end = Math.min(start + WINDOW, now);
      const [deposits, withdrawals, dividends] = await Promise.all([
        signed<Deposit[]>(ctx, '/sapi/v1/capital/deposit/hisrec', { startTime: start, endTime: end, limit: 1000 }),
        signed<Withdrawal[]>(ctx, '/sapi/v1/capital/withdraw/history', { startTime: start, endTime: end, limit: 1000 }),
        signed<{ rows?: Dividend[] }>(ctx, '/sapi/v1/asset/assetDividend', { startTime: start, endTime: end, limit: 500 }),
      ]);
      for (const d of deposits) {
        if (d.status !== 1 && d.status !== 6) continue;
        assets.add(d.coin);
        legs.push({ group: `dep:${d.id}`, id: `dep:${d.id}`, date: iso(d.insertTime), asset: d.coin, delta: Number(d.amount), description: 'Dépôt Binance' });
      }
      for (const w of withdrawals) {
        if (w.status !== 6) continue;
        assets.add(w.coin);
        legs.push({ group: `wd:${w.id}`, id: `wd:${w.id}`, date: iso(utc(w.completeTime || w.applyTime)), asset: w.coin, delta: -Number(w.amount), fee: { asset: w.coin, quantity: Number(w.transactionFee) || 0 }, description: 'Retrait Binance' });
      }
      for (const d of dividends.rows ?? []) {
        const id = String(d.tranId ?? d.id);
        assets.add(d.asset);
        legs.push({ group: `div:${id}`, id: `div:${id}`, date: iso(d.divTime), asset: d.asset, delta: Number(d.amount), reward: true, description: d.enInfo ? `Récompense Binance (${d.enInfo})` : 'Récompense Binance' });
      }
      if (end > CONVERT_START) {
        for (let s = Math.max(start, CONVERT_START); s < end; s += 30 * DAY) {
          const flows = await signed<{ list?: ConvertFlow[] }>(ctx, '/sapi/v1/convert/tradeFlow', { startTime: s, endTime: Math.min(s + 30 * DAY, end), limit: 1000 });
          for (const c of flows.list ?? []) {
            if (c.orderStatus !== 'SUCCESS') continue;
            assets.add(c.fromAsset);
            assets.add(c.toAsset);
            const id = `conv:${c.orderId}`;
            legs.push({ group: id, id, date: iso(c.createTime), asset: c.fromAsset, delta: -Number(c.fromAmount), description: 'Conversion Binance' });
            legs.push({ group: id, id, date: iso(c.createTime), asset: c.toAsset, delta: Number(c.toAmount), description: 'Conversion Binance' });
          }
        }
      }
      until = end;
      if (until < now && outOfTime(ctx.deadline, 25_000)) {
        complete = false;
        break;
      }
    }

    // 2. Monnaie (virements, achats par carte) : une requête pour toute la période.
    const [fiatIn, fiatOut, payments] = await Promise.all([
      signed<{ data?: FiatOrder[] }>(ctx, '/sapi/v1/fiat/orders', { transactionType: 0, beginTime: begin, endTime: until, rows: 500 }).catch(() => ({ data: [] })),
      signed<{ data?: FiatOrder[] }>(ctx, '/sapi/v1/fiat/orders', { transactionType: 1, beginTime: begin, endTime: until, rows: 500 }).catch(() => ({ data: [] })),
      signed<{ data?: FiatPayment[] }>(ctx, '/sapi/v1/fiat/payments', { transactionType: 0, beginTime: begin, endTime: until, rows: 500 }).catch(() => ({ data: [] })),
    ]);
    for (const [orders, sign] of [[fiatIn.data ?? [], 1], [fiatOut.data ?? [], -1]] as const) {
      for (const o of orders) {
        if (!/success/i.test(o.status)) continue;
        const gross = Number(o.indicatedAmount) || Number(o.amount);
        const fee = Number(o.totalFee) || 0;
        const id = `fiat:${o.orderNo}`;
        legs.push({ group: id, id, date: iso(o.createTime), asset: o.fiatCurrency, delta: sign > 0 ? gross : -(gross - fee), fee: fee > 0 ? { asset: o.fiatCurrency, quantity: fee } : null, description: sign > 0 ? 'Virement vers Binance' : 'Virement depuis Binance' });
      }
    }
    for (const p of payments.data ?? []) {
      if (!/completed/i.test(p.status)) continue;
      // Achat par carte : la somme débitée entre sur le compte puis paie l'achat.
      const total = Number(p.sourceAmount);
      const fee = Number(p.totalFee) || 0;
      legs.push({ group: `card:${p.orderNo}:in`, id: `card:${p.orderNo}:in`, date: iso(p.createTime), asset: p.fiatCurrency, delta: total, description: 'Paiement par carte Binance' });
      legs.push({ group: `card:${p.orderNo}`, id: `card:${p.orderNo}`, date: iso(p.createTime), asset: p.fiatCurrency, delta: -(total - fee), fee: fee > 0 ? { asset: p.fiatCurrency, quantity: fee } : null, description: 'Achat par carte Binance' });
      legs.push({ group: `card:${p.orderNo}`, id: `card:${p.orderNo}`, date: iso(p.createTime), asset: p.cryptoCurrency, delta: Number(p.obtainAmount), description: 'Achat par carte Binance' });
      assets.add(p.cryptoCurrency);
    }

    // 3. Ordres au comptant, par paire (Binance ne liste pas toutes les paires d'un coup).
    const account = await signed<{ balances?: Array<{ asset: string; free: string; locked: string }> }>(ctx, '/api/v3/account', { omitZeroBalances: 'true' });
    for (const b of account.balances ?? []) assets.add(b.asset.replace(/^LD/, ''));
    for (const a of COMMON) assets.add(a);
    const info = await fetchJson<{ symbols: Array<{ symbol: string; baseAsset: string; quoteAsset: string }> }>(ctx.fetch, { url: `${API}/api/v3/exchangeInfo?permissions=SPOT`, source: 'Binance', timeoutMs: 20_000 });
    const pairs = info.symbols.filter(s => assets.has(s.baseAsset) && QUOTES.includes(s.quoteAsset) && s.baseAsset !== s.quoteAsset);
    const tradeCursor = { ...(cursor.trades ?? {}) };
    await mapLimit(pairs, 4, async pair => {
      let fromId = tradeCursor[pair.symbol] != null ? tradeCursor[pair.symbol] + 1 : 0;
      for (let page = 0; page < 50; page++) {
        const trades = await signed<Trade[]>(ctx, '/api/v3/myTrades', { symbol: pair.symbol, fromId, limit: 1000 });
        for (const t of trades) {
          if (t.time >= until) return; // après l'horizon : lu à la prochaine synchro
          const id = `trade:${pair.symbol}:${t.orderId}`;
          const qty = Number(t.qty);
          const quote = Number(t.quoteQty);
          legs.push({ group: id, id, date: iso(t.time), asset: pair.baseAsset, delta: t.isBuyer ? qty : -qty, fee: { asset: t.commissionAsset, quantity: Number(t.commission) || 0 }, description: 'Ordre Binance' });
          legs.push({ group: id, id, date: iso(t.time), asset: pair.quoteAsset, delta: t.isBuyer ? -quote : quote, description: 'Ordre Binance' });
          tradeCursor[pair.symbol] = t.id;
        }
        if (trades.length < 1000) return;
        fromId = trades[trades.length - 1].id + 1;
      }
    });

    const notes = complete ? [] : ['Historique Binance en cours de récupération : la suite arrive à la prochaine synchronisation.'];
    return {
      movements: legsToMovements(legs),
      cursor: { until: complete ? Math.max(START, now - 2 * DAY) : until, trades: tradeCursor, assets: [...assets].slice(0, 200) },
      notes,
      complete,
    };
  },
};
