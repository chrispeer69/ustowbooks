-- LEDGER CORE — Postgres (Railway)
-- Immutable journal. Corrections = reversing entries only.

CREATE TABLE accounts (
  id          SERIAL PRIMARY KEY,
  code        TEXT UNIQUE NOT NULL,              -- e.g. 1000, 1010, 5000
  name        TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('asset','liability','equity','income','expense')),
  bank_routing TEXT,                             -- only for checking accts (MICR)
  bank_account TEXT,
  next_check_no INTEGER,
  active      BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE payees (
  id         SERIAL PRIMARY KEY,
  name       TEXT UNIQUE NOT NULL,
  address1   TEXT, address2 TEXT, city TEXT, state TEXT, zip TEXT,
  tin        TEXT,                               -- for 1099
  track_1099 BOOLEAN NOT NULL DEFAULT false,
  default_expense_account_id INTEGER REFERENCES accounts(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE journal_entries (
  id          SERIAL PRIMARY KEY,
  entry_date  DATE NOT NULL,
  memo        TEXT,
  source      TEXT NOT NULL DEFAULT 'manual',    -- manual | check | import | reversal
  reverses_id INTEGER REFERENCES journal_entries(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE entry_lines (
  id         SERIAL PRIMARY KEY,
  entry_id   INTEGER NOT NULL REFERENCES journal_entries(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  payee_id   INTEGER REFERENCES payees(id),
  debit      NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (debit  >= 0),
  credit     NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
  memo       TEXT,
  cleared    BOOLEAN NOT NULL DEFAULT false,     -- reconciliation flag
  CHECK (NOT (debit > 0 AND credit > 0))
);
CREATE INDEX idx_lines_account ON entry_lines(account_id);
CREATE INDEX idx_lines_entry   ON entry_lines(entry_id);

-- Balance enforcement: entry must sum debits = credits (deferred trigger)
CREATE OR REPLACE FUNCTION check_entry_balanced() RETURNS trigger AS $$
DECLARE d NUMERIC; c NUMERIC;
BEGIN
  SELECT COALESCE(SUM(debit),0), COALESCE(SUM(credit),0) INTO d, c
    FROM entry_lines WHERE entry_id = COALESCE(NEW.entry_id, OLD.entry_id);
  IF d <> c THEN RAISE EXCEPTION 'Entry % unbalanced: debits % credits %', COALESCE(NEW.entry_id, OLD.entry_id), d, c; END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_balanced
  AFTER INSERT OR UPDATE OR DELETE ON entry_lines
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_entry_balanced();

-- Immutability: block UPDATE/DELETE on posted journal rows (allow cleared-flag flips on lines)
CREATE OR REPLACE FUNCTION block_mutation() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Journal is immutable — post a reversing entry'; END $$ LANGUAGE plpgsql;

CREATE TRIGGER trg_je_immutable BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION block_mutation();

CREATE OR REPLACE FUNCTION lines_limited_update() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Lines are immutable — post a reversing entry'; END IF;
  IF NEW.entry_id <> OLD.entry_id OR NEW.account_id <> OLD.account_id
     OR NEW.debit <> OLD.debit OR NEW.credit <> OLD.credit THEN
    RAISE EXCEPTION 'Only cleared/memo may change — post a reversing entry';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER trg_lines_immutable BEFORE UPDATE OR DELETE ON entry_lines
  FOR EACH ROW EXECUTE FUNCTION lines_limited_update();

CREATE TABLE checks (
  id          SERIAL PRIMARY KEY,
  account_id  INTEGER NOT NULL REFERENCES accounts(id),
  entry_id    INTEGER NOT NULL REFERENCES journal_entries(id),
  payee_id    INTEGER NOT NULL REFERENCES payees(id),
  check_no    INTEGER NOT NULL,
  amount      NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  date        DATE NOT NULL,
  memo        TEXT,
  status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','printed','void','cleared')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (account_id, check_no)
);

CREATE TABLE import_batches (
  id         SERIAL PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  filename   TEXT,
  row_count  INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE imported_txns (
  id        SERIAL PRIMARY KEY,
  batch_id  INTEGER NOT NULL REFERENCES import_batches(id),
  txn_date  DATE NOT NULL,
  amount    NUMERIC(14,2) NOT NULL,               -- signed: + deposit, - withdrawal
  description TEXT NOT NULL,
  dedupe_hash TEXT UNIQUE NOT NULL,               -- sha256(date|amount|desc)
  entry_id  INTEGER REFERENCES journal_entries(id), -- set when categorized/posted
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE categorize_rules (
  id          SERIAL PRIMARY KEY,
  pattern     TEXT NOT NULL,                      -- regex vs description
  account_id  INTEGER NOT NULL REFERENCES accounts(id),
  payee_id    INTEGER REFERENCES payees(id),
  priority    INTEGER NOT NULL DEFAULT 100,
  active      BOOLEAN NOT NULL DEFAULT true
);

-- Seed chart of accounts
INSERT INTO accounts (code,name,type) VALUES
 ('1000','Checking','asset'),
 ('1100','Savings','asset'),
 ('3000','Owner Equity','equity'),
 ('3900','Opening Balance Equity','equity'),
 ('4000','Revenue','income'),
 ('5000','Operating Expenses','expense'),
 ('5100','Software & Subscriptions','expense'),
 ('5200','Contractors','expense'),
 ('5300','Bank Fees','expense');
