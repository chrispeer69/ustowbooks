import express from 'express';
import multer from 'multer';
import { q, tx } from './db.js';
import { importCSV, autoCategorize, postImportedTxn } from './services/importer.js';
import { importOFX, matchAccount, manualMatch } from './services/recon.js';
import { checksPDF } from './services/checkpdf.js';
import { nec1099PDF, irisCSV } from './services/tax1099.js';
import * as reports from './services/reports.js';
import * as billing from './services/billing.js';
import { hashPw, verifyPw, createSession, authMiddleware, requireRole, audit } from './services/auth.js';
import * as plaid from './services/plaid.js';
import * as payroll from './services/payroll.js';
import * as assets from './services/assets.js';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const app = express();
const upload = multer({ limits: { fileSize: 15 * 1024 * 1024 } });
const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
app.use(express.json({ limit: '2mb' }));
app.use(express.static(PUBLIC_DIR));
app.get('/accept-invite', (req, res) => res.sendFile(join(PUBLIC_DIR, 'index.html')));
app.get('/api/health', (req, res) => res.json({ ok: true }));
app.use(authMiddleware(['/api/auth/register', '/api/auth/login', '/api/auth/accept-invite', '/api/auth/logout', '/api/health']));

const wrap = fn => (req, res) => fn(req, res).catch(e => res.status(400).json({ error: e.message }));
const org = req => req.user.org_id;
const today = () => new Date().toISOString().slice(0, 10);

// ============ AUTH ============
// First user of a new org registers as owner
app.post('/api/auth/register', wrap(async (req, res) => {
  const { org_name, email, password } = req.body;
  if (!org_name || !email || !password?.length) throw new Error('org_name, email, password required');
  if (password.length < 10) throw new Error('password must be 10+ chars');
  const user = await tx(async c => {
    const o = (await c.query('INSERT INTO orgs (name) VALUES ($1) RETURNING id', [org_name])).rows[0];
    // seed chart of accounts for the new org
    await c.query(`INSERT INTO accounts (org_id,code,name,type,is_cash) VALUES
      ($1,'1000','Checking','asset',true),($1,'1100','Savings','asset',true),
      ($1,'1200','Accounts Receivable','asset',false),($1,'2000','Accounts Payable','liability',false),
      ($1,'2100','Sales Tax Payable','liability',false),
      ($1,'3000','Owner Equity','equity',false),($1,'3900','Opening Balance Equity','equity',false),
      ($1,'4000','Revenue','income',false),
      ($1,'5000','Operating Expenses','expense',false),($1,'5100','Software & Subscriptions','expense',false),
      ($1,'5200','Contractors','expense',false),($1,'5300','Bank Fees','expense',false)`, [o.id]);
    return (await c.query(
      `INSERT INTO users (org_id,email,pw_hash,role) VALUES ($1,$2,$3,'owner') RETURNING id,org_id,email,role`,
      [o.id, email.toLowerCase(), hashPw(password)])).rows[0];
  });
  const token = await createSession(user.id);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`);
  res.json(user);
}));

app.post('/api/auth/login', wrap(async (req, res) => {
  const u = (await q('SELECT * FROM users WHERE email=$1', [String(req.body.email || '').toLowerCase()])).rows[0];
  if (!u || !verifyPw(req.body.password || '', u.pw_hash)) throw new Error('invalid credentials');
  const token = await createSession(u.id);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`);
  res.json({ id: u.id, email: u.email, role: u.role, org_id: u.org_id });
}));

app.post('/api/auth/logout', wrap(async (req, res) => {
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  res.json({ ok: true });
}));
app.get('/api/auth/me', wrap(async (req, res) => res.json(req.user)));

// ============ USERS (multi-user + permissions) ============
app.get('/api/users', requireRole('admin'), wrap(async (req, res) =>
  res.json((await q('SELECT id,email,role,created_at FROM users WHERE org_id=$1 ORDER BY id', [org(req)])).rows)));
app.post('/api/users', requireRole('admin'), wrap(async (req, res) => {
  const { email, password, role } = req.body;
  if (!['admin','member','readonly'].includes(role)) throw new Error('role: admin|member|readonly');
  const u = (await q('INSERT INTO users (org_id,email,pw_hash,role) VALUES ($1,$2,$3,$4) RETURNING id,email,role',
    [org(req), email.toLowerCase(), hashPw(password), role])).rows[0];
  audit(req, `users:${u.id}`, { email, role });
  res.json(u);
}));

// ============ AUDIT LOG ============
app.get('/api/audit', requireRole('admin'), wrap(async (req, res) =>
  res.json((await q(`SELECT a.*, u.email FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
    WHERE a.org_id=$1 ORDER BY a.id DESC LIMIT 500`, [org(req)])).rows)));

// ============ ACCOUNTS / PAYEES / RULES ============
app.get('/api/accounts', wrap(async (req, res) =>
  res.json((await q('SELECT * FROM accounts WHERE org_id=$1 AND active ORDER BY code', [org(req)])).rows)));
