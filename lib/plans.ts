export type PlanId = 'free' | 'pro';
export type BillingInterval = 'month' | 'year';
export type Feature =
  | 'basic_charts'
  | 'advanced_analytics'
  | 'full_history'
  | 'dividends_module'
  | 'import_transactions'
  | 'api_access';

export type Plan = {
  id: PlanId;
  name: string;
  priceCents: number;
  priceCentsYearly: number | null;
  currency: string;
  interval: 'month' | 'year' | null;
  maxAccounts: number;
  maxTransactions: number;
  maxPositions: number;
  /** Imports de relevés offerts sans la fonctionnalité d'import (un lot validé = un import). */
  includedImports: number;
  /** Synchronisations automatiques (adresse, xpub, plateforme), docs/specs/synchro-crypto.md. */
  maxConnections: number;
  features: readonly Feature[];
  tagline: string;
  highlights: readonly string[];
};

const INF = Number.POSITIVE_INFINITY;
export const MONTHLY_TRIAL_LABEL = 'Premier mois gratuit';
export const YEARLY_VALUE_LABEL = '2 mois offerts';
export const FREE_IMPORT_LABEL = 'Premier import de relevé offert';

export const PLANS: Record<PlanId, Plan> = {
  free: {
    id: 'free',
    name: 'Free',
    priceCents: 0,
    priceCentsYearly: null,
    currency: 'EUR',
    interval: null,
    maxAccounts: 3,
    maxTransactions: 100,
    maxPositions: 10,
    includedImports: 1,
    maxConnections: 1,
    features: ['basic_charts', 'advanced_analytics', 'full_history'],
    tagline: 'Pour suivre votre patrimoine au quotidien',
    highlights: [
      '3 comptes (PEA, CTO, livrets, AV)',
      '100 transactions',
      '10 positions boursières',
      'Analyses avancées & performance annuelle',
      'Historique complet du portefeuille',
      FREE_IMPORT_LABEL,
      'Un portefeuille crypto synchronisé',
      'Cours actualisés automatiquement',
    ],
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    priceCents: 499,
    priceCentsYearly: 4999,
    currency: 'EUR',
    interval: 'month',
    maxAccounts: INF,
    maxTransactions: INF,
    maxPositions: INF,
    includedImports: INF,
    maxConnections: INF,
    features: [
      'basic_charts',
      'advanced_analytics',
      'full_history',
      'dividends_module',
      'import_transactions',
      'api_access',
    ],
    tagline: 'Pour un suivi complet et sans limite',
    highlights: [
      'Comptes illimités (PEA, CTO, livrets, AV)',
      'Transactions et positions illimitées',
      'Module dividendes',
      'Import de relevés illimité (CSV, Excel, PDF, captures)',
      'Synchronisation crypto illimitée (portefeuilles, plateformes)',
      'Connexion à ChatGPT et Claude (API)',
    ],
  },
};

function formatAmount(cents: number): string {
  return (cents / 100).toFixed(2).replace('.', ',');
}

export function formatPrice(plan: Plan): string {
  if (plan.priceCents === 0) return 'Gratuit';
  const suffix = plan.interval === 'month' ? ' / mois' : plan.interval === 'year' ? ' / an' : '';
  return `${formatAmount(plan.priceCents)} €${suffix}`;
}

export function formatPriceFor(plan: Plan, interval: BillingInterval): string {
  if (plan.priceCents === 0) return 'Gratuit';
  if (interval === 'year') {
    const yearly = plan.priceCentsYearly ?? plan.priceCents * 12;
    return `${formatAmount(yearly)} € / an`;
  }
  return `${formatAmount(plan.priceCents)} € / mois`;
}

export function getYearlySavingsPercent(plan: Plan): number | null {
  if (!plan.priceCentsYearly || plan.priceCents === 0) return null;
  const yearlyFull = plan.priceCents * 12;
  if (yearlyFull === 0) return null;
  const saved = yearlyFull - plan.priceCentsYearly;
  if (saved <= 0) return null;
  return Math.round((saved / yearlyFull) * 100);
}

export function hasFeature(plan: Plan, feature: Feature): boolean {
  return plan.features.includes(feature);
}

export type ImportAccess = {
  /** L'utilisateur peut analyser et valider un import maintenant. */
  allowed: boolean;
  /** L'import est l'import offert du plan (pas la fonctionnalité Pro). */
  offered: boolean;
};

/**
 * Accès à l'import de relevés : illimité avec la fonctionnalité, sinon les
 * imports offerts du plan. `importsUsed` compte les lots déjà validés.
 */
export function importAccess(plan: Plan, importsUsed: number): ImportAccess {
  if (plan.features.includes('import_transactions')) return { allowed: true, offered: false };
  const allowed = importsUsed < plan.includedImports;
  return { allowed, offered: allowed };
}
