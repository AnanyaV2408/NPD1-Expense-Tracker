-- Replace Supabase Auth (auth.users / auth.uid()) with custom table-based authentication
-- backed by public.users, public.user_sessions, and Argon2id password hashes.

create table if not exists public.users (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  password_hash text not null,
  display_name text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (email = lower(trim(email)) and length(email) between 3 and 320),
  check (length(password_hash) > 0)
);
create unique index if not exists users_email_lower_idx on public.users (lower(email));

alter table public.users enable row level security;
revoke all on table public.users from public, anon, authenticated;

create or replace function public.touch_users_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
drop trigger if exists users_touch_updated_at on public.users;
create trigger users_touch_updated_at
  before update on public.users
  for each row execute procedure public.touch_users_updated_at();
revoke all on function public.touch_users_updated_at() from public, anon, authenticated;

create table if not exists public.user_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index if not exists user_sessions_user_idx on public.user_sessions (user_id);
create index if not exists user_sessions_expires_idx on public.user_sessions (expires_at);

alter table public.user_sessions enable row level security;
revoke all on table public.user_sessions from public, anon, authenticated;

-- Preserve any pre-existing auth.users records before repointing foreign keys.
insert into public.users (id, email, password_hash, display_name, created_at)
select
  au.id,
  case
    when nullif(lower(trim(au.email)), '') is not null
      and not exists (
        select 1 from public.users existing
        where lower(existing.email) = lower(trim(au.email))
      )
    then lower(trim(au.email))
    else au.id::text || '@migrated.local'
  end,
  '!migrated-reset-required',
  coalesce(p.display_name, au.raw_user_meta_data ->> 'display_name', ''),
  coalesce(au.created_at, now())
from auth.users au
left join public.profiles p on p.id = au.id
where not exists (select 1 from public.users u where u.id = au.id)
on conflict do nothing;

-- Resolve the active user from the x-session-token request header verified against user_sessions.
create or replace function public.current_user_id()
returns uuid
language plpgsql
stable
security definer
set search_path = public, pg_catalog
as $$
declare
  v_headers_raw text;
  v_headers jsonb;
  v_token text;
  v_user_id uuid;
begin
  v_headers_raw := nullif(current_setting('request.headers', true), '');
  if v_headers_raw is null then
    return null;
  end if;
  v_headers := v_headers_raw::jsonb;
  v_token := nullif(trim(coalesce(v_headers ->> 'x-session-token', '')), '');
  if v_token is null then
    return null;
  end if;
  select s.user_id into v_user_id
  from public.user_sessions s
  where s.token_hash = encode(pg_catalog.sha256(pg_catalog.convert_to(v_token, 'UTF8')), 'hex')
    and s.expires_at > now()
  limit 1;
  return v_user_id;
end;
$$;
revoke all on function public.current_user_id() from public;
grant execute on function public.current_user_id() to anon, authenticated, service_role;

-- Move default profile/categories/cash-account seeding from auth.users to public.users.
drop trigger if exists on_auth_user_created on auth.users;

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name) values (new.id, coalesce(new.display_name, ''));
  insert into public.categories (user_id, name, kind, color) values
    (new.id, 'Food & dining', 'expense', '#d9a66e'),
    (new.id, 'Transport', 'expense', '#83b7c4'),
    (new.id, 'Shopping', 'expense', '#c99bd6'),
    (new.id, 'Bills', 'expense', '#d98579'),
    (new.id, 'Health', 'expense', '#8fc49a'),
    (new.id, 'Entertainment', 'expense', '#95a4e8'),
    (new.id, 'Salary', 'income', '#a8d978'),
    (new.id, 'Other income', 'income', '#74c5ae');
  insert into public.accounts (user_id, name, type) values (new.id, 'Cash', 'cash');
  return new;
end;
$$;
drop trigger if exists on_public_user_created on public.users;
create trigger on_public_user_created
  after insert on public.users
  for each row execute procedure public.handle_new_user();
revoke all on function public.handle_new_user() from public, anon, authenticated;