app.post('/api/accounts', wrap(async (req, res) => {
  const { code, name, type, bank_routing, bank_account, next_check_no, is_cash } = req.body;
  const a = (await q(`INSERT INTO accounts (org_id,code,name,type,bank_routing,bank_account,next_check_no,is_cash)
    VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8,false)) RETURNING *`,
    [org(req), code, name, type, bank_routing, bank_account, next_check_no, is_cash])).rows[0];
  audit(req, `accounts:${a.id}`, { code, name, type });
  res.json(a);
}));

app.get('/api/payees', wrap(async (req, res) =>
  res.json((await q('SELECT * FROM payees WHERE org_id=$1 ORDER BY name', [org(req)])).rows)));
app.post('/api/payees', wrap(async (req, res) => {
  const { name, address1, address2, city, state, zip, tin, track_1099, default_expense_account_id } = req.body;
  const p = (await q(`INSERT INTO payees (org_id,name,address1,address2,city,state,zip,tin,track_1099,default_expense_account_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9,false),$10) RETURNING *`,
    [org(req), name, address1, address2, city, state, zip, tin, track_1099, default_expense_account_id])).rows[0];
  audit(req, `payees:${p.id}`, { name });
  res.json(p);
}));

app.get('/api/rules', wrap(async (req, res) =>
  res.json((await q('SELECT * FROM categorize_rules WHERE org_id=$1 ORDER BY priority', [org(req)])).rows)));
app.post('/api/rules', wrap(async (req, res) => {
  const { pattern, account_id, payee_id, priority } = req.body;
  new RegExp(pattern); // validate
  res.json((await q(`INSERT INTO categorize_rules (org_id,pattern,account_id,payee_id,priority)
    VALUES ($1,$2,$3,$4,COALESCE($5,100)) RETURNING *`, [org(req), pattern, account_id, payee_id || null, priority])).rows[0]);
}));

// ============ JOURNAL ============
app.get('/api/entries', wrap(async (req, res) =>
  res.json((await q(`
    SELECT je.id, je.entry_date, je.memo, je.source, je.reverses_id, SUM(l.debit) AS total,
      json_agg(json_build_object('account', a.code || ' ' || a.name, 'payee', p.name,
        'debit', l.debit, 'credit', l.credit, 'memo', l.memo) ORDER BY l.id) AS lines
    FROM journal_entries je
    JOIN entry_lines l ON l.entry_id = je.id
    JOIN accounts a ON a.id = l.account_id
    LEFT JOIN payees p ON p.id = l.payee_id
    WHERE je.org_id=$1
    GROUP BY je.id ORDER BY je.entry_date DESC, je.id DESC LIMIT 200`, [org(req)])).rows)));

app.post('/api/entries', wrap(async (req, res) => {
  const { entry_date, memo, lines, source = 'manual' } = req.body;
  if (!lines?.length) throw new Error('lines required');
  const id = await tx(async c => {
    const je = (await c.query('INSERT INTO journal_entries (org_id,entry_date,memo,source) VALUES ($1,$2,$3,$4) RETURNING id',
      [org(req), entry_date, memo, source])).rows[0];
    for (const l of lines)
      await c.query('INSERT INTO entry_lines (entry_id,account_id,payee_id,debit,credit,memo) VALUES ($1,$2,$3,$4,$5,$6)',
        [je.id, l.account_id, l.payee_id || null, l.debit || 0, l.credit || 0, l.memo || null]);
    return je.id;
  });
  audit(req, `journal_entries:${id}`, { entry_date, memo, lines: lines.length });
  res.json({ id });
}));

app.post('/api/entries/:id/reverse', wrap(async (req, res) => {
  const orig = (await q('SELECT * FROM journal_entries WHERE id=$1 AND org_id=$2', [req.params.id, org(req)])).rows[0];
  if (!orig) throw new Error('entry not found');
  const lines = (await q('SELECT * FROM entry_lines WHERE entry_id=$1', [orig.id])).rows;
  const id = await tx(async c => {
    const je = (await c.query(
      `INSERT INTO journal_entries (org_id,entry_date,memo,source,reverses_id) VALUES ($1,$2,$3,'reversal',$4) RETURNING id`,
      [org(req), req.body.entry_date || today(), `REVERSAL of #${orig.id}: ${orig.memo || ''}`, orig.id])).rows[0];
    for (const l of lines)
      await c.query('INSERT INTO entry_lines (entry_id,account_id,payee_id,debit,credit,memo) VALUES ($1,$2,$3,$4,$5,$6)',
        [je.id, l.account_id, l.payee_id, l.credit, l.debit, l.memo]);
    return je.id;
  });
  audit(req, `journal_entries:${id}`, { reverses: orig.id });
  res.json({ id, reverses: orig.id });
}));

app.post('/api/lines/:id/cleared', wrap(async (req, res) => {
  const r = await q(`UPDATE entry_lines SET cleared=$1 WHERE id=$2 AND entry_id IN
    (SELECT id FROM journal_entries WHERE org_id=$3)`, [!!req.body.cleared, req.params.id, org(req)]);
  if (!r.rowCount) throw new Error('line not found');
  res.json({ ok: true });
}));

