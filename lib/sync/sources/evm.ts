// Ethereum et réseaux EVM : une adresse suivie sur plusieurs réseaux via
// l'API Etherscan v2 (une clé, ETHERSCAN_API_KEY). Transactions natives,
// internes et jetons ERC-20 d'une liste fermée (les jetons inconnus, souvent
// des arnaques envoyées à l'adresse, sont ignorés et comptés).

import { fetchJson, outOfTime } from './http';
import { legsToMovements, type Leg } from '../swaps';
import { SyncUserError, type SourceContext, type SourceResult, type SyncSource } from '../types';

const API = 'https://api.etherscan.io/v2/api';
const PAGE = 1000;

export interface EvmChain {
  id: number;
  name: string;
  native: string;
  /** Jetons suivis : contrat (minuscules) → actif. */
  tokens: Record<string, string>;
}

export const EVM_CHAINS: EvmChain[] = [
  {
    id: 1, name: 'Ethereum', native: 'ETH',
    tokens: {
      '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 'USDC',
      '0xdac17f958d2ee523a2206206994597c13d831ec7': 'USDT',
      '0x6b175474e89094c44da98b954eedeac495271d0f': 'DAI',
      '0x1abaea1f7c830bd89acc67ec4af516284b1bc33c': 'EURC',
      '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 'ETH',
      '0xae7ab96520de3a18e5e111b5eaab095312d7fe84': 'STETH',
      '0x7f39c581f595b53c5cb19bd0b3f8da6c935e2ca0': 'WSTETH',
      '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599': 'BTC',
      '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf': 'BTC',
      '0x514910771af9ca656af840dff83e8264ecf986ca': 'LINK',
      '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984': 'UNI',
      '0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9': 'AAVE',
      '0x6982508145454ce325ddbe47a25d4ec3d2311933': 'PEPE',
      '0x95ad61b0a150d79219dcf64e1e6cc01f0b64c4ce': 'SHIB',
    },
  },
  {
    id: 42161, name: 'Arbitrum', native: 'ETH',
    tokens: {
      '0xaf88d065e77c8cc2239327c5edb3a432268e5831': 'USDC',
      '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8': 'USDC',
      '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9': 'USDT',
      '0x82af49447d8a07e3bd95bd0d56f35241523fbab1': 'ETH',
      '0x912ce59144191c1204e64559fe8253a0e49e6548': 'ARB',
      '0x5979d7b546e38e414f7e9822514be443a4800529': 'WSTETH',
    },
  },
  {
    id: 8453, name: 'Base', native: 'ETH',
    tokens: {
      '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': 'USDC',
      '0x4200000000000000000000000000000000000006': 'ETH',
      '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf': 'BTC',
      '0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452': 'WSTETH',
    },
  },
  {
    id: 10, name: 'Optimism', native: 'ETH',
    tokens: {
      '0x0b2c639c533813f4aa9d7837caf62653d097ff85': 'USDC',
      '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58': 'USDT',
      '0x4200000000000000000000000000000000000006': 'ETH',
      '0x4200000000000000000000000000000000000042': 'OP',
      '0x1f32b1c2345538c0c6f582fcb022739c4a194ebb': 'WSTETH',
    },
  },
  {
    id: 137, name: 'Polygon', native: 'POL',
    tokens: {
      '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359': 'USDC',
      '0x2791bca1f2de4661ed88a30c99a7a9449aa84174': 'USDC',
      '0xc2132d05d31c914a87c6611c10748aeb04b58e8f': 'USDT',
      '0x7ceb23fd6bc0add59e62ac25578270cff1b9f619': 'ETH',
    },
  },
  {
    id: 56, name: 'BNB Chain', native: 'BNB',
    tokens: {
      '0x55d398326f99059ff775485246999027b3197955': 'USDT',
      '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d': 'USDC',
      '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c': 'BNB',
      '0x2170ed0880ac9a755fd29b2688956bd959f933f8': 'ETH',
    },
  },
];

interface EtherscanResponse<T> {
  status: string;
  message: string;
  result: T[] | string;
}

