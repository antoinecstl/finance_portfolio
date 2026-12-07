import 'server-only';
import type { ConnectionKind, SyncSource } from '../types';
import { bitcoinAddressSource, bitcoinXpubSource } from './bitcoin';
import { evmSource } from './evm';
import { solanaSource } from './solana';
import { binanceSource } from './binance';
import { krakenSource } from './kraken';
import { coinbaseSource } from './coinbase';
import { bitpandaSource } from './bitpanda';

export const SOURCES: Record<ConnectionKind, SyncSource> = {
  btc_address: bitcoinAddressSource,
  btc_xpub: bitcoinXpubSource,
  evm_address: evmSource,
  sol_address: solanaSource,
  binance: binanceSource,
  kraken: krakenSource,
  coinbase: coinbaseSource,
  bitpanda: bitpandaSource,
};