// ============ CHECKS ============
app.post('/api/checks', wrap(async (req, res) => {
  const { account_id, payee_id, amount, date, memo, expense_account_id } = req.body;
  const out = await tx(async c => {
    const acct = (await c.query('SELECT * FROM accounts WHERE id=$1 AND org_id=$2 FOR UPDATE', [account_id, org(req)])).rows[0];
    if (!acct) throw new Error('account not found');
    const no = acct.next_check_no || 1001;
    const je = (await c.query(`INSERT INTO journal_entries (org_id,entry_date,memo,source) VALUES ($1,$2,$3,'check') RETURNING id`,
      [org(req), date, `Check ${no} — ${memo || ''}`])).rows[0];
    await c.query(`INSERT INTO entry_lines (entry_id,account_id,payee_id,debit,credit) VALUES
      ($1,$2,$3,$4,0),($1,$5,$3,0,$4)`, [je.id, expense_account_id, payee_id, amount, account_id]);
    const chk = (await c.query(
      `INSERT INTO checks (org_id,account_id,entry_id,payee_id,check_no,amount,date,memo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [org(req), account_id, je.id, payee_id, no, amount, date, memo])).rows[0];
    await c.query('UPDATE accounts SET next_check_no=$1 WHERE id=$2', [no + 1, account_id]);
    return chk;
  });
  audit(req, `checks:${out.id}`, { check_no: out.check_no, amount });
  res.json(out);
}));

app.get('/api/checks', wrap(async (req, res) => {
  const status = req.query.status;   // ?status=draft = print queue
  res.json((await q(`
    SELECT c.*, p.name AS payee_name, a.name AS account_name FROM checks c
    JOIN payees p ON p.id=c.payee_id JOIN accounts a ON a.id=c.account_id
    WHERE c.org_id=$1 ${status ? 'AND c.status=$2' : ''} ORDER BY c.id DESC LIMIT 200`,
    status ? [org(req), status] : [org(req)])).rows);
}));

app.get('/api/checks/print', wrap(async (req, res) => {
  const ids = String(req.query.ids || '').split(',').map(Number).filter(Boolean);
  if (!ids.length) throw new Error('ids required');
  const rows = (await q(`
    SELECT c.*, row_to_json(p) AS payee, row_to_json(a) AS account FROM checks c
    JOIN payees p ON p.id=c.payee_id JOIN accounts a ON a.id=c.account_id
    WHERE c.org_id=$1 AND c.id = ANY($2) AND c.status <> 'void' ORDER BY c.check_no`, [org(req), ids])).rows;
  const o = (await q('SELECT name FROM orgs WHERE id=$1', [org(req)])).rows[0];
  const company = { name: process.env.COMPANY_NAME || o.name, address1: process.env.COMPANY_ADDR1 || '',
    city: process.env.COMPANY_CITY || '', state: process.env.COMPANY_STATE || '', zip: process.env.COMPANY_ZIP || '' };
  await q(`UPDATE checks SET status='printed' WHERE org_id=$1 AND id = ANY($2) AND status='draft'`, [org(req), ids]);
  audit(req, `checks:print`, { ids });
  res.setHeader('Content-Type', 'application/pdf');
  checksPDF(rows.map(r => ({ ...r, date: new Date(r.date).toISOString().slice(0,10) })), company).pipe(res);
}));

// alignment test page — dashed boxes only, print on plain paper over check stock
app.get('/api/checks/test-alignment', wrap(async (req, res) => {
  const company = { name: 'ALIGNMENT TEST — hold against check stock', address1: 'Line 2', city: 'City', state: 'ST', zip: '00000' };
  const fake = { check_no: 99999, date: today(), amount: 12345.67, memo: 'ALIGNMENT',
    payee: { name: 'PAYEE NAME LINE', address1: '123 Address Row', city: 'City', state: 'ST', zip: '00000' },
    account: { name: 'Checking', bank_routing: '044000037', bank_account: '000000000' } };
  res.setHeader('Content-Type', 'application/pdf');
  checksPDF([fake], company).pipe(res);
}));

app.post('/api/checks/:id/void', wrap(async (req, res) => {
  const chk = (await q('SELECT * FROM checks WHERE id=$1 AND org_id=$2', [req.params.id, org(req)])).rows[0];
  if (!chk) throw new Error('check not found');
  const lines = (await q('SELECT * FROM entry_lines WHERE entry_id=$1', [chk.entry_id])).rows;
  await tx(async c => {
    const je = (await c.query(
      `INSERT INTO journal_entries (org_id,entry_date,memo,source,reverses_id) VALUES ($1,CURRENT_DATE,$2,'reversal',$3) RETURNING id`,
      [org(req), `VOID check ${chk.check_no}`, chk.entry_id])).rows[0];
    for (const l of lines)
      await c.query('INSERT INTO entry_lines (entry_id,account_id,payee_id,debit,credit) VALUES ($1,$2,$3,$4,$5)',
        [je.id, l.account_id, l.payee_id, l.credit, l.debit]);
    await c.query(`UPDATE checks SET status='void' WHERE id=$1`, [chk.id]);
  });
  audit(req, `checks:${chk.id}`, { void: chk.check_no });
  res.json({ ok: true });
}));

// ============ IMPORT: CSV + OFX/QFX ============
const ownAccount = async (req, id) => {
  const a = (await q('SELECT id FROM accounts WHERE id=$1 AND org_id=$2', [id, org(req)])).rows[0];
  if (!a) throw new Error('account not found');
};

app.post('/api/import', upload.single('file'), wrap(async (req, res) => {
  const accountId = Number(req.body.account_id);
  await ownAccount(req, accountId);
  const name = req.file.originalname.toLowerCase();
  let result;
  if (name.endsWith('.ofx') || name.endsWith('.qfx') || /<OFX>/i.test(req.file.buffer.toString('utf8', 0, 2000))) {
    result = await importOFX({ accountId, orgId: org(req), filename: req.file.originalname, text: req.file.buffer.toString('utf8') });
    result.format = 'ofx';
  } else {
    const { map_date, map_description, map_amount, map_debit, map_credit } = req.body;
    result = await importCSV({ accountId, orgId: org(req), filename: req.file.originalname, buffer: req.file.buffer,
      mapping: { date: map_date, description: map_description, amount: map_amount || null, debit: map_debit, credit: map_credit } });
    result.format = 'csv';
  }
  audit(req, `import_batches:${result.batchId}`, result);
  res.json(result);
}));

app.post('/api/import/categorize/:accountId', wrap(async (req, res) => {
  await ownAccount(req, Number(req.params.accountId));
  res.json(await autoCategorize(Number(req.params.accountId), org(req)));
}));

app.get('/api/import/uncategorized/:accountId', wrap(async (req, res) => {
  await ownAccount(req, Number(req.params.accountId));
  res.json((await q(`
    SELECT t.* FROM imported_txns t JOIN import_batches b ON b.id=t.batch_id
    WHERE b.org_id=$1 AND b.account_id=$2 AND t.entry_id IS NULL AND t.matched_line_id IS NULL
    ORDER BY t.txn_date`, [org(req), req.params.accountId])).rows);
}));

app.post('/api/import/txn/:id/post', wrap(async (req, res) => {
  const t = (await q(`SELECT t.*, b.account_id AS bank_account_id FROM imported_txns t
    JOIN import_batches b ON b.id=t.batch_id WHERE t.id=$1 AND b.org_id=$2`, [req.params.id, org(req)])).rows[0];
  if (!t) throw new Error('txn not found');
  if (t.entry_id) throw new Error('already posted');
  const id = await postImportedTxn(t, t.bank_account_id, req.body.category_account_id, req.body.payee_id || null, org(req));
  res.json({ entry_id: id });
}));

// ============ RECONCILIATION ============
app.post('/api/recon/match/:accountId', wrap(async (req, res) => {
  await ownAccount(req, Number(req.params.accountId));
  const r = await matchAccount(org(req), Number(req.params.accountId), Number(req.query.window) || 5);
  audit(req, 'recon:match', { account: req.params.accountId, auto: r.auto });
  res.json(r);
}));

app.post('/api/recon/manual-match', wrap(async (req, res) => {
  await manualMatch(req.body.txn_id, req.body.line_id);
  res.json({ ok: true });
}));

app.get('/api/recon/sessions', wrap(async (req, res) =>
  res.json((await q(`SELECT s.*, a.name AS account_name FROM recon_sessions s
    JOIN accounts a ON a.id=s.account_id WHERE s.org_id=$1 ORDER BY s.id DESC LIMIT 100`, [org(req)])).rows)));

app.post('/api/recon/sessions', wrap(async (req, res) => {
  const { account_id, statement_date, statement_balance } = req.body;
  await ownAccount(req, account_id);
  res.json((await q(`INSERT INTO recon_sessions (org_id,account_id,statement_date,statement_balance)
    VALUES ($1,$2,$3,$4) RETURNING *`, [org(req), account_id, statement_date, statement_balance])).rows[0]);
}));

// close only if cleared balance == statement balance
app.post('/api/recon/sessions/:id/close', wrap(async (req, res) => {
  const s = (await q('SELECT * FROM recon_sessions WHERE id=$1 AND org_id=$2', [req.params.id, org(req)])).rows[0];
  if (!s) throw new Error('session not found');
  const sum = await reports.reconSummary(s.account_id, s.statement_date.toISOString().slice(0,10));
  if (Number(sum.cleared_balance).toFixed(2) !== Number(s.statement_balance).toFixed(2))
    return res.status(409).json({ error: 'cleared balance does not equal statement balance', ...sum, statement_balance: s.statement_balance });
  await q(`UPDATE recon_sessions SET status='closed', closed_at=now() WHERE id=$1`, [s.id]);
  audit(req, `recon_sessions:${s.id}`, { closed: true });
  res.json({ ok: true, ...sum });
}));

// ============ RECURRING ============
app.get('/api/recurring', wrap(async (req, res) =>
  res.json((await q('SELECT * FROM recurring_templates WHERE org_id=$1 ORDER BY next_date', [org(req)])).rows)));
app.post('/api/recurring', wrap(async (req, res) => {
  const { name, memo, frequency, next_date, lines } = req.body;
  const d = lines.reduce((s,l)=>s+(+l.debit||0),0), cr = lines.reduce((s,l)=>s+(+l.credit||0),0);
  if (d.toFixed(2) !== cr.toFixed(2)) throw new Error('template lines must balance');
  res.json((await q(`INSERT INTO recurring_templates (org_id,name,memo,frequency,next_date,lines)
    VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [org(req), name, memo, frequency, next_date, JSON.stringify(lines)])).rows[0]);
}));
app.post('/api/recurring/run', wrap(async (req, res) => {
  const r = await billing.runRecurring(org(req), req.body.as_of || today());
  audit(req, 'recurring:run', r);
  res.json(r);
}));
app.post('/api/recurring/:id/toggle', wrap(async (req, res) => {
  await q('UPDATE recurring_templates SET active = NOT active WHERE id=$1 AND org_id=$2', [req.params.id, org(req)]);
  res.json({ ok: true });
}));

// ============ INVOICES / BILLS (A/R, A/P) ============
app.get('/api/invoices', wrap(async (req, res) =>
  res.json((await q(`SELECT i.*, p.name AS customer FROM invoices i JOIN payees p ON p.id=i.customer_id
    WHERE i.org_id=$1 ORDER BY i.id DESC LIMIT 200`, [org(req)])).rows)));
app.post('/api/invoices', wrap(async (req, res) => {
  const inv = await billing.createInvoice(org(req), req.body);
  audit(req, `invoices:${inv.id}`, { total: inv.total });
  res.json(inv);
}));
app.post('/api/invoices/:id/pay', wrap(async (req, res) => {
  await ownAccount(req, req.body.cash_account_id);
  res.json({ entry_id: await billing.payInvoice(org(req), Number(req.params.id), req.body.cash_account_id, req.body.date || today()) });
}));

app.get('/api/bills', wrap(async (req, res) =>
  res.json((await q(`SELECT b.*, p.name AS vendor FROM bills b JOIN payees p ON p.id=b.vendor_id
    WHERE b.org_id=$1 ORDER BY b.id DESC LIMIT 200`, [org(req)])).rows)));
app.post('/api/bills', wrap(async (req, res) => {
  const bill = await billing.createBill(org(req), req.body);
  audit(req, `bills:${bill.id}`, { amount: bill.amount });
  res.json(bill);
}));
app.post('/api/bills/:id/pay', wrap(async (req, res) => {
  await ownAccount(req, req.body.cash_account_id);
  res.json({ entry_id: await billing.payBill(org(req), Number(req.params.id), req.body.cash_account_id, req.body.date || today()) });
}));

app.get('/api/reports/ar-aging', wrap(async (req, res) => res.json(await billing.arAging(org(req)))));
app.get('/api/reports/ap-aging', wrap(async (req, res) => res.json(await billing.apAging(org(req)))));

// ============ SALES TAX ============
app.get('/api/tax-rates', wrap(async (req, res) =>
  res.json((await q('SELECT * FROM tax_rates WHERE org_id=$1', [org(req)])).rows)));
app.post('/api/tax-rates', wrap(async (req, res) => {
  const { name, jurisdiction, rate } = req.body;
  res.json((await q('INSERT INTO tax_rates (org_id,name,jurisdiction,rate) VALUES ($1,$2,$3,$4) RETURNING *',
    [org(req), name, jurisdiction, rate])).rows[0]);
}));
// tax collected by jurisdiction for a period
app.get('/api/reports/sales-tax', wrap(async (req, res) =>
  res.json((await q(`
    SELECT tr.jurisdiction, tr.name, SUM(i.tax_amount) AS collected, COUNT(*) AS invoices
    FROM invoices i JOIN tax_rates tr ON tr.id = i.tax_rate_id
    WHERE i.org_id=$1 AND i.status <> 'void' AND i.invoice_date BETWEEN $2 AND $3
    GROUP BY tr.id ORDER BY tr.jurisdiction`,
    [org(req), req.query.from || '1900-01-01', req.query.to || '2999-12-31'])).rows)));

// ============ MILEAGE ============
app.get('/api/mileage', wrap(async (req, res) =>
  res.json((await q('SELECT * FROM mileage WHERE org_id=$1 ORDER BY trip_date DESC LIMIT 500', [org(req)])).rows)));
app.post('/api/mileage', wrap(async (req, res) => {
  const { trip_date, miles, purpose, rate } = req.body;
  res.json((await q(`INSERT INTO mileage (org_id,trip_date,miles,purpose,rate)
    VALUES ($1,$2,$3,$4,COALESCE($5,0.700)) RETURNING *`, [org(req), trip_date, miles, purpose, rate])).rows[0]);
}));
app.get('/api/reports/mileage/:year', wrap(async (req, res) =>
  res.json((await q(`SELECT COUNT(*) trips, SUM(miles) miles, SUM(miles*rate)::numeric(14,2) deduction
    FROM mileage WHERE org_id=$1 AND EXTRACT(YEAR FROM trip_date)=$2`, [org(req), req.params.year])).rows[0])));

// ============ ATTACHMENTS (receipt capture) ============
app.post('/api/entries/:id/attach', upload.single('file'), wrap(async (req, res) => {
  const je = (await q('SELECT id FROM journal_entries WHERE id=$1 AND org_id=$2', [req.params.id, org(req)])).rows[0];
  if (!je) throw new Error('entry not found');
  const a = (await q(`INSERT INTO attachments (org_id,entry_id,filename,mime,data)
    VALUES ($1,$2,$3,$4,$5) RETURNING id,filename,mime`,
    [org(req), je.id, req.file.originalname, req.file.mimetype, req.file.buffer])).rows[0];
  audit(req, `attachments:${a.id}`, { entry: je.id, filename: a.filename });
  res.json(a);
}));
app.get('/api/entries/:id/attachments', wrap(async (req, res) =>
  res.json((await q('SELECT id,filename,mime,created_at FROM attachments WHERE entry_id=$1 AND org_id=$2',
    [req.params.id, org(req)])).rows)));
app.get('/api/attachments/:id', wrap(async (req, res) => {
  const a = (await q('SELECT * FROM attachments WHERE id=$1 AND org_id=$2', [req.params.id, org(req)])).rows[0];
  if (!a) throw new Error('not found');
  res.setHeader('Content-Type', a.mime);
  res.send(a.data);
}));

// ============ REPORTS ============
const scoped = wrap; // reports below re-verify account ownership where account-specific
app.get('/api/reports/register/:accountId', scoped(async (req, res) => {
  await ownAccount(req, Number(req.params.accountId));
  res.json(await reports.register(req.params.accountId, req.query.from || '1900-01-01', req.query.to || '2999-12-31'));
}));
app.get('/api/reports/trial-balance', wrap(async (req, res) =>
  res.json(await reports.trialBalance(req.query.asOf || today(), org(req)))));
app.get('/api/reports/pl', wrap(async (req, res) =>
  res.json(await reports.profitLoss(req.query.from || '1900-01-01', req.query.to || '2999-12-31', org(req)))));
app.get('/api/reports/pl-compare', wrap(async (req, res) => {
  const { from, to, from2, to2 } = req.query;   // multi-period comparison
  const [a, b] = await Promise.all([reports.profitLoss(from, to, org(req)), reports.profitLoss(from2, to2, org(req))]);
  const keys = [...new Set([...a, ...b].map(r => r.code))].sort();
  res.json(keys.map(code => ({
    code, name: (a.find(r=>r.code===code) || b.find(r=>r.code===code)).name,
    type: (a.find(r=>r.code===code) || b.find(r=>r.code===code)).type,
    period1: Number(a.find(r=>r.code===code)?.amount || 0),
    period2: Number(b.find(r=>r.code===code)?.amount || 0)
  })));
}));
app.get('/api/reports/balance-sheet', wrap(async (req, res) =>
  res.json(await reports.balanceSheet(req.query.asOf || today(), org(req)))));
app.get('/api/reports/cash-flow', wrap(async (req, res) =>
  res.json(await reports.cashFlow(req.query.from || '1900-01-01', req.query.to || '2999-12-31', org(req)))));
app.get('/api/reports/recon/:accountId', scoped(async (req, res) => {
  await ownAccount(req, Number(req.params.accountId));
  res.json(await reports.reconSummary(req.params.accountId, req.query.asOf || today()));
}));

// ============ 1099 ============
const payerInfo = async (req) => ({
  name: process.env.COMPANY_NAME || (await q('SELECT name FROM orgs WHERE id=$1',[org(req)])).rows[0].name,
  address1: process.env.COMPANY_ADDR1 || '', city: process.env.COMPANY_CITY || '',
  state: process.env.COMPANY_STATE || '', zip: process.env.COMPANY_ZIP || '', tin: process.env.COMPANY_TIN || ''
});
app.get('/api/reports/1099/:year', wrap(async (req, res) =>
  res.json(await reports.totals1099(Number(req.params.year), org(req)))));
app.get('/api/reports/1099/:year/pdf', wrap(async (req, res) => {
  const rows = await reports.totals1099(Number(req.params.year), org(req));
  res.setHeader('Content-Type', 'application/pdf');
  nec1099PDF(rows, await payerInfo(req), req.params.year).pipe(res);
}));
app.get('/api/reports/1099/:year/iris.csv', wrap(async (req, res) => {
  const rows = await reports.totals1099(Number(req.params.year), org(req));
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename=1099-nec-${req.params.year}-iris.csv`);
  res.send(irisCSV(rows, await payerInfo(req), req.params.year));
}));

// ============ EXPORT (no lock-in) ============
app.get('/api/export/journal.csv', wrap(async (req, res) => {
  const rows = (await q(`
    SELECT je.id, je.entry_date, je.memo, je.source, a.code, a.name AS account, p.name AS payee, l.debit, l.credit, l.cleared
    FROM journal_entries je JOIN entry_lines l ON l.entry_id=je.id
    JOIN accounts a ON a.id=l.account_id LEFT JOIN payees p ON p.id=l.payee_id
    WHERE je.org_id=$1 ORDER BY je.entry_date, je.id, l.id`, [org(req)])).rows;
  const esc = v => `"${String(v ?? '').replace(/"/g,'""')}"`;
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename=journal.csv');
  res.send(['entry_id,date,memo,source,account_code,account,payee,debit,credit,cleared',
    ...rows.map(r => [r.id, r.entry_date.toISOString().slice(0,10), r.memo, r.source, r.code, r.account, r.payee, r.debit, r.credit, r.cleared].map(esc).join(','))].join('\n'));
}));