export interface EvmTx {
  hash: string;
  blockNumber: string;
  timeStamp: string;
  from: string;
  to: string;
  value: string;
  isError?: string;
  gasUsed?: string;
  gasPrice?: string;
  contractAddress?: string;
  tokenDecimal?: string;
  logIndex?: string;
  traceId?: string;
}

function units(value: string, decimals: number): number {
  if (!/^\d+$/.test(value)) return 0;
  const padded = value.padStart(decimals + 1, '0');
  return Number(`${padded.slice(0, padded.length - decimals)}.${padded.slice(padded.length - decimals)}`);
}

// Offre gratuite d'Etherscan : quelques appels par seconde. Les appels d'une
// synchro sont espacés, et un refus pour cadence est réessayé.
const MIN_INTERVAL_MS = 350;
let lastCall = 0;

async function etherscan<T>(ctx: SourceContext, params: Record<string, string>): Promise<T> {
  const key = process.env.ETHERSCAN_API_KEY;
  if (!key) throw new SyncUserError('Synchronisation EVM indisponible pour le moment.', 'not_configured');
  for (let attempt = 0; ; attempt++) {
    const wait = lastCall + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    lastCall = Date.now();
    const res = await fetchJson<T & { message?: string; result?: unknown }>(ctx.fetch, { url: `${API}?${new URLSearchParams({ ...params, apikey: key })}`, source: 'Etherscan' });
    const text = typeof res.result === 'string' ? res.result : '';
    if (attempt < 3 && /rate limit|max calls/i.test(`${res.message ?? ''} ${text}`)) {
      await new Promise(resolve => setTimeout(resolve, 1_200 * (attempt + 1)));
      continue;
    }
    return res;
  }
}

async function listAll(ctx: SourceContext, chain: EvmChain, action: 'txlist' | 'txlistinternal' | 'tokentx', address: string, startBlock: number): Promise<EvmTx[] | 'unsupported'> {
  const all: EvmTx[] = [];
  const seen = new Set<string>();
  let from = startBlock;
  for (let round = 0; round < 50; round++) {
    const res = await etherscan<EtherscanResponse<EvmTx>>(ctx, { chainid: String(chain.id), module: 'account', action, address, startblock: String(from), endblock: '99999999', page: '1', offset: String(PAGE), sort: 'asc' });
    if (res.status !== '1') {
      const text = typeof res.result === 'string' ? res.result : res.message;
      if (/no transactions found/i.test(res.message) || /no transactions found/i.test(text)) break;
      if (/not supported|upgrade|plan/i.test(text)) return 'unsupported';
      throw new Error(`Etherscan: ${text.slice(0, 200)}`);
    }
    const rows = Array.isArray(res.result) ? res.result : [];
    for (const row of rows) {
      const id = `${row.hash}:${row.logIndex ?? row.traceId ?? ''}:${row.contractAddress ?? ''}:${row.from}:${row.to}:${row.value}`;
      if (seen.has(id)) continue;
      seen.add(id);
      all.push(row);
    }
    if (rows.length < PAGE) break;
    // Reprise au dernier bloc (inclus) : les doublons sont filtrés ci-dessus.
    from = Number(rows[rows.length - 1].blockNumber);
    if (outOfTime(ctx.deadline)) throw new SyncUserError('Historique trop long à lire d\'un coup : relancez la synchronisation.', 'timeout');
  }
  return all;
}

