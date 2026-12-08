-- SpendWise core schema. Apply through Supabase migrations, never by editing prod manually.
create extension if not exists pgcrypto;

create type public.account_kind as enum ('cash', 'bank', 'upi', 'savings', 'credit_card', 'other');
create type public.transaction_kind as enum ('income', 'expense', 'transfer', 'refund', 'card_payment', 'fee', 'interest');
create type public.transaction_status as enum ('approved', 'pending', 'rejected');
create type public.transaction_source as enum ('manual', 'upi_screenshot', 'receipt', 'bank_statement', 'card_statement', 'integration', 'other');
create type public.candidate_state as enum ('pending', 'needs_correction', 'approved', 'rejected', 'possible_duplicate', 'exact_duplicate', 'failed_processing');

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text,
  currency char(3) not null default 'INR',
  country_code char(2) not null default 'IN',
  locale text not null default 'en-IN',
  timezone text not null default 'Asia/Kolkata',
  date_format text not null default 'dd/MM/yyyy',
  financial_month_start smallint not null default 1 check (financial_month_start between 1 and 28),
  theme text not null default 'dark' check (theme in ('dark', 'light', 'system')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.categories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 60),
  kind text not null default 'all' check (kind in ('all', 'income', 'expense', 'transfer')),
  color text,
  is_archived boolean not null default false,
  created_at timestamptz not null default now(),
  unique (user_id, name, kind),
  unique (id, user_id)
);

create table public.accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 80),
  type public.account_kind not null default 'bank',
  institution text,
  currency char(3) not null default 'INR',
  opening_balance_minor bigint not null default 0,
  masked_identifier text check (masked_identifier is null or masked_identifier !~ '[0-9]([^0-9]*[0-9]){4}'),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);

create table public.transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  amount_minor bigint not null check (amount_minor > 0),
  currency char(3) not null default 'INR',
  kind public.transaction_kind not null,
  status public.transaction_status not null default 'approved',
  source public.transaction_source not null default 'manual',
  merchant text,
  description text,
  occurred_at timestamptz not null,
  category_id uuid,
  account_id uuid not null,
  transfer_to_account_id uuid,
  reference_id text,
  idempotency_key text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  unique (id, user_id),
  foreign key (account_id, user_id) references public.accounts(id, user_id),
  foreign key (transfer_to_account_id, user_id) references public.accounts(id, user_id),
  foreign key (category_id, user_id) references public.categories(id, user_id) on delete set null (category_id),
  check ((kind = 'transfer' and account_id is not null and transfer_to_account_id is not null and account_id <> transfer_to_account_id) or (kind <> 'transfer' and transfer_to_account_id is null)),
  check (source <> 'manual' or status = 'approved'),
  unique (user_id, idempotency_key)
);
create index transactions_user_occurred_idx on public.transactions(user_id, occurred_at desc) where archived_at is null;
create index transactions_user_kind_date_idx on public.transactions(user_id, kind, occurred_at desc) where status = 'approved' and archived_at is null;
create unique index transactions_user_reference_idx on public.transactions(user_id, reference_id) where reference_id is not null;

-- Compact timezone-aware summaries keep dashboard math complete without loading
-- every transaction into the browser. End date is exclusive.
create or replace function public.get_period_summary(p_start date, p_end date)
returns table (kind text, category_id uuid, category_name text, local_day date, amount_minor numeric)
language sql stable security invoker set search_path = '' as $$
  select t.kind::text, t.category_id, coalesce(c.name, 'Uncategorized'),
         (t.occurred_at at time zone coalesce(p.timezone, 'Asia/Kolkata'))::date,
         sum(t.amount_minor)::numeric
  from public.transactions t
  left join public.categories c on c.id = t.category_id and c.user_id = t.user_id
  left join public.profiles p on p.id = t.user_id
  where t.user_id = auth.uid()
    and t.status = 'approved'
    and t.archived_at is null
    and (t.occurred_at at time zone coalesce(p.timezone, 'Asia/Kolkata'))::date >= p_start
    and (t.occurred_at at time zone coalesce(p.timezone, 'Asia/Kolkata'))::date < p_end
  group by t.kind, t.category_id, c.name, (t.occurred_at at time zone coalesce(p.timezone, 'Asia/Kolkata'))::date
$$;
revoke all on function public.get_period_summary(date, date) from public, anon;
grant execute on function public.get_period_summary(date, date) to authenticated;

