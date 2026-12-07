// GET /api/cron/sync-connections — tâche quotidienne (vercel.json) : met à
// jour les connexions les moins récemment synchronisées, dans le temps imparti.
// Protégée par CRON_SECRET (Authorization: Bearer …).

import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/server';
import { syncConnection } from '@/lib/sync/run';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;
export const preferredRegion = ['fra1', 'cdg1'];

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const provided = Buffer.from(request.headers.get('authorization') ?? '');
  const expected = Buffer.from(`Bearer ${secret}`);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export async function GET(request: Request) {
  if (!process.env.CRON_SECRET) return NextResponse.json({ error: 'not_configured' }, { status: 503 });
  if (!authorized(request)) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const started = Date.now();
  const stopAt = started + 270_000;
  const db = await createAdminClient();
  const since = new Date(started - 20 * 3600_000).toISOString();
  const { data, error } = await db
    .from('account_connections')
    .select('id')
    .neq('status', 'syncing')
    .or(`last_synced_at.is.null,last_synced_at.lt.${since}`)
    .order('last_synced_at', { ascending: true, nullsFirst: true })
    .limit(200);
  if (error) {
    console.error('[cron/sync-connections] list failed', error);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }

  const summary = { candidates: data?.length ?? 0, synced: 0, failed: 0, inserted: 0 };
  for (const { id } of data ?? []) {
    // Chaque connexion a au plus 60 s ; on s'arrête avant la limite de la fonction.
    if (Date.now() > stopAt - 30_000) break;
    const outcome = await syncConnection(id, { deadline: Math.min(stopAt, Date.now() + 60_000) });
    if (outcome.status === 'ok') summary.synced++;
    else summary.failed++;
    summary.inserted += outcome.inserted;
  }
  return NextResponse.json({ ok: true, ...summary }, { headers: { 'Cache-Control': 'no-store' } });
}
