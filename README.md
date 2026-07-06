# US Tow Books

Full double-entry accounting for a towing company — a QuickBooks replacement you own.
Node/Express + Postgres, single-page UI, no build step.

## What it does

- **Books** — immutable double-entry journal (corrections via reversing entries, DB-enforced balance), account register with running balance and cleared flags, receipt attachments
- **Banking** — CSV + OFX/QFX import with dedupe, regex auto-categorize rules, optional AI categorization (set `ANTHROPIC_API_KEY`), auto-match reconciliation, statement recon sessions that only close when cleared = statement
- **Checks** — voucher check printing (PDF), MICR line with blank stock (drop `GnuMICR.ttf` in `/fonts`), void with auto-reversal, alignment test page
- **A/R + A/P** — invoices with sales tax by jurisdiction, bills, payment posting, aging buckets
- **Payroll** — salary + hourly, draft → post (full JE), paystub PDFs, NACHA ACH file for direct deposit, 941 worksheet, W-2 box data. Flat-% withholding — swap in Pub 15-T tables before filing-grade use
- **Fleet & assets** — trucks with VIN/plate, purchase JE, straight-line depreciation runner, book-value register, service/odometer log
- **Mileage** — trip log + yearly deduction
- **Recurring** — templates (weekly/monthly/quarterly/yearly) that post everything due
- **Reports** — P&L, P&L comparison, balance sheet, trial balance, cash flow, sales tax, 1099-NEC totals + recipient PDFs + IRIS CSV, full journal CSV export (no lock-in)
- **Multi-user** — orgs with owner/admin/accountant/member/readonly roles, invite links, employee self-service paystub portal, append-only audit log

## Deploy to Railway

1. Create a Railway service from this repo (`chrispeer69/ustowbooks`)
2. Add a **Postgres** database to the project — `DATABASE_URL` is auto-injected
3. Optional env vars:
   - `COMPANY_NAME`, `COMPANY_ADDR1`, `COMPANY_CITY`, `COMPANY_STATE`, `COMPANY_ZIP`, `COMPANY_TIN` — printed on checks, 1099s, paystubs
   - `ANTHROPIC_API_KEY` — enables AI bank-feed categorization
   - `ODFI_ROUTING`, `ODFI_BANK_NAME` — your bank's routing info for ACH payroll files
   - `SS_WAGE_BASE`, `FUTA_RATE` — payroll tax params, update yearly
   - `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV` — optional live bank feeds
4. Deploys run `npm run migrate && npm start` automatically (see `railway.json`)
5. Open the app, click **"New company? Create your books"** — first signup creates the org and owner account

## Run locally

```
set DATABASE_URL=postgresql://user:pass@localhost:5433/ustowbooks
npm install
npm run migrate
npm start          # http://localhost:3000
```

## Notes

- **Backups**: enable Railway Postgres daily backups; this is your money record
- Encrypt `employees.ssn` at rest (pgcrypto/KMS) before production payroll
- 1099-NEC Copy A must be e-filed via IRS IRIS at 10+ forms — use the IRIS CSV export; the PDF is the recipient copy
- Check printing: pre-printed stock works out of the box; blank stock needs `fonts/GnuMICR.ttf` + magnetic toner
