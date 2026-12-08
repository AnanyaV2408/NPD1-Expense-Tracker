-- Secure, review-first imports and statement reconciliation.

alter table public.credit_cards
  add constraint credit_cards_id_user_unique unique (id, user_id),
  add column account_id uuid,
  add constraint credit_cards_account_owner_fk foreign key (account_id, user_id) references public.accounts(id, user_id);
create unique index credit_cards_account_unique_idx on public.credit_cards(account_id) where account_id is not null;
drop policy credit_cards_insert_own on public.credit_cards;
drop policy credit_cards_update_own on public.credit_cards;
drop policy credit_cards_delete_own on public.credit_cards;

-- A card payment moves value from the bank account to the card liability account.
do $$
declare v_constraint text;
begin
  select c.conname into v_constraint from pg_constraint c
    join pg_class t on t.oid = c.conrelid join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'public' and t.relname = 'transactions' and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ilike '%transfer_to_account_id%'
    limit 1;
  if v_constraint is not null then execute format('alter table public.transactions drop constraint %I',v_constraint); end if;
end $$;
alter table public.transactions add constraint transactions_transfer_or_card_payment_check check (
  (kind in ('transfer','card_payment') and account_id is not null and transfer_to_account_id is not null and account_id <> transfer_to_account_id)
  or (kind not in ('transfer','card_payment') and transfer_to_account_id is null)
);

create or replace function public.guard_card_payment_accounts()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.kind = 'card_payment' and not exists (
    select 1 from public.accounts source
    join public.accounts destination on destination.id = new.transfer_to_account_id and destination.user_id = new.user_id
    where source.id = new.account_id and source.user_id = new.user_id
      and source.type <> 'credit_card' and destination.type = 'credit_card'
  ) then raise exception 'invalid_card_payment_accounts'; end if;
  return new;
end;
$$;
create trigger transactions_card_payment_accounts_guard before insert or update on public.transactions
  for each row execute procedure public.guard_card_payment_accounts();
revoke all on function public.guard_card_payment_accounts() from public,anon,authenticated;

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
  where a.user_id = auth.uid() and a.is_active
  group by a.id
$$;
revoke all on function public.get_account_balances() from public,anon;
grant execute on function public.get_account_balances() to authenticated;

create table public.import_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  job_type text not null check (job_type in ('upi_screenshot','receipt','bank_statement','card_statement')),
  bucket_id text not null check (bucket_id in ('receipts','statements')),
  object_path text not null,
  file_name text not null check (length(file_name) between 1 and 180),
  mime_type text not null,
  byte_size bigint not null check (byte_size > 0 and byte_size <= 26214400),
  sha256 char(64),
  account_id uuid,
  credit_card_id uuid,
  status text not null default 'queued' check (status in ('queued','processing','needs_review','completed','failed','duplicate')),
  provider text,
  parser_version text,
  extracted_count integer not null default 0 check (extracted_count >= 0),
  matched_count integer not null default 0 check (matched_count >= 0),
  duplicate_count integer not null default 0 check (duplicate_count >= 0),
  review_count integer not null default 0 check (review_count >= 0),
  error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  unique (user_id, bucket_id, object_path),
  foreign key (account_id, user_id) references public.accounts(id, user_id),
  foreign key (credit_card_id, user_id) references public.credit_cards(id, user_id)
);
create index import_jobs_user_created_idx on public.import_jobs(user_id, created_at desc);
create unique index import_jobs_user_hash_type_idx on public.import_jobs(
  user_id, sha256, job_type,
  coalesce(account_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(credit_card_id, '00000000-0000-0000-0000-000000000000'::uuid)
) where sha256 is not null;

alter table public.transaction_candidates
  add column import_job_id uuid,
  add column payment_status text not null default 'unknown' check (payment_status in ('settled','success','pending','failed','reversed','unknown')),
  add column direction text not null default 'unknown' check (direction in ('incoming','outgoing','internal','unknown')),
  add column line_index integer check (line_index is null or line_index > 0),
  add column line_fingerprint char(64),
  add column approved_transaction_id uuid,
  add column description text,
  add constraint transaction_candidates_job_owner_fk foreign key (import_job_id, user_id) references public.import_jobs(id, user_id),
  add constraint transaction_candidates_approved_tx_owner_fk foreign key (approved_transaction_id, user_id) references public.transactions(id, user_id),
  add constraint transaction_candidates_approved_unique unique (approved_transaction_id);
create index transaction_candidates_job_idx on public.transaction_candidates(user_id, import_job_id, line_index);
create index transaction_candidates_reference_idx on public.transaction_candidates(user_id, reference_id) where reference_id is not null;

-- Imported rows cannot be edited or transitioned directly from the browser.
-- The review RPC below is the only user-facing state transition path.
drop policy transaction_candidates_insert_own on public.transaction_candidates;
drop policy transaction_candidates_update_own on public.transaction_candidates;
drop policy transaction_candidates_delete_own on public.transaction_candidates;

create table public.card_statements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  import_job_id uuid not null,
  credit_card_id uuid not null,
  statement_start date,
  statement_end date,
  due_date date,
  previous_balance_minor bigint,
  total_due_minor bigint,
  status text not null default 'reconciling' check (status in ('reconciling','needs_review','reconciled','failed')),
  created_at timestamptz not null default now(),
  unique (id, user_id),
  unique (import_job_id),
  foreign key (import_job_id, user_id) references public.import_jobs(id, user_id) on delete cascade,
  foreign key (credit_card_id, user_id) references public.credit_cards(id, user_id),
  check (statement_end is null or statement_start is null or statement_end >= statement_start)
);

