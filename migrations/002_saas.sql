-- 002: multi-tenant SaaS layer + full QB-parity features

CREATE TABLE orgs (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO orgs (name) VALUES ('Default');

CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  email TEXT UNIQUE NOT NULL,
  pw_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member','readonly')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

-- org scoping on existing tables (DEFAULT avoids UPDATE against immutability triggers)
ALTER TABLE accounts        ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1 REFERENCES orgs(id);
ALTER TABLE payees          ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1 REFERENCES orgs(id);
ALTER TABLE journal_entries ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1 REFERENCES orgs(id);
ALTER TABLE checks          ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1 REFERENCES orgs(id);
ALTER TABLE import_batches  ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1 REFERENCES orgs(id);
ALTER TABLE categorize_rules ADD COLUMN org_id INTEGER NOT NULL DEFAULT 1 REFERENCES orgs(id);
ALTER TABLE accounts ADD COLUMN is_cash BOOLEAN NOT NULL DEFAULT false;
UPDATE accounts SET is_cash = true WHERE type='asset' AND code IN ('1000','1100');
ALTER TABLE accounts DROP CONSTRAINT accounts_code_key;
ALTER TABLE accounts ADD CONSTRAINT accounts_org_code UNIQUE (org_id, code);
ALTER TABLE payees DROP CONSTRAINT payees_name_key;
ALTER TABLE payees ADD CONSTRAINT payees_org_name UNIQUE (org_id, name);

-- audit trail (append-only)
CREATE TABLE audit_log (
  id BIGSERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL,
  user_id INTEGER,
  action TEXT NOT NULL,          -- e.g. POST /api/checks
  record TEXT,                   -- table:id
  detail JSONB,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION audit_immutable() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'audit log is append-only'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_audit_immutable BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_immutable();

-- reconciliation sessions
CREATE TABLE recon_sessions (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  statement_date DATE NOT NULL,
  statement_balance NUMERIC(14,2) NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- match link: imported txn <-> ledger line
ALTER TABLE imported_txns ADD COLUMN matched_line_id INTEGER REFERENCES entry_lines(id);
ALTER TABLE imported_txns ADD COLUMN fitid TEXT;   -- OFX unique id

-- recurring transactions
CREATE TABLE recurring_templates (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  memo TEXT,
  frequency TEXT NOT NULL CHECK (frequency IN ('weekly','monthly','quarterly','yearly')),
  next_date DATE NOT NULL,
  lines JSONB NOT NULL,          -- [{account_id,payee_id,debit,credit}]
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- receipt capture / attachments
CREATE TABLE attachments (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  entry_id INTEGER REFERENCES journal_entries(id),
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- sales tax
CREATE TABLE tax_rates (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  jurisdiction TEXT NOT NULL,
  rate NUMERIC(7,5) NOT NULL     -- 0.0725 = 7.25%
);

-- invoicing (A/R) and bills (A/P) -> powers aging reports
CREATE TABLE invoices (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  customer_id INTEGER NOT NULL REFERENCES payees(id),
  invoice_date DATE NOT NULL,
  due_date DATE NOT NULL,
  subtotal NUMERIC(14,2) NOT NULL CHECK (subtotal > 0),
  tax_rate_id INTEGER REFERENCES tax_rates(id),
  tax_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  total NUMERIC(14,2) NOT NULL,
  memo TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','void')),
  entry_id INTEGER REFERENCES journal_entries(id),      -- DR A/R CR Revenue (+ CR Sales Tax Payable)
  paid_entry_id INTEGER REFERENCES journal_entries(id), -- DR Cash CR A/R
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE bills (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  vendor_id INTEGER NOT NULL REFERENCES payees(id),
  bill_date DATE NOT NULL,
  due_date DATE NOT NULL,
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  expense_account_id INTEGER NOT NULL REFERENCES accounts(id),
  memo TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','paid','void')),
  entry_id INTEGER REFERENCES journal_entries(id),
  paid_entry_id INTEGER REFERENCES journal_entries(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- mileage tracking
CREATE TABLE mileage (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  trip_date DATE NOT NULL,
  miles NUMERIC(8,1) NOT NULL CHECK (miles > 0),
  purpose TEXT NOT NULL,
  rate NUMERIC(6,3) NOT NULL DEFAULT 0.700,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