-- Drop all foreign keys on public tables that reference auth.users.
do $$
declare r record;
begin
  for r in
    select n.nspname, c.relname, con.conname
    from pg_constraint con
    join pg_class c on c.oid = con.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    where con.contype = 'f'
      and n.nspname = 'public'
      and con.confrelid = 'auth.users'::regclass
  loop
    execute format('alter table %I.%I drop constraint %I', r.nspname, r.relname, r.conname);
  end loop;
end $$;

alter table public.profiles
  drop constraint if exists profiles_id_users_fk,
  add constraint profiles_id_users_fk foreign key (id) references public.users(id) on delete cascade;

do $$
declare tbl text;
begin
  foreach tbl in array array[
    'categories', 'accounts', 'transactions', 'transaction_candidates',
    'transaction_audit_logs', 'budgets', 'savings_goals', 'goal_contributions',
    'credit_cards', 'monthly_reports', 'import_jobs', 'card_statements',
    'statement_transactions', 'transaction_matches'
  ] loop
    execute format('alter table public.%I drop constraint if exists %I', tbl, tbl || '_user_id_users_fk');
    execute format(
      'alter table public.%I add constraint %I foreign key (user_id) references public.users(id) on delete cascade',
      tbl, tbl || '_user_id_users_fk'
    );
  end loop;
end $$;

alter table public.transaction_audit_logs
  alter column actor_id set default public.current_user_id(),
  drop constraint if exists transaction_audit_logs_actor_id_users_fk,
  add constraint transaction_audit_logs_actor_id_users_fk foreign key (actor_id) references public.users(id) on delete cascade;

-- Rebuild RLS policies to authorize anon/authenticated callers using public.current_user_id().
do $$
declare tbl text;
begin
  foreach tbl in array array['categories','accounts','budgets','savings_goals','goal_contributions','monthly_reports'] loop
    execute format('drop policy if exists %I on public.%I', tbl || '_select_own', tbl);
    execute format('drop policy if exists %I on public.%I', tbl || '_insert_own', tbl);
    execute format('drop policy if exists %I on public.%I', tbl || '_update_own', tbl);
    execute format('drop policy if exists %I on public.%I', tbl || '_delete_own', tbl);

    execute format('create policy %I on public.%I for select to anon, authenticated using (user_id = (select public.current_user_id()))', tbl || '_select_own', tbl);
    execute format('create policy %I on public.%I for insert to anon, authenticated with check (user_id = (select public.current_user_id()))', tbl || '_insert_own', tbl);
    execute format('create policy %I on public.%I for update to anon, authenticated using (user_id = (select public.current_user_id())) with check (user_id = (select public.current_user_id()))', tbl || '_update_own', tbl);
    execute format('create policy %I on public.%I for delete to anon, authenticated using (user_id = (select public.current_user_id()))', tbl || '_delete_own', tbl);
  end loop;
end $$;

drop policy if exists profiles_select_own on public.profiles;
drop policy if exists profiles_insert_own on public.profiles;
drop policy if exists profiles_update_own on public.profiles;
drop policy if exists profiles_delete_own on public.profiles;
create policy profiles_select_own on public.profiles for select to anon, authenticated using (id = (select public.current_user_id()));
create policy profiles_insert_own on public.profiles for insert to anon, authenticated with check (id = (select public.current_user_id()));
create policy profiles_update_own on public.profiles for update to anon, authenticated using (id = (select public.current_user_id())) with check (id = (select public.current_user_id()));
create policy profiles_delete_own on public.profiles for delete to anon, authenticated using (id = (select public.current_user_id()));

drop policy if exists transactions_select_own on public.transactions;
drop policy if exists transactions_manual_insert_only on public.transactions;
drop policy if exists transactions_update_manual_own on public.transactions;
create policy transactions_select_own on public.transactions for select to anon, authenticated
  using (user_id = (select public.current_user_id()));
create policy transactions_manual_insert_only on public.transactions for insert to anon, authenticated
  with check (user_id = (select public.current_user_id()) and source = 'manual' and status = 'approved');