create or replace function public.get_account_balances()
returns table (account_id uuid, balance_minor numeric)
language sql stable security invoker set search_path = '' as $$
  select a.id,
         (a.opening_balance_minor + coalesce(sum(case
           when t.id is null then 0
           when t.kind = 'transfer' and t.account_id = a.id then -t.amount_minor
           when t.kind = 'transfer' and t.transfer_to_account_id = a.id then t.amount_minor
           when t.account_id = a.id and t.kind in ('income', 'refund') then t.amount_minor
           when t.account_id = a.id and t.kind in ('expense', 'fee', 'interest', 'card_payment') then -t.amount_minor
           else 0 end), 0))::numeric
  from public.accounts a
  left join public.transactions t on t.user_id = a.user_id
    and (t.account_id = a.id or t.transfer_to_account_id = a.id)
    and t.status = 'approved' and t.archived_at is null
  where a.user_id = auth.uid() and a.is_active
  group by a.id
$$;
revoke all on function public.get_account_balances() from public, anon;
grant execute on function public.get_account_balances() to authenticated;

create table public.transaction_candidates (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  state public.candidate_state not null default 'pending',
  source public.transaction_source not null,
  amount_minor bigint check (amount_minor > 0),
  currency char(3),
  kind public.transaction_kind,
  merchant text,
  occurred_at timestamptz,
  category_id uuid,
  account_id uuid,
  reference_id text,
  source_document_path text,
  extraction jsonb not null default '{}'::jsonb,
  field_confidence jsonb not null default '{}'::jsonb,
  warnings jsonb not null default '[]'::jsonb,
  duplicate_of uuid,
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (account_id, user_id) references public.accounts(id, user_id),
  foreign key (category_id, user_id) references public.categories(id, user_id) on delete set null (category_id),
  foreign key (duplicate_of, user_id) references public.transactions(id, user_id) on delete set null (duplicate_of),
  unique (user_id, idempotency_key),
  unique (id, user_id)
);
create index candidates_user_state_created_idx on public.transaction_candidates(user_id, state, created_at desc);

create table public.transaction_audit_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  transaction_id uuid,
  candidate_id uuid,
  action text not null,
  before_data jsonb,
  after_data jsonb,
  actor_id uuid not null default auth.uid() references auth.users(id),
  created_at timestamptz not null default now(),
  foreign key (transaction_id, user_id) references public.transactions(id, user_id) on delete set null (transaction_id),
  foreign key (candidate_id, user_id) references public.transaction_candidates(id, user_id) on delete set null (candidate_id)
);

create table public.budgets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 80),
  amount_minor bigint not null check (amount_minor > 0),
  category_id uuid,
  period_start date not null,
  period_end date not null,
  created_at timestamptz not null default now(),
  check (period_end >= period_start),
  foreign key (category_id, user_id) references public.categories(id, user_id) on delete set null (category_id)
);

create table public.savings_goals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  target_amount_minor bigint not null check (target_amount_minor > 0),
  target_date date,
  state text not null default 'active' check (state in ('active', 'paused', 'complete')),
  created_at timestamptz not null default now(),
  unique (id, user_id)
);
create table public.goal_contributions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  goal_id uuid not null,
  amount_minor bigint not null check (amount_minor > 0),
  contributed_at timestamptz not null default now(),
  note text,
  foreign key (goal_id, user_id) references public.savings_goals(id, user_id) on delete cascade
);

create table public.credit_cards (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  nickname text not null,
  issuer text,
  network text,
  masked_number text check (masked_number is null or masked_number ~ '^[*xX•· ]*[0-9]{4}$'),
  credit_limit_minor bigint check (credit_limit_minor is null or credit_limit_minor >= 0),
  billing_cycle_day smallint check (billing_cycle_day between 1 and 31),
  due_day smallint check (due_day between 1 and 31),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table public.monthly_reports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  period_start date not null,
  period_end date not null,
  status text not null default 'generated' check (status in ('queued', 'generated', 'failed')),
  report_data jsonb not null default '{}'::jsonb,
  generated_at timestamptz not null default now(),
  unique (user_id, period_start, period_end)
);

-- Ownership checks are applied on every user-owned table. Sensitive imported rows
-- can only be approved by an authenticated server-side operation in a later phase.
do $$
declare tbl text;
begin
  foreach tbl in array array['categories','accounts','transactions','transaction_candidates','transaction_audit_logs','budgets','savings_goals','goal_contributions','credit_cards','monthly_reports'] loop
    execute format('alter table public.%I enable row level security', tbl);
    execute format('create policy %I on public.%I for select to authenticated using (user_id = auth.uid())', tbl || '_select_own', tbl);
    execute format('create policy %I on public.%I for insert to authenticated with check (user_id = auth.uid())', tbl || '_insert_own', tbl);
    execute format('create policy %I on public.%I for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid())', tbl || '_update_own', tbl);
    execute format('create policy %I on public.%I for delete to authenticated using (user_id = auth.uid())', tbl || '_delete_own', tbl);
  end loop;
