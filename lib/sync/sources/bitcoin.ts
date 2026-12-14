// Bitcoin : une adresse, ou une clé publique étendue (xpub / ypub / zpub)
// qui couvre toutes les adresses d'un compte Ledger. Historique public lu
// sur mempool.space ; les adresses de la clé étendue sont dérivées ici
// (chaînes de réception et de monnaie, écart de 20 adresses inutilisées).

import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { fetchJson, mapLimit, outOfTime } from './http';
import { legsToMovements, type Leg } from '../swaps';
import { SyncUserError, type SourceContext, type SourceResult, type SyncSource } from '../types';

// Deux services publics à l'API identique (Esplora) : si le premier ne répond
// pas (blocage temporaire des serveurs d'hébergement, panne), le second prend le relais.
const HOSTS = ['https://mempool.space/api', 'https://blockstream.info/api'];
let preferredHost = 0;
const GAP_LIMIT = 20;
const SATS = 1e8;

type ScriptType = 'p2pkh' | 'p2sh-p2wpkh' | 'p2wpkh' | 'p2tr';

// Préfixes de version des clés étendues publiques (SLIP-132).
const VERSIONS: Record<string, { public: number; private: number; types: ScriptType[] }> = {
  xpub: { public: 0x0488b21e, private: 0x0488ade4, types: ['p2wpkh', 'p2pkh', 'p2tr', 'p2sh-p2wpkh'] },
  ypub: { public: 0x049d7cb2, private: 0x049d7878, types: ['p2sh-p2wpkh'] },
  zpub: { public: 0x04b24746, private: 0x04b2430c, types: ['p2wpkh'] },
};

interface MempoolTx {
  txid: string;
  status: { confirmed: boolean; block_time?: number };
  fee: number;
  vin: Array<{ prevout: { scriptpubkey_address?: string; value: number } | null }>;
  vout: Array<{ scriptpubkey_address?: string; value: number }>;
}

interface AddressStats {
  chain_stats: { tx_count: number; funded_txo_sum?: number; spent_txo_sum?: number };
  mempool_stats: { tx_count: number };
}

async function esplora<T>(ctx: SourceContext, path: string): Promise<T> {
  let lastError: unknown = null;
  for (let i = 0; i < HOSTS.length; i++) {
    const index = (preferredHost + i) % HOSTS.length;
    try {
      const result = await fetchJson<T>(ctx.fetch, { url: `${HOSTS[index]}${path}`, source: 'Bitcoin', timeoutMs: 10_000 }, 2);
      preferredHost = index;
      return result;
    } catch (error) {
      if (error instanceof SyncUserError) throw error;
      lastError = error;
      console.warn(`[sync] bitcoin host ${HOSTS[index]} failed`, error instanceof Error ? error.message : error);
    }
  }
  console.error('[sync] bitcoin hosts unavailable', lastError);
  throw new SyncUserError('Les services Bitcoin publics ne répondent pas pour le moment. Réessayez plus tard.', 'unavailable');
}

export function validateBitcoinAddress(address: string): boolean {
  try {
    btc.Address(btc.NETWORK).decode(address);
    return true;
  } catch {
    return false;
  }
}

export function parseExtendedKey(xpub: string): { key: HDKey; types: ScriptType[] } {
  const prefix = xpub.slice(0, 4);
  const version = VERSIONS[prefix];
  if (!version) throw new SyncUserError('Clé publique étendue non reconnue (xpub, ypub ou zpub attendue).', 'invalid_identifier');
  try {
    const key = HDKey.fromExtendedKey(xpub, { public: version.public, private: version.private });
    if (key.privateKey) throw new SyncUserError('Ceci est une clé privée : ne la partagez jamais. Collez la clé publique (xpub).', 'private_key');
    return { key, types: version.types };
  } catch (error) {
    if (error instanceof SyncUserError) throw error;
    throw new SyncUserError('Clé publique étendue invalide.', 'invalid_identifier');
  }
}

export function deriveAddress(account: HDKey, type: ScriptType, chain: 0 | 1, index: number): string {
  const child = account.deriveChild(chain).deriveChild(index);
  const pubkey = child.publicKey!;
  switch (type) {
    case 'p2pkh':
      return btc.p2pkh(pubkey).address!;
    case 'p2wpkh':
      return btc.p2wpkh(pubkey).address!;
    case 'p2sh-p2wpkh':
      return btc.p2sh(btc.p2wpkh(pubkey)).address!;
    case 'p2tr':
      return btc.p2tr(pubkey.slice(1)).address!;
  }
}

interface UsedAddress {
  address: string;
  /** Solde confirmé, en satoshis. */
  balance: number;
}

async function addressStats(ctx: SourceContext, address: string): Promise<{ count: number; balance: number }> {
  const stats = await esplora<AddressStats>(ctx, `/address/${address}`);
  const chain = stats.chain_stats ?? { tx_count: 0 };
  return {
    count: (chain.tx_count ?? 0) + (stats.mempool_stats?.tx_count ?? 0),
    balance: (chain.funded_txo_sum ?? 0) - (chain.spent_txo_sum ?? 0),
  };
}

