import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import { Activity, Archive, ArrowDownLeft, ArrowLeftRight, ArrowUpRight, BarChart3, Bell, CalendarDays, Check, ChevronDown, CircleHelp, CreditCard, Download, FileUp, Flag, LayoutDashboard, LogOut, Menu, Pencil, Plus, Search, Settings, ShieldCheck, Sparkles, Wallet, X } from 'lucide-react'
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis } from 'recharts'
import { formatINR, parseRupeesToPaise, summarizeEntries } from './lib/money'
import { restoreTableSession, signInWithTable, signOutFromTable, signUpWithTable, type AuthSession } from './lib/auth'
import { hasSupabaseConfig, supabase } from './lib/supabase'
import type { Account, Budget, Category, Transaction, TransactionKind } from './types'
import ImportPage from './components/ImportPage'
import ReviewQueue, { type Candidate } from './components/ReviewQueue'
import CreditCardsPage, { type CreditCardRow } from './components/CreditCardsPage'

type Page = 'Overview' | 'Transactions' | 'Import Transactions' | 'Review Queue' | 'Budgets' | 'Analytics & Reports' | 'Savings Goals' | 'Accounts' | 'Credit Cards' | 'Settings'
const navigation: { label: Page; icon: typeof LayoutDashboard }[] = [
  { label: 'Overview', icon: LayoutDashboard }, { label: 'Transactions', icon: ArrowLeftRight }, { label: 'Import Transactions', icon: FileUp }, { label: 'Review Queue', icon: Check },
  { label: 'Budgets', icon: Wallet }, { label: 'Analytics & Reports', icon: BarChart3 }, { label: 'Savings Goals', icon: Flag },
  { label: 'Accounts', icon: CreditCard }, { label: 'Credit Cards', icon: Activity }, { label: 'Settings', icon: Settings },
]
const dateNow = new Date()
const monthFirst = new Date(dateNow.getFullYear(), dateNow.getMonth(), 1)
const nextMonth = new Date(dateNow.getFullYear(), dateNow.getMonth() + 1, 1)
const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const monthStart = monthFirst.toISOString()
const monthEnd = nextMonth.toISOString()
type MonthRow = { kind: string; category_id: string | null; category_name: string; local_day: string; amount_minor: number | string }
function budgetSpend(rows: MonthRow[], categoryId: string | null) {
  return rows.reduce((sum, row) => {
    if (categoryId && row.category_id !== categoryId) return sum
    const amount = BigInt(row.amount_minor)
    if (row.kind === 'expense' || row.kind === 'fee' || row.kind === 'interest') return sum + amount
    if (row.kind === 'refund') return sum - amount
    return sum
  }, 0n)
}