end $$;

alter table public.profiles enable row level security;

-- Prevent clients from creating imported transactions directly; those rows must be
-- promoted from a reviewed candidate by a trusted, atomic backend operation.
create policy transactions_manual_insert_only on public.transactions for insert to authenticated
  with check (user_id = auth.uid() and source = 'manual' and status = 'approved');
drop policy transactions_insert_own on public.transactions;
drop policy transactions_update_own on public.transactions;
create policy transactions_update_manual_own on public.transactions for update to authenticated
  using (user_id = auth.uid() and source = 'manual' and status = 'approved' and archived_at is null)
  with check (user_id = auth.uid() and source = 'manual' and status = 'approved');
drop policy transactions_delete_own on public.transactions;

-- Audit records are append-only from the browser's point of view. Every edit to
-- approved transaction history is recorded atomically by this database trigger.
drop policy transaction_audit_logs_insert_own on public.transaction_audit_logs;
drop policy transaction_audit_logs_update_own on public.transaction_audit_logs;
drop policy transaction_audit_logs_delete_own on public.transaction_audit_logs;
create or replace function public.audit_transaction_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.transaction_audit_logs (user_id, transaction_id, action, before_data, after_data, actor_id)
  values (new.user_id, new.id, 'updated', to_jsonb(old), to_jsonb(new), coalesce(auth.uid(), new.user_id));
  return new;
end;
$$;
create or replace function public.guard_transaction_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.id is distinct from old.id or new.user_id is distinct from old.user_id
     or new.created_at is distinct from old.created_at or new.source is distinct from old.source
     or new.status is distinct from old.status or new.reference_id is distinct from old.reference_id then
    raise exception 'Protected transaction fields cannot be changed';
  end if;
  new.updated_at := now();
  return new;
end;
$$;
create trigger transactions_guard_update before update on public.transactions
  for each row execute procedure public.guard_transaction_update();
create trigger transactions_audit_update after update on public.transactions
  for each row execute procedure public.audit_transaction_change();
revoke all on function public.audit_transaction_change() from public, anon, authenticated;

create policy profiles_select_own on public.profiles for select to authenticated using (id = auth.uid());
create policy profiles_insert_own on public.profiles for insert to authenticated with check (id = auth.uid());
create policy profiles_update_own on public.profiles for update to authenticated using (id = auth.uid()) with check (id = auth.uid());
create policy profiles_delete_own on public.profiles for delete to authenticated using (id = auth.uid());

-- Default profile, category palette and a cash account are created for each signup.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name) values (new.id, coalesce(new.raw_user_meta_data ->> 'display_name', ''));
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
create trigger on_auth_user_created after insert on auth.users for each row execute procedure public.handle_new_user();

-- Private storage is split into purpose-specific buckets. Per-object ownership is
-- enforced by the first path segment, which must equal auth.uid().
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('receipts', 'receipts', false, 15728640, array['image/jpeg','image/png','image/webp','application/pdf']),
  ('statements', 'statements', false, 26214400, array['image/jpeg','image/png','image/webp','application/pdf','text/csv'])
on conflict (id) do nothing;
create policy receipts_read_own on storage.objects for select to authenticated using (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);
create policy receipts_upload_own on storage.objects for insert to authenticated with check (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);
create policy receipts_update_own on storage.objects for update to authenticated using (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text) with check (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);
create policy receipts_delete_own on storage.objects for delete to authenticated using (bucket_id = 'receipts' and (storage.foldername(name))[1] = auth.uid()::text);
create policy statements_read_own on storage.objects for select to authenticated using (bucket_id = 'statements' and (storage.foldername(name))[1] = auth.uid()::text);
create policy statements_upload_own on storage.objects for insert to authenticated with check (bucket_id = 'statements' and (storage.foldername(name))[1] = auth.uid()::text);
create policy statements_update_own on storage.objects for update to authenticated using (bucket_id = 'statements' and (storage.foldername(name))[1] = auth.uid()::text) with check (bucket_id = 'statements' and (storage.foldername(name))[1] = auth.uid()::text);
create policy statements_delete_own on storage.objects for delete to authenticated using (bucket_id = 'statements' and (storage.foldername(name))[1] = auth.uid()::text);

revoke all on function public.handle_new_user() from public, anon, authenticated;