create policy transactions_update_manual_own on public.transactions for update to anon, authenticated
  using (user_id = (select public.current_user_id()) and source = 'manual' and status = 'approved' and archived_at is null)
  with check (user_id = (select public.current_user_id()) and source = 'manual' and status = 'approved');

do $$
declare tbl text;
begin
  foreach tbl in array array[
    'transaction_candidates','transaction_audit_logs','credit_cards',
    'import_jobs','card_statements','statement_transactions','transaction_matches'
  ] loop
    execute format('drop policy if exists %I on public.%I', tbl || '_select_own', tbl);
    execute format('create policy %I on public.%I for select to anon, authenticated using (user_id = (select public.current_user_id()))', tbl || '_select_own', tbl);
  end loop;
end $$;

-- Grant minimum required table privileges explicitly alongside RLS policies.
grant select, insert, update, delete on table
  public.profiles,
  public.categories,
  public.accounts,
  public.budgets,
  public.savings_goals,
  public.goal_contributions,
  public.monthly_reports
to anon, authenticated;

revoke all on table public.transactions from public, anon, authenticated;
grant select, insert, update on table public.transactions to anon, authenticated;

revoke all on table
  public.transaction_candidates,
  public.transaction_audit_logs,
  public.credit_cards,
  public.import_jobs,
  public.card_statements,
  public.statement_transactions,
  public.transaction_matches
from public, anon, authenticated;
grant select on table
  public.transaction_candidates,
  public.transaction_audit_logs,
  public.credit_cards,
  public.import_jobs,
  public.card_statements,
  public.statement_transactions,
  public.transaction_matches
to anon, authenticated;

-- Storage buckets stay private without Supabase Auth; access is minted by the storage-access Edge Function.
drop policy if exists receipts_read_own on storage.objects;
drop policy if exists receipts_upload_own on storage.objects;
drop policy if exists receipts_update_own on storage.objects;
drop policy if exists receipts_delete_own on storage.objects;
drop policy if exists statements_read_own on storage.objects;
drop policy if exists statements_upload_own on storage.objects;
drop policy if exists statements_update_own on storage.objects;
drop policy if exists statements_delete_own on storage.objects;

-- Update database functions and RPCs to use public.current_user_id() and allow anon calls.
create or replace function public.get_period_summary(p_start date, p_end date)
returns table (kind text, category_id uuid, category_name text, local_day date, amount_minor numeric)
language sql stable security invoker set search_path = '' as $$
  select t.kind::text, t.category_id, coalesce(c.name, 'Uncategorized'),
         (t.occurred_at at time zone coalesce(p.timezone, 'Asia/Kolkata'))::date,
         sum(t.amount_minor)::numeric
  from public.transactions t
  left join public.categories c on c.id = t.category_id and c.user_id = t.user_id
  left join public.profiles p on p.id = t.user_id
  where t.user_id = public.current_user_id()
    and t.status = 'approved'
    and t.archived_at is null
    and (t.occurred_at at time zone coalesce(p.timezone, 'Asia/Kolkata'))::date >= p_start
    and (t.occurred_at at time zone coalesce(p.timezone, 'Asia/Kolkata'))::date < p_end
  group by t.kind, t.category_id, c.name, (t.occurred_at at time zone coalesce(p.timezone, 'Asia/Kolkata'))::date
$$;
revoke all on function public.get_period_summary(date, date) from public;
grant execute on function public.get_period_summary(date, date) to anon, authenticated;

create or replace function public.get_account_balances()
returns table (account_id uuid, balance_minor numeric)
language sql stable security invoker set search_path = '' as $$
  select a.id,
         (a.opening_balance_minor + coalesce(sum(case
           when t.id is null then 0
           when t.kind in ('transfer','card_payment') and t.account_id = a.id then -t.amount_minor
           when t.kind in ('transfer','card_payment') and t.transfer_to_account_id = a.id then t.amount_minor
           when t.account_id = a.id and t.kind in ('income','refund') then t.amount_minor
           when t.account_id = a.id and t.kind in ('expense','fee','interest') then -t.amount_minor
           else 0 end),0))::numeric
  from public.accounts a
  left join public.transactions t on t.user_id = a.user_id
    and (t.account_id = a.id or t.transfer_to_account_id = a.id)
    and t.status = 'approved' and t.archived_at is null
  where a.user_id = public.current_user_id() and a.is_active
  group by a.id
