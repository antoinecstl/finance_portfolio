// POST /api/import/parse — analyse un upload (CSV/XLSX/PDF/image/texte) et renvoie
// une proposition de transactions normalisées + un import_job_id.
// Aucune écriture dans la table transactions à ce stade : c'est un dry-run.
//
// Inputs acceptés :
// - multipart/form-data : file (Blob) + account_id (string)
// - application/json    : { account_id, text } pour le texte collé

import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { createClient } from '@/lib/supabase/server';
import { sharedRateLimit } from '@/lib/shared-rate-limit';
import { runImportPipeline, buildIdempotencyKey } from '@/lib/import/orchestrator';
import type { ImportSourceType, ParseResult } from '@/lib/import/types';
import { detectImportSourceType } from '@/lib/import/file-types';
import { getImportAccess, IMPORT_USED_MESSAGE } from '@/lib/subscription';
import { enforceAuthenticatedMutation } from '@/lib/api-security';
import { resolveImportSecurities } from '@/lib/import/resolve-securities';
import { resolverDeps } from '@/lib/import/resolver-deps';
import type { AccountType } from '@/lib/types';

export const runtime = 'nodejs';

const MAX_FILE_BYTES = 10 * 1024 * 1024;       // 10 MB hard cap
const MAX_TEXT_CHARS = 200_000;
const FREE_PARSES_PER_DAY = 10;          // analyses / 24 h pour l'import offert (un lot de 5 + reprises)
// Import offert : nombre de documents distincts analysables avant de valider un
// lot. Sans ce plafond, un compte Free qui ne valide jamais garde l'OCR/LLM
// ouvert indéfiniment (10 analyses par jour).
const FREE_ANALYSES_TOTAL = 25;
// Budget quotidien commun à tous les comptes Free : borne la facture OCR/LLM si
// des comptes gratuits sont créés en masse. Réglable par FREE_IMPORT_DAILY_BUDGET.
const FREE_GLOBAL_PARSES_PER_DAY = 200;

function freeGlobalBudget(): number {
  const configured = Number(process.env.FREE_IMPORT_DAILY_BUDGET);
  return Number.isInteger(configured) && configured > 0 ? configured : FREE_GLOBAL_PARSES_PER_DAY;
}

