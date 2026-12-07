// Résolution des titres d'un lot d'import : chaque ligne d'achat, de vente ou
// de dividende reçoit un ticker vérifié, ou est signalée « à vérifier » /
// « non identifié ». Les accès réseau (recherche, cotation) sont injectés :
// la route passe les vrais (avec cache), les tests des doublures.

import type { AccountType } from '@/lib/types';
import type { ImportNote, ProposedTransaction } from './types';
import {
  cryptoTicker,
  findIsin,
  nameQueries,
  normalizeWrittenTicker,
  pickCandidate,
  type SecurityCandidate,
  type SecurityResolution,
} from './security-resolver';

export interface ResolverDeps {
  /** Recherche du fournisseur (nom, ISIN ou ticker). */
  search: (query: string) => Promise<SecurityCandidate[]>;
  /** Tickers qui ont une cotation (sous-ensemble de ceux demandés), avec leur nom. */
  verify: (symbols: string[]) => Promise<Map<string, string>>;
}

const SECURITY_TYPES = new Set(['BUY', 'SELL', 'DIVIDEND', 'TRANSFER_IN', 'TRANSFER_OUT']);

/** Mots significatifs d'un nom, pour écarter un résultat de recherche sans rapport. */
function significantWords(text: string): Set<string> {
  return new Set(
    text
      .toUpperCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .split(/[^A-Z0-9&]+/)
      .filter((w) => w.length >= 3 && !['ETF', 'UCITS', 'THE', 'INC', 'CORP', 'ACC', 'DIST', 'EUR', 'USD'].includes(w))
  );
}

function sharesWord(a: string, b: string): boolean {
  const wa = significantWords(a);
  for (const w of significantWords(b)) if (wa.has(w)) return true;
  return false;
}

interface RowKey {
  key: string;
  writtenTicker: string | null;
  isin: string | null;
  label: string;
}

function rowKey(tx: ProposedTransaction, accountType: AccountType | null): RowKey | null {
  if (!SECURITY_TYPES.has(tx.type)) return null;
  const label = (tx.security_name ?? '').trim() || (tx.description ?? '').trim();
  const isin = findIsin(tx.isin, tx.stock_symbol, tx.description, tx.security_name);
  // Un nom (« Solana ») n'est jamais pris pour un ticker : il passe par la recherche.
  const writtenTicker = accountType === 'CRYPTO'
    ? cryptoTicker(tx.stock_symbol)
    : normalizeWrittenTicker(tx.stock_symbol);
  const key = isin ?? writtenTicker ?? label.toUpperCase();
  return key ? { key, writtenTicker, isin, label } : null;
}

async function resolveOne(
  row: RowKey,
  accountType: AccountType | null,
  deps: ResolverDeps,
  verified: Map<string, string>
): Promise<SecurityResolution | null> {
  // 1. Ticker écrit dans le document (ou son équivalent parisien pour un PEA).
  if (row.writtenTicker) {
    // PEA : la cotation parisienne d'abord (« ESE » = ESE.PA, pas la société américaine du même code).
    const tries = (accountType === 'PEA' || accountType === 'ASSURANCE_VIE') && !row.writtenTicker.includes('.')
      ? [`${row.writtenTicker}.PA`, row.writtenTicker]
      : [row.writtenTicker];
    for (const symbol of tries) {
      const name = verified.get(symbol);
      if (name !== undefined) return { symbol, name, method: 'ticker', confident: true };
    }
  }
  // 2. ISIN : correspondance exacte chez le fournisseur.
  if (row.isin) {
    const pick = pickCandidate(await deps.search(row.isin), { accountType, isin: row.isin });
    if (pick) return { symbol: pick.symbol, name: pick.name, method: 'isin', confident: true };
  }
  // 3. Libellé : du plus précis au plus large, résultat à vérifier.
  for (const query of nameQueries(row.label)) {
    const pick = pickCandidate(await deps.search(query), { accountType, isin: null });
    if (pick && sharesWord(pick.name, query)) return { symbol: pick.symbol, name: pick.name, method: 'name', confident: false };
  }
  return null;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

/**
 * Renseigne `stock_symbol`, `security_name` et `symbol_check` des lignes de
 * titres. Une seule résolution par titre distinct du lot.
 */
export async function resolveImportSecurities(
  transactions: ProposedTransaction[],
  context: { accountType: AccountType | null; deadline?: number },
  deps: ResolverDeps
): Promise<{ transactions: ProposedTransaction[]; notes: ImportNote[] }> {
  const keys = transactions.map((tx) => rowKey(tx, context.accountType));
  const unique = new Map<string, RowKey>();
  for (const k of keys) if (k && !unique.has(k.key)) unique.set(k.key, k);
  if (unique.size === 0) return { transactions, notes: [] };

  // Tickers écrits : une seule vérification groupée.
  const toVerify = new Set<string>();
  for (const k of unique.values()) {
    if (!k.writtenTicker) continue;
    toVerify.add(k.writtenTicker);
    if ((context.accountType === 'PEA' || context.accountType === 'ASSURANCE_VIE') && !k.writtenTicker.includes('.')) toVerify.add(`${k.writtenTicker}.PA`);
  }
  const verified = toVerify.size > 0 ? await deps.verify([...toVerify]).catch(() => new Map<string, string>()) : new Map<string, string>();

  const entries = [...unique.values()];
  // Au-delà de l'échéance, les titres restants sont laissés à choisir plutôt que de faire attendre l'aperçu.
  const resolutions = await mapLimit(entries, 4, (k) =>
    context.deadline && Date.now() > context.deadline ? Promise.resolve(null) : resolveOne(k, context.accountType, deps, verified).catch(() => null)
  );
  const byKey = new Map(entries.map((k, i) => [k.key, resolutions[i]]));

  const notes: ImportNote[] = [];
  const noted = new Set<string>();
  const next = transactions.map((tx, index): ProposedTransaction => {
    const k = keys[index];
    if (!k) return tx;
    const r = byKey.get(k.key) ?? null;
    if (!r) {
      if (!noted.has(k.key)) {
        noted.add(k.key);
        notes.push({ code: 'security_unresolved', row: index, message: `Titre non identifié : « ${k.label || tx.stock_symbol || k.isin} ». Choisissez-le dans la liste.` });
      }
      return { ...tx, stock_symbol: k.writtenTicker && context.accountType !== 'CRYPTO' ? tx.stock_symbol ?? null : null, symbol_check: 'unresolved' };
    }
    if (!r.confident && !noted.has(k.key)) {
      noted.add(k.key);
      notes.push({ code: 'security_from_label', row: index, message: `« ${k.label} » identifié comme ${r.name} (${r.symbol}) d'après le libellé : à vérifier.` });
    }
    return {
      ...tx,
      stock_symbol: r.symbol,
      isin: tx.isin ?? k.isin,
      security_name: r.name || tx.security_name || null,
      symbol_check: r.confident ? 'verified' : 'to_review',
    };
  });
  return { transactions: next, notes };
}