export default function App() {
  const [session, setSession] = useState<AuthSession | null>(null)
  const [authReady, setAuthReady] = useState(false)
  const [page, setPage] = useState<Page>('Overview')
  const [transactions, setTransactions] = useState<Transaction[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [accountBalances, setAccountBalances] = useState<Record<string, number | string>>({})
  const [budgets, setBudgets] = useState<Budget[]>([])
  const [monthRows, setMonthRows] = useState<MonthRow[]>([])
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [cards, setCards] = useState<CreditCardRow[]>([])
  const [dataVersion, setDataVersion] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [modal, setModal] = useState(false)
  const [editingTransaction, setEditingTransaction] = useState<Transaction | null>(null)
  const [accountModal, setAccountModal] = useState(false)
  const [budgetModal, setBudgetModal] = useState(false)
  const [mobileMenu, setMobileMenu] = useState(false)
  const [search, setSearch] = useState('')
  const [kindFilter, setKindFilter] = useState('all')

  useEffect(() => {
    let active = true
    if (!supabase) { setAuthReady(true); return }
    void restoreTableSession().then(restored => {
      if (!active) return
      setSession(restored)
      setAuthReady(true)
    })
    return () => { active = false }
  }, [])

  const loadData = useCallback(async () => {
    if (!supabase || !session) return
    setLoading(true); setError('')
    const [tx, cats, accts, bud, cands, summary, balances, cardsResult] = await Promise.all([
      supabase.from('transactions').select('id,amount_minor,currency,kind,status,merchant,description,occurred_at,category_id,account_id,transfer_to_account_id,source,categories(name,color),accounts(name,type)').eq('status', 'approved').is('archived_at', null).order('occurred_at', { ascending: false }).limit(250),
      supabase.from('categories').select('id,name,kind,color').order('name'),
      supabase.from('accounts').select('id,name,type,currency,opening_balance_minor').eq('is_active', true).order('name'),
      supabase.from('budgets').select('id,name,amount_minor,category_id,period_start,period_end').lte('period_start', dayKey(dateNow)).gte('period_end', dayKey(dateNow)),
      supabase.from('transaction_candidates').select('id,state,amount_minor,currency,kind,merchant,description,occurred_at,account_id,transfer_to_account_id,category_id,reference_id,payment_status,direction,source,source_document_path,extraction,field_confidence,warnings,duplicate_of,created_at').in('state', ['pending', 'needs_correction', 'possible_duplicate']).order('created_at', { ascending: false }).limit(100),
      supabase.rpc('get_period_summary', { p_start: dayKey(monthFirst), p_end: dayKey(nextMonth) }),
      supabase.rpc('get_account_balances'),
      supabase.from('credit_cards').select('id,nickname,issuer,masked_number,credit_limit_minor,account_id').eq('is_active', true).order('created_at', { ascending: false }),
    ])
    const failure = tx.error ?? cats.error ?? accts.error ?? bud.error ?? cands.error ?? summary.error ?? balances.error ?? cardsResult.error
    if (failure) setError(failure.message)
    setTransactions((tx.data ?? []) as unknown as Transaction[])
    setCategories((cats.data ?? []) as Category[])
    setAccounts((accts.data ?? []) as Account[])
    setBudgets((bud.data ?? []) as Budget[])
    setCandidates((cands.data ?? []) as unknown as Candidate[])
    setCards((cardsResult.data ?? []) as CreditCardRow[])
    setMonthRows((summary.data ?? []) as MonthRow[])
    setAccountBalances(Object.fromEntries((balances.data ?? []).map((row: { account_id: string; balance_minor: number | string }) => [row.account_id, row.balance_minor])) as Record<string, number | string>)
    setDataVersion(value => value + 1)
    setLoading(false)
  }, [session])

  useEffect(() => { void loadData() }, [loadData])

  const totals = useMemo(() => summarizeEntries(monthRows.map(row => ({ kind: row.kind, amount_minor: BigInt(row.amount_minor), status: 'approved' })),), [monthRows])
  const filtered = useMemo(() => transactions.filter(t => {
    const phrase = `${t.merchant ?? ''} ${t.description ?? ''} ${t.categories?.name ?? ''}`.toLowerCase()
    return phrase.includes(search.toLowerCase()) && (kindFilter === 'all' || t.kind === kindFilter)
  }), [transactions, search, kindFilter])
  const chartData = useMemo(() => Array.from({ length: dateNow.getDate() }, (_, i) => {
    const date = new Date(dateNow.getFullYear(), dateNow.getMonth(), i + 1)
    const key = dayKey(date)
    const daily = monthRows.filter(t => t.local_day === key).reduce((sum, t) => sum + (t.kind === 'expense' || t.kind === 'fee' || t.kind === 'interest' ? BigInt(t.amount_minor) : t.kind === 'refund' ? -BigInt(t.amount_minor) : 0n), 0n)
    return { label: date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }), amount: Number(daily) / 100 }
  }), [monthRows])

  async function addTransaction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!supabase || !session) return
    const form = new FormData(event.currentTarget)
    const amount = parseRupeesToPaise(String(form.get('amount') ?? ''))
    if (!amount) { setError('Enter an amount greater than zero with up to two decimal places.'); return }
    const kind = String(form.get('kind')) as TransactionKind
    const payload = { user_id: session.user.id, amount_minor: amount.toString(), currency: 'INR', kind, status: 'approved', source: 'manual', occurred_at: new Date(`${form.get('date')}T12:00:00`).toISOString(), merchant: String(form.get('merchant') || '').trim() || null, description: String(form.get('description') || '').trim() || null, category_id: String(form.get('category') || '') || null, account_id: String(form.get('account') || '') || null, transfer_to_account_id: kind === 'transfer' ? String(form.get('transferTo') || '') || null : null }
    const result = editingTransaction
      ? await supabase.from('transactions').update(payload).eq('id', editingTransaction.id).eq('source', 'manual')
      : await supabase.from('transactions').insert(payload)
    if (result.error) { setError(result.error.message); return }
    setModal(false); setEditingTransaction(null); setError(''); await loadData()
  }

  async function archiveTransaction(transaction: Transaction) {
    if (!supabase || transaction.source !== 'manual') return
    const { error: updateError } = await supabase.from('transactions').update({ archived_at: new Date().toISOString() }).eq('id', transaction.id).eq('source', 'manual')
    if (updateError) { setError(updateError.message); return }
    await loadData()
  }

  function openNewTransaction() { setEditingTransaction(null); setModal(true) }
  function openEditTransaction(transaction: Transaction) { setEditingTransaction(transaction); setModal(true) }

  async function addAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!supabase || !session) return
    const form = new FormData(event.currentTarget)
    const opening = String(form.get('opening') || '').trim() ? parseRupeesToPaise(String(form.get('opening'))) : 0
    if (opening === null) { setError('Enter a valid opening balance with up to two decimal places.'); return }
    const { error: insertError } = await supabase.from('accounts').insert({ user_id: session.user.id, name: String(form.get('name')).trim(), type: String(form.get('type')), institution: String(form.get('institution') || '').trim() || null, currency: 'INR', opening_balance_minor: opening.toString() })
    if (insertError) { setError(insertError.message); return }
    setAccountModal(false); setError(''); await loadData()
  }

  async function addBudget(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!supabase || !session) return
    const form = new FormData(event.currentTarget)
    const amount = parseRupeesToPaise(String(form.get('amount') || ''))
    if (!amount) { setError('Enter a budget greater than zero with up to two decimal places.'); return }
    const { error: insertError } = await supabase.from('budgets').insert({ user_id: session.user.id, name: String(form.get('name')).trim(), amount_minor: amount.toString(), category_id: String(form.get('category') || '') || null, period_start: dayKey(monthFirst), period_end: dayKey(new Date(dateNow.getFullYear(), dateNow.getMonth() + 1, 0)) })
    if (insertError) { setError(insertError.message); return }
    setBudgetModal(false); setError(''); await loadData()
  }

  async function handleSignOut() {
    await signOutFromTable()
    setSession(null)
    setTransactions([])
    setCategories([])
    setAccounts([])
    setAccountBalances({})
    setBudgets([])
    setMonthRows([])
    setCandidates([])
    setCards([])
    setError('')
    setPage('Overview')
  }

  if (!authReady) return <div className="loading-screen"><span className="loader" /> Opening your workspace…</div>
  if (!hasSupabaseConfig) return <SetupScreen />
  if (!session) return <AuthScreen onAuthenticated={setSession} />

  const displayName = session.user.display_name || session.user.email.split('@')[0] || 'there'
  return <div className="app-shell">
    <aside className={`sidebar ${mobileMenu ? 'open' : ''}`}>
      <div className="brand"><div className="brand-mark"><Activity size={19} strokeWidth={2.5} /></div><span>spendwise</span><button className="mobile-close icon-button" onClick={() => setMobileMenu(false)} aria-label="Close menu"><X size={18} /></button></div>
      <div className="workspace-tag"><span className="live-dot" /> PERSONAL SPACE <ChevronDown size={13} /></div>
      <nav className="main-nav">{navigation.map(({ label, icon: Icon }) => <button key={label} className={`nav-item ${page === label ? 'active' : ''}`} onClick={() => { setPage(label); setMobileMenu(false) }}><Icon size={17} strokeWidth={1.9} /><span>{label}</span>{label === 'Review Queue' && candidates.length > 0 && <span className="nav-count">{candidates.length}</span>}</button>)}</nav>
      <div className="sidebar-bottom"><div className="plan-card"><div className="plan-icon"><Sparkles size={15} /></div><div><strong>Your money, in focus</strong><p>Every small step adds up.</p></div></div><div className="user-block"><div className="avatar">{displayName.slice(0, 1).toUpperCase()}</div><div className="user-details"><strong>{displayName}</strong><span>Personal account</span></div><button className="icon-button" title="Sign out" onClick={() => void handleSignOut()}><LogOut size={16} /></button></div></div>
    </aside>
    {mobileMenu && <button className="scrim" aria-label="Close navigation" onClick={() => setMobileMenu(false)} />}
    <main className="main-area">
      <header className="topbar"><div className="topbar-left"><button className="mobile-menu icon-button" onClick={() => setMobileMenu(true)} aria-label="Open menu"><Menu size={20} /></button><span className="breadcrumb">Workspace</span><span className="crumb-separator">/</span><strong>{page}</strong></div><div className="topbar-actions"><div className="period-select"><CalendarDays size={15} /><span>{dateNow.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}</span><ChevronDown size={14} /></div><button className="icon-button notification" aria-label="Notifications not configured" title="Notifications are not configured" disabled><Bell size={18} /></button><div className="top-avatar">{displayName.slice(0, 1).toUpperCase()}</div></div></header>
      <div className="page-content">
        {error && <div className="error-banner"><ShieldCheck size={16} /><span>{error}</span><button className="icon-button" onClick={() => setError('')}><X size={15} /></button></div>}
        {loading && <div className="sync-strip"><span className="loader small" /> Syncing your financial data…</div>}
        {page === 'Overview' && <Dashboard displayName={displayName} totals={totals} transactions={transactions} monthRows={monthRows} chartData={chartData} budgets={budgets} onAdd={openNewTransaction} onEdit={openEditTransaction} onArchive={archiveTransaction} onNavigate={setPage} />}
        {page === 'Transactions' && <TransactionsPage items={filtered} search={search} setSearch={setSearch} kindFilter={kindFilter} setKindFilter={setKindFilter} onAdd={openNewTransaction} onEdit={openEditTransaction} onArchive={archiveTransaction} />}
        {page === 'Import Transactions' && supabase && <ImportPage client={supabase} accounts={accounts} cards={cards} onComplete={() => void loadData()} />}
        {page === 'Review Queue' && supabase && <ReviewQueue client={supabase} candidates={candidates} accounts={accounts} categories={categories} onChanged={() => void loadData()} />}
        {page === 'Budgets' && <BudgetsPage budgets={budgets} rows={monthRows} onAdd={() => setBudgetModal(true)} />}
        {page === 'Analytics & Reports' && <AnalyticsPage totals={totals} rows={monthRows} />}
        {page === 'Savings Goals' && <ComingSoon title="Savings goals" detail="Create goals and record contributions in a future phase." icon={<Flag />} />}
        {page === 'Accounts' && <AccountsPage accounts={accounts} balances={accountBalances} onAdd={() => setAccountModal(true)} />}
        {page === 'Credit Cards' && supabase && <CreditCardsPage client={supabase} cards={cards} transactions={transactions} onImport={() => setPage('Import Transactions')} onRefresh={() => void loadData()} refreshToken={dataVersion} />}
        {page === 'Settings' && <SettingsPage email={session.user.email} />}
      </div>
    </main>
    {modal && <TransactionModal key={editingTransaction?.id ?? 'new-transaction'} initial={editingTransaction} categories={categories} accounts={accounts} onClose={() => { setModal(false); setEditingTransaction(null) }} onSubmit={addTransaction} />}
    {accountModal && <AccountModal onClose={() => setAccountModal(false)} onSubmit={addAccount} />}
    {budgetModal && <BudgetModal categories={categories} onClose={() => setBudgetModal(false)} onSubmit={addBudget} />}
  </div>
}

