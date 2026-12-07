// Kraken : grand livre (toutes les écritures du compte), clé API en lecture
// seule (droit « Query Ledger Entries »). Parcours par fenêtres de dates,
// des plus anciennes aux plus récentes : un historique long se récupère en
// plusieurs synchros, toujours dans l'ordre.

import { createHash, createHmac } from 'node:crypto';
import { fetchJson, outOfTime } from './http';
import { legsToMovements, type Leg } from '../swaps';
import { SyncUserError, type SourceContext, type SourceResult, type SyncSource } from '../types';

const API = 'https://api.kraken.com';
const PATH = '/0/private/Ledgers';
const START = Date.UTC(2013, 0, 1) / 1000;
const WINDOW = 180 * 86_400;

export interface KrakenEntry {
  refid: string;
  time: number;
  type: string;
  subtype?: string;
  asset: string;
  amount: string;
  fee: string;
}

let lastNonce = 0;
function nonce(): string {
  lastNonce = Math.max(Date.now() * 1000, lastNonce + 1);
  return String(lastNonce);
}

export function krakenSignature(path: string, body: string, nonceValue: string, secret: string): string {
  const digest = createHash('sha256').update(nonceValue + body).digest();
  return createHmac('sha512', Buffer.from(secret, 'base64')).update(Buffer.concat([Buffer.from(path), digest])).digest('base64');
}

async function ledgers(ctx: SourceContext, start: number, end: number, ofs: number): Promise<{ entries: Record<string, KrakenEntry>; count: number }> {
  const { apiKey, apiSecret } = ctx.credentials ?? {};
  if (!apiKey || !apiSecret) throw new SyncUserError('Clé API Kraken manquante.', 'unauthorized');
  for (let attempt = 0; attempt < 4; attempt++) {
    const n = nonce();
    const body = new URLSearchParams({ nonce: n, start: String(start), end: String(end), ofs: String(ofs) }).toString();
    const res = await fetchJson<{ error: string[]; result?: { ledger: Record<string, KrakenEntry>; count: number } }>(ctx.fetch, {
      url: `${API}${PATH}`,
      source: 'Kraken',
      init: { method: 'POST', headers: { 'API-Key': apiKey, 'API-Sign': krakenSignature(PATH, body, n, apiSecret), 'Content-Type': 'application/x-www-form-urlencoded' }, body },
    });
    const error = res.error?.[0];
    if (!error) return { entries: res.result?.ledger ?? {}, count: res.result?.count ?? 0 };
    if (/rate limit|too many/i.test(error)) {
      await new Promise(resolve => setTimeout(resolve, 3_000 * (attempt + 1)));
      continue;
    }
    if (/invalid key|invalid signature|permission denied|invalid nonce/i.test(error)) {
      throw new SyncUserError('Kraken refuse la clé : vérifiez la clé, la clé privée et le droit « Query Ledger Entries ».', 'unauthorized');
    }
    throw new Error(`Kraken: ${error}`);
  }
  throw new Error('Kraken: limite de requêtes');
}

const INTERNAL_SUBTYPE = /spottostaking|stakingfromspot|stakingtospot|spotfromstaking|spottofutures|spotfromfutures|allocation|deallocation|autoallocation/i;

/** Écritures du grand livre → jambes (les écritures d'un même échange partagent leur refid). */
export function krakenLegs(entries: Array<KrakenEntry & { id: string }>): Leg[] {
  const legs: Leg[] = [];
  for (const e of entries) {
    const amount = Number(e.amount);
    const fee = Number(e.fee);
    const date = new Date(e.time * 1000).toISOString();
    const feeLeg = fee > 0 ? { asset: e.asset, quantity: fee } : null;
    const type = e.type.toLowerCase();
    const subtype = (e.subtype ?? '').toLowerCase();
    if ((type === 'transfer' || type === 'earn' || type === 'staking') && INTERNAL_SUBTYPE.test(subtype)) continue;
    if (type === 'trade' || type === 'spend' || type === 'receive') {
      legs.push({ group: `trade:${e.refid}`, id: e.id, date, asset: e.asset, delta: amount, fee: feeLeg, description: 'Kraken' });
    } else if (type === 'deposit' || type === 'withdrawal' || type === 'adjustment' || type === 'transfer') {
      if (amount === 0 && !feeLeg) continue;
      legs.push({ group: e.id, id: e.id, date, asset: e.asset, delta: amount, fee: feeLeg, description: type === 'deposit' ? 'Dépôt Kraken' : type === 'withdrawal' ? 'Retrait Kraken' : 'Kraken' });
    } else if (type === 'staking' || type === 'earn' || type === 'dividend' || type === 'reward') {
      if (amount <= 0) continue;
      legs.push({ group: e.id, id: e.id, date, asset: e.asset, delta: amount, fee: feeLeg, reward: true, description: 'Récompense Kraken' });
    }
    // margin, rollover, settled, sale… : non suivis (positions à effet de levier).
  }
  return legs;
}

interface KrakenCursor {
  /** Fin (secondes) de la dernière fenêtre entièrement lue. */
  until?: number;
}

export const krakenSource: SyncSource = {
  kind: 'kraken',
  async fetchMovements(ctx): Promise<SourceResult> {
    const cursor = ctx.cursor as KrakenCursor;
    const now = Math.floor(Date.now() / 1000);
    let from = cursor.until ?? START;
    const entries: Array<KrakenEntry & { id: string }> = [];
    let complete = true;
    while (from < now) {
      const to = Math.min(from + WINDOW, now);
      const windowEntries: Array<KrakenEntry & { id: string }> = [];
      let ofs = 0;
      let count = Infinity;
      while (ofs < count) {
        const page = await ledgers(ctx, from, to, ofs);
        count = page.count;
        const rows = Object.entries(page.entries).map(([id, e]) => ({ ...e, id }));
        windowEntries.push(...rows);
        if (rows.length === 0) break;
        ofs += rows.length;
      }
      entries.push(...windowEntries);
      from = to;
      if (from < now && outOfTime(ctx.deadline, 8_000)) {
        complete = false;
        break;
      }
    }
    return { movements: legsToMovements(krakenLegs(entries)), cursor: { until: complete ? Math.max(START, now - 3 * 86_400) : from }, notes: [], complete };
  },
};