create table public.statement_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  card_statement_id uuid not null,
  line_index integer not null check (line_index > 0),
  amount_minor bigint not null check (amount_minor > 0),
  currency char(3) not null default 'INR',
  kind text not null check (kind in ('purchase','payment','refund','fee','interest','emi','other')),
  merchant text,
  occurred_at timestamptz,
  reference_id text,
  raw_line jsonb not null default '{}'::jsonb,
  match_state text not null default 'unmatched' check (match_state in ('matched','possible_match','unmatched','duplicate','needs_review')),
  created_at timestamptz not null default now(),
  unique (id, user_id),
  unique (card_statement_id, line_index),
  foreign key (card_statement_id, user_id) references public.card_statements(id, user_id) on delete cascade
);
create index statement_transactions_statement_state_idx on public.statement_transactions(user_id, card_statement_id, match_state);

create table public.transaction_matches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  statement_transaction_id uuid not null,
  transaction_id uuid not null,
  match_type text not null check (match_type in ('exact_reference','amount_date_merchant','manual')),
  confirmed boolean not null default false,
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (statement_transaction_id),
  foreign key (statement_transaction_id, user_id) references public.statement_transactions(id, user_id) on delete cascade,
  foreign key (transaction_id, user_id) references public.transactions(id, user_id) on delete cascade
);

do $$
declare tbl text;
begin
  foreach tbl in array array['import_jobs','card_statements','statement_transactions','transaction_matches'] loop
    execute format('alter table public.%I enable row level security', tbl);
    execute format('create policy %I on public.%I for select to authenticated using (user_id = auth.uid())', tbl || '_select_own', tbl);
  end loop;
end $$;

-- Compute strong and possible duplicate signals. This function is restricted to
-- the trusted processing role; uncertain matches remain reviewable.
create or replace function public.score_import_candidate(p_candidate_id uuid)
returns public.candidate_state
language plpgsql security definer set search_path = '' as $$
declare
  v_candidate public.transaction_candidates%rowtype;
  v_match_id uuid;
  v_pending_candidate uuid;
  v_state public.candidate_state;