/** Transactions d'une adresse sur un réseau → jambes signées (regroupées par hash). */
export function evmLegs(chain: EvmChain, address: string, normal: EvmTx[], internal: EvmTx[], tokens: EvmTx[], ignored: Set<string>): Leg[] {
  const me = address.toLowerCase();
  const legs: Leg[] = [];
  const date = (tx: EvmTx) => new Date(Number(tx.timeStamp) * 1000).toISOString();
  const group = (hash: string) => `${chain.id}:${hash}`;

  for (const tx of normal) {
    const from = tx.from.toLowerCase();
    const to = (tx.to ?? '').toLowerCase();
    const failed = tx.isError === '1';
    const value = units(tx.value, 18);
    const fee = from === me ? units(String(BigInt(tx.gasUsed || '0') * BigInt(tx.gasPrice || '0')), 18) : 0;
    let delta = 0;
    if (!failed && value > 0 && from !== to) delta = from === me ? -value : to === me ? value : 0;
    if (delta === 0 && fee === 0) continue;
    legs.push({ group: group(tx.hash), id: tx.hash, date: date(tx), asset: chain.native, delta, fee: fee > 0 ? { asset: chain.native, quantity: fee } : null, description: `${chain.name}` });
  }
  for (const tx of internal) {
    if (tx.isError === '1') continue;
    const value = units(tx.value, 18);
    const from = tx.from.toLowerCase();
    const to = (tx.to ?? '').toLowerCase();
    if (!(value > 0) || from === to) continue;
    const delta = to === me ? value : from === me ? -value : 0;
    if (delta !== 0) legs.push({ group: group(tx.hash), id: tx.hash, date: date(tx), asset: chain.native, delta, description: `${chain.name}` });
  }
  for (const tx of tokens) {
    const contract = (tx.contractAddress ?? '').toLowerCase();
    const asset = chain.tokens[contract];
    if (!asset) {
      ignored.add(contract);
      continue;
    }
    const value = units(tx.value, Number(tx.tokenDecimal || '18'));
    const from = tx.from.toLowerCase();
    const to = (tx.to ?? '').toLowerCase();
    if (!(value > 0) || from === to) continue;
    const delta = to === me ? value : from === me ? -value : 0;
    if (delta !== 0) legs.push({ group: group(tx.hash), id: tx.hash, date: date(tx), asset, delta, description: `${chain.name}` });
  }
  return legs;
}

// ── Soldes réels (lus à chaque synchro) ─────────────────────────────────────

/** Entier hexadécimal (« 0x… ») ou décimal → quantité avec `decimals` décimales. */
export function toUnits(raw: string, decimals: number): number {
  const value = /^0x[0-9a-f]*$/i.test(raw) ? (raw.length > 2 ? BigInt(raw).toString() : '0') : raw;
  return units(value, decimals);
}