function SetupScreen() { return <div className="setup-wrap"><div className="setup-card"><div className="brand setup-brand"><div className="brand-mark"><Activity size={19} /></div><span>spendwise</span></div><div className="setup-icon"><ShieldCheck size={24} /></div><p className="eyebrow">SECURE WORKSPACE SETUP</p><h1>Connect your private finance workspace</h1><p className="setup-copy">SpendWise stores financial records in your own Supabase project. Add the project URL and anon key to <code>.env</code> to continue. Private keys are never needed in the browser.</p><div className="setup-steps"><span><b>1</b> Create a Supabase project</span><span><b>2</b> Apply <code>supabase/migrations</code></span><span><b>3</b> Set the two <code>VITE_SUPABASE_*</code> values</span></div><div className="setup-note"><ShieldCheck size={16} /> No sample financial data is loaded.</div></div></div> }

function AuthScreen({ onAuthenticated }: { onAuthenticated: (session: AuthSession) => void }) {
  const [mode, setMode] = useState<'signin' | 'signup'>('signin'); const [error, setError] = useState(''); const [busy, setBusy] = useState(false)
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError(''); setBusy(true)
    const f = new FormData(e.currentTarget); const email = String(f.get('email')); const password = String(f.get('password'))
    try {
      const next = mode === 'signin' ? await signInWithTable(email, password) : await signUpWithTable(String(f.get('name')), email, password)
      onAuthenticated(next)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.')
    } finally {
      setBusy(false)
    }
  }
  return <div className="auth-wrap"><div className="auth-visual"><div className="auth-brand"><div className="brand-mark"><Activity size={19} /></div><span>spendwise</span></div><div className="auth-message"><span className="eyebrow">A CLEARER VIEW OF YOUR MONEY</span><h1>Feel good about<br />where it goes.</h1><p>Your financial picture, thoughtfully brought together.</p><div className="auth-orbit"><div className="orbit-ring ring-one"/><div className="orbit-ring ring-two"/><div className="orbit-center"><Activity size={26}/></div><span className="orbit-chip chip-a">₹</span><span className="orbit-chip chip-b"><ArrowDownLeft size={15}/></span><span className="orbit-chip chip-c"><BarChart3 size={15}/></span></div></div><div className="auth-foot">PRIVATE BY DESIGN <span>·</span> YOUR DATA, YOUR CALL</div></div><div className="auth-panel"><div className="auth-form-wrap"><p className="eyebrow">WELCOME {mode === 'signin' ? 'BACK' : 'TO SPENDWISE'}</p><h2>{mode === 'signin' ? 'Sign in to your account' : 'Create your account'}</h2><p className="muted">{mode === 'signin' ? 'Your financial overview is waiting.' : 'Start with a secure, private workspace.'}</p><form onSubmit={submit} className="auth-form">{mode === 'signup' && <label>Your name<input name="name" autoComplete="name" required placeholder="How should we greet you?" /></label>}<label>Email address<input type="email" name="email" required autoComplete="email" placeholder="you@example.com" /></label><label>Password<input type="password" name="password" minLength={8} required autoComplete={mode === 'signin' ? 'current-password' : 'new-password'} placeholder="At least 8 characters" /></label>{error && <div className="form-error">{error}</div>}<button className="primary-button full" disabled={busy}>{busy ? 'Please wait…' : mode === 'signin' ? 'Sign in' : 'Create account'} <ArrowUpRight size={16}/></button></form><p className="auth-switch">{mode === 'signin' ? 'New to SpendWise?' : 'Already have an account?'} <button onClick={() => { setMode(mode === 'signin' ? 'signup' : 'signin'); setError('') }}>{mode === 'signin' ? 'Create an account' : 'Sign in'}</button></p><p className="privacy-note"><ShieldCheck size={14}/> Credentials are stored in your Supabase users table with salted Argon2id hashing.</p></div></div></div>
}

