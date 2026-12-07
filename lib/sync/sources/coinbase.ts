// Coinbase : clé API de la plateforme développeurs (CDP), en lecture seule.
// Jeton JWT signé par requête (ES256 pour une clé EC, EdDSA pour une clé
// Ed25519). Transactions de chaque portefeuille (crypto et monnaie).

import { createPrivateKey, randomBytes, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { fetchJson, outOfTime } from './http';
import { legsToMovements, type Leg } from '../swaps';
import { SyncUserError, type SourceContext, type SourceResult, type SyncSource } from '../types';

const HOST = 'api.coinbase.com';

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');

interface SigningKey {
  alg: 'ES256' | 'EdDSA';
  kid: string;
  key: KeyObject;
}

export function coinbaseSigningKey(credentials: Record<string, string> | null): SigningKey {
  const name = credentials?.apiKey?.trim();
  const secret = credentials?.apiSecret?.replace(/\\n/g, '\n').trim();
  if (!name || !secret) throw new SyncUserError('Clé API Coinbase manquante.', 'unauthorized');
  try {
    if (secret.includes('BEGIN')) return { alg: 'ES256', kid: name, key: createPrivateKey(secret) };
    // Clé Ed25519 : 64 octets en base64 (graine de 32 octets puis clé publique).
    const raw = Buffer.from(secret, 'base64');
    if (raw.length !== 64 && raw.length !== 32) throw new Error('length');
    const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), raw.subarray(0, 32)]);
    return { alg: 'EdDSA', kid: name, key: createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }) };
  } catch {
    throw new SyncUserError('Clé privée Coinbase illisible : collez-la telle que fournie à la création de la clé.', 'unauthorized');
  }
}

export function coinbaseJwt(signing: SigningKey, method: string, path: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const header = { alg: signing.alg, typ: 'JWT', kid: signing.kid, nonce: randomBytes(16).toString('hex') };
  const payload = { sub: signing.kid, iss: 'cdp', nbf: nowSeconds, exp: nowSeconds + 120, uri: `${method} ${HOST}${path}` };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = signing.alg === 'ES256'
    ? cryptoSign('sha256', Buffer.from(input), { key: signing.key, dsaEncoding: 'ieee-p1363' })
    : cryptoSign(null, Buffer.from(input), signing.key);
  return `${input}.${b64url(signature)}`;
}

async function get<T>(ctx: SourceContext, signing: SigningKey, pathWithQuery: string): Promise<T> {
  const path = pathWithQuery.split('?')[0];
  return fetchJson<T>(ctx.fetch, { url: `https://${HOST}${pathWithQuery}`, source: 'Coinbase', init: { headers: { Authorization: `Bearer ${coinbaseJwt(signing, 'GET', path)}`, 'CB-VERSION': '2024-01-01' } } });
}

interface CbAccount { id: string; currency: { code: string } | string; type?: string }
interface CbAmount { amount: string; currency: string }
export interface CbTx {
  id: string;
  type: string;
  status: string;
  amount: CbAmount;
  native_amount?: CbAmount;
  created_at: string;
  buy?: { id: string };
  sell?: { id: string };
  trade?: { id: string };
  network?: { transaction_fee?: CbAmount };
  advanced_trade_fill?: { order_id?: string; commission?: string; product_id?: string };
}
interface Page<T> { data: T[]; pagination?: { next_uri?: string | null } }

const SKIP_TYPES = /^(staking_transfer|unstaking_transfer|wrap_asset|unwrap_asset|vault_withdrawal|vault_deposit|subscription|retail_simple_dust)$/;
const REWARD_TYPES = /reward|interest|earn|incentive|inflation|cashback|airdrop|staking_reward/;

/** Transactions d'un portefeuille → jambes ; les deux côtés d'un achat, d'une vente ou d'une conversion partagent leur groupe. */
export function coinbaseLegs(txs: CbTx[]): Leg[] {
  const legs: Leg[] = [];
  for (const tx of txs) {
    if (tx.status !== 'completed' || SKIP_TYPES.test(tx.type)) continue;
    const delta = Number(tx.amount.amount);
    if (!Number.isFinite(delta) || delta === 0) continue;
    const group = tx.buy?.id ? `buy:${tx.buy.id}`
      : tx.sell?.id ? `sell:${tx.sell.id}`
      : tx.trade?.id ? `trade:${tx.trade.id}`
      : tx.advanced_trade_fill?.order_id ? `order:${tx.advanced_trade_fill.order_id}`
      : tx.id;
    const networkFee = tx.network?.transaction_fee;
    const fee = delta < 0 && networkFee && Number(networkFee.amount) > 0 ? { asset: networkFee.currency, quantity: Number(networkFee.amount) } : null;
    legs.push({
      group,
      id: tx.id,
      date: tx.created_at,
      asset: tx.amount.currency,
      // Envoi : le montant inclut les frais de réseau, retirés ici pour ne pas les compter deux fois.
      delta: fee && fee.asset === tx.amount.currency ? delta + fee.quantity : delta,
      fee,
      reward: delta > 0 && REWARD_TYPES.test(tx.type),
      description: `Coinbase (${tx.type.replace(/_/g, ' ')})`,
    });
  }
  return legs;
}

interface CoinbaseCursor {
  /** Dernière transaction lue, par portefeuille. */
  last?: Record<string, string>;
}

export const coinbaseSource: SyncSource = {
  kind: 'coinbase',
  async fetchMovements(ctx): Promise<SourceResult> {
    const signing = coinbaseSigningKey(ctx.credentials);
    const cursor = ctx.cursor as CoinbaseCursor;
    const last = { ...(cursor.last ?? {}) };
    const accounts: CbAccount[] = [];
    let next: string | null = '/v2/accounts?limit=100';
    while (next) {
      const page: Page<CbAccount> = await get<Page<CbAccount>>(ctx, signing, next);
      accounts.push(...page.data);
      next = page.pagination?.next_uri ?? null;
    }

    const txs: CbTx[] = [];
    for (const account of accounts) {
      const after = last[account.id];
      let url: string | null = `/v2/accounts/${account.id}/transactions?limit=100&order=asc${after ? `&starting_after=${after}` : ''}`;
      while (url) {
        const page: Page<CbTx> = await get<Page<CbTx>>(ctx, signing, url);
        txs.push(...page.data);
        const tail = page.data[page.data.length - 1];
        if (tail) last[account.id] = tail.id;
        url = page.pagination?.next_uri ?? null;
        if (outOfTime(ctx.deadline)) throw new SyncUserError('Historique Coinbase trop long à lire d\'un coup : relancez la synchronisation.', 'timeout');
      }
    }
    return { movements: legsToMovements(coinbaseLegs(txs)), cursor: { last }, notes: [], complete: true };
  },
};