$$;
revoke all on function public.get_account_balances() from public;
grant execute on function public.get_account_balances() to anon, authenticated;

create or replace function public.audit_transaction_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.transaction_audit_logs (user_id, transaction_id, action, before_data, after_data, actor_id)
  values (new.user_id, new.id, 'updated', to_jsonb(old), to_jsonb(new), coalesce(public.current_user_id(), new.user_id));
  return new;
end;
$$;
revoke all on function public.audit_transaction_change() from public, anon, authenticated;

create or replace function public.approve_transaction_candidate(p_candidate_id uuid, p_values jsonb, p_confirm_possible_duplicate boolean default false)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := public.current_user_id();
  v_candidate public.transaction_candidates%rowtype;
  v_transaction_id uuid;
  v_amount bigint;
  v_kind public.transaction_kind;
  v_currency char(3);
  v_when timestamptz;
  v_account uuid;
  v_to_account uuid;
  v_category uuid;
  v_status text;
  v_ref text;
  v_statement_line uuid;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select * into v_candidate from public.transaction_candidates
    where id = p_candidate_id and user_id = v_uid for update;
  if not found then raise exception 'candidate_not_found'; end if;
  if v_candidate.state = 'approved' and v_candidate.approved_transaction_id is not null then
    return v_candidate.approved_transaction_id;
  end if;
  if v_candidate.state in ('rejected','exact_duplicate','failed_processing') then raise exception 'candidate_not_approvable'; end if;
  if v_candidate.state = 'possible_duplicate' and not p_confirm_possible_duplicate then raise exception 'possible_duplicate_requires_confirmation'; end if;

  if jsonb_typeof(p_values) <> 'object' then raise exception 'invalid_review_values'; end if;
  if coalesce(p_values->>'amount_minor','') !~ '^[1-9][0-9]{0,18}$' then raise exception 'invalid_amount'; end if;
  v_amount := (p_values->>'amount_minor')::bigint;
  v_currency := upper(coalesce(p_values->>'currency','INR'))::char(3);
  if coalesce(p_values->>'currency','INR') !~ '^[A-Za-z]{3}$' then raise exception 'invalid_currency'; end if;
  v_kind := (p_values->>'kind')::public.transaction_kind;
  v_when := (p_values->>'occurred_at')::timestamptz;
  if v_when is null then raise exception 'occurred_at_required'; end if;
  v_account := nullif(p_values->>'account_id','')::uuid;
  v_to_account := nullif(p_values->>'transfer_to_account_id','')::uuid;
  v_category := nullif(p_values->>'category_id','')::uuid;
  v_status := coalesce(p_values->>'payment_status', v_candidate.payment_status);
  v_ref := nullif(trim(coalesce(p_values->>'reference_id',v_candidate.reference_id)), '');
  if v_status not in ('settled','success') then raise exception 'payment_not_completed'; end if;
  if v_kind not in ('transfer','card_payment') and v_to_account is not null then raise exception 'unexpected_destination_account'; end if;
  if v_kind in ('transfer','card_payment') and (v_to_account is null or v_to_account = v_account) then raise exception 'invalid_transfer_accounts'; end if;
  if v_kind = 'card_payment' and not exists (select 1 from public.accounts a where a.id = v_to_account and a.user_id = v_uid and a.type = 'credit_card') then raise exception 'card_payment_destination_required'; end if;
  if v_kind = 'card_payment' and exists (select 1 from public.accounts a where a.id = v_account and a.user_id = v_uid and a.type = 'credit_card') then raise exception 'card_payment_source_invalid'; end if;
  if v_account is null then raise exception 'account_required'; end if;
  if v_candidate.source = 'manual' then raise exception 'manual_candidate_not_supported'; end if;

  -- Idempotency is tied to the candidate. Concurrent retries serialize on the row lock.
  begin
    insert into public.transactions (user_id, amount_minor, currency, kind, status, source, merchant, description,
      occurred_at, category_id, account_id, transfer_to_account_id, reference_id, idempotency_key)
    values (v_uid, v_amount, v_currency, v_kind, 'approved', v_candidate.source,
      nullif(trim(coalesce(p_values->>'merchant', v_candidate.merchant)), ''),
      nullif(trim(coalesce(p_values->>'description', v_candidate.description)), ''),
      v_when, v_category, v_account, v_to_account, v_ref, 'candidate:' || v_candidate.id::text)
    on conflict (user_id, idempotency_key) do nothing
    returning id into v_transaction_id;
  exception when unique_violation then
    if v_ref is not null then
      select id into v_transaction_id from public.transactions where user_id = v_uid and reference_id = v_ref limit 1;
      if v_transaction_id is not null then
        update public.transaction_candidates set state = 'exact_duplicate', duplicate_of = v_transaction_id where id = v_candidate.id;
        return null;
      end if;
    end if;
    raise exception 'approval_conflict';
  end;

  if v_transaction_id is null then
    select id into v_transaction_id from public.transactions
      where user_id = v_uid and idempotency_key = 'candidate:' || v_candidate.id::text;
  end if;
  if v_transaction_id is null and v_ref is not null then
    select id into v_transaction_id from public.transactions
      where user_id = v_uid and reference_id = v_ref limit 1;
    if v_transaction_id is not null then
      update public.transaction_candidates set state = 'exact_duplicate', duplicate_of = v_transaction_id where id = v_candidate.id;
      return null;
    end if;
  end if;
  if v_transaction_id is null then raise exception 'approval_conflict'; end if;

  update public.transaction_candidates set state = 'approved', approved_transaction_id = v_transaction_id,
    amount_minor = v_amount, currency = v_currency, kind = v_kind, occurred_at = v_when,
    merchant = nullif(trim(coalesce(p_values->>'merchant',v_candidate.merchant)), ''),
    description = nullif(trim(coalesce(p_values->>'description',v_candidate.description)), ''),
    category_id = v_category, account_id = v_account, reference_id = v_ref, payment_status = v_status
    where id = v_candidate.id;
  if v_candidate.source = 'card_statement' then
    v_statement_line := nullif(v_candidate.extraction->>'statement_line_id','')::uuid;
    if v_statement_line is not null then
      update public.statement_transactions set match_state = 'matched'
        where id = v_statement_line and user_id = v_uid;
      insert into public.transaction_matches (user_id, statement_transaction_id, transaction_id, match_type, confirmed, confirmed_at)
        select v_uid, st.id, v_transaction_id, 'manual', true, now()
        from public.statement_transactions st where st.id = v_statement_line and st.user_id = v_uid
        on conflict (statement_transaction_id) do update set transaction_id = excluded.transaction_id,
          match_type = 'manual', confirmed = true, confirmed_at = now();
      update public.card_statements cs set status = case when exists (
        select 1 from public.statement_transactions st where st.card_statement_id = cs.id and st.user_id = v_uid
          and st.match_state not in ('matched','duplicate')
      ) then 'needs_review' else 'reconciled' end
      where cs.user_id = v_uid and cs.import_job_id = v_candidate.import_job_id;
    end if;
  end if;
  insert into public.transaction_audit_logs (user_id, transaction_id, candidate_id, action, after_data, actor_id)
    values (v_uid, v_transaction_id, v_candidate.id, 'candidate_approved',
      jsonb_build_object('source', v_candidate.source, 'import_job_id', v_candidate.import_job_id), v_uid);
  return v_transaction_id;