function Dashboard({ displayName, totals, transactions, monthRows, chartData, budgets, onAdd, onEdit, onArchive, onNavigate }: { displayName: string; totals: { income: bigint; expenses: bigint }; transactions: Transaction[]; monthRows: MonthRow[]; chartData: { label: string; amount: number }[]; budgets: Budget[]; onAdd: () => void; onEdit: (t: Transaction) => void; onArchive: (t: Transaction) => void; onNavigate: (p: Page) => void }) {
  const net = totals.income - totals.expenses
  const monthLabel = dateNow.toLocaleDateString('en-IN', { month: 'long' })
  const recent = transactions.slice(0, 5)
  const totalBudget = budgets.reduce((s, b) => s + BigInt(b.amount_minor), 0n)
  return <>
    <div className="welcome-row"><div><p className="eyebrow">{dateNow.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).toUpperCase()}</p><h1>Good day, {displayName}<span className="greeting-dot">.</span></h1><p className="muted">Here’s how your money is moving this month.</p></div><button className="primary-button" onClick={onAdd}><Plus size={17}/> Add transaction</button></div>
    <div className="stats-grid"><StatCard title="Income this month" value={formatINR(totals.income)} icon={<ArrowDownLeft size={17}/>} tone="green" note={`${monthLabel} to date`} /><StatCard title="Spent this month" value={formatINR(totals.expenses)} icon={<ArrowUpRight size={17}/>} tone="orange" note="Approved transactions" /><StatCard title="Net cash flow" value={formatINR(net)} icon={<Activity size={17}/>} tone="blue" note="Income minus expenses" /><StatCard title="Monthly budgets" value={totalBudget > 0n ? formatINR(totalBudget) : 'Not set'} icon={<Wallet size={17}/>} tone="violet" note={budgets.length ? `${budgets.length} active ${budgets.length === 1 ? 'budget' : 'budgets'}` : 'Plan your monthly spend'} /></div>
    <div className="dashboard-grid"><section className="panel spend-panel"><div className="panel-heading"><div><h2>Spending rhythm</h2><p>Approved expenses through {monthLabel}</p></div><button className="subtle-button" onClick={() => onNavigate('Analytics & Reports')}>View reports <ArrowUpRight size={14}/></button></div>{totals.expenses === 0n ? <div className="chart-empty"><div className="empty-graphic"><Activity size={24}/></div><strong>Your month starts here</strong><span>Once you add approved expenses, your daily rhythm will appear here.</span></div> : <div className="chart-area"><div className="chart-summary"><span className="chart-amount">{formatINR(totals.expenses)}</span><span className="chart-legend"><i/> Spent this month</span></div><ResponsiveContainer width="100%" height={210}><AreaChart data={chartData} margin={{ left: 4, right: 10, top: 12, bottom: 0 }}><defs><linearGradient id="spendGradient" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#b8ec74" stopOpacity={0.2}/><stop offset="100%" stopColor="#b8ec74" stopOpacity={0}/></linearGradient></defs><CartesianGrid vertical={false} stroke="#272a25" strokeDasharray="4 5"/><XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: '#73766f', fontSize: 11 }} dy={10}/><Tooltip contentStyle={{ background: '#20231e', border: '1px solid #383b34', borderRadius: 10, color: '#f3f3ed' }} formatter={(v: number) => [formatINR(BigInt(Math.round(v * 100))), 'Spent']}/><Area type="monotone" dataKey="amount" stroke="#b8ec74" strokeWidth={2.5} fill="url(#spendGradient)"/></AreaChart></ResponsiveContainer></div>}</section><section className="panel budget-panel"><div className="panel-heading"><div><h2>Budget check-in</h2><p>Your monthly guardrails</p></div><button className="icon-button" aria-label="Open budgets" onClick={() => onNavigate('Budgets')}><ArrowUpRight size={16}/></button></div>{budgets.length === 0 ? <div className="budget-empty"><div className="budget-art"><Wallet size={21}/></div><strong>A little planning goes far</strong><p>Set a monthly budget to see your progress here.</p><button className="outline-button" onClick={() => onNavigate('Budgets')}>Explore budgets <ArrowUpRight size={14}/></button></div> : budgets.slice(0, 3).map(b => { const limit = BigInt(b.amount_minor); const spent = budgetSpend(monthRows, b.category_id); const pct = Math.min(100, Number(spent * 100n / limit)); return <div className="budget-item" key={b.id}><div className="budget-label"><span>{b.name}</span><strong>{pct}%</strong></div><div className="progress-track"><i style={{ width: `${pct}%` }}/></div><div className="budget-amount"><span>{formatINR(spent)} spent</span><span>{formatINR(limit)} limit</span></div></div> })}</section></div>
    <section className="panel recent-panel"><div className="panel-heading"><div><h2>Recent activity</h2><p>Your latest approved transactions</p></div><button className="subtle-button" onClick={() => onNavigate('Transactions')}>All transactions <ArrowUpRight size={14}/></button></div>{recent.length === 0 ? <div className="activity-empty"><span className="empty-bubble"><ArrowLeftRight size={19}/></span><div><strong>No activity yet</strong><p>Add a transaction to start building your financial picture.</p></div><button className="text-button" onClick={onAdd}>Add one <ArrowUpRight size={14}/></button></div> : <TransactionTable items={recent} onEdit={onEdit} onArchive={onArchive}/>}</section>
    <div className="integrity-note"><ShieldCheck size={15}/><span>Only approved transactions count toward your totals. Your numbers stay explainable.</span></div>
  </>
}

