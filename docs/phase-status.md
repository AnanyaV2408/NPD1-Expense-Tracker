# SpendWise phase status

## Delivered in this workspace

- React, TypeScript and Vite web app with custom `public.users` + `public.user_sessions` table authentication (salted Argon2id via the `auth` Edge Function) and RLS-scoped finance data via `public.current_user_id()`.
- Versioned core finance migration plus secure import, candidate review, approval/rejection, and card statement reconciliation migration.
- Private receipt/statement uploads with user-scoped object paths, content validation, size caps, SHA-256 job identity and retry-safe job/line keys.
- Server-side image OCR through Google Cloud Vision and deterministic parsing for receipt/UPI fields; OCR text stays in memory and is not persisted.
- Deterministic UTF-8 CSV parsing for bank and card statements, integer-paise amount conversion, date validation, normalized line fingerprints, field confidence and correction warnings.
- Strong reference duplicate detection and possible duplicate signals across existing approved transactions and other pending imports.
- Review UI for editing imported fields, viewing short-lived signed source documents, approving with explicit payment status and rejecting with an idempotent RPC.
- Candidate approval is a row-locked database function with owner checks, candidate idempotency, explicit possible-duplicate confirmation, audit logging and atomic candidate/transaction updates.
- Credit card setup creates its associated account atomically. Card statements auto-match exact references, surface possible matches for user confirmation, and route unmatched purchases/fees/refunds through transaction review.
- Import, review and credit-card modules are exposed in the navigation only after the implementation was added.
- Integer-paise parsing and `BigInt` arithmetic for financial totals and balances.

## Verification

- `npm test`: 13 unit tests passed, covering accounting arithmetic, CSV/date/amount parsing, deterministic direction and OCR field normalization.
- `npm run build`: passed. Vite warns that the main JavaScript chunk is about 864 kB minified.
- Supabase CLI, Deno CLI and psql are not installed in this workspace, and no remote Supabase project is linked. Migration execution, database function compilation, Storage policies, Edge Function deployment, provider credentials and schema-cache refresh still need verification in the target project.

## Configuration and privacy

- Browser configuration only uses the Supabase project URL and publishable/anon key.
- Edge Function secrets require `GOOGLE_CLOUD_VISION_API_KEY` and an exact `SPENDWISE_ALLOWED_ORIGINS` allowlist. Supabase's server-side service key is read only inside the Edge Function runtime.
- Image upload includes an explicit notice that images are sent to Google Cloud Vision for OCR. OCR text is not stored.
- No bank credentials, PINs, CVVs or full card numbers are requested or saved.
- Apply all three SQL migrations in order before running the UI against a project. Deploy `auth`, `storage-access`, and `process-import` with `--no-verify-jwt` (each function validates `x-session-token` against `public.user_sessions`).

## Follow-up

- Link a Supabase project and apply migrations, then validate the schema cache and run authenticated end-to-end import/review/reconciliation flows.
- Deploy with a Google Vision key and production frontend origin allowlist.
- Consider code splitting to reduce the current Vite bundle warning.
