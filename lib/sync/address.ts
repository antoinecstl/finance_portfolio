// Reconnaît ce que l'utilisateur colle : adresse Bitcoin, clé publique
// étendue (xpub / ypub / zpub d'un compte Ledger), adresse EVM ou Solana.
// Forme seulement (navigateur et serveur) ; la somme de contrôle est vérifiée
// côté serveur par la source (lib/sync/sources/*).

import type { ConnectionKind } from './types';

export type AddressKind = Extract<ConnectionKind, 'btc_address' | 'btc_xpub' | 'evm_address' | 'sol_address'>;

export interface DetectedAddress {
  kind: AddressKind;
  /** Forme enregistrée (EVM en minuscules, le reste tel quel). */
  identifier: string;
  /** Réseau lisible (« Bitcoin », « Ethereum et réseaux EVM », « Solana »). */
  network: string;
}

const BASE58 = '[1-9A-HJ-NP-Za-km-z]';
const BTC_LEGACY = new RegExp(`^[13]${BASE58}{25,34}$`);
const BTC_BECH32 = /^(bc1q[02-9ac-hj-np-z]{38}|bc1q[02-9ac-hj-np-z]{58}|bc1p[02-9ac-hj-np-z]{58})$/;
const XPUB = new RegExp(`^[xyz]pub${BASE58}{107,108}$`);
const EVM = /^0x[0-9a-fA-F]{40}$/;
const SOLANA = new RegExp(`^${BASE58}{32,44}$`);

export function detectAddress(raw: string): DetectedAddress | null {
  const value = raw.trim().replace(/^(bitcoin|ethereum|solana):/i, '').split('?')[0];
  if (XPUB.test(value)) return { kind: 'btc_xpub', identifier: value, network: 'Bitcoin' };
  if (BTC_BECH32.test(value.toLowerCase())) return { kind: 'btc_address', identifier: value.toLowerCase(), network: 'Bitcoin' };
  if (BTC_LEGACY.test(value)) return { kind: 'btc_address', identifier: value, network: 'Bitcoin' };
  if (EVM.test(value)) return { kind: 'evm_address', identifier: value.toLowerCase(), network: 'Ethereum et réseaux EVM' };
  if (SOLANA.test(value)) return { kind: 'sol_address', identifier: value, network: 'Solana' };
  return null;
}

/** Forme courte pour l'affichage : « bc1q…8x4z ». */
export function shortIdentifier(identifier: string): string {
  return identifier.length > 14 ? `${identifier.slice(0, 6)}…${identifier.slice(-4)}` : identifier;
}
