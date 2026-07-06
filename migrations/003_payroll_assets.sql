-- 003: payroll + employees, ACH (NACHA), fixed assets/fleet + depreciation, invites, vendor ACH

-- widen roles: accountant (admin-level books access), employee (self-service only)
ALTER TABLE users DROP CONSTRAINT users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('owner','admin','member','readonly','accountant','employee'));

-- accountant/bookkeeper/employee invites
CREATE TABLE invites (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','member','readonly','accountant','employee')),
  token TEXT UNIQUE NOT NULL,
  employee_id INTEGER,                    -- link employee login to employee record
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- vendor ACH fields (payees double as vendors)
ALTER TABLE payees ADD COLUMN bank_routing TEXT;
ALTER TABLE payees ADD COLUMN bank_account TEXT;
ALTER TABLE payees ADD COLUMN bank_account_type TEXT CHECK (bank_account_type IN ('checking','savings'));

-- employees
CREATE TABLE employees (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  first_name TEXT NOT NULL, last_name TEXT NOT NULL,
  email TEXT,
  address1 TEXT, city TEXT, state TEXT, zip TEXT,
  ssn TEXT,                               -- encrypt at rest in production (pgcrypto / KMS)
  hire_date DATE,
  pay_type TEXT NOT NULL CHECK (pay_type IN ('salary','hourly')),
  pay_rate NUMERIC(12,2) NOT NULL,        -- annual salary OR hourly rate
  pay_periods_per_year INTEGER NOT NULL DEFAULT 26,
  fed_wh_pct NUMERIC(6,4) NOT NULL DEFAULT 0.12,   -- flat-% withholding; see Pub 15-T note in README
  state_wh_pct NUMERIC(6,4) NOT NULL DEFAULT 0.03,
  bank_routing TEXT, bank_account TEXT,
  bank_account_type TEXT DEFAULT 'checking' CHECK (bank_account_type IN ('checking','savings')),
  user_id INTEGER REFERENCES users(id),   -- portal access
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- payroll runs
CREATE TABLE payroll_runs (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  pay_date DATE NOT NULL,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','posted','paid')),
  entry_id INTEGER REFERENCES journal_entries(id),
  nacha_generated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE payroll_items (
  id SERIAL PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES payroll_runs(id),
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  hours NUMERIC(7,2),
  gross NUMERIC(12,2) NOT NULL,
  fed_wh NUMERIC(12,2) NOT NULL,
  state_wh NUMERIC(12,2) NOT NULL,
  ss_ee NUMERIC(12,2) NOT NULL, ss_er NUMERIC(12,2) NOT NULL,
  med_ee NUMERIC(12,2) NOT NULL, med_er NUMERIC(12,2) NOT NULL,
  futa_er NUMERIC(12,2) NOT NULL,
  net NUMERIC(12,2) NOT NULL,
  UNIQUE (run_id, employee_id)
);

-- fixed assets + fleet
CREATE TABLE assets (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'equipment' CHECK (category IN ('vehicle','equipment','furniture','building','other')),
  vin TEXT, plate TEXT,                    -- fleet fields
  purchase_date DATE NOT NULL,
  cost NUMERIC(14,2) NOT NULL CHECK (cost > 0),
  salvage NUMERIC(14,2) NOT NULL DEFAULT 0,
  life_months INTEGER NOT NULL CHECK (life_months > 0),
  method TEXT NOT NULL DEFAULT 'SL' CHECK (method IN ('SL')),
  asset_account_id INTEGER NOT NULL REFERENCES accounts(id),
  accum_account_id INTEGER NOT NULL REFERENCES accounts(id),
  expense_account_id INTEGER NOT NULL REFERENCES accounts(id),
  posted_through DATE,                     -- depreciation posted through this month-end
  purchase_entry_id INTEGER REFERENCES journal_entries(id),
  disposed BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE asset_service_log (
  id SERIAL PRIMARY KEY,
  asset_id INTEGER NOT NULL REFERENCES assets(id),
  service_date DATE NOT NULL,
  odometer INTEGER,
  description TEXT NOT NULL,
  cost NUMERIC(12,2)
);

-- AI suggestion audit (what was suggested vs applied)
CREATE TABLE ai_suggestions (
  id SERIAL PRIMARY KEY,
  org_id INTEGER NOT NULL,
  txn_id INTEGER REFERENCES imported_txns(id),
  suggested_code TEXT,
  applied BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
