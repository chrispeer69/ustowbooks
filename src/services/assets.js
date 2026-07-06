import { q, tx } from '../db.js';
import { sysAccount } from './billing.js';

const r2 = n => Math.round(n * 100) / 100;
const monthEnd = d => { const x = new Date(d + 'T00:00:00Z'); x.setUTCMonth(x.getUTCMonth() + 1, 0); return x.toISOString().slice(0,10); };
const nextMonthEnd = d => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(1); x.setUTCMonth(x.getUTCMonth() + 2, 0); return x.toISOString().slice(0,10); };

// Create asset + optional purchase JE (DR asset, CR cash/AP)
export async function createAsset(orgId, a) {
  const assetAcct = a.asset_account_id || await sysAccount(orgId, '1500', 'Fixed Assets', 'asset');
  const accum = a.accum_account_id || await sysAccount(orgId, '1600', 'Accumulated Depreciation', 'asset');
  const exp = a.expense_account_id || await sysAccount(orgId, '6200', 'Depreciation Expense', 'expense');
  return tx(async c => {
    let purchase_entry_id = null;
    if (a.paid_from_account_id) {
      const je = (await c.query(
        `INSERT INTO journal_entries (org_id,entry_date,memo,source) VALUES ($1,$2,$3,'manual') RETURNING id`,
        [orgId, a.purchase_date, `Asset purchase — ${a.name}`])).rows[0];
      await c.query(`INSERT INTO entry_lines (entry_id,account_id,debit,credit) VALUES ($1,$2,$3,0),($1,$4,0,$3)`,
        [je.id, assetAcct, a.cost, a.paid_from_account_id]);
      purchase_entry_id = je.id;
    }
    return (await c.query(
      `INSERT INTO assets (org_id,name,category,vin,plate,purchase_date,cost,salvage,life_months,
        asset_account_id,accum_account_id,expense_account_id,purchase_entry_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8,0),$9,$10,$11,$12,$13) RETURNING *`,
      [orgId, a.name, a.category || 'equipment', a.vin, a.plate, a.purchase_date, a.cost,
       a.salvage, a.life_months, assetAcct, accum, exp, purchase_entry_id])).rows[0];
  });
}

// Post straight-line depreciation for all months due through as_of (month-ends)
export async function runDepreciation(orgId, asOf) {
  const assets = (await q('SELECT * FROM assets WHERE org_id=$1 AND NOT disposed', [orgId])).rows;
  let posted = 0, total = 0;
  for (const a of assets) {
    const monthly = r2((Number(a.cost) - Number(a.salvage)) / a.life_months);
    let already = 0;
    if (a.posted_through) {
      const pt = new Date(a.posted_through), pd = new Date(a.purchase_date);
      already = (pt.getUTCFullYear() - pd.getUTCFullYear()) * 12 + (pt.getUTCMonth() - pd.getUTCMonth()) + 1;
    }
    let period = a.posted_through
      ? nextMonthEnd(a.posted_through.toISOString().slice(0,10))
      : monthEnd(a.purchase_date.toISOString().slice(0,10));
    while (period <= asOf && already < a.life_months) {
      // final month absorbs rounding
      const amt = (already === a.life_months - 1)
        ? r2(Number(a.cost) - Number(a.salvage) - monthly * (a.life_months - 1)) : monthly;
      await tx(async c => {
        const je = (await c.query(
          `INSERT INTO journal_entries (org_id,entry_date,memo,source) VALUES ($1,$2,$3,'depreciation') RETURNING id`,
          [orgId, period, `Depreciation — ${a.name}`])).rows[0];
        await c.query(`INSERT INTO entry_lines (entry_id,account_id,debit,credit) VALUES ($1,$2,$3,0),($1,$4,0,$3)`,
          [je.id, a.expense_account_id, amt, a.accum_account_id]);
        await c.query('UPDATE assets SET posted_through=$1 WHERE id=$2', [period, a.id]);
      });
      total = r2(total + amt); posted++; already++;
      period = nextMonthEnd(period);
    }
  }
  return { entries_posted: posted, total_depreciation: total };
}

// Asset register with accumulated + net book value
export async function assetRegister(orgId) {
  return (await q(`
    SELECT a.*, COALESCE(dep.accum,0) AS accumulated,
           a.cost - COALESCE(dep.accum,0) AS net_book_value
    FROM assets a
    LEFT JOIN LATERAL (
      SELECT SUM(l.credit) AS accum FROM entry_lines l
      JOIN journal_entries je ON je.id = l.entry_id
      WHERE l.account_id = a.accum_account_id AND je.memo LIKE '%' || a.name || '%' AND je.source='depreciation'
    ) dep ON true
    WHERE a.org_id=$1 ORDER BY a.purchase_date`, [orgId])).rows;
}

// ---- AI-powered categorization suggestions (env-gated: ANTHROPIC_API_KEY) ----
export async function aiSuggest(orgId, bankAccountId) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('set ANTHROPIC_API_KEY to enable AI suggestions');
  const txns = (await q(`
    SELECT t.id, t.txn_date, t.amount, t.description
    FROM imported_txns t JOIN import_batches b ON b.id=t.batch_id
    WHERE b.org_id=$1 AND b.account_id=$2 AND t.entry_id IS NULL AND t.matched_line_id IS NULL
    LIMIT 50`, [orgId, bankAccountId])).rows;
  if (!txns.length) return { suggestions: [] };
  const coa = (await q(`SELECT code,name,type FROM accounts WHERE org_id=$1 AND active AND type IN ('income','expense')`, [orgId])).rows;

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: process.env.AI_MODEL || 'claude-haiku-4-5-20251001',
      max_tokens: 2000,
      messages: [{ role: 'user', content:
        `Categorize bank transactions to chart-of-accounts codes. Chart: ${JSON.stringify(coa)}. ` +
        `Transactions: ${JSON.stringify(txns)}. Positive amount = deposit (income codes), negative = spend (expense codes). ` +
        `Reply ONLY a JSON array: [{"id":<txn id>,"code":"<account code>"}] — no prose, no markdown.` }]
    })
  });
  const data = await resp.json();
  if (!resp.ok) throw new Error(data.error?.message || 'AI request failed');
  const text = data.content.filter(b => b.type === 'text').map(b => b.text).join('');
  const parsed = JSON.parse(text.replace(/```json|```/g, '').trim());
  const byCode = Object.fromEntries((await q('SELECT code,id FROM accounts WHERE org_id=$1', [orgId])).rows.map(r => [r.code, r.id]));
  const out = [];
  for (const s of parsed) {
    if (!byCode[s.code]) continue;
    await q('INSERT INTO ai_suggestions (org_id, txn_id, suggested_code) VALUES ($1,$2,$3)', [orgId, s.id, s.code]);
    const t = txns.find(t => t.id === s.id);
    if (t) out.push({ ...t, suggested_code: s.code, suggested_account_id: byCode[s.code] });
  }
  return { suggestions: out };
}