/** Données d'appel de balanceOf(address). */
export function balanceOfCall(address: string): string {
  return `0x70a08231${address.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
}

async function ethCall(ctx: SourceContext, chain: EvmChain, to: string, data: string): Promise<string> {
  const res = await etherscan<{ result?: unknown; error?: { message?: string } }>(ctx, { chainid: String(chain.id), module: 'proxy', action: 'eth_call', to, data, tag: 'latest' });
  if (typeof res.result !== 'string' || !/^0x[0-9a-f]*$/i.test(res.result)) {
    throw new Error(`Etherscan eth_call: ${res.error?.message ?? String(res.result).slice(0, 120)}`);
  }
  return res.result;
}

async function nativeBalance(ctx: SourceContext, chain: EvmChain, address: string): Promise<number> {
  const res = await etherscan<{ status: string; result: string }>(ctx, { chainid: String(chain.id), module: 'account', action: 'balance', address, tag: 'latest' });
  if (res.status !== '1' || !/^\d+$/.test(res.result)) throw new Error(`Etherscan balance: ${String(res.result).slice(0, 120)}`);
  return units(res.result, 18);
}

interface EvmCursor {
  /** Prochain bloc à lire, par réseau et par type de liste. */
  blocks?: Record<string, number>;
  /** Réseaux où l'adresse a déjà servi (solde natif lu à chaque synchro). */
  active?: number[];
  /** Jetons suivis déjà reçus, par réseau (solde lu par balanceOf). */
  held?: Record<string, string[]>;
  /** Décimales des jetons, par « réseau:contrat ». */
  decimals?: Record<string, number>;
}

export const evmSource: SyncSource = {
  kind: 'evm_address',
  async fetchMovements(ctx): Promise<SourceResult> {
    const address = (ctx.identifier ?? '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(address)) throw new SyncUserError('Adresse EVM invalide.', 'invalid_identifier');
    const cursor = ctx.cursor as EvmCursor;
    const blocks = { ...(cursor.blocks ?? {}) };
    const active = new Set(cursor.active ?? []);
    const held: Record<string, string[]> = { ...(cursor.held ?? {}) };
    const decimals: Record<string, number> = { ...(cursor.decimals ?? {}) };
    const legs: Leg[] = [];
    const ignored = new Set<string>();
    const unsupported: string[] = [];

    for (const chain of EVM_CHAINS) {
      const start = (action: string) => blocks[`${chain.id}:${action}`] ?? 0;
      const normal = await listAll(ctx, chain, 'txlist', address, start('txlist'));
      if (normal === 'unsupported') {
        unsupported.push(chain.name);
        continue;
      }
      const internal = await listAll(ctx, chain, 'txlistinternal', address, start('txlistinternal'));
      const tokens = await listAll(ctx, chain, 'tokentx', address, start('tokentx'));
      const lists = { txlist: normal, txlistinternal: internal === 'unsupported' ? [] : internal, tokentx: tokens === 'unsupported' ? [] : tokens };
      legs.push(...evmLegs(chain, address, lists.txlist, lists.txlistinternal, lists.tokentx, ignored));
      for (const [action, rows] of Object.entries(lists)) {
        // Prochaine fois : à partir du bloc suivant le dernier lu (les doublons sont de toute façon ignorés à l'insertion).
        const last = rows.length ? Number(rows[rows.length - 1].blockNumber) : null;
        if (last != null) blocks[`${chain.id}:${action}`] = last + 1;
      }
      if (lists.txlist.length + lists.txlistinternal.length + lists.tokentx.length > 0 || Object.keys(blocks).some(k => k.startsWith(`${chain.id}:`))) active.add(chain.id);
      const contracts = new Set(held[chain.id] ?? []);
      for (const tx of lists.tokentx) {
        const contract = (tx.contractAddress ?? '').toLowerCase();
        if (chain.tokens[contract]) {
          contracts.add(contract);
          if (tx.tokenDecimal && /^\d+$/.test(tx.tokenDecimal)) decimals[`${chain.id}:${contract}`] = Number(tx.tokenDecimal);
        }
      }
      if (contracts.size > 0) held[chain.id] = [...contracts].sort();
    }

    // Soldes réels : natif des réseaux utilisés, jetons suivis par balanceOf.
    // Tout ou rien : un solde manquant fausserait le recalage de l'actif.
    const notes: string[] = [];
    let balances: Record<string, number> | undefined = {};
    try {
      for (const chain of EVM_CHAINS) {
        if (!active.has(chain.id) && !(held[chain.id]?.length)) continue;
        const add = (asset: string, quantity: number) => {
          balances![asset] = (balances![asset] ?? 0) + quantity;
        };
        add(chain.native, await nativeBalance(ctx, chain, address));
        for (const contract of held[chain.id] ?? []) {
          const key = `${chain.id}:${contract}`;
          if (decimals[key] == null) decimals[key] = Number(BigInt(await ethCall(ctx, chain, contract, '0x313ce567')));
          add(chain.tokens[contract], toUnits(await ethCall(ctx, chain, contract, balanceOfCall(address)), decimals[key]));
        }
        if (outOfTime(ctx.deadline)) throw new Error('deadline');
      }
    } catch (error) {
      console.warn('[sync] evm balances unavailable', error instanceof Error ? error.message : error);
      balances = undefined;
      notes.push('Soldes réels indisponibles pour le moment : quantités recalées à la prochaine synchronisation.');
    }

    if (ignored.size > 0) notes.push(`${ignored.size} jeton${ignored.size > 1 ? 's' : ''} non suivi${ignored.size > 1 ? 's' : ''} ignoré${ignored.size > 1 ? 's' : ''} (jetons inconnus ou non cotés).`);
    if (unsupported.length > 0) notes.push(`Réseaux non lus : ${unsupported.join(', ')}.`);
    return {
      movements: legsToMovements(legs),
      cursor: { ...cursor, blocks, active: [...active].sort((a, b) => a - b), held, decimals },
      notes,
      complete: true,
      balances,
    };
  },
};
