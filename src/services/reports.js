import { q } from '../db.js';

// Register for one account
export const register = (accountId, from, to) => q(`
  SELECT l.id AS line_id, je.id AS entry_id, je.entry_date, je.memo AS entry_memo, je.source,
         p.name AS payee, l.debit, l.credit, l.cleared, l.memo AS line_memo,
         SUM(l.debit - l.credit) OVER (ORDER BY je.entry_date, je.id, l.id) AS running
  FROM entry_lines l
  JOIN journal_entries je ON je.id = l.entry_id
  LEFT JOIN payees p ON p.id = l.payee_id
  WHERE l.account_id = $1 AND je.entry_date BETWEEN $2 AND $3
  ORDER BY je.entry_date, je.id, l.id`,
  [accountId, from, to]).then(r => r.rows);

export const trialBalance = (asOf, orgId) => q(`
  SELECT a.code, a.name, a.type,
         COALESCE(SUM(l.debit),0)  AS debits,
         COALESCE(SUM(l.credit),0) AS credits,
         COALESCE(SUM(l.debit - l.credit),0) AS balance
  FROM accounts a
  LEFT JOIN (entry_lines l JOIN journal_entries je ON je.id = l.entry_id AND je.entry_date <= $1)
    ON l.account_id = a.id
  WHERE a.active AND a.org_id=$2
  GROUP BY a.id ORDER BY a.code`, [asOf, orgId]).then(r => r.rows);

export const profitLoss = (from, to, orgId) => q(`
  SELECT a.code, a.name, a.type,
         CASE WHEN a.type='income'  THEN COALESCE(SUM(l.credit - l.debit),0)
              WHEN a.type='expense' THEN COALESCE(SUM(l.debit - l.credit),0) END AS amount
  FROM accounts a
  JOIN entry_lines l ON l.account_id = a.id
  JOIN journal_entries je ON je.id = l.entry_id
  WHERE a.org_id=$3 AND a.type IN ('income','expense') AND je.entry_date BETWEEN $1 AND $2
  GROUP BY a.id HAVING SUM(l.debit) <> 0 OR SUM(l.credit) <> 0
  ORDER BY a.type DESC, a.code`, [from, to, orgId]).then(r => r.rows);

export const balanceSheet = (asOf, orgId) => q(`
  SELECT a.code, a.name, a.type,
         CASE WHEN a.type='asset' THEN COALESCE(SUM(l.debit - l.credit),0)
              ELSE COALESCE(SUM(l.credit - l.debit),0) END AS balance
  FROM accounts a
  LEFT JOIN (entry_lines l JOIN journal_entries je ON je.id = l.entry_id AND je.entry_date <= $1)
    ON l.account_id = a.id
  WHERE a.org_id=$2 AND a.type IN ('asset','liability','equity')
  GROUP BY a.id ORDER BY a.type, a.code`, [asOf, orgId]).then(r => r.rows);

// 1099 totals per payee for a tax year
export const totals1099 = (year, orgId) => q(`
  SELECT p.id, p.name, p.tin, p.address1, p.city, p.state, p.zip, SUM(l.debit) AS total_paid
  FROM entry_lines l
  JOIN payees p ON p.id = l.payee_id AND p.track_1099
  JOIN journal_entries je ON je.id = l.entry_id
  JOIN accounts a ON a.id = l.account_id AND a.type = 'expense'
  WHERE p.org_id=$2 AND EXTRACT(YEAR FROM je.entry_date) = $1
  GROUP BY p.id HAVING SUM(l.debit) >= 600
  ORDER BY p.name`, [year, orgId]).then(r => r.rows);

// Reconciliation summary: cleared balance vs ledger balance
export const reconSummary = (accountId, asOf) => q(`
  SELECT
    COALESCE(SUM(l.debit - l.credit) FILTER (WHERE l.cleared),0) AS cleared_balance,
    COALESCE(SUM(l.debit - l.credit),0) AS ledger_balance,
    COUNT(*) FILTER (WHERE NOT l.cleared) AS outstanding_count
  FROM entry_lines l
  JOIN journal_entries je ON je.id = l.entry_id
  WHERE l.account_id = $1 AND je.entry_date <= $2`, [accountId, asOf]).then(r => r.rows[0]);

// Cash flow (cash basis): counter-account breakdown of movements in is_cash accounts
export const cashFlow = (from, to, orgId) => q(`
  WITH cash_entries AS (
    SELECT DISTINCT je.id FROM journal_entries je
    JOIN entry_lines l ON l.entry_id = je.id
    JOIN accounts a ON a.id = l.account_id
    WHERE je.org_id=$3 AND a.is_cash AND je.entry_date BETWEEN $1 AND $2
  )
  SELECT a.code, a.name, a.type,
         SUM(l.credit - l.debit) AS cash_impact   -- credit to counter acct = cash in
  FROM entry_lines l
  JOIN accounts a ON a.id = l.account_id AND NOT a.is_cash
  WHERE l.entry_id IN (SELECT id FROM cash_entries)
  GROUP BY a.id HAVING SUM(l.credit - l.debit) <> 0
  ORDER BY cash_impact DESC`, [from, to, orgId]).then(r => r.rows);
