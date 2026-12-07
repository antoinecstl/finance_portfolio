import { isSecurityType } from '@/lib/transaction-kinds';
import { NextRequest, NextResponse } from 'next/server';
import { enforceAuthenticatedJsonMutation } from '@/lib/api-security';
import { createClient } from '@/lib/supabase/server';
import { getLimits } from '@/lib/subscription';
import { createTransactionSchema, paginationSchema, formatZodError } from '@/lib/schemas';
import { decodeCursor, encodeCursor } from '@/lib/pagination';
import { simulateAccountSequence } from '@/lib/transaction-validation';
import type { Transaction } from '@/lib/types';
import { accountSupportsPositions, accountTypeAllowsAsset, assetAccountMismatchMessage } from '@/lib/utils';
import { formatInvalidAccountSequenceMessage } from '@/lib/sequence-errors';

// GET /api/transactions?cursor=<opaque>&limit=50&accountId=<uuid>
// Pagination cursor-based sur (date DESC, effective_time DESC, id DESC) :
// l'effective_time côté DB unifie l'heure saisie et l'heure synthétique
// dérivée du type, ce qui garantit que l'affichage correspond à l'ordre
// utilisé par la validation et les calculs de PRU.
export async function GET(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const params = request.nextUrl.searchParams;
  const parsed = paginationSchema.safeParse({
    cursor: params.get('cursor') ?? undefined,
    limit: params.get('limit') ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json(formatZodError(parsed.error), { status: 400 });
  }
  const { cursor: rawCursor, limit } = parsed.data;
  const cursor = decodeCursor(rawCursor);
  const accountId = params.get('accountId');

  let query = supabase
    .from('transactions')
    .select('*')
    .eq('user_id', user.id)
    .order('date', { ascending: false })
    .order('effective_time', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit + 1); // +1 pour savoir s'il y a encore des pages

  if (accountId) {
    query = query.eq('account_id', accountId);
  }

  if (cursor) {
    // (date, effective_time, id) < (cursor) en lexicographie desc.
    // PostgREST n'a pas d'opérateur tuple natif : décomposition via .or().
    query = query.or(
      [
        `date.lt.${cursor.date}`,
        `and(date.eq.${cursor.date},effective_time.lt.${cursor.effective_time})`,
        `and(date.eq.${cursor.date},effective_time.eq.${cursor.effective_time},id.lt.${cursor.id})`,
      ].join(',')
    );
  }

  const { data, error } = await query;
  if (error) {
    console.error('[api/transactions] GET failed', error);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }

  const rows = data ?? [];
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({
          date: last.date,
          effective_time: last.effective_time,
          id: last.id,
        })
      : null;

  return NextResponse.json({ items, nextCursor });
}

export async function POST(request: Request) {
  const securityError = enforceAuthenticatedJsonMutation(request);
  if (securityError) return securityError;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const raw = await request.json().catch(() => null);
  const parsed = createTransactionSchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(formatZodError(parsed.error), { status: 400 });
  }
  const body = parsed.data;

  // Vérifie que le compte appartient au caller AVANT d'appeler le RPC.
  // (Le RPC revérifie, mais on gagne un round-trip en cas d'accès interdit.)
  const { data: account } = await supabase
    .from('accounts')
    .select('id,type,supports_positions,currency')
    .eq('id', body.account_id)
    .eq('user_id', user.id)
    .maybeSingle();
  if (!account) {
    return NextResponse.json({ error: 'invalid_account' }, { status: 403 });
  }

  // Devise effective : celle fournie au schéma, sinon celle du compte.
  const txCurrency = (body.currency ?? account.currency ?? 'EUR').toUpperCase();
  if (isSecurityType(body.type) && !accountSupportsPositions(account)) {
    return NextResponse.json({ error: 'account_does_not_support_positions' }, { status: 403 });
  }
  if (body.stock_symbol && !accountTypeAllowsAsset(account.type, body.stock_symbol)) {
    return NextResponse.json(
      { error: 'asset_account_mismatch', message: assetAccountMismatchMessage(account.type) },
      { status: 400 }
    );
  }

  const feesAmount = body.type !== 'FEE' && body.fees && body.fees > 0 ? body.fees : 0;
  const slotsNeeded = feesAmount > 0 ? 2 : 1;

  const limits = await getLimits(user.id);
  const enforceLimit = Number.isFinite(limits.maxTransactions);
  let currentCount = 0;
  if (enforceLimit) {
    const { count, error: countError } = await supabase
      .from('transactions')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id);

    if (countError) {
      console.error('[api/transactions] count failed', countError);
      return NextResponse.json({ error: 'internal_error' }, { status: 500 });
    }

    currentCount = count ?? 0;

    if (currentCount + slotsNeeded > limits.maxTransactions) {
      return NextResponse.json(
        {
          error: 'limit_reached',
          scope: 'transactions',
          limit: limits.maxTransactions,
          current: currentCount,
          message:
            slotsNeeded === 2
              ? `Votre plan Free est limité à ${limits.maxTransactions} transactions. Ajouter des frais crée une ligne supplémentaire — plus de place disponible.`
              : `Votre plan Free est limité à ${limits.maxTransactions} transactions. Passez Pro pour en ajouter plus.`,
        },
        { status: 402 }
      );
    }
  }

  // Validation cash/shares avant insert : on simule la séquence du compte avec
  // la transaction (et sa FEE liée) ajoutée pour refuser tout état impossible.
  const { data: existingTxs, error: existingErr } = await supabase
    .from('transactions')
    .select('*')
    .eq('account_id', body.account_id)
    .eq('user_id', user.id);

  if (existingErr) {
    console.error('[api/transactions] fetch existing failed', existingErr);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }

  const now = new Date().toISOString();
  const txTime = body.time ?? null;
  const proposed: Transaction[] = [...((existingTxs ?? []) as Transaction[])];
  if (feesAmount > 0) {
    proposed.push({
      id: '__pending_fee__',
      account_id: body.account_id,
      type: 'FEE',
      amount: feesAmount,
      currency: txCurrency,
      description: '',
      date: body.date,
      time: txTime,
      created_at: now,
    });
  }
  proposed.push({
    id: '__pending_tx__',
    account_id: body.account_id,
    type: body.type,
    amount: body.amount,
    currency: txCurrency,
    description: body.description ?? '',
    date: body.date,
    time: txTime,
    stock_symbol: body.stock_symbol,
    quantity: body.quantity,
    price_per_unit: body.price_per_unit,
    target_amount: body.target_amount ?? null,
    target_currency: body.target_currency ?? null,
    created_at: now,
  });

  const sim = simulateAccountSequence(proposed);
  if (!sim.ok) {
    return NextResponse.json(
      {
        error: 'invalid_state',
        code: sim.code,
        reason: sim.reason,
        offendingDate: sim.offendingDate,
      },
      { status: 409 }
    );
  }

  // Insertion atomique via RPC : si l'insert principal échoue après la FEE,
  // PostgreSQL rollback automatiquement. Plus de code de rollback manuel.
  const { data, error } = await supabase.rpc('insert_transaction_with_fee', {
    p_account_id: body.account_id,
    p_type: body.type,
    p_amount: body.amount,
    p_description: body.description ?? '',
    p_date: body.date,
    p_stock_symbol: body.stock_symbol ?? null,
    p_quantity: body.quantity ?? null,
    p_price_per_unit: body.price_per_unit ?? null,
    p_fees: feesAmount > 0 ? feesAmount : null,
    p_currency: txCurrency,
    p_target_amount: body.target_amount ?? null,
    p_target_currency: body.target_currency ?? null,
    p_time: txTime,
  });

  if (error) {
    const msg = error.message ?? '';
    if (msg.includes('FREE_TIER_LIMIT')) {
      return NextResponse.json(
        {
          error: 'limit_reached',
          scope: 'transactions',
          limit: limits.maxTransactions,
          message: 'Limite atteinte pour votre plan.',
        },
        { status: 402 }
      );
    }
    if (msg.includes('invalid_account')) {
      return NextResponse.json({ error: 'invalid_account' }, { status: 403 });
    }
    if (msg.includes('unauthorized')) {
      return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
    }
    if (msg.includes('INVALID_ACCOUNT_SEQUENCE')) {
      return NextResponse.json(
        { error: 'invalid_state', message: formatInvalidAccountSequenceMessage(msg) },
        { status: 409 }
      );
    }
    console.error('[api/transactions] rpc failed', error);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }

  const atCap = enforceLimit && currentCount + slotsNeeded >= limits.maxTransactions;

  return NextResponse.json(
    {
      transaction: data,
      ...(atCap
        ? {
            at_cap: true,
            scope: 'transactions',
            current: currentCount + slotsNeeded,
            limit: limits.maxTransactions,
          }
        : {}),
    },
    { status: 201 }
  );
}