/** Adresses utilisées d'une chaîne, jusqu'à GAP_LIMIT adresses vides consécutives. */
async function usedAddresses(ctx: SourceContext, key: HDKey, type: ScriptType, chain: 0 | 1, start = 0): Promise<{ used: UsedAddress[]; next: number }> {
  const used: UsedAddress[] = [];
  let index = start;
  let empty = 0;
  while (empty < GAP_LIMIT && index < 2_000) {
    const batch = Array.from({ length: 4 }, (_, i) => index + i);
    const stats = await mapLimit(batch, 2, async i => {
      const address = deriveAddress(key, type, chain, i);
      return { address, ...(await addressStats(ctx, address)) };
    });
    for (const { address, count, balance } of stats) {
      if (count > 0) {
        used.push({ address, balance });
        empty = 0;
      } else {
        empty++;
      }
    }
    index += batch.length;
    if (outOfTime(ctx.deadline)) throw new SyncUserError('Le portefeuille est long à parcourir : réessayez dans quelques minutes.', 'timeout');
  }
  return { used, next: index };
}

/** Transactions confirmées d'une adresse, des plus récentes jusqu'à `stopAt` exclu. */
async function addressTxs(ctx: SourceContext, address: string, stopAt: string | undefined): Promise<MempoolTx[]> {
  const txs: MempoolTx[] = [];
  let last: string | null = null;
  for (let page = 0; page < 400; page++) {
    const batch: MempoolTx[] = await esplora<MempoolTx[]>(ctx, `/address/${address}/txs/chain${last ? `/${last}` : ''}`);
    for (const tx of batch) {
      if (tx.txid === stopAt) return txs;
      if (tx.status?.confirmed) txs.push(tx);
    }
    if (batch.length < 25) break;
    last = batch[batch.length - 1].txid;
    if (outOfTime(ctx.deadline)) throw new SyncUserError('Historique Bitcoin trop long à lire d\'un coup : relancez la synchronisation.', 'timeout');
  }
  return txs;
}

/** Transactions → mouvements pour un ensemble d'adresses (un portefeuille). */
export function bitcoinMovements(txs: MempoolTx[], wallet: Set<string>, label: string): ReturnType<typeof legsToMovements> {
  const legs: Leg[] = [];
  for (const tx of txs) {
    const received = tx.vout.filter(o => o.scriptpubkey_address && wallet.has(o.scriptpubkey_address)).reduce((s, o) => s + o.value, 0);
    const spent = tx.vin.filter(i => i.prevout?.scriptpubkey_address && wallet.has(i.prevout.scriptpubkey_address)).reduce((s, i) => s + (i.prevout?.value ?? 0), 0);
    if (received === 0 && spent === 0) continue;
    const paidFee = spent > 0 ? tx.fee : 0;
    // Le net hors frais : ce qui est réellement entré ou sorti du portefeuille.
    const net = received - spent + paidFee;
    const date = new Date((tx.status.block_time ?? 0) * 1000).toISOString();
    legs.push({
      group: tx.txid,
      id: tx.txid,
      date,
      asset: 'BTC',
      delta: net / SATS,
      fee: paidFee > 0 ? { asset: 'BTC', quantity: paidFee / SATS } : null,
      description: net > 0 ? `Réception ${label}` : `Envoi ${label}`,
    });
  }
  return legsToMovements(legs);
}

interface BitcoinCursor {
  types?: ScriptType[];
  /** Dernière transaction confirmée connue, par adresse. */
  tips?: Record<string, string>;
}

async function fetchForAddresses(ctx: SourceContext, wallet: UsedAddress[], cursor: BitcoinCursor, label: string): Promise<SourceResult> {
  const tips = { ...(cursor.tips ?? {}) };
  const byId = new Map<string, MempoolTx>();
  const addresses = wallet.map(w => w.address);
  await mapLimit(addresses, 2, async address => {
    const txs = await addressTxs(ctx, address, tips[address]);
    if (txs.length > 0) tips[address] = txs[0].txid;
    for (const tx of txs) byId.set(tx.txid, tx);
  });
  const movements = bitcoinMovements([...byId.values()], new Set(addresses), label);
  // Solde réel : somme des soldes confirmés des adresses du portefeuille.
  const balance = wallet.reduce((sum, w) => sum + w.balance, 0) / SATS;
  return { movements, cursor: { ...cursor, tips }, notes: [], complete: true, balances: { BTC: balance } };
}

export const bitcoinAddressSource: SyncSource = {
  kind: 'btc_address',
  async fetchMovements(ctx) {
    const address = ctx.identifier ?? '';
    if (!validateBitcoinAddress(address)) throw new SyncUserError('Adresse Bitcoin invalide.', 'invalid_identifier');
    const { balance } = await addressStats(ctx, address);
    return fetchForAddresses(ctx, [{ address, balance }], ctx.cursor as BitcoinCursor, 'Bitcoin');
  },
};

export const bitcoinXpubSource: SyncSource = {
  kind: 'btc_xpub',
  async fetchMovements(ctx) {
    const { key, types } = parseExtendedKey(ctx.identifier ?? '');
    const cursor = ctx.cursor as BitcoinCursor;
    // Une « xpub » peut servir à plusieurs formats d'adresse selon le logiciel ;
    // un compte n'en utilise qu'un : le premier qui a servi est retenu.
    const candidates = cursor.types ?? types;
    const wallet: UsedAddress[] = [];
    const usedTypes: ScriptType[] = [];
    for (const type of candidates) {
      const receive = await usedAddresses(ctx, key, type, 0);
      if (receive.used.length === 0 && candidates.length > 1) continue;
      const change = await usedAddresses(ctx, key, type, 1);
      usedTypes.push(type);
      wallet.push(...receive.used, ...change.used);
      break;
    }
    if (wallet.length === 0) {
      return { movements: [], cursor: { ...cursor, types: cursor.types }, notes: ['Aucune transaction trouvée pour cette clé pour le moment.'], complete: true };
    }
    return fetchForAddresses(ctx, wallet, { ...cursor, types: usedTypes }, 'Bitcoin');
  },
};
