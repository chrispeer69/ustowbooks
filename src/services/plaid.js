// OPTIONAL live bank feeds via Plaid. Enable by setting:
//   PLAID_CLIENT_ID, PLAID_SECRET, PLAID_ENV (sandbox|development|production)
// Flow: /api/plaid/link-token -> Plaid Link in UI -> /api/plaid/exchange -> /api/plaid/sync
// Pricing note: Transactions product ~$0.30/connected account/month at low volume.
import { createHash } from 'crypto';
import { q } from '../db.js';

const BASE = { sandbox: 'https://sandbox.plaid.com', development: 'https://development.plaid.com', production: 'https://production.plaid.com' };
const enabled = () => !!(process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET);
const call = async (path, body) => {
  const r = await fetch(`${BASE[process.env.PLAID_ENV || 'sandbox']}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: process.env.PLAID_CLIENT_ID, secret: process.env.PLAID_SECRET, ...body })
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error_message || 'plaid error');
  return j;
};

export async function ensurePlaidTables() {
  await q(`CREATE TABLE IF NOT EXISTS plaid_items (
    id SERIAL PRIMARY KEY, org_id INTEGER NOT NULL, account_id INTEGER NOT NULL,
    access_token TEXT NOT NULL, cursor_val TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
}

export const plaidEnabled = enabled;

export const linkToken = (userId) => call('/link/token/create', {
  user: { client_user_id: String(userId) }, client_name: 'Ledger',
  products: ['transactions'], country_codes: ['US'], language: 'en'
});

export async function exchange(orgId, ledgerAccountId, publicToken) {
  const { access_token } = await call('/item/public_token/exchange', { public_token: publicToken });
  await q('INSERT INTO plaid_items (org_id, account_id, access_token) VALUES ($1,$2,$3)',
    [orgId, ledgerAccountId, access_token]);
  return { ok: true };
}

// incremental sync -> imported_txns (same pipeline as CSV/OFX: dedupe, rules, matching)
export async function sync(orgId) {
  const items = (await q('SELECT * FROM plaid_items WHERE org_id=$1', [orgId])).rows;
  let inserted = 0;
  for (const item of items) {
    let cursor = item.cursor_val, more = true;
    while (more) {
      const r = await call('/transactions/sync', { access_token: item.access_token, cursor });
      const batch = (await q(
        'INSERT INTO import_batches (account_id, org_id, filename, row_count) VALUES ($1,$2,$3,$4) RETURNING id',
        [item.account_id, orgId, 'plaid-sync', r.added.length])).rows[0];
      for (const t of r.added) {
        const hash = createHash('sha256').update(`${item.account_id}|plaid|${t.transaction_id}`).digest('hex');
        const res = await q(
          `INSERT INTO imported_txns (batch_id, txn_date, amount, description, dedupe_hash, fitid)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (dedupe_hash) DO NOTHING`,
          [batch.id, t.date, -t.amount /* plaid: positive = outflow */, t.name, hash, t.transaction_id]);
        inserted += res.rowCount;
      }
      cursor = r.next_cursor; more = r.has_more;
    }
    await q('UPDATE plaid_items SET cursor_val=$1 WHERE id=$2', [cursor, item.id]);
  }
  return { items: items.length, inserted };
}
