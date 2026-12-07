// POST /api/import/commit — valide chaque transaction proposée et insère
// le lot atomiquement via le RPC insert_transactions_batch.
// La quota free-tier est pré-checké côté RPC (P0001 'FREE_TIER_LIMIT') pour
// éviter un état partiel.

import { isSecurityType } from '@/lib/transaction-kinds';
import { NextResponse } from 'next/server';
import { enforceAuthenticatedJsonMutation } from '@/lib/api-security';
import { createClient } from '@/lib/supabase/server';
import { createTransactionSchema, formatZodError } from '@/lib/schemas';
import { commitRequestSchema } from '@/lib/import/types';
import { getImportAccess, getLimits, IMPORT_USED_MESSAGE } from '@/lib/subscription';
import { getStockQuotes } from '@/lib/stock-api';
import { accountSupportsPositions, accountTypeAllowsAsset, assetAccountMismatchMessage } from '@/lib/utils';
import { formatInvalidAccountSequenceMessage } from '@/lib/sequence-errors';

export async function POST(request: Request) {
  const securityError = enforceAuthenticatedJsonMutation(request);
  if (securityError) return securityError;

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  // Import illimité en Pro ; en Free, le premier lot validé est offert.
  const access = await getImportAccess(user.id);
  if (!access.allowed) {
    return NextResponse.json({ error: 'pro_required', message: IMPORT_USED_MESSAGE }, { status: 402 });
  }

  const raw = await request.json().catch(() => null);
  const parsed = commitRequestSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(formatZodError(parsed.error), { status: 400 });
  }
  const { import_job_id, account_id, transactions } = parsed.data;
  // Un lot multi-documents porte un job par document ; import_job_id reste le
  // job principal (celui que le RPC marque committed avec le total inséré).
  const jobIds = Array.from(new Set([import_job_id, ...(parsed.data.import_job_ids ?? [])]));

  // Vérifie les jobs ET leur appartenance. Status doit être previewing pour committer.
  const { data: jobs } = await supabase
    .from('import_jobs')
    .select('id, status, account_id, rows_imported, rows_total')
    .in('id', jobIds)
    .eq('user_id', user.id);
  const job = jobs?.find((j) => j.id === import_job_id);
  if (!job || !jobs || jobs.length !== jobIds.length) {
    return NextResponse.json({ error: 'job_not_found' }, { status: 404 });
  }
  if (job.status === 'committed') {
    return NextResponse.json({
      inserted: job.rows_imported ?? 0,
      total: job.rows_total ?? transactions.length,
      already_committed: true,
    });
  }
  if (jobs.some((j) => j.status !== 'previewing')) {
    return NextResponse.json(
      { error: 'job_already_committed', status: jobs.find((j) => j.status !== 'previewing')?.status },
      { status: 409 }
    );
  }
  if (jobs.some((j) => j.account_id !== account_id)) {
    return NextResponse.json({ error: 'account_mismatch' }, { status: 400 });
  }

  const { data: account } = await supabase
    .from('accounts')
    .select('id,type,supports_positions,currency')
    .eq('id', account_id)
    .eq('user_id', user.id)
    .maybeSingle();
  if (!account) {
    return NextResponse.json({ error: 'invalid_account' }, { status: 403 });
  }

  const accountCurrency = (account.currency ?? 'EUR').toUpperCase();

  // Re-validation stricte de chaque ligne via le schéma de transactions classique.
  // Le payload peut différer de ce qu'on a renvoyé au client (édition manuelle).
  // Si tx.currency est absente, on retombe sur la devise du compte.
  const validated: Array<{
    type: string;
    amount: number;
    fees: number;
    description: string;
    date: string;
    stock_symbol: string | null;
    quantity: number | null;
    price_per_unit: number | null;
    currency: string;
    target_amount: number | null;
    target_currency: string | null;
  }> = [];
  const issues: Array<{ row: number; path: string; message: string }> = [];
  transactions.forEach((tx, idx) => {
    const txCurrency = (tx.currency ?? accountCurrency).toUpperCase();
    const txTargetCurrency = tx.target_currency ? tx.target_currency.toUpperCase() : undefined;
    const tCheck = createTransactionSchema.safeParse({
      account_id,
      type: tx.type,
      amount: tx.amount,
      fees: tx.fees,
      description: tx.description,
      date: tx.date,
      stock_symbol: tx.stock_symbol ?? undefined,
      quantity: tx.quantity ?? undefined,
      price_per_unit: tx.price_per_unit ?? undefined,
      currency: txCurrency,
      target_amount: tx.target_amount ?? undefined,
      target_currency: txTargetCurrency,
    });
    if (!tCheck.success) {
      tCheck.error.issues.forEach((i) => {
        issues.push({ row: idx, path: i.path.join('.'), message: i.message });
      });
      return;
    }
    validated.push({
      type: tCheck.data.type,
      amount: tCheck.data.amount,
      fees: tCheck.data.fees ?? 0,
      description: tCheck.data.description ?? '',
      date: tCheck.data.date,
      stock_symbol: tCheck.data.stock_symbol ?? null,
      quantity: tCheck.data.quantity ?? null,
      price_per_unit: tCheck.data.price_per_unit ?? null,
      currency: tCheck.data.currency ?? accountCurrency,
      target_amount: tCheck.data.target_amount ?? null,
      target_currency: tCheck.data.target_currency ?? null,
    });
  });

  if (issues.length > 0) {
    return NextResponse.json({ error: 'invalid_rows', issues }, { status: 400 });
  }

  const positionRows = validated
    .map((tx, row) => ({ tx, row }))
    .filter(({ tx }) => isSecurityType(tx.type));

  if (positionRows.length > 0 && !accountSupportsPositions(account)) {
    return NextResponse.json(
      {
        error: 'account_does_not_support_positions',
        message: 'Ce compte ne supporte pas les positions boursieres. Importez uniquement des transactions cash ou choisissez un PEA/CTO/Assurance Vie.',
      },
      { status: 403 }
    );
  }

  const mismatchedRows = positionRows.filter(
    ({ tx }) => tx.stock_symbol && !accountTypeAllowsAsset(account.type, tx.stock_symbol)
  );
  if (mismatchedRows.length > 0) {
    return NextResponse.json(
      {
        error: 'asset_account_mismatch',
        message: assetAccountMismatchMessage(account.type),
        issues: mismatchedRows.map(({ tx, row }) => ({
          row,
          path: 'stock_symbol',
          message: `Symbole incompatible avec le type de compte : ${tx.stock_symbol}`,
        })),
      },
      { status: 400 }
    );
  }

  const symbolsToCheck = Array.from(
    new Set(
      positionRows
        .map(({ tx }) => tx.stock_symbol?.toUpperCase())
        .filter((symbol): symbol is string => Boolean(symbol))
    )
  );

  if (symbolsToCheck.length > 0) {
    const quotes = await getStockQuotes(symbolsToCheck);
    const knownSymbols = new Set(quotes.map((quote) => quote.symbol.toUpperCase()));
    const unknownSymbols = symbolsToCheck.filter((symbol) => !knownSymbols.has(symbol));

    if (unknownSymbols.length > 0) {
      return NextResponse.json(
        {
          error: 'unknown_symbols',
          symbols: unknownSymbols,
          issues: positionRows
            .filter(({ tx }) => tx.stock_symbol && unknownSymbols.includes(tx.stock_symbol.toUpperCase()))
            .map(({ tx, row }) => ({
              row,
              path: 'stock_symbol',
              message: `Ticker non reconnu : ${tx.stock_symbol}`,
            })),
          message: `Ticker non reconnu : ${unknownSymbols.join(', ')}. Corrigez le symbole avant de valider l'import.`,
        },
        { status: 422 }
      );
    }
  }

  // Pré-check plan limit pour message clair (le RPC re-vérifie de toute façon).
  const limits = await getLimits(user.id);
  if (Number.isFinite(limits.maxTransactions)) {
    const slotsNeeded = validated.reduce((acc, tx) => {
      const needsFee = tx.type !== 'FEE' && (tx.fees ?? 0) > 0;
      return acc + (needsFee ? 2 : 1);
    }, 0);
    const { count: currentCount } = await supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id);

    if ((currentCount ?? 0) + slotsNeeded > limits.maxTransactions) {
      return NextResponse.json(
        {
          error: 'limit_reached',
          scope: 'transactions',
          current: currentCount ?? 0,
          slotsNeeded,
          limit: limits.maxTransactions,
          message: `Cet import créerait ${slotsNeeded} lignes mais votre plan Free n'autorise que ${limits.maxTransactions} transactions au total. Vous en avez ${currentCount ?? 0} actuellement.`,
        },
        { status: 402 }
      );
    }
  }

  const { data, error } = await supabase.rpc('insert_transactions_batch', {
    p_account_id: account_id,
    p_transactions: validated,
    p_import_job_id: import_job_id,
  });

  if (error) {
    const msg = error.message ?? '';
    if (msg.includes('FREE_TIER_LIMIT')) {
      return NextResponse.json(
        {
          error: 'limit_reached',
          scope: 'transactions',
          message: `Cet import dépasserait la limite de ${limits.maxTransactions} transactions de l’offre Free.`,
        },
        { status: 402 }
      );
    }
    if (msg.includes('PRO_REQUIRED') || msg.includes('FREE_IMPORT_USED')) {
      return NextResponse.json({ error: 'pro_required', message: IMPORT_USED_MESSAGE }, { status: 402 });
    }
    if (msg.includes('invalid_account')) {
      return NextResponse.json({ error: 'invalid_account' }, { status: 403 });
    }
    if (msg.includes('account_does_not_support_positions')) {
      return NextResponse.json({ error: 'account_does_not_support_positions' }, { status: 403 });
    }
    if (msg.includes('INVALID_ACCOUNT_SEQUENCE')) {
      return NextResponse.json(
        { error: 'invalid_state', message: formatInvalidAccountSequenceMessage(msg) },
        { status: 409 }
      );
    }
    if (msg.includes('unauthorized')) {
      return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
    }
    console.error('[api/import/commit] rpc failed', error);
    // Marque les jobs en échec pour permettre une nouvelle tentative.
    await supabase
      .from('import_jobs')
      .update({ status: 'failed' })
      .in('id', jobIds)
      .eq('user_id', user.id);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }

  // Le RPC a clos le job principal ; les autres documents du lot sont clos
  // ici (leurs lignes sont comptées dans le job principal).
  const otherJobIds = jobIds.filter((id) => id !== import_job_id);
  if (otherJobIds.length > 0) {
    const { error: closeError } = await supabase
      .from('import_jobs')
      .update({ status: 'committed', rows_imported: 0 })
      .in('id', otherJobIds)
      .eq('user_id', user.id);
    if (closeError) console.error('[api/import/commit] closing batch jobs failed', closeError);
  }

  return NextResponse.json(data ?? { inserted: validated.length, total: validated.length });
}
