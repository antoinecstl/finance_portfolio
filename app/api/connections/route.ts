// GET  /api/connections — connexions de l'utilisateur (adresses, plateformes).
// POST /api/connections — ajoute une adresse / xpub ou une clé de plateforme à
// un compte crypto, puis lance la première synchronisation.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { enforceAuthenticatedJsonMutation } from '@/lib/api-security';
import { createAdminClient, createClient } from '@/lib/supabase/server';
import { getLimits } from '@/lib/subscription';
import { sharedRateLimit } from '@/lib/shared-rate-limit';
import { detectAddress } from '@/lib/sync/address';
import { isEncryptionConfigured, sealSecret } from '@/lib/sync/crypto-box';
import { parseExtendedKey, validateBitcoinAddress } from '@/lib/sync/sources/bitcoin';
import { syncConnection } from '@/lib/sync/run';
import { EXCHANGE_KINDS, SyncUserError } from '@/lib/sync/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;
// L'API Binance refuse les serveurs situés aux États-Unis.
export const preferredRegion = ['fra1', 'cdg1'];

const CONNECTION_COLUMNS = 'id, account_id, kind, identifier, label, status, last_synced_at, last_error, created_at';

const bodySchema = z.object({
  account_id: z.string().uuid(),
  label: z.string().trim().max(80).optional(),
  address: z.string().trim().min(10).max(200).optional(),
  exchange: z.enum(EXCHANGE_KINDS as unknown as ['binance', 'coinbase', 'kraken', 'bitpanda']).optional(),
  api_key: z.string().trim().min(4).max(300).optional(),
  api_secret: z.string().trim().max(4000).optional(),
}).refine(b => !!b.address !== !!b.exchange, { message: 'address_or_exchange' });

export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  const { data, error } = await supabase.from('account_connections').select(CONNECTION_COLUMNS).eq('user_id', user.id).order('created_at');
  if (error) {
    console.error('[api/connections] list failed', error);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
  return NextResponse.json({ connections: data ?? [] }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request) {
  const securityError = enforceAuthenticatedJsonMutation(request);
  if (securityError) return securityError;
  const deadline = Date.now() + 270_000;

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const limit = await sharedRateLimit(`connections:create:${user.id}`, 10, 3600);
  if (!limit.ok) return NextResponse.json({ error: 'rate_limited', message: 'Trop de tentatives, réessayez dans un moment.' }, { status: 429 });

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'invalid_request', message: 'Adresse ou plateforme manquante.' }, { status: 400 });
  const body = parsed.data;

  const { data: account } = await supabase.from('accounts').select('id, type').eq('id', body.account_id).eq('user_id', user.id).maybeSingle<{ id: string; type: string }>();
  if (!account) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  if (account.type !== 'CRYPTO') {
    return NextResponse.json({ error: 'invalid_account', message: 'La synchronisation est réservée aux comptes crypto.' }, { status: 400 });
  }

  const limits = await getLimits(user.id);
  if (Number.isFinite(limits.maxConnections)) {
    const { count } = await supabase.from('account_connections').select('id', { count: 'exact', head: true }).eq('user_id', user.id);
    if ((count ?? 0) >= limits.maxConnections) {
      return NextResponse.json({
        error: 'limit_reached', scope: 'connections', limit: limits.maxConnections,
        message: `L'offre Free inclut ${limits.maxConnections} portefeuille ou plateforme synchronisé. Passez Pro pour en ajouter d'autres.`,
      }, { status: 402 });
    }
  }

  // Ce qui est enregistré : genre de connexion, identifiant public, clés chiffrées.
  let kind: string;
  let identifier: string | null = null;
  let secret: Record<string, string> | null = null;
  try {
    if (body.address) {
      const detected = detectAddress(body.address);
      if (!detected) throw new SyncUserError('Adresse non reconnue : collez une adresse Bitcoin, Ethereum (0x…) ou Solana, ou la clé publique étendue (xpub) d\'un compte Ledger.');
      if (detected.kind === 'btc_address' && !validateBitcoinAddress(detected.identifier)) throw new SyncUserError('Adresse Bitcoin invalide (somme de contrôle).');
      if (detected.kind === 'btc_xpub') parseExtendedKey(detected.identifier);
      kind = detected.kind;
      identifier = detected.identifier;
    } else {
      kind = body.exchange!;
      if (!body.api_key || (kind !== 'bitpanda' && !body.api_secret)) throw new SyncUserError('Clé API et clé secrète requises.');
      if (!isEncryptionConfigured()) {
        console.error('[api/connections] CONNECTIONS_ENCRYPTION_KEY missing');
        return NextResponse.json({ error: 'not_configured', message: 'Connexion des plateformes indisponible pour le moment.' }, { status: 503 });
      }
      secret = { apiKey: body.api_key, ...(body.api_secret ? { apiSecret: body.api_secret } : {}) };
    }
  } catch (error) {
    if (error instanceof SyncUserError) return NextResponse.json({ error: 'invalid_identifier', message: error.message }, { status: 400 });
    throw error;
  }

  const admin = await createAdminClient();
  const { data: created, error: insertError } = await admin
    .from('account_connections')
    .insert({ user_id: user.id, account_id: account.id, kind, identifier, label: body.label || null })
    .select(CONNECTION_COLUMNS)
    .single();
  if (insertError || !created) {
    if (insertError?.code === '23505') return NextResponse.json({ error: 'duplicate', message: 'Cette adresse est déjà suivie sur ce compte.' }, { status: 409 });
    if (insertError?.message?.includes('CONNECTION_LIMIT')) return NextResponse.json({ error: 'limit_reached', scope: 'connections', message: 'Limite de connexions de votre offre atteinte.' }, { status: 402 });
    console.error('[api/connections] insert failed', insertError);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }

  if (secret) {
    const { error: secretError } = await admin.from('account_connection_secrets').insert({ connection_id: created.id, ciphertext: sealSecret(secret, created.id) });
    if (secretError) {
      console.error('[api/connections] secret insert failed', secretError);
      await admin.from('account_connections').delete().eq('id', created.id);
      return NextResponse.json({ error: 'internal_error' }, { status: 500 });
    }
  }

  const outcome = await syncConnection(created.id, { deadline, userId: user.id });
  // Clé refusée dès la première synchro : rien n'est gardé.
  if (outcome.status === 'error' && secret && /refuse|clé/i.test(outcome.error ?? '')) {
    await admin.from('account_connections').delete().eq('id', created.id);
    return NextResponse.json({ error: 'invalid_credentials', message: outcome.error }, { status: 400 });
  }
  const { data: fresh } = await admin.from('account_connections').select(CONNECTION_COLUMNS).eq('id', created.id).single();
  return NextResponse.json({ connection: fresh ?? created, sync: outcome }, { status: 201 });
}
