import { parse } from 'csv-parse/sync';
import { createHash } from 'crypto';
import { q, tx } from '../db.js';

const sha = s => createHash('sha256').update(s).digest('hex');

// mapping: { date: 'Date', description: 'Description', amount: 'Amount' }
//   OR    { date: 'Date', description: 'Description', debit: 'Withdrawals', credit: 'Deposits' }
// dateFormat handled loosely: MM/DD/YYYY or YYYY-MM-DD
function parseDate(s) {
  s = s.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    const yr = m[3].length === 2 ? '20' + m[3] : m[3];
    return `${yr}-${m[1].padStart(2,'0')}-${m[2].padStart(2,'0')}`;
  }
  throw new Error(`Unparseable date: ${s}`);
}

const num = s => parseFloat(String(s ?? '').replace(/[$,()\s]/g, m => m === '(' ? '-' : '') || '0');

export async function importCSV({ accountId, orgId, filename, buffer, mapping }) {
  const rows = parse(buffer, { columns: true, skip_empty_lines: true, trim: true });
  const batch = (await q(
    'INSERT INTO import_batches (account_id, org_id, filename, row_count) VALUES ($1,$2,$3,$4) RETURNING id',
    [accountId, orgId, filename, rows.length]
  )).rows[0];

  let inserted = 0, dupes = 0;
  for (const r of rows) {
    const date = parseDate(r[mapping.date]);
    const desc = String(r[mapping.description] ?? '').trim();
    let amount;
    if (mapping.amount) amount = num(r[mapping.amount]);
    else amount = num(r[mapping.credit]) - Math.abs(num(r[mapping.debit]));
    if (!amount) continue;
    const hash = sha(`${accountId}|${date}|${amount.toFixed(2)}|${desc}`);
    const res = await q(
      `INSERT INTO imported_txns (batch_id, txn_date, amount, description, dedupe_hash)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (dedupe_hash) DO NOTHING RETURNING id`,
      [batch.id, date, amount, desc, hash]
    );
    res.rowCount ? inserted++ : dupes++;
  }
  return { batchId: batch.id, total: rows.length, inserted, dupes };
}

// Apply regex rules, post journal entries for matched uncategorized txns
export async function autoCategorize(bankAccountId, orgId) {
  const rules = (await q('SELECT * FROM categorize_rules WHERE org_id=$1 AND active ORDER BY priority', [orgId])).rows;
  const txns = (await q(
    `SELECT t.* FROM imported_txns t JOIN import_batches b ON b.id=t.batch_id
     WHERE b.account_id=$1 AND b.org_id=$2 AND t.entry_id IS NULL AND t.matched_line_id IS NULL`, [bankAccountId, orgId]
  )).rows;

  let posted = 0;
  for (const t of txns) {
    const rule = rules.find(r => { try { return new RegExp(r.pattern, 'i').test(t.description); } catch { return false; } });
    if (!rule) continue;
    await postImportedTxn(t, bankAccountId, rule.account_id, rule.payee_id, orgId);
    posted++;
  }
  return { matched: posted, remaining: txns.length - posted };
}

export async function postImportedTxn(t, bankAccountId, categoryAccountId, payeeId = null, orgId = 1) {
  const amt = Math.abs(Number(t.amount));
  const isDeposit = Number(t.amount) > 0;
  return tx(async c => {
    const je = (await c.query(
      `INSERT INTO journal_entries (org_id, entry_date, memo, source) VALUES ($1,$2,$3,'import') RETURNING id`,
      [orgId, t.txn_date, t.description]
    )).rows[0];
    // deposit: DR bank / CR category — withdrawal: DR category / CR bank
    await c.query(
      `INSERT INTO entry_lines (entry_id, account_id, payee_id, debit, credit) VALUES
       ($1,$2,$3,$4,$5), ($1,$6,$3,$7,$8)`,
      isDeposit
        ? [je.id, bankAccountId, payeeId, amt, 0, categoryAccountId, 0, amt]
        : [je.id, categoryAccountId, payeeId, amt, 0, bankAccountId, 0, amt]
    );
    await c.query('UPDATE imported_txns SET entry_id=$1 WHERE id=$2', [je.id, t.id]);
    return je.id;
  });
}
