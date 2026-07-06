import { q, tx } from '../db.js';

// find-or-create system accounts per org
export async function sysAccount(orgId, code, name, type) {
  const r = await q('SELECT id FROM accounts WHERE org_id=$1 AND code=$2', [orgId, code]);
  if (r.rows.length) return r.rows[0].id;
  return (await q('INSERT INTO accounts (org_id,code,name,type) VALUES ($1,$2,$3,$4) RETURNING id',
    [orgId, code, name, type])).rows[0].id;
}

// Invoice: DR A/R total, CR Revenue subtotal, CR Sales Tax Payable tax
export async function createInvoice(orgId, { customer_id, invoice_date, due_date, subtotal, tax_rate_id, memo, revenue_account_id }) {
  const ar = await sysAccount(orgId, '1200', 'Accounts Receivable', 'asset');
  let tax_amount = 0;
  if (tax_rate_id) {
    const rate = (await q('SELECT rate FROM tax_rates WHERE id=$1 AND org_id=$2', [tax_rate_id, orgId])).rows[0];
    if (!rate) throw new Error('tax rate not found');
    tax_amount = Math.round(subtotal * Number(rate.rate) * 100) / 100;
  }
  const total = Number(subtotal) + tax_amount;
  const stp = tax_amount ? await sysAccount(orgId, '2100', 'Sales Tax Payable', 'liability') : null;

  return tx(async c => {
    const je = (await c.query(
      `INSERT INTO journal_entries (org_id, entry_date, memo, source) VALUES ($1,$2,$3,'invoice') RETURNING id`,
      [orgId, invoice_date, `Invoice — ${memo || ''}`])).rows[0];
    await c.query('INSERT INTO entry_lines (entry_id,account_id,payee_id,debit,credit) VALUES ($1,$2,$3,$4,0)',
      [je.id, ar, customer_id, total]);
    await c.query('INSERT INTO entry_lines (entry_id,account_id,payee_id,debit,credit) VALUES ($1,$2,$3,0,$4)',
      [je.id, revenue_account_id, customer_id, subtotal]);
    if (tax_amount) await c.query('INSERT INTO entry_lines (entry_id,account_id,debit,credit) VALUES ($1,$2,0,$3)',
      [je.id, stp, tax_amount]);
    return (await c.query(
      `INSERT INTO invoices (org_id,customer_id,invoice_date,due_date,subtotal,tax_rate_id,tax_amount,total,memo,entry_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [orgId, customer_id, invoice_date, due_date, subtotal, tax_rate_id || null, tax_amount, total, memo, je.id])).rows[0];
  });
}

export async function payInvoice(orgId, invoiceId, cashAccountId, payDate) {
  const inv = (await q('SELECT * FROM invoices WHERE id=$1 AND org_id=$2', [invoiceId, orgId])).rows[0];
  if (!inv) throw new Error('invoice not found');
  if (inv.status !== 'open') throw new Error(`invoice is ${inv.status}`);
  const ar = await sysAccount(orgId, '1200', 'Accounts Receivable', 'asset');
  return tx(async c => {
    const je = (await c.query(
      `INSERT INTO journal_entries (org_id, entry_date, memo, source) VALUES ($1,$2,$3,'invoice') RETURNING id`,
      [orgId, payDate, `Payment invoice #${inv.id}`])).rows[0];
    await c.query(`INSERT INTO entry_lines (entry_id,account_id,payee_id,debit,credit) VALUES
      ($1,$2,$3,$4,0),($1,$5,$3,0,$4)`, [je.id, cashAccountId, inv.customer_id, inv.total, ar]);
    await c.query(`UPDATE invoices SET status='paid', paid_entry_id=$1 WHERE id=$2`, [je.id, inv.id]);
    return je.id;
  });
}

// Bill: DR expense, CR A/P
export async function createBill(orgId, { vendor_id, bill_date, due_date, amount, expense_account_id, memo }) {
  const ap = await sysAccount(orgId, '2000', 'Accounts Payable', 'liability');
  return tx(async c => {
    const je = (await c.query(
      `INSERT INTO journal_entries (org_id, entry_date, memo, source) VALUES ($1,$2,$3,'bill') RETURNING id`,
      [orgId, bill_date, `Bill — ${memo || ''}`])).rows[0];
    await c.query(`INSERT INTO entry_lines (entry_id,account_id,payee_id,debit,credit) VALUES
      ($1,$2,$3,$4,0),($1,$5,$3,0,$4)`, [je.id, expense_account_id, vendor_id, amount, ap]);
    return (await c.query(
      `INSERT INTO bills (org_id,vendor_id,bill_date,due_date,amount,expense_account_id,memo,entry_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [orgId, vendor_id, bill_date, due_date, amount, expense_account_id, memo, je.id])).rows[0];
  });
}

export async function payBill(orgId, billId, cashAccountId, payDate) {
  const bill = (await q('SELECT * FROM bills WHERE id=$1 AND org_id=$2', [billId, orgId])).rows[0];
  if (!bill) throw new Error('bill not found');
  if (bill.status !== 'open') throw new Error(`bill is ${bill.status}`);
  const ap = await sysAccount(orgId, '2000', 'Accounts Payable', 'liability');
  return tx(async c => {
    const je = (await c.query(
      `INSERT INTO journal_entries (org_id, entry_date, memo, source) VALUES ($1,$2,$3,'bill') RETURNING id`,
      [orgId, payDate, `Payment bill #${bill.id}`])).rows[0];
    await c.query(`INSERT INTO entry_lines (entry_id,account_id,payee_id,debit,credit) VALUES
      ($1,$2,$3,$4,0),($1,$5,$3,0,$4)`, [je.id, ap, bill.vendor_id, bill.amount, cashAccountId]);
    await c.query(`UPDATE bills SET status='paid', paid_entry_id=$1 WHERE id=$2`, [je.id, bill.id]);
    return je.id;
  });
}

// Aging buckets off due_date for open items
const AGING = `
  SELECT p.name, x.id, x.due_date, x.total,
    CASE WHEN CURRENT_DATE <= x.due_date THEN 'current'
         WHEN CURRENT_DATE - x.due_date <= 30 THEN '1-30'
         WHEN CURRENT_DATE - x.due_date <= 60 THEN '31-60'
         WHEN CURRENT_DATE - x.due_date <= 90 THEN '61-90'
         ELSE '90+' END AS bucket
  FROM %TBL% x JOIN payees p ON p.id = x.%PARTY%
  WHERE x.org_id = $1 AND x.status = 'open' ORDER BY x.due_date`;

export const arAging = orgId =>
  q(AGING.replace('%TBL%', 'invoices').replace('%PARTY%', 'customer_id'), [orgId]).then(r => r.rows);
export const apAging = orgId =>
  q(AGING.replace('%TBL%', '(SELECT id,org_id,vendor_id,due_date,amount AS total,status FROM bills)')
         .replace('%PARTY%', 'vendor_id'), [orgId]).then(r => r.rows);

// RECURRING — post all due templates, advance next_date
const advance = (d, f) => {
  const dt = new Date(d + 'T00:00:00Z');
  if (f === 'weekly') dt.setUTCDate(dt.getUTCDate() + 7);
  else if (f === 'monthly') dt.setUTCMonth(dt.getUTCMonth() + 1);
  else if (f === 'quarterly') dt.setUTCMonth(dt.getUTCMonth() + 3);
  else dt.setUTCFullYear(dt.getUTCFullYear() + 1);
  return dt.toISOString().slice(0, 10);
};

export async function runRecurring(orgId, asOf) {
  const due = (await q(
    `SELECT * FROM recurring_templates WHERE org_id=$1 AND active AND next_date <= $2`, [orgId, asOf])).rows;
  let posted = 0;
  for (const t of due) {
    let d = t.next_date.toISOString ? t.next_date.toISOString().slice(0,10) : String(t.next_date).slice(0,10);
    while (d <= asOf) {
      await tx(async c => {
        const je = (await c.query(
          `INSERT INTO journal_entries (org_id, entry_date, memo, source) VALUES ($1,$2,$3,'recurring') RETURNING id`,
          [orgId, d, `${t.name}${t.memo ? ' — ' + t.memo : ''}`])).rows[0];
        for (const l of t.lines)
          await c.query('INSERT INTO entry_lines (entry_id,account_id,payee_id,debit,credit) VALUES ($1,$2,$3,$4,$5)',
            [je.id, l.account_id, l.payee_id || null, l.debit || 0, l.credit || 0]);
      });
      posted++;
      d = advance(d, t.frequency);
    }
    await q('UPDATE recurring_templates SET next_date=$1 WHERE id=$2', [d, t.id]);
  }
  return { templates: due.length, posted };
}
