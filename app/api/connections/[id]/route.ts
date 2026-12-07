// DELETE /api/connections/:id?purge=1 — retire une connexion ; avec purge,
// retire aussi les opérations qu'elle a importées.

import { NextResponse } from 'next/server';
import { enforceAuthenticatedMutation } from '@/lib/api-security';
import { createAdminClient, createClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const securityError = enforceAuthenticatedMutation(request);
  if (securityError) return securityError;
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'not_found' }, { status: 404 });

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const purge = new URL(request.url).searchParams.get('purge') === '1';
  const admin = await createAdminClient();
  const { data, error } = await admin.rpc('sync_delete_connection', { p_user_id: user.id, p_connection_id: id, p_purge: purge });
  if (error) {
    if (/not_found/.test(error.message)) return NextResponse.json({ error: 'not_found' }, { status: 404 });
    if (/INVALID_ACCOUNT_SEQUENCE/.test(error.message)) {
      return NextResponse.json({ error: 'sequence', message: 'Des opérations saisies à la main dépendent de celles synchronisées : retirez la connexion sans supprimer ses opérations.' }, { status: 409 });
    }
    console.error('[api/connections] delete failed', error);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
  return NextResponse.json({ ok: true, ...(data as object) });
}
