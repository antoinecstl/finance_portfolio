-- ============================================================
-- Synchronisation automatique : connexions de compte (adresses, clés
-- publiques étendues, plateformes d'échange) — docs/specs/synchro-crypto.md.
-- ============================================================
-- Idempotent.

-- 1. Connexions : une source rattachée à un compte Fi-Hub.
create table if not exists public.account_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  account_id uuid not null references public.accounts(id) on delete cascade,
  kind text not null check (kind in (
    'btc_address', 'btc_xpub', 'evm_address', 'sol_address',
    'binance', 'coinbase', 'kraken', 'bitpanda'
  )),
  -- Adresse ou clé publique étendue (publique, en clair) ; null pour une plateforme.
  identifier text check (identifier is null or char_length(identifier) <= 200),
  label text check (label is null or char_length(label) <= 80),
  status text not null default 'pending' check (status in ('pending', 'syncing', 'ok', 'error', 'limit_reached')),
  last_synced_at timestamptz,
  last_error text check (last_error is null or char_length(last_error) <= 500),
  -- Où reprendre (dernier bloc, dernier identifiant, fenêtre de dates…), propre à chaque source.
  cursor jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists account_connections_unique_identifier
  on public.account_connections (account_id, kind, identifier) where identifier is not null;
create index if not exists account_connections_user_idx on public.account_connections (user_id);

alter table public.account_connections enable row level security;

-- Lecture et suppression par le propriétaire ; création et mises à jour par le
-- serveur (validation de l'adresse, chiffrement des clés, état de synchro).
drop policy if exists "account_connections_select_own" on public.account_connections;
create policy "account_connections_select_own" on public.account_connections
  for select using ((select auth.uid()) = user_id);
drop policy if exists "account_connections_delete_own" on public.account_connections;
create policy "account_connections_delete_own" on public.account_connections
  for delete using ((select auth.uid()) = user_id);

revoke all on table public.account_connections from anon;
revoke insert, update, truncate, references, trigger on table public.account_connections from authenticated;
grant select, delete on table public.account_connections to authenticated;
grant select, insert, update, delete on table public.account_connections to service_role;

drop trigger if exists update_account_connections_updated_at on public.account_connections;
create trigger update_account_connections_updated_at
  before update on public.account_connections
  for each row execute function public.update_updated_at_column();

-- 2. Clés API des plateformes, chiffrées par l'application (AES-256-GCM).
--    Aucun accès hors du rôle serveur : RLS sans politique, droits retirés.
create table if not exists public.account_connection_secrets (
  connection_id uuid primary key references public.account_connections(id) on delete cascade,
  ciphertext text not null check (char_length(ciphertext) <= 8000),
  created_at timestamptz not null default now()
);
alter table public.account_connection_secrets enable row level security;
revoke all on table public.account_connection_secrets from public, anon, authenticated;
grant select, insert, update, delete on table public.account_connection_secrets to service_role;

-- 3. Opérations synchronisées : identifiant d'origine et connexion.
alter table public.transactions add column if not exists external_id text;
alter table public.transactions add column if not exists connection_id uuid references public.account_connections(id) on delete set null;
alter table public.transactions drop constraint if exists transactions_external_id_length;
alter table public.transactions add constraint transactions_external_id_length
  check (external_id is null or char_length(external_id) <= 200);
create unique index if not exists transactions_account_external_id
  on public.transactions (account_id, external_id) where external_id is not null;
create index if not exists transactions_connection_idx
  on public.transactions (connection_id) where connection_id is not null;

-- 4. Free : une connexion au plus (Pro : illimité). Vérifié aussi par la route.
create or replace function public.account_connections_enforce_limit()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if not public.user_has_pro_access(new.user_id)
     and (select count(*) from public.account_connections where user_id = new.user_id) >= 1 then
    raise exception 'CONNECTION_LIMIT: offre Free limitée à une connexion' using errcode = 'P0001';
  end if;
  return new;
end;
$$;
revoke execute on function public.account_connections_enforce_limit() from public, anon, authenticated;

drop trigger if exists account_connections_limit on public.account_connections;
create trigger account_connections_limit
  before insert on public.account_connections
  for each row execute function public.account_connections_enforce_limit();

-- 5. Validation de la séquence d'un compte : la synchro insère des milliers de
--    lignes d'un coup ; plutôt que de rejouer le compte entier pour chacune
--    (déclencheur différé, coût quadratique), sync_insert_transactions le
--    valide une fois, à la fin, et marque le compte pour la transaction en cours.
create or replace function public.validate_transaction_account_sequence()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_bulk text := current_setting('fihub.bulk_validated_account', true);
begin
  if tg_op = 'DELETE' then
    if old.account_id is not null and old.account_id::text is distinct from v_bulk then
      perform public.assert_account_sequence_valid(old.user_id, old.account_id);
    end if;
    return old;
  end if;

  if new.account_id is not null and new.account_id::text is distinct from v_bulk then
    perform public.assert_account_sequence_valid(new.user_id, new.account_id);
  end if;

  if tg_op = 'UPDATE' and old.account_id is distinct from new.account_id and old.account_id is not null
     and old.account_id::text is distinct from v_bulk then
    perform public.assert_account_sequence_valid(old.user_id, old.account_id);
  end if;

  return new;
end;
$$;
revoke execute on function public.validate_transaction_account_sequence() from public, anon, authenticated;

-- 6. Insertion d'opérations synchronisées pour un utilisateur, par le serveur.
--    Les doublons (même external_id sur le compte) sont ignorés ; la limite de
--    transactions de l'offre Free s'applique ; la séquence du compte est
--    vérifiée par le déclencheur habituel. Réservée au rôle serveur.
create or replace function public.sync_insert_transactions(
  p_user_id uuid,
  p_account_id uuid,
  p_connection_id uuid,
  p_transactions jsonb
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_tx jsonb;
  v_type text;
  v_inserted int := 0;
  v_new_rows int;
  v_existing_count int;
  v_free_limit int;
  v_row_count int;
begin
  if not exists (
    select 1 from public.account_connections c
    where c.id = p_connection_id and c.user_id = p_user_id and c.account_id = p_account_id
  ) then
    raise exception 'invalid_connection' using errcode = 'P0001';
  end if;

  -- Lignes réellement nouvelles (pas encore sur le compte).
  select count(*) into v_new_rows
  from jsonb_array_elements(coalesce(p_transactions, '[]'::jsonb)) item
  where not exists (
    select 1 from public.transactions t
    where t.account_id = p_account_id and t.external_id = item->>'external_id'
  );

  if v_new_rows > 0 and not public.user_has_pro_access(p_user_id) then
    select max_transactions into v_free_limit from public.plans where id = 'free';
    v_free_limit := coalesce(v_free_limit, 100);
    select count(*) into v_existing_count from public.transactions where user_id = p_user_id;
    if v_existing_count + v_new_rows > v_free_limit then
      raise exception 'FREE_TIER_LIMIT: synchro dépasserait le maximum de % transactions', v_free_limit
        using errcode = 'P0001';
    end if;
  end if;

  for v_tx in select * from jsonb_array_elements(coalesce(p_transactions, '[]'::jsonb))
  loop
    v_type := v_tx->>'type';
    if v_type not in ('DEPOSIT', 'WITHDRAWAL', 'BUY', 'SELL', 'DIVIDEND', 'INTEREST', 'FEE', 'CONVERSION', 'TRANSFER_IN', 'TRANSFER_OUT') then
      raise exception 'invalid_type' using errcode = 'P0001';
    end if;
    if coalesce(v_tx->>'external_id', '') = '' then
      raise exception 'external_id_required' using errcode = 'P0001';
    end if;

    insert into public.transactions (
      user_id, account_id, type, amount, currency, description, date, "time",
      stock_symbol, quantity, price_per_unit, target_amount, target_currency,
      external_id, connection_id
    ) values (
      p_user_id, p_account_id, v_type,
      (v_tx->>'amount')::numeric,
      upper(coalesce(nullif(v_tx->>'currency', ''), 'USD')),
      left(coalesce(v_tx->>'description', ''), 500),
      (v_tx->>'date')::date,
      nullif(v_tx->>'time', '')::time,
      nullif(upper(v_tx->>'stock_symbol'), ''),
      nullif(v_tx->>'quantity', '')::numeric,
      nullif(v_tx->>'price_per_unit', '')::numeric,
      case when v_type = 'CONVERSION' then nullif(v_tx->>'target_amount', '')::numeric else null end,
      case when v_type = 'CONVERSION' then nullif(upper(v_tx->>'target_currency'), '') else null end,
      v_tx->>'external_id',
      p_connection_id
    )
    on conflict (account_id, external_id) where external_id is not null do nothing;

    get diagnostics v_row_count = row_count;
    v_inserted := v_inserted + v_row_count;
  end loop;

  -- Validation unique du compte (cash et quantités jamais négatifs), puis les
  -- déclencheurs différés de ces lignes n'ont plus à rejouer le compte.
  perform public.assert_account_sequence_valid(p_user_id, p_account_id);
  perform set_config('fihub.bulk_validated_account', p_account_id::text, true);

  return jsonb_build_object('inserted', v_inserted, 'total', jsonb_array_length(coalesce(p_transactions, '[]'::jsonb)));
end;
$$;

revoke execute on function public.sync_insert_transactions(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.sync_insert_transactions(uuid, uuid, uuid, jsonb) to service_role;

-- 7. Retrait d'une connexion, avec ou sans ses opérations. Les opérations
--    retirées d'un coup sont validées une seule fois (voir 5) ; si des
--    opérations saisies à la main en dépendent, le retrait est refusé.
create or replace function public.sync_delete_connection(
  p_user_id uuid,
  p_connection_id uuid,
  p_purge boolean
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_account uuid;
  v_deleted int := 0;
begin
  select account_id into v_account
  from public.account_connections
  where id = p_connection_id and user_id = p_user_id;
  if v_account is null then
    raise exception 'not_found' using errcode = 'P0001';
  end if;

  if p_purge then
    perform set_config('fihub.bulk_validated_account', v_account::text, true);
    delete from public.transactions where user_id = p_user_id and connection_id = p_connection_id;
    get diagnostics v_deleted = row_count;
    perform public.assert_account_sequence_valid(p_user_id, v_account);
  end if;

  delete from public.account_connections where id = p_connection_id and user_id = p_user_id;
  return jsonb_build_object('deleted_transactions', v_deleted);
end;
$$;

revoke execute on function public.sync_delete_connection(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.sync_delete_connection(uuid, uuid, boolean) to service_role;