begin
  select * into v_candidate from public.transaction_candidates where id = p_candidate_id for update;
  if not found then raise exception 'candidate_not_found'; end if;
  if v_candidate.state in ('approved','rejected','exact_duplicate','failed_processing') or v_candidate.duplicate_of is not null then
    return v_candidate.state;
  end if;

  if v_candidate.reference_id is not null then
    select t.id into v_match_id from public.transactions t
      where t.user_id = v_candidate.user_id and t.reference_id = v_candidate.reference_id
        and t.archived_at is null limit 1;
    if v_match_id is null then
      select c.approved_transaction_id into v_match_id from public.transaction_candidates c
        where c.user_id = v_candidate.user_id and c.reference_id = v_candidate.reference_id
          and c.id <> v_candidate.id and c.approved_transaction_id is not null limit 1;
    end if;
    if v_match_id is not null then
      update public.transaction_candidates set state = 'exact_duplicate', duplicate_of = v_match_id,
        warnings = warnings || jsonb_build_array('Exact transaction reference already exists.')
        where id = v_candidate.id;
      return 'exact_duplicate';
    end if;
  end if;

  select t.id into v_match_id from public.transactions t
    where t.user_id = v_candidate.user_id and t.archived_at is null and t.status = 'approved'
      and t.amount_minor = v_candidate.amount_minor
      and t.account_id = v_candidate.account_id
      and t.occurred_at::date between v_candidate.occurred_at::date - 1 and v_candidate.occurred_at::date + 1
      and lower(regexp_replace(coalesce(t.merchant,''), '[^[:alnum:]]+', '', 'g')) =
          lower(regexp_replace(coalesce(v_candidate.merchant,''), '[^[:alnum:]]+', '', 'g'))
      and coalesce(v_candidate.merchant,'') <> ''
    limit 1;
  if v_match_id is not null then
    v_state := 'possible_duplicate';
    update public.transaction_candidates set state = v_state, duplicate_of = v_match_id,
      warnings = warnings || jsonb_build_array('A transaction with a similar amount, date, account and merchant may already exist.')
      where id = v_candidate.id;
  else
    select c.id into v_pending_candidate from public.transaction_candidates c
      where c.user_id = v_candidate.user_id and c.id <> v_candidate.id
        and c.state in ('pending','needs_correction','possible_duplicate')
        and c.amount_minor = v_candidate.amount_minor and c.account_id is not distinct from v_candidate.account_id
        and c.occurred_at::date between v_candidate.occurred_at::date - 1 and v_candidate.occurred_at::date + 1
        and lower(regexp_replace(coalesce(c.merchant,''), '[^[:alnum:]]+', '', 'g')) =
            lower(regexp_replace(coalesce(v_candidate.merchant,''), '[^[:alnum:]]+', '', 'g'))
        and coalesce(v_candidate.merchant,'') <> ''
      limit 1;
    if v_pending_candidate is not null then
      v_state := 'possible_duplicate';
      update public.transaction_candidates set state = v_state,
        warnings = warnings || jsonb_build_array('Another unapproved imported record has a similar amount, date, account and merchant.')
        where id = v_candidate.id;
    else
      v_state := 'pending';
    end if;
  end if;
  return v_state;
end;
$$;
revoke all on function public.score_import_candidate(uuid) from public, anon, authenticated;
grant execute on function public.score_import_candidate(uuid) to service_role;

create or replace function public.approve_transaction_candidate(p_candidate_id uuid, p_values jsonb, p_confirm_possible_duplicate boolean default false)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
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
revoke all on function public.approve_transaction_candidate(uuid, jsonb, boolean) from public, anon;
grant execute on function public.approve_transaction_candidate(uuid, jsonb, boolean) to authenticated;

create or replace function public.reject_transaction_candidate(p_candidate_id uuid, p_reason text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_candidate public.transaction_candidates%rowtype;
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
revoke all on function public.reject_transaction_candidate(uuid, text) from public, anon;
grant execute on function public.reject_transaction_candidate(uuid, text) to authenticated;

-- Card statement lines are matched on exact reference first. Similar amount/date/
-- merchant matches are marked possible and require the user to confirm them.
create or replace function public.reconcile_card_statement(p_statement_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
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
revoke all on function public.reconcile_card_statement(uuid) from public, anon;
grant execute on function public.reconcile_card_statement(uuid) to authenticated;

create or replace function public.confirm_card_statement_match(p_statement_line_id uuid, p_transaction_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_line public.statement_transactions%rowtype; v_tx public.transactions%rowtype;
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
revoke all on function public.confirm_card_statement_match(uuid, uuid) from public, anon;
grant execute on function public.confirm_card_statement_match(uuid, uuid) to authenticated;

-- Creating the card and its balance account together avoids orphan accounts.
create or replace function public.create_credit_card(
  p_name text, p_issuer text, p_last_four text, p_credit_limit_minor bigint
) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_account uuid; v_card uuid;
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
revoke all on function public.create_credit_card(text,text,text,bigint) from public,anon;
grant execute on function public.create_credit_card(text,text,text,bigint) to authenticated;