// ============ PLAID (optional live bank feeds) ============
app.get('/api/plaid/status', wrap(async (req, res) => res.json({ enabled: plaid.plaidEnabled() })));
if (plaid.plaidEnabled()) {
  await plaid.ensurePlaidTables();
  app.post('/api/plaid/link-token', wrap(async (req, res) => res.json(await plaid.linkToken(req.user.id))));
  app.post('/api/plaid/exchange', wrap(async (req, res) => {
    await ownAccount(req, req.body.account_id);
    res.json(await plaid.exchange(org(req), req.body.account_id, req.body.public_token));
  }));
  app.post('/api/plaid/sync', wrap(async (req, res) => res.json(await plaid.sync(org(req)))));
}


// ============ EMPLOYEES ============
app.get('/api/employees', requireRole('admin'), wrap(async (req, res) =>
  res.json((await q(`SELECT id,first_name,last_name,email,pay_type,pay_rate,pay_periods_per_year,
    fed_wh_pct,state_wh_pct,active,hire_date,user_id,
    (bank_routing IS NOT NULL AND bank_account IS NOT NULL) AS ach_ready
    FROM employees WHERE org_id=$1 ORDER BY last_name`, [org(req)])).rows)));
app.post('/api/employees', requireRole('admin'), wrap(async (req, res) => {
  const e = req.body;
  const row = (await q(`INSERT INTO employees (org_id,first_name,last_name,email,address1,city,state,zip,ssn,
      hire_date,pay_type,pay_rate,pay_periods_per_year,fed_wh_pct,state_wh_pct,bank_routing,bank_account,bank_account_type)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,COALESCE($13,26),COALESCE($14,0.12),COALESCE($15,0.03),$16,$17,COALESCE($18,'checking'))
    RETURNING id,first_name,last_name`,
    [org(req), e.first_name, e.last_name, e.email, e.address1, e.city, e.state, e.zip, e.ssn,
     e.hire_date, e.pay_type, e.pay_rate, e.pay_periods_per_year, e.fed_wh_pct, e.state_wh_pct,
     e.bank_routing, e.bank_account, e.bank_account_type])).rows[0];
  audit(req, `employees:${row.id}`, { name: `${row.first_name} ${row.last_name}` });
  res.json(row);
}));

