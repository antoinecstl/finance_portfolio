// Regroupe les entrées / sorties d'une même opération (même transaction sur
// la chaîne, même ordre sur une plateforme) : un actif qui sort et un autre
// qui entre forment un échange plutôt qu'un envoi et une réception.

import { normalizeAsset } from './assets';
import type { MovementFee, RawMovement } from './types';

export interface Leg {
  /** Clé de regroupement (hash de transaction, identifiant d'ordre…). */
  group: string;
  id: string;
  date: string;
  asset: string;
  /** Signé : > 0 entrée, < 0 sortie. */
  delta: number;
  fee?: MovementFee | null;
  reward?: boolean;
  description?: string;
}

/**
 * Jambes signées → mouvements. Dans un groupe, les montants sont nettés par
 * actif ; exactement un actif sortant et un entrant → échange (achat de
 * l'entrant payé avec le sortant) ; sinon une entrée ou une sortie par actif.
 * Les frais du groupe sont portés une seule fois.
 */
export function legsToMovements(legs: Leg[], epsilon = 1e-12): RawMovement[] {
  const groups = new Map<string, Leg[]>();
  for (const leg of legs) {
    const list = groups.get(leg.group) ?? [];
    list.push(leg);
    groups.set(leg.group, list);
  }

  const out: RawMovement[] = [];
  for (const [group, list] of groups) {
    const net = new Map<string, number>();
    for (const leg of list) {
      const asset = normalizeAsset(leg.asset);
      net.set(asset, (net.get(asset) ?? 0) + leg.delta);
    }
    const fees = list.map(l => l.fee).filter((f): f is MovementFee => !!f && f.quantity > 0);
    const fee = fees.length === 0 ? null : fees.reduce((acc, f) => (normalizeAsset(f.asset) === normalizeAsset(acc.asset) ? { asset: acc.asset, quantity: acc.quantity + f.quantity } : acc));
    const first = list[0];
    const date = list.map(l => l.date).sort()[0];
    const ins = [...net].filter(([, v]) => v > epsilon);
    const outs = [...net].filter(([, v]) => v < -epsilon);

    if (ins.length === 1 && outs.length === 1 && !list.some(l => l.reward)) {
      out.push({
        kind: 'trade',
        id: group,
        date,
        side: 'buy',
        asset: ins[0][0],
        quantity: ins[0][1],
        quoteAsset: outs[0][0],
        quoteQuantity: -outs[0][1],
        fee,
        description: first.description,
      });
      continue;
    }

    let feeLeft = fee;
    const single = ins.length + outs.length === 1;
    for (const [asset, value] of [...outs, ...ins]) {
      const leg = list.find(l => normalizeAsset(l.asset) === asset)!;
      out.push({
        kind: value > 0 ? 'in' : 'out',
        id: single ? group : `${group}:${asset}`,
        date,
        asset,
        quantity: Math.abs(value),
        fee: feeLeft,
        reward: list.some(l => l.reward && normalizeAsset(l.asset) === asset),
        description: leg.description,
      });
      feeLeft = null;
    }
    if (feeLeft) {
      // Opération sans mouvement net (envoi à soi-même) : seuls les frais sortent.
      out.push({ kind: 'out', id: `${group}:fee-only`, date, asset: feeLeft.asset, quantity: 0, fee: feeLeft, description: first.description });
    }
  }
  return out;
}
