// Types communs de la synchronisation automatique (docs/specs/synchro-crypto.md).

export type ConnectionKind =
  | 'btc_address' | 'btc_xpub' | 'evm_address' | 'sol_address'
  | 'binance' | 'coinbase' | 'kraken' | 'bitpanda';

export const EXCHANGE_KINDS: readonly ConnectionKind[] = ['binance', 'coinbase', 'kraken', 'bitpanda'];

export function isExchangeKind(kind: string): boolean {
  return (EXCHANGE_KINDS as readonly string[]).includes(kind);
}

/** Frais d'une opération, dans l'actif où ils ont été payés. */
export interface MovementFee {
  asset: string;
  quantity: number;
}

/**
 * Mouvement brut renvoyé par une source, avant normalisation. Les actifs sont
 * des codes (« BTC », « USDC », « EUR ») ; les dates sont ISO (date ou date-heure UTC).
 */
export type RawMovement =
  | {
      /** Entrée ou sortie d'un actif (réception, envoi, dépôt, retrait, récompense). */
      kind: 'in' | 'out';
      id: string;
      date: string;
      asset: string;
      quantity: number;
      fee?: MovementFee | null;
      /** Récompense (staking, intérêts, cashback) : entrée valorisée au cours du jour. */
      reward?: boolean;
      description?: string;
    }
  | {
      /** Échange : `asset` acheté ou vendu contre `quoteAsset`. */
      kind: 'trade';
      id: string;
      date: string;
      side: 'buy' | 'sell';
      asset: string;
      quantity: number;
      quoteAsset: string;
      quoteQuantity: number;
      fee?: MovementFee | null;
      description?: string;
    };

export interface SourceResult {
  movements: RawMovement[];
  /** Curseur à enregistrer pour la prochaine synchro (propre à la source). */
  cursor: Record<string, unknown>;
  /** Remarques pour l'utilisateur (jetons ignorés, historique tronqué…). */
  notes: string[];
  /**
   * false : l'historique n'est pas encore entièrement récupéré (la suite à la
   * prochaine synchro). Les mouvements rendus forment alors un début
   * chronologique complet, jusqu'à `cursor`.
   */
  complete: boolean;
  /**
   * Soldes réels de l'adresse (portefeuilles), par actif normalisé, lus à la
   * synchro. Absent : pas de recalage (plateformes, ou soldes indisponibles).
   */
  balances?: Record<string, number>;
}

export interface SourceContext {
  identifier: string | null;
  /** Clés API déchiffrées (plateformes) ; jamais journalisées. */
  credentials: Record<string, string> | null;
  cursor: Record<string, unknown>;
  /** Accès réseau injecté (tests : doublure). */
  fetch: typeof fetch;
  /** Heure limite (ms epoch) : au-delà, la source s'arrête et rend ce qu'elle a. */
  deadline: number;
}

/** Erreur à montrer telle quelle à l'utilisateur (clé refusée, adresse invalide…). */
export class SyncUserError extends Error {
  constructor(message: string, readonly code: string = 'sync_error') {
    super(message);
    this.name = 'SyncUserError';
  }
}

export interface SyncSource {
  kind: ConnectionKind;
  fetchMovements(ctx: SourceContext): Promise<SourceResult>;
}

/** Transaction prête à insérer (format de sync_insert_transactions). */
export interface SyncedTransaction {
  external_id: string;
  type: 'DEPOSIT' | 'WITHDRAWAL' | 'BUY' | 'SELL' | 'FEE' | 'CONVERSION' | 'TRANSFER_IN' | 'TRANSFER_OUT' | 'INTEREST';
  date: string;
  time: string | null;
  amount: number;
  currency: string;
  description: string;
  stock_symbol: string | null;
  quantity: number | null;
  price_per_unit: number | null;
  target_amount: number | null;
  target_currency: string | null;
}
