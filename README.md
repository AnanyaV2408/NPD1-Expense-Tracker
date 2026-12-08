# SpendWise

SpendWise is a private personal finance workspace built with React, TypeScript, Vite and Supabase. It supports authentication, approved manual transactions, budgets, accounts, secure imports, review-first transaction approval, bank statement parsing and credit card statement reconciliation.

## Local setup

Requirements: Node.js 20+, npm and a Supabase project.

1. Copy `.env.example` to `.env` and set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`. The latter can be the project's publishable or legacy anon key. Never put a service-role or secret key in a `VITE_` variable.
2. Apply the SQL files in `supabase/migrations` in filename order. They create `public.transactions`, import/review tables, the private `receipts` and `statements` buckets, and the protected RPCs.
3. Deploy the `process-import` Edge Function. Configure `GOOGLE_CLOUD_VISION_API_KEY` and `SPENDWISE_ALLOWED_ORIGINS` as Edge Function secrets. The function also needs Supabase's server-side secret/service role key supplied by the Edge Functions environment; do not expose it to the browser.
4. Run `npm install`, `npm run dev`, and create a SpendWise account.

With the Supabase CLI installed and the project linked, the deployment commands are:

```powershell
supabase db push
supabase secrets set GOOGLE_CLOUD_VISION_API_KEY=YOUR_GOOGLE_VISION_KEY SPENDWISE_ALLOWED_ORIGINS=http://localhost:5173
supabase functions deploy process-import
```

For a deployed app, add its exact origin to `SPENDWISE_ALLOWED_ORIGINS` (comma separated). The OCR provider key stays server side. If it is not configured, image imports fail closed with `ocr_provider_not_configured`; CSV statement imports do not use the OCR provider.

## Import workflow

- UPI screenshots and receipts accept JPG, PNG or WebP up to 15 MB. After the user accepts the OCR notice, the private image is sent to Google Cloud Vision. OCR text is parsed in memory and is not stored; normalized fields, confidence, warnings and the private source path are saved for review.
- Bank and card statements accept UTF-8 CSV up to 25 MB. Supported headers include date, description/narration, debit and/or credit (or a signed amount and type), and an optional reference. Unknown, malformed or ambiguous values stay visible for correction.
- Storage paths must start with the authenticated user's ID. The Edge Function validates ownership, object bytes, allowed file type and size, and generates a SHA-256 import identity. Repeated processing uses unique job/line keys.
- Imported candidates do not affect balances before approval. The review RPC locks each candidate, validates ownership and completed payment status, inserts the transaction with a candidate idempotency key, updates the candidate, links card statement lines when appropriate, and records an audit row atomically. Repeated approval returns the already-created transaction.
- Exact references are marked duplicate. Similar amount/date/merchant/account matches are signals only and need explicit confirmation. Rejections are idempotent.
- Credit card creation also creates its linked balance account in one RPC. Card statements reconcile exact references automatically, show possible matches for user confirmation, and send unmatched purchases/fees/refunds to the review queue. Card payments are excluded from spending totals.

## Accounting and privacy

Amounts are positive integer minor units (paise for INR); business calculations use `BigInt`. Transaction kind determines accounting meaning. Approved income contributes to income; approved expense, fee and interest contribute to expenditure; refunds reduce expenditure. Transfers and card payment settlements do not count as income or expenditure.

RLS scopes user-owned records by `auth.uid()`. Storage buckets are private and their policies scope object paths to the user ID. The browser uses only the public Supabase key. No bank credentials, PINs, CVVs or full card numbers are collected. The card setup stores only a nickname, issuer and final four digits.

## Checks

```powershell
npm test
npm run build
```

The local suite covers exact money conversion and deterministic CSV/OCR normalization. Applying migrations and deploying the Edge Function still require a linked Supabase project. This workspace currently has no remote project linked, so live schema-cache refresh, database migration execution, provider credentials and Edge Function deployment have not been verified here.
