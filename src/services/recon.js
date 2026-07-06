import { createHash } from 'crypto';
import { q } from '../db.js';

const sha = s => createHash('sha256').update(s).digest('hex');

// OFX/QFX: SGML-ish. Extract <STMTTRN>…</STMTTRN> blocks.
export function parseOFX(text) {
  const txns = [];
  const blocks = text.match(/<STMTTRN>[\s\S]*?<\/STMTTRN>/gi) || [];
  const tag = (b, t) => (b.match(new RegExp(`<${t}>([^<\\r\\n]+)`, 'i')) || [])[1]?.trim();
  for (const b of blocks) {
    const dt = tag(b, 'DTPOSTED') || '';
    const date = `${dt.slice(0,4)}-${dt.slice(4,6)}-${dt.slice(6,8)}`;
    txns.push({
      date,
      amount: parseFloat(tag(b, 'TRNAMT')),
      description: tag(b, 'NAME') || tag(b, 'MEMO') || '',
      fitid: tag(b, 'FITID') || null
    });
  }
  return txns;
}

export async function importOFX({ accountId, orgId, filename, text }) {
  const txns = parseOFX(text);
  const batch = (await q(
    'INSERT INTO import_batches (account_id, org_id, filename, row_count) VALUES ($1,$2,$3,$4) RETURNING id',
    [accountId, orgId, filename, txns.length])).rows[0];
  let inserted = 0, dupes = 0;
  for (const t of txns) {
    if (!t.amount || !/^\d{4}-\d{2}-\d{2}$/.test(t.date)) continue;
    const hash = t.fitid ? sha(`${accountId}|fitid|${t.fitid}`)
                         : sha(`${accountId}|${t.date}|${t.amount.toFixed(2)}|${t.description}`);
    const r = await q(
      `INSERT INTO imported_txns (batch_id, txn_date, amount, description, dedupe_hash, fitid)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (dedupe_hash) DO NOTHING RETURNING id`,
      [batch.id, t.date, t.amount, t.description, hash, t.fitid]);
    r.rowCount ? inserted++ : dupes++;
  }
  return { batchId: batch.id, total: txns.length, inserted, dupes };
}

// MATCHING ENGINE
// For each unmatched imported txn on a bank account, find an unmatched, uncleared
// ledger line with the same signed amount within ±N days. Exact single match -> auto:
// mark line cleared, link txn. Multiple/none -> return as suggestion/unmatched.
export async function matchAccount(orgId, bankAccountId, windowDays = 5) {
  const txns = (await q(`
    SELECT t.* FROM imported_txns t JOIN import_batches b ON b.id=t.batch_id
    WHERE b.org_id=$1 AND b.account_id=$2 AND t.matched_line_id IS NULL AND t.entry_id IS NULL
    ORDER BY t.txn_date`, [orgId, bankAccountId])).rows;

  const results = { auto: 0, suggestions: [], unmatched: [] };
  for (const t of txns) {
    const amt = Number(t.amount);
    // bank +amount = money in = debit to cash; -amount = credit to cash
    const cand = (await q(`
      SELECT l.id, l.debit, l.credit, je.entry_date, je.memo
      FROM entry_lines l
      JOIN journal_entries je ON je.id = l.entry_id
      WHERE l.account_id = $1 AND NOT l.cleared AND l.id NOT IN
            (SELECT matched_line_id FROM imported_txns WHERE matched_line_id IS NOT NULL)
        AND ((($2::numeric) > 0 AND l.debit  = $3) OR (($2::numeric) < 0 AND l.credit = $3))
        AND je.entry_date BETWEEN $4::date - $5::int AND $4::date + $5::int
      ORDER BY ABS(je.entry_date - $4::date)`,
      [bankAccountId, amt, Math.abs(amt), t.txn_date, windowDays])).rows;

    if (cand.length === 1) {
      await q('UPDATE entry_lines SET cleared = true WHERE id = $1', [cand[0].id]);
      await q('UPDATE imported_txns SET matched_line_id = $1 WHERE id = $2', [cand[0].id, t.id]);
      results.auto++;
    } else if (cand.length > 1) {
      results.suggestions.push({ txn: t, candidates: cand });
    } else {
      results.unmatched.push(t);
    }
  }
  return results;
}

export async function manualMatch(txnId, lineId) {
  await q('UPDATE entry_lines SET cleared = true WHERE id = $1', [lineId]);
  await q('UPDATE imported_txns SET matched_line_id = $1 WHERE id = $2', [lineId, txnId]);
}
