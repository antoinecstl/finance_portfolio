// Effet de chaque type de transaction, en un seul endroit : quantité de titres,
// cash du compte, apports pour la performance. Les calculs (positions,
// trésorerie, performance) s'appuient sur ces fonctions plutôt que sur des
// listes de types recopiées.

import type { TransactionType } from './types';

/** Types qui portent un titre avec quantité et prix (achat, vente, transfert). */
export const POSITION_TYPES: readonly TransactionType[] = ['BUY', 'SELL', 'TRANSFER_IN', 'TRANSFER_OUT'];

/** Types liés à un titre (positions + dividende). */
export const SECURITY_TYPES: readonly TransactionType[] = ['BUY', 'SELL', 'DIVIDEND', 'TRANSFER_IN', 'TRANSFER_OUT'];

export const TRANSFER_TYPES: readonly TransactionType[] = ['TRANSFER_IN', 'TRANSFER_OUT'];

export function isPositionType(type: string): boolean {
  return (POSITION_TYPES as readonly string[]).includes(type);
}

export function isSecurityType(type: string): boolean {
  return (SECURITY_TYPES as readonly string[]).includes(type);
}

export function isTransfer(type: string): boolean {
  return type === 'TRANSFER_IN' || type === 'TRANSFER_OUT';
}

/** +1 : la quantité détenue augmente (achat, transfert entrant) ; -1 : elle baisse ; 0 sinon. */
export function quantityDirection(type: string): 1 | -1 | 0 {
  if (type === 'BUY' || type === 'TRANSFER_IN') return 1;
  if (type === 'SELL' || type === 'TRANSFER_OUT') return -1;
  return 0;
}

/**
 * Effet sur le cash du compte, dans la devise de la transaction (hors montant
 * cible d'une conversion). Les transferts n'en ont aucun.
 */
export function cashDirection(type: string): 1 | -1 | 0 {
  switch (type) {
    case 'DEPOSIT':
    case 'DIVIDEND':
    case 'INTEREST':
    case 'SELL':
      return 1;
    case 'WITHDRAWAL':
    case 'BUY':
    case 'FEE':
    case 'CONVERSION':
      return -1;
    default:
      return 0;
  }
}

/**
 * Flux externe pour la performance (méthode de Dietz) : versements, retraits
 * et transferts de titres valorisés au cours du jour (`amount`). Positif =
 * apport, négatif = sortie.
 */
export function externalFlowDirection(type: string): 1 | -1 | 0 {
  if (type === 'DEPOSIT' || type === 'TRANSFER_IN') return 1;
  if (type === 'WITHDRAWAL' || type === 'TRANSFER_OUT') return -1;
  return 0;
}