export async function POST(request: NextRequest) {
  const securityError = enforceAuthenticatedMutation(request);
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

  // Import offert : un compte Free ne peut pas analyser des documents sans fin
  // sans jamais valider de lot.
  if (access.offered) {
    const { count, error: countError } = await supabase
      .from('import_jobs')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id);
    if (countError) console.error('[api/import/parse] job count failed', countError);
    if ((count ?? 0) >= FREE_ANALYSES_TOTAL) {
      return NextResponse.json(
        {
          error: 'pro_required',
          message:
            'Vous avez atteint le nombre de documents analysables avec l’import offert. L’offre Pro permet d’importer autant de relevés que vous voulez.',
        },
        { status: 402 }
      );
    }
  }

  // Rate limit : 20 analyses / heure / user, une par document (chaque analyse peut
  // déclencher un appel OCR/LLM payant). Compteur partagé en base : un limiteur en
  // mémoire se contourne en répartissant les requêtes sur plusieurs instances.
  const rl = await sharedRateLimit(`import-parse:u:${user.id}`, 20, 60 * 60);
  if (!rl.ok) {
    return NextResponse.json(
      { error: 'rate_limited', retryAfterMs: rl.retryAfterMs },
      { status: 429, headers: { 'Retry-After': String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))) } }
    );
  }
  // Import offert : quelques analyses par jour suffisent pour réussir son
  // premier relevé, sans ouvrir l'OCR/LLM payant à volonté aux comptes Free.
  if (access.offered) {
    const daily = await sharedRateLimit(`import-parse-free:u:${user.id}`, FREE_PARSES_PER_DAY, 24 * 60 * 60);
    if (!daily.ok) {
      return NextResponse.json(
        {
          error: 'rate_limited',
          message: 'Vous avez analysé plusieurs documents aujourd’hui. Réessayez demain pour terminer votre import offert.',
          retryAfterMs: daily.retryAfterMs,
        },
        { status: 429, headers: { 'Retry-After': String(Math.max(1, Math.ceil(daily.retryAfterMs / 1000))) } }
      );
    }
    const budget = await sharedRateLimit('import-parse-free:global', freeGlobalBudget(), 24 * 60 * 60);
    if (!budget.ok) {
      // À surveiller : budget atteint = usage inhabituel des imports offerts.
      console.error('[api/import/parse] free import daily budget exhausted');
      return NextResponse.json(
        {
          error: 'rate_limited',
          message: 'L’import offert est très demandé aujourd’hui. Réessayez demain, ou passez Pro pour importer sans attendre.',
          retryAfterMs: budget.retryAfterMs,
        },
        { status: 429, headers: { 'Retry-After': String(Math.max(1, Math.ceil(budget.retryAfterMs / 1000))) } }
      );
    }
  }

  const contentType = request.headers.get('content-type') ?? '';
  let accountId: string;
  let sourceType: ImportSourceType;
  let buffer: Buffer | undefined;
  let text: string | undefined;
  let filename: string | undefined;
  let fileContentType: string | undefined;

  try {
    if (contentType.includes('multipart/form-data')) {
      const form = await request.formData();
      accountId = String(form.get('account_id') ?? '');
      const file = form.get('file');
      if (!(file instanceof Blob)) {
        return NextResponse.json({ error: 'file_missing' }, { status: 400 });
      }
      if (file.size > MAX_FILE_BYTES) {
        return NextResponse.json({ error: 'file_too_large', maxBytes: MAX_FILE_BYTES }, { status: 413 });
      }
      filename = (file as File).name ?? 'upload';
      const detected = detectImportSourceType(filename, file.type);
      if (!detected) {
        return NextResponse.json({ error: 'unsupported_format', filename }, { status: 415 });
      }
      sourceType = detected;
      fileContentType = file.type;
      buffer = Buffer.from(await file.arrayBuffer());
    } else {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== 'object') {
        return NextResponse.json({ error: 'invalid_payload' }, { status: 400 });
      }
      accountId = String((body as { account_id?: unknown }).account_id ?? '');
      text = String((body as { text?: unknown }).text ?? '');
      if (!text || text.length === 0) {
        return NextResponse.json({ error: 'text_missing' }, { status: 400 });
      }
      if (text.length > MAX_TEXT_CHARS) {
        return NextResponse.json({ error: 'text_too_long', maxChars: MAX_TEXT_CHARS }, { status: 413 });
      }
      sourceType = 'text';
    }
  } catch (err) {
    console.error('[api/import/parse] body parse failed', err);
    return NextResponse.json({ error: 'invalid_payload' }, { status: 400 });
  }

  if (!accountId) {
    return NextResponse.json({ error: 'account_id_missing' }, { status: 400 });
  }

  // Vérifie l'appartenance du compte avant de déclencher un appel LLM coûteux.
  // La devise du compte est utilisée comme défaut LLM quand le doc ne la précise pas.
  const { data: account } = await supabase
    .from('accounts')
    .select('id, name, currency, type')
    .eq('id', accountId)
    .eq('user_id', user.id)
    .maybeSingle();
  if (!account) {
    return NextResponse.json({ error: 'invalid_account' }, { status: 403 });
  }

  // Idempotency : (user, idempotency_key) est unique. Les jobs non commités
  // sont remplacés. Un fichier déjà committed peut être réanalysé : on crée
  // alors un nouveau job avec une clé dérivée au lieu de bloquer l'utilisateur.
  const idempotencyKey = buildIdempotencyKey(accountId, sourceType, buffer ?? text ?? '');
  const { data: existing } = await supabase
    .from('import_jobs')
    .select('id, status')
    .eq('user_id', user.id)
    .eq('idempotency_key', idempotencyKey)
    .maybeSingle();
  const canReuseExistingJob = existing && existing.status !== 'committed';
  const effectiveIdempotencyKey = canReuseExistingJob
    ? idempotencyKey
    : existing?.status === 'committed'
      ? `${idempotencyKey}:rerun:${randomUUID()}`
      : idempotencyKey;

  let pipelineResult: ParseResult;
  try {
    pipelineResult = await runImportPipeline({
      sourceType,
      buffer,
      text,
      filename,
      contentType: fileContentType,
      accountCurrency: account.currency ?? 'EUR',
      accountType: account.type ?? undefined,
    });
  } catch (err) {
    console.error('[api/import/parse] pipeline failed', err);
    if (
      err instanceof Error
      && err.name === 'OCRRateLimitError'
      && 'retryAfterMs' in err
      && typeof err.retryAfterMs === 'number'
    ) {
      return NextResponse.json(
        {
          error: 'ocr_rate_limited',
          message: 'Le service d\'analyse de documents est momentanément saturé. Réessayez dans quelques instants.',
          retryAfterMs: err.retryAfterMs,
        },
        {
          status: 429,
          headers: { 'Retry-After': String(Math.max(1, Math.ceil(err.retryAfterMs / 1_000))) },
        }
      );
    }
    // Le détail (réponse du fournisseur OCR/LLM, configuration) reste dans les
    // journaux serveur : il n'a pas à être renvoyé au navigateur.
    return NextResponse.json(
      {
        error: 'extraction_failed',
        message: 'Impossible d\'analyser ce document. Vérifiez qu\'il est lisible ou réessayez plus tard.',
      },
      { status: 502 }
    );
  }

  // Titres : ISIN, ticker écrit ou libellé → ticker vérifié (lib/import/resolve-securities.ts).
  const resolved = await resolveImportSecurities(
    pipelineResult.transactions,
    { accountType: (account.type as AccountType) ?? null, deadline: Date.now() + 20_000 },
    resolverDeps
  ).catch((err) => {
    console.error('[api/import/parse] security resolution failed', err);
    return { transactions: pipelineResult.transactions, notes: [] };
  });
  pipelineResult = { ...pipelineResult, transactions: resolved.transactions, notes: [...pipelineResult.notes, ...resolved.notes] };

  const jobPayload = {
    user_id: user.id,
    account_id: accountId,
    source_type: sourceType,
    source_filename: filename ?? null,
    status: 'previewing' as const,
    rows_total: pipelineResult.transactions.length,
    rows_imported: 0,
    idempotency_key: effectiveIdempotencyKey,
    raw_excerpt: pipelineResult.rawExcerpt,
    notes: pipelineResult.notes,
  };

  const { data: job, error: upsertError } = canReuseExistingJob
    ? await supabase
        .from('import_jobs')
        .update(jobPayload)
        .eq('id', existing.id)
        .eq('user_id', user.id)
        .select('id')
        .single()
    : await supabase
        .from('import_jobs')
        .insert(jobPayload)
        .select('id')
        .single();

  if (upsertError || !job) {
    console.error('[api/import/parse] persist job failed', upsertError);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }

  return NextResponse.json({
    import_job_id: job.id,
    transactions: pipelineResult.transactions,
    notes: pipelineResult.notes,
    reused: Boolean(canReuseExistingJob),
  });
}
