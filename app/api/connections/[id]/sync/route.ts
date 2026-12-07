// POST /api/connections/:id/sync — synchronise maintenant (bouton « Synchroniser »).

import { NextResponse } from 'next/server';
import { enforceAuthenticatedMutation } from '@/lib/api-security';
import { createAdminClient, createClient } from '@/lib/supabase/server';
import { sharedRateLimit } from '@/lib/shared-rate-limit';
import { syncConnection } from '@/lib/sync/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;
export const preferredRegion = ['fra1', 'cdg1'];

const COLUMNS = 'id, account_id, kind, identifier, label, status, last_synced_at, last_error, created_at';

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const securityError = enforceAuthenticatedMutation(request);
  if (securityError) return securityError;
  const deadline = Date.now() + 270_000;
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'not_found' }, { status: 404 });

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const limit = await sharedRateLimit(`connections:sync:${user.id}`, 30, 3600);
  if (!limit.ok) return NextResponse.json({ error: 'rate_limited', message: 'Trop de synchronisations, réessayez dans un moment.' }, { status: 429 });

  const outcome = await syncConnection(id, { deadline, userId: user.id });
  if (outcome.error === 'not_found') return NextResponse.json({ error: 'not_found' }, { status: 404 });
  const admin = await createAdminClient();
  const { data: connection } = await admin.from('account_connections').select(COLUMNS).eq('id', id).eq('user_id', user.id).single();
  return NextResponse.json({ connection, sync: outcome });
}