end;
$$;
revoke all on function public.approve_transaction_candidate(uuid, jsonb, boolean) from public;
grant execute on function public.approve_transaction_candidate(uuid, jsonb, boolean) to anon, authenticated;

create or replace function public.reject_transaction_candidate(p_candidate_id uuid, p_reason text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.current_user_id(); v_candidate public.transaction_candidates%rowtype;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select * into v_candidate from public.transaction_candidates where id = p_candidate_id and user_id = v_uid for update;
  if not found then raise exception 'candidate_not_found'; end if;
  if v_candidate.state = 'rejected' then return true; end if;
  if v_candidate.state = 'approved' then raise exception 'approved_candidate_cannot_be_rejected'; end if;
  update public.transaction_candidates set state = 'rejected', warnings = warnings ||
    jsonb_build_array(jsonb_build_object('rejected_by_user', true, 'reason', left(coalesce(p_reason,''), 300)))
    where id = p_candidate_id;
  insert into public.transaction_audit_logs (user_id, candidate_id, action, after_data, actor_id)
    values (v_uid, p_candidate_id, 'candidate_rejected', jsonb_build_object('reason', left(coalesce(p_reason,''),300)), v_uid);
  return true;
end;
$$;
revoke all on function public.reject_transaction_candidate(uuid, text) from public;
grant execute on function public.reject_transaction_candidate(uuid, text) to anon, authenticated;

create or replace function public.reconcile_card_statement(p_statement_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := public.current_user_id();
  v_statement public.card_statements%rowtype;
  v_line public.statement_transactions%rowtype;
  v_tx uuid;
  v_exact integer := 0;
  v_possible integer := 0;
  v_unmatched integer := 0;
  v_card_account uuid;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select * into v_statement from public.card_statements where id = p_statement_id and user_id = v_uid for update;
  if not found then raise exception 'statement_not_found'; end if;
  select account_id into v_card_account from public.credit_cards where id = v_statement.credit_card_id and user_id = v_uid;
  for v_line in select * from public.statement_transactions where card_statement_id = p_statement_id and user_id = v_uid order by line_index for update loop
    v_tx := null;
    select tm.transaction_id into v_tx from public.transaction_matches tm
      where tm.statement_transaction_id = v_line.id and tm.user_id = v_uid and tm.confirmed;
    if v_tx is not null then
      update public.statement_transactions set match_state = 'matched' where id = v_line.id;
      v_exact := v_exact + 1;
      continue;
    end if;
    if v_line.reference_id is not null then
      select t.id into v_tx from public.transactions t where t.user_id = v_uid and t.reference_id = v_line.reference_id and t.archived_at is null limit 1;
    end if;
    if v_tx is not null then
      update public.statement_transactions set match_state = 'matched' where id = v_line.id;
      insert into public.transaction_matches (user_id, statement_transaction_id, transaction_id, match_type, confirmed, confirmed_at)
        values (v_uid, v_line.id, v_tx, 'exact_reference', true, now())
        on conflict (statement_transaction_id) do update set transaction_id = excluded.transaction_id,
          match_type = 'exact_reference', confirmed = true, confirmed_at = now()
        where public.transaction_matches.confirmed = false;
      v_exact := v_exact + 1;
      continue;
    end if;
    if v_line.occurred_at is not null and coalesce(v_line.merchant,'') <> '' then
      select t.id into v_tx from public.transactions t
        where t.user_id = v_uid and t.status = 'approved' and t.archived_at is null
          and ((v_line.kind = 'payment' and t.kind = 'card_payment') or (v_line.kind <> 'payment' and t.account_id = v_card_account))
          and t.amount_minor = v_line.amount_minor and t.occurred_at::date between v_line.occurred_at::date - 3 and v_line.occurred_at::date + 3
          and lower(regexp_replace(coalesce(t.merchant,''), '[^[:alnum:]]+', '', 'g')) = lower(regexp_replace(v_line.merchant, '[^[:alnum:]]+', '', 'g'))
        limit 1;
    end if;
    if v_tx is not null then
      update public.statement_transactions set match_state = 'possible_match' where id = v_line.id;
      insert into public.transaction_matches (user_id, statement_transaction_id, transaction_id, match_type, confirmed)
        values (v_uid, v_line.id, v_tx, 'amount_date_merchant', false)
        on conflict (statement_transaction_id) do update set transaction_id = excluded.transaction_id,
          match_type = 'amount_date_merchant', confirmed = false, confirmed_at = null
        where public.transaction_matches.confirmed = false;
      v_possible := v_possible + 1;
    else
      update public.statement_transactions set match_state = 'unmatched' where id = v_line.id;
      v_unmatched := v_unmatched + 1;
    end if;
  end loop;
  update public.card_statements set status = case when v_possible + v_unmatched = 0 then 'reconciled' else 'needs_review' end
    where id = p_statement_id;
  return jsonb_build_object('matched',v_exact,'possible_match',v_possible,'unmatched',v_unmatched);
end;
$$;
revoke all on function public.reconcile_card_statement(uuid) from public;
grant execute on function public.reconcile_card_statement(uuid) to anon, authenticated;

create or replace function public.confirm_card_statement_match(p_statement_line_id uuid, p_transaction_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.current_user_id(); v_line public.statement_transactions%rowtype; v_tx public.transactions%rowtype;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select * into v_line from public.statement_transactions where id = p_statement_line_id and user_id = v_uid for update;
  if not found then raise exception 'statement_line_not_found'; end if;
  select * into v_tx from public.transactions where id = p_transaction_id and user_id = v_uid and status = 'approved' and archived_at is null;
  if not found then raise exception 'transaction_not_found'; end if;
  if v_tx.amount_minor <> v_line.amount_minor then raise exception 'amount_mismatch'; end if;
  if v_line.kind = 'payment' and v_tx.kind <> 'card_payment' then raise exception 'transaction_kind_mismatch'; end if;
  if v_line.kind <> 'payment' and v_tx.account_id <> (select cc.account_id from public.credit_cards cc join public.card_statements cs on cs.credit_card_id = cc.id where cs.id = v_line.card_statement_id and cc.user_id = v_uid) then raise exception 'transaction_account_mismatch'; end if;
  insert into public.transaction_matches (user_id, statement_transaction_id, transaction_id, match_type, confirmed, confirmed_at)
    values (v_uid, v_line.id, v_tx.id, 'manual', true, now())
    on conflict (statement_transaction_id) do update set transaction_id = excluded.transaction_id, match_type = 'manual', confirmed = true, confirmed_at = now();
  update public.statement_transactions set match_state = 'matched' where id = v_line.id;
  update public.card_statements cs set status = case when exists (
    select 1 from public.statement_transactions st where st.card_statement_id = cs.id and st.user_id = v_uid
      and st.match_state not in ('matched','duplicate')
  ) then 'needs_review' else 'reconciled' end where cs.id = v_line.card_statement_id;
  return true;
end;
$$;
revoke all on function public.confirm_card_statement_match(uuid, uuid) from public;
grant execute on function public.confirm_card_statement_match(uuid, uuid) to anon, authenticated;

create or replace function public.create_credit_card(
  p_name text, p_issuer text, p_last_four text, p_credit_limit_minor bigint
) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.current_user_id(); v_account uuid; v_card uuid;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  if length(trim(coalesce(p_name,''))) not between 1 and 80 then raise exception 'invalid_card_name'; end if;
  if coalesce(p_last_four,'') !~ '^\d{4}$' then raise exception 'invalid_card_last_four'; end if;
  if p_credit_limit_minor is not null and p_credit_limit_minor < 0 then raise exception 'invalid_credit_limit'; end if;
  insert into public.accounts (user_id,name,type,institution,currency,opening_balance_minor)
    values (v_uid,trim(p_name) || ' · card account','credit_card',nullif(trim(coalesce(p_issuer,'')),''),'INR',0)
    returning id into v_account;
  insert into public.credit_cards (user_id,nickname,issuer,masked_number,credit_limit_minor,account_id)
    values (v_uid,trim(p_name),nullif(trim(coalesce(p_issuer,'')),''),'•••• ' || p_last_four,p_credit_limit_minor,v_account)
    returning id into v_card;
  return v_card;
end;
$$;
revoke all on function public.create_credit_card(text,text,text,bigint) from public;
grant execute on function public.create_credit_card(text,text,text,bigint) to anon, authenticated;
