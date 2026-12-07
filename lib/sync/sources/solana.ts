// Solana : historique d'une adresse par l'API de transactions enrichies de
// Helius (HELIUS_API_KEY). SOL et jetons SPL d'une liste fermée.

import { fetchJson, outOfTime } from './http';
import { legsToMovements, type Leg } from '../swaps';
import { SyncUserError, type SourceResult, type SyncSource } from '../types';

const LAMPORTS = 1e9;

export const SOLANA_TOKENS: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
  So11111111111111111111111111111111111111112: 'SOL',
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: 'SOL',
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: 'SOL',
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: 'JUP',
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: 'BONK',
  HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3: 'PYTH',
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: 'WIF',
  '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R': 'RAY',
};

export interface HeliusTx {
  signature: string;
  timestamp: number;
  fee: number;
  feePayer: string;
  transactionError?: unknown;
  nativeTransfers?: Array<{ fromUserAccount: string; toUserAccount: string; amount: number }>;
  tokenTransfers?: Array<{ fromUserAccount: string; toUserAccount: string; mint: string; tokenAmount: number }>;
}

export function solanaLegs(address: string, txs: HeliusTx[], ignored: Set<string>): Leg[] {
  const legs: Leg[] = [];
  for (const tx of txs) {
    const date = new Date(tx.timestamp * 1000).toISOString();
    const fee = tx.feePayer === address && tx.fee > 0 ? { asset: 'SOL', quantity: tx.fee / LAMPORTS } : null;
    let feeLeft = fee;
    const push = (asset: string, delta: number) => {
      legs.push({ group: tx.signature, id: tx.signature, date, asset, delta, fee: feeLeft, description: 'Solana' });
      feeLeft = null;
    };
    if (!tx.transactionError) {
      let sol = 0;
      for (const t of tx.nativeTransfers ?? []) {
        if (t.fromUserAccount === t.toUserAccount) continue;
        if (t.toUserAccount === address) sol += t.amount;
        if (t.fromUserAccount === address) sol -= t.amount;
      }
      // Les frais sont comptés à part : ils ne font pas partie des transferts natifs.
      if (sol !== 0) push('SOL', sol / LAMPORTS);
      const tokens = new Map<string, number>();
      for (const t of tx.tokenTransfers ?? []) {
        if (t.fromUserAccount === t.toUserAccount) continue;
        const delta = t.toUserAccount === address ? t.tokenAmount : t.fromUserAccount === address ? -t.tokenAmount : 0;
        if (delta === 0) continue;
        const asset = SOLANA_TOKENS[t.mint];
        if (!asset) {
          ignored.add(t.mint);
          continue;
        }
        tokens.set(asset, (tokens.get(asset) ?? 0) + delta);
      }
      for (const [asset, delta] of tokens) if (delta !== 0) push(asset, delta);
    }
    if (feeLeft) push('SOL', 0);
  }
  return legs;
}

interface SolanaCursor {
  /** Signature la plus récente déjà lue. */
  last?: string;
}

export const solanaSource: SyncSource = {
  kind: 'sol_address',
  async fetchMovements(ctx): Promise<SourceResult> {
    const key = process.env.HELIUS_API_KEY;
    if (!key) throw new SyncUserError('Synchronisation Solana indisponible pour le moment.', 'not_configured');
    const address = ctx.identifier ?? '';
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) throw new SyncUserError('Adresse Solana invalide.', 'invalid_identifier');
    const cursor = ctx.cursor as SolanaCursor;
    const txs: HeliusTx[] = [];
    let before: string | null = null;
    outer: for (let page = 0; page < 200; page++) {
      const params = new URLSearchParams({ 'api-key': key, limit: '100' });
      if (before) params.set('before', before);
      const batch: HeliusTx[] = await fetchJson<HeliusTx[]>(ctx.fetch, { url: `https://api.helius.xyz/v0/addresses/${address}/transactions?${params}`, source: 'Helius' });
      for (const tx of batch) {
        if (tx.signature === cursor.last) break outer;
        txs.push(tx);
      }
      if (batch.length < 100) break;
      before = batch[batch.length - 1].signature;
      if (outOfTime(ctx.deadline)) throw new SyncUserError('Historique Solana trop long à lire d\'un coup : relancez la synchronisation.', 'timeout');
    }
    const ignored = new Set<string>();
    const movements = legsToMovements(solanaLegs(address, txs, ignored));
    const notes = ignored.size > 0 ? [`${ignored.size} jeton${ignored.size > 1 ? 's' : ''} non suivi${ignored.size > 1 ? 's' : ''} ignoré${ignored.size > 1 ? 's' : ''}.`] : [];
    return { movements, cursor: { last: txs[0]?.signature ?? cursor.last }, notes, complete: true };
  },
};