function StatCard({ title, value, icon, tone, note }: { title: string; value: string; icon: React.ReactNode; tone: string; note: string }) { return <div className="stat-card"><div className="stat-top"><span className="stat-title">{title}</span><span className={`stat-icon ${tone}`}>{icon}</span></div><strong className="stat-value">{value}</strong><span className="stat-note">{note}</span></div> }

function TransactionsPage({ items, search, setSearch, kindFilter, setKindFilter, onAdd, onEdit, onArchive }: { items: Transaction[]; search: string; setSearch: (s: string) => void; kindFilter: string; setKindFilter: (s: string) => void; onAdd: () => void; onEdit: (t: Transaction) => void; onArchive: (t: Transaction) => void }) { return <><div className="page-title-row"><div><p className="eyebrow">YOUR FINANCIAL RECORD</p><h1>Transactions</h1><p className="muted">A clear record of money in, money out and transfers.</p></div><button className="primary-button" onClick={onAdd}><Plus size={16}/> Add transaction</button></div><section className="panel transactions-panel"><div className="table-tools"><div className="search-box"><Search size={16}/><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search merchant, category…"/></div><select className="filter-select" value={kindFilter} onChange={e => setKindFilter(e.target.value)}><option value="all">All types</option><option value="expense">Expenses</option><option value="income">Income</option><option value="transfer">Transfers</option><option value="refund">Refunds</option></select><button className="icon-button filter-button" aria-label="CSV export not enabled" title="CSV export is not enabled" disabled><Download size={16}/></button></div>{items.length ? <TransactionTable items={items} onEdit={onEdit} onArchive={onArchive}/> : <div className="chart-empty table-empty"><div className="empty-graphic"><Search size={22}/></div><strong>No transactions found</strong><span>Try a different search or add your first transaction.</span></div>}</section></> }

function TransactionTable({ items, onEdit, onArchive }: { items: Transaction[]; onEdit: (t: Transaction) => void; onArchive: (t: Transaction) => void }) { return <div className="table-scroll"><table><thead><tr><th>TRANSACTION</th><th>DATE</th><th>CATEGORY</th><th>ACCOUNT</th><th className="align-right">AMOUNT</th><th>ACTIONS</th></tr></thead><tbody>{items.map(t => { const positive = t.kind === 'income' || t.kind === 'refund'; const title = t.merchant || t.description || (t.kind === 'transfer' ? 'Account transfer' : 'Transaction'); return <tr key={t.id}><td><div className="transaction-cell"><span className={`transaction-icon ${positive ? 'income' : t.kind === 'transfer' ? 'transfer' : 'expense'}`}>{positive ? <ArrowDownLeft size={16}/> : t.kind === 'transfer' ? <ArrowLeftRight size={15}/> : <ArrowUpRight size={16}/>}</span><span><strong>{title}</strong><small>{t.source === 'manual' ? 'Manual entry' : t.source.replaceAll('_', ' ')}</small></span></div></td><td className="date-cell">{new Date(t.occurred_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}</td><td><span className="category-pill"><i style={{ background: t.categories?.color || '#92968b' }}/>{t.categories?.name || 'Uncategorized'}</span></td><td className="account-cell">{t.accounts?.name || '—'}</td><td className={`amount-cell align-right ${positive ? 'positive' : t.kind === 'transfer' ? 'neutral' : ''}`}>{positive ? '+' : t.kind === 'transfer' ? '' : '−'}{formatINR(BigInt(t.amount_minor))}</td><td><div className="row-actions">{t.source === 'manual' && <><button className="icon-button" title="Edit transaction" aria-label={`Edit ${title}`} onClick={() => onEdit(t)}><Pencil size={14}/></button><button className="icon-button" title="Archive transaction" aria-label={`Archive ${title}`} onClick={() => onArchive(t)}><Archive size={14}/></button></>}</div></td></tr> })}</tbody></table></div> }

function TransactionModal({ initial, categories, accounts, onClose, onSubmit }: { initial: Transaction | null; categories: Category[]; accounts: Account[]; onClose: () => void; onSubmit: (e: FormEvent<HTMLFormElement>) => void }) {
  const [kind, setKind] = useState<TransactionKind>(initial?.kind ?? 'expense')
  const amountValue = initial ? `${BigInt(initial.amount_minor) / 100n}.${(BigInt(initial.amount_minor) % 100n).toString().padStart(2, '0')}` : ''
  const initialDate = initial ? new Date(initial.occurred_at) : new Date()
  const dateValue = `${initialDate.getFullYear()}-${String(initialDate.getMonth() + 1).padStart(2, '0')}-${String(initialDate.getDate()).padStart(2, '0')}`
  return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}><div className="modal-card"><div className="modal-heading"><div><p className="eyebrow">MANUAL ENTRY</p><h2>{initial ? 'Edit transaction' : 'Add a transaction'}</h2></div><button className="icon-button" onClick={onClose} aria-label="Close"><X size={19}/></button></div><form className="transaction-form" onSubmit={onSubmit}>
    <div className="type-switch">{(['expense', 'income', 'transfer'] as const).map(k => <button type="button" key={k} className={kind === k ? 'selected' : ''} onClick={() => setKind(k)}>{k === 'expense' ? 'Expense' : k === 'income' ? 'Income' : 'Transfer'}</button>)}</div>
    <input type="hidden" name="kind" value={kind}/><label>Amount <span className="input-currency">₹</span><input name="amount" type="number" inputMode="decimal" min="0.01" step="0.01" placeholder="0.00" defaultValue={amountValue} required /></label>
    <div className="form-row"><label>{kind === 'income' ? 'Received from' : kind === 'transfer' ? 'Transfer note' : 'Paid to'}<input name="merchant" defaultValue={initial?.merchant ?? ''} placeholder={kind === 'income' ? 'e.g. Salary' : kind === 'transfer' ? 'e.g. Savings' : 'e.g. Coffee shop'} /></label><label>Date<input name="date" type="date" defaultValue={dateValue} required /></label></div>
    {kind === 'transfer' ? <div className="form-row"><label>From account<select name="account" defaultValue={initial?.account_id ?? ''} required><option value="">Select source</option>{accounts.map(a => <option value={a.id} key={a.id}>{a.name}</option>)}</select></label><label>To account<select name="transferTo" defaultValue={initial?.transfer_to_account_id ?? ''} required><option value="">Select destination</option>{accounts.map(a => <option value={a.id} key={a.id}>{a.name}</option>)}</select></label></div> : <div className="form-row"><label>Category<select name="category" defaultValue={initial?.category_id ?? ''}><option value="">Uncategorized</option>{categories.filter(c => c.kind === kind || c.kind === 'all').map(c => <option value={c.id} key={c.id}>{c.name}</option>)}</select></label><label>Account<select name="account" defaultValue={initial?.account_id ?? ''} required><option value="">Select account</option>{accounts.map(a => <option value={a.id} key={a.id}>{a.name}</option>)}</select></label></div>}
    <label>Description <span className="optional">OPTIONAL</span><textarea name="description" rows={2} defaultValue={initial?.description ?? ''} placeholder="Add a note for your future self" /></label><div className="form-footnote"><ShieldCheck size={14}/>{initial ? 'Changes will be recorded in your transaction history.' : 'This manual entry will be saved as approved after you confirm.'}</div><div className="modal-actions"><button type="button" className="outline-button" onClick={onClose}>Cancel</button><button type="submit" className="primary-button"><Check size={16}/>{initial ? 'Save changes' : 'Save transaction'}</button></div>
  </form></div></div>
}

function AccountModal({ onClose, onSubmit }: { onClose: () => void; onSubmit: (e: FormEvent<HTMLFormElement>) => void }) { return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}><div className="modal-card"><div className="modal-heading"><div><p className="eyebrow">ACCOUNT SETUP</p><h2>Add an account</h2></div><button className="icon-button" onClick={onClose} aria-label="Close"><X size={19}/></button></div><form className="transaction-form" onSubmit={onSubmit}><label>Account name<input name="name" required maxLength={80} placeholder="e.g. Everyday bank"/></label><div className="form-row"><label>Type<select name="type" defaultValue="bank"><option value="cash">Cash</option><option value="bank">Bank account</option><option value="upi">UPI-linked</option><option value="savings">Savings</option><option value="other">Other</option></select></label><label>Institution <span className="optional">OPTIONAL</span><input name="institution" maxLength={80} placeholder="e.g. Bank name"/></label></div><label>Opening balance in ₹<input name="opening" type="number" inputMode="decimal" min="0" step="0.01" defaultValue="0.00" required/></label><div className="form-footnote"><ShieldCheck size={14}/> Don't enter account passwords or payment credentials.</div><div className="modal-actions"><button type="button" className="outline-button" onClick={onClose}>Cancel</button><button type="submit" className="primary-button"><Check size={16}/> Save account</button></div></form></div></div> }

function BudgetModal({ categories, onClose, onSubmit }: { categories: Category[]; onClose: () => void; onSubmit: (e: FormEvent<HTMLFormElement>) => void }) { return <div className="modal-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}><div className="modal-card"><div className="modal-heading"><div><p className="eyebrow">MONTHLY PLAN</p><h2>Create a budget</h2></div><button className="icon-button" onClick={onClose} aria-label="Close"><X size={19}/></button></div><form className="transaction-form" onSubmit={onSubmit}><label>Budget name<input name="name" required maxLength={80} placeholder="e.g. Dining out"/></label><label>Monthly limit in ₹<input name="amount" type="number" inputMode="decimal" min="0.01" step="0.01" placeholder="0.00" required/></label><label>Category <span className="optional">OPTIONAL · OVERALL IF EMPTY</span><select name="category"><option value="">Overall spending</option>{categories.filter(c => c.kind === 'expense' || c.kind === 'all').map(c => <option value={c.id} key={c.id}>{c.name}</option>)}</select></label><p className="muted">Applies to {dateNow.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}.</p><div className="modal-actions"><button type="button" className="outline-button" onClick={onClose}>Cancel</button><button type="submit" className="primary-button"><Check size={16}/> Save budget</button></div></form></div></div> }

function ReviewPage({ candidates }: { candidates: { id: string; state: string; amount_minor: number | string | null; merchant: string | null; created_at: string; warnings: unknown }[] }) { return <><div className="page-title-row"><div><p className="eyebrow">CHECK BEFORE IT COUNTS</p><h1>Review queue</h1><p className="muted">Imported transactions will wait here for your approval.</p></div></div>{candidates.length ? <section className="panel"><div className="review-candidate-list">{candidates.map(c => <div className="review-candidate" key={c.id}><span className="transaction-icon transfer"><FileUp size={16}/></span><div><strong>{c.merchant || 'Imported transaction'}</strong><small>{c.state.replaceAll('_', ' ')} · {new Date(c.created_at).toLocaleDateString('en-IN')}</small></div><strong>{c.amount_minor ? formatINR(BigInt(c.amount_minor)) : 'Amount unknown'}</strong><span className="status-badge">AWAITING REVIEW</span></div>)}</div><div className="review-rule"><ShieldCheck size={16}/> Approval controls are being added with a server-side atomic approval function.</div></section> : <div className="panel review-empty"><div className="review-illustration"><FileUp size={25}/></div><p className="eyebrow">YOUR APPROVAL MATTERS</p><h2>No transactions to review</h2><p>Uploads and imported records are not included in your finances until you review and approve them.</p><div className="review-rule"><ShieldCheck size={16}/> Nothing is automatically added to your financial history.</div></div>}</> }
function BudgetsPage({ budgets, rows, onAdd }: { budgets: Budget[]; rows: MonthRow[]; onAdd: () => void }) { return <><div className="page-title-row"><div><p className="eyebrow">PLAN WITH INTENTION</p><h1>Budgets</h1><p className="muted">Track approved spending against your monthly limits.</p></div><button className="primary-button" onClick={onAdd}><Plus size={16}/> Add budget</button></div>{budgets.length ? <div className="budget-list">{budgets.map(b => { const spent = budgetSpend(rows, b.category_id); const limit = BigInt(b.amount_minor); const pct = Math.max(0, Math.min(100, Number(spent * 100n / limit))); return <div className="panel budget-detail" key={b.id}><div><span className="budget-category">{b.name}</span><strong>{formatINR(spent)} <small>of {formatINR(limit)}</small></strong></div><div className="progress-track"><i style={{ width: `${pct}%` }}/></div><span className="muted">{formatINR(limit - spent)} remaining</span></div> })}</div> : <div className="panel feature-empty"><div className="feature-icon"><Wallet/></div><p className="eyebrow">PLAN WITH INTENTION</p><h2>No budgets set yet</h2><p>Create an overall or category budget to track how approved spending is progressing this month.</p><button className="outline-button" onClick={onAdd}>Create a budget <Plus size={14}/></button></div>}</> }
function AnalyticsPage({ totals, rows }: { totals: { income: bigint; expenses: bigint }; rows: MonthRow[] }) { const categoryTotals = rows.filter(t => t.kind === 'expense' || t.kind === 'fee' || t.kind === 'interest' || t.kind === 'refund').reduce<Record<string, bigint>>((out, t) => { const label = t.category_name || 'Uncategorized'; const amount = BigInt(t.amount_minor); out[label] = (out[label] || 0n) + (t.kind === 'refund' ? -amount : amount); return out }, {}); return <><div className="page-title-row"><div><p className="eyebrow">YOUR MONEY, MADE CLEAR</p><h1>Insights & reports</h1><p className="muted">A view of approved activity for {dateNow.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}.</p></div></div><div className="stats-grid"><StatCard title="Income" value={formatINR(totals.income)} icon={<ArrowDownLeft size={17}/>} tone="green" note="This month"/><StatCard title="Net expenditure" value={formatINR(totals.expenses)} icon={<ArrowUpRight size={17}/>} tone="orange" note="Refunds reduce this total"/><StatCard title="Net cash flow" value={formatINR(totals.income - totals.expenses)} icon={<Activity size={17}/>} tone="blue" note="Income minus net expenses"/><StatCard title="Compared with history" value="—" icon={<BarChart3 size={17}/>} tone="violet" note="Needs completed month history"/></div><section className="panel recent-panel"><div className="panel-heading"><div><h2>Category breakdown</h2><p>Approved expense records this month</p></div></div>{Object.keys(categoryTotals).length ? <div className="analytics-categories">{Object.entries(categoryTotals).filter(([, value]) => value !== 0n).sort((a,b) => a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : 0).map(([name, value]) => { const percent = totals.expenses > 0n ? Number(value * 1000n / totals.expenses) / 10 : 0; return <div className="analytics-row" key={name}><span>{name}</span><div className="progress-track"><i style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}/></div><strong>{formatINR(value)}</strong><small>{percent.toFixed(1)}%</small></div> })}</div> : <div className="chart-empty table-empty"><div className="empty-graphic"><BarChart3 size={22}/></div><strong>Reports take shape over time</strong><span>Category comparisons will appear when approved transactions are available.</span></div>}</section><div className="integrity-note"><ShieldCheck size={15}/><span>Historical comparisons and exports are not enabled yet; totals shown here use this month’s approved records.</span></div></> }
function AccountsPage({ accounts, balances, onAdd }: { accounts: Account[]; balances: Record<string, number | string>; onAdd: () => void }) { return <><div className="page-title-row"><div><p className="eyebrow">YOUR FINANCIAL HOME</p><h1>Accounts</h1><p className="muted">Current balances are calculated from the full approved transaction history.</p></div><button className="primary-button" onClick={onAdd}><Plus size={16}/> Add account</button></div>{accounts.length ? <div className="account-grid">{accounts.map(a => <div className="panel account-card" key={a.id}><div className="account-card-top"><span className="account-symbol"><Wallet size={18}/></span><span className="account-type">{a.type.replaceAll('_', ' ')}</span></div><h2>{a.name}</h2><strong>{formatINR(BigInt(balances[a.id] ?? a.opening_balance_minor))}</strong><p>Opening {formatINR(a.opening_balance_minor)}</p></div>)}<button className="panel account-add-card" onClick={onAdd}><span className="account-symbol"><Plus size={18}/></span><strong>Add another account</strong></button></div> : <div className="panel feature-empty"><div className="feature-icon"><Wallet/></div><p className="eyebrow">YOUR FINANCIAL HOME</p><h2>Add an account</h2><p>Create a cash, bank, UPI or savings account to track balances and transactions.</p><button className="outline-button" onClick={onAdd}>Add your first account <Plus size={14}/></button></div>}</> }
function SettingsPage({ email }: { email: string }) { return <><div className="page-title-row"><div><p className="eyebrow">YOUR PREFERENCES</p><h1>Settings</h1><p className="muted">Manage your SpendWise workspace.</p></div></div><div className="panel settings-panel"><div className="settings-row"><span className="settings-icon"><ShieldCheck size={17}/></span><div><strong>Signed-in account</strong><p>{email}</p></div><span className="status-badge">SECURE SESSION</span></div><div className="settings-row"><span className="settings-icon"><Wallet size={17}/></span><div><strong>Default currency</strong><p>Indian Rupee · INR (₹)</p></div><span className="status-badge">ACTIVE</span></div><div className="settings-row"><span className="settings-icon"><CircleHelp size={17}/></span><div><strong>Account deletion</strong><p>Contact your workspace administrator to securely remove your account and data.</p></div></div></div></> }
function ComingSoon({ title, detail, icon }: { title: string; detail: string; icon: React.ReactNode }) { return <div className="panel feature-empty"><div className="feature-icon">{icon}</div><p className="eyebrow">INCREMENTAL DELIVERY</p><h2>{title}</h2><p>{detail}</p></div> }