// ============ INVITES (accountant / bookkeeper / employee portal) ============
app.post('/api/invites', requireRole('admin'), wrap(async (req, res) => {
  const { email, role, employee_id } = req.body;   // role: accountant|member|readonly|admin|employee
  const token = (await import('crypto')).randomBytes(24).toString('hex');
  const inv = (await q(`INSERT INTO invites (org_id,email,role,token,employee_id) VALUES ($1,$2,$3,$4,$5) RETURNING id,email,role,token`,
    [org(req), email.toLowerCase(), role, token, employee_id || null])).rows[0];
  audit(req, `invites:${inv.id}`, { email, role });
  res.json({ ...inv, accept_url: `/accept-invite?token=${token}` });
}));
app.post('/api/auth/accept-invite', wrap(async (req, res) => {
  const { token, password } = req.body;
  if ((password || '').length < 10) throw new Error('password must be 10+ chars');
  const inv = (await q('SELECT * FROM invites WHERE token=$1 AND accepted_at IS NULL', [token])).rows[0];
  if (!inv) throw new Error('invalid or used invite');
  const u = await tx(async c => {
    const u = (await c.query('INSERT INTO users (org_id,email,pw_hash,role) VALUES ($1,$2,$3,$4) RETURNING id,email,role,org_id',
      [inv.org_id, inv.email, hashPw(password), inv.role])).rows[0];
    if (inv.employee_id) await c.query('UPDATE employees SET user_id=$1 WHERE id=$2 AND org_id=$3', [u.id, inv.employee_id, inv.org_id]);
    await c.query('UPDATE invites SET accepted_at=now() WHERE id=$1', [inv.id]);
    return u;
  });
  const t = await createSession(u.id);
  res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; Path=/; Max-Age=2592000; SameSite=Lax`);
  res.json(u);
}));

// employee self-service: own paystubs only
app.get('/api/my/paystubs', wrap(async (req, res) => {
  const emp = (await q('SELECT id FROM employees WHERE user_id=$1 AND org_id=$2', [req.user.id, org(req)])).rows[0];
  if (!emp) throw new Error('no employee record linked');
  res.json((await q(`SELECT r.pay_date, r.period_start, r.period_end, i.* FROM payroll_items i
    JOIN payroll_runs r ON r.id=i.run_id WHERE i.employee_id=$1 AND r.status <> 'draft'
    ORDER BY r.pay_date DESC`, [emp.id])).rows);
}));

// ============ PAYROLL ============
app.post('/api/payroll/runs', requireRole('admin'), wrap(async (req, res) => {
  const run = await payroll.createRun(org(req), req.body);
  audit(req, `payroll_runs:${run.id}`, { pay_date: req.body.pay_date, items: run.items.length });
  res.json(run);
}));
app.get('/api/payroll/runs', requireRole('admin'), wrap(async (req, res) =>
  res.json((await q('SELECT * FROM payroll_runs WHERE org_id=$1 ORDER BY pay_date DESC', [org(req)])).rows)));
app.get('/api/payroll/runs/:id', requireRole('admin'), wrap(async (req, res) =>
  res.json(await payroll.runDetail(org(req), Number(req.params.id)))));
app.post('/api/payroll/runs/:id/post', requireRole('admin'), wrap(async (req, res) => {
  await ownAccount(req, req.body.cash_account_id);
  const r = await payroll.postRun(org(req), Number(req.params.id), req.body.cash_account_id);
  audit(req, `payroll_runs:${req.params.id}`, r.totals);
  res.json(r);
}));
app.get('/api/payroll/runs/:id/paystubs.pdf', requireRole('admin'), wrap(async (req, res) => {
  const run = await payroll.runDetail(org(req), Number(req.params.id));
  res.setHeader('Content-Type', 'application/pdf');
  payroll.paystubsPDF(run, await payerInfo(req)).pipe(res);
}));
app.get('/api/payroll/runs/:id/nacha.ach', requireRole('admin'), wrap(async (req, res) => {
  const p = await payerInfo(req);
  const file = await payroll.nachaFile(org(req), Number(req.params.id),
    { ...p, odfi_routing: process.env.ODFI_ROUTING, bank_name: process.env.ODFI_BANK_NAME });
  audit(req, `payroll_runs:${req.params.id}`, { nacha: true });
  res.setHeader('Content-Type', 'text/plain');
  res.setHeader('Content-Disposition', `attachment; filename=payroll-${req.params.id}.ach`);
  res.send(file);
}));
app.get('/api/payroll/941/:year/:quarter', requireRole('admin'), wrap(async (req, res) =>
  res.json(await payroll.q941(org(req), Number(req.params.year), Number(req.params.quarter)))));
app.get('/api/payroll/w2/:year', requireRole('admin'), wrap(async (req, res) =>
  res.json(await payroll.w2Data(org(req), Number(req.params.year)))));

// ============ ASSETS / FLEET / DEPRECIATION ============
app.get('/api/assets', wrap(async (req, res) => res.json(await assets.assetRegister(org(req)))));
app.post('/api/assets', wrap(async (req, res) => {
  const a = await assets.createAsset(org(req), req.body);
  audit(req, `assets:${a.id}`, { name: a.name, cost: a.cost });
  res.json(a);
}));
app.post('/api/assets/run-depreciation', wrap(async (req, res) => {
  const r = await assets.runDepreciation(org(req), req.body.as_of || today());
  audit(req, 'assets:depreciation', r);
  res.json(r);
}));
app.post('/api/assets/:id/service', wrap(async (req, res) => {
  const a = (await q('SELECT id FROM assets WHERE id=$1 AND org_id=$2', [req.params.id, org(req)])).rows[0];
  if (!a) throw new Error('asset not found');
  const { service_date, odometer, description, cost } = req.body;
  res.json((await q(`INSERT INTO asset_service_log (asset_id,service_date,odometer,description,cost)
    VALUES ($1,$2,$3,$4,$5) RETURNING *`, [a.id, service_date, odometer, description, cost])).rows[0]);
}));
app.get('/api/assets/:id/service', wrap(async (req, res) =>
  res.json((await q(`SELECT s.* FROM asset_service_log s JOIN assets a ON a.id=s.asset_id
    WHERE s.asset_id=$1 AND a.org_id=$2 ORDER BY service_date DESC`, [req.params.id, org(req)])).rows)));

// ============ AI SUGGESTIONS ============
app.get('/api/ai/status', wrap(async (req, res) => res.json({ enabled: !!process.env.ANTHROPIC_API_KEY })));
app.post('/api/ai/suggest/:accountId', wrap(async (req, res) => {
  await ownAccount(req, Number(req.params.accountId));
  res.json(await assets.aiSuggest(org(req), Number(req.params.accountId)));
}));
// apply a suggestion = post it
app.post('/api/ai/apply', wrap(async (req, res) => {
  const { txn_id, account_id } = req.body;
  const t = (await q(`SELECT t.*, b.account_id AS bank_account_id FROM imported_txns t
    JOIN import_batches b ON b.id=t.batch_id WHERE t.id=$1 AND b.org_id=$2`, [txn_id, org(req)])).rows[0];
  if (!t || t.entry_id) throw new Error('txn not available');
  const id = await postImportedTxn(t, t.bank_account_id, account_id, null, org(req));
  await q('UPDATE ai_suggestions SET applied=true WHERE txn_id=$1', [txn_id]);
  res.json({ entry_id: id });
}));

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`US Tow Books on :${port}`));
