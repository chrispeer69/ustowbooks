import PDFDocument from 'pdfkit';
import { q, tx } from '../db.js';
import { sysAccount } from './billing.js';

// Configurable tax params (update yearly; flat-% WH stands in for Pub 15-T tables)
const P = () => ({
  SS_RATE: 0.062, SS_WAGE_BASE: Number(process.env.SS_WAGE_BASE || 176100),
  MED_RATE: 0.0145, MED_ADDL_RATE: 0.009, MED_ADDL_THRESHOLD: 200000,
  FUTA_RATE: Number(process.env.FUTA_RATE || 0.006), FUTA_WAGE_BASE: 7000
});
const r2 = n => Math.round(n * 100) / 100;

async function ytd(employeeId, year) {
  return (await q(`SELECT COALESCE(SUM(i.gross),0) AS gross FROM payroll_items i
    JOIN payroll_runs r ON r.id=i.run_id
    WHERE i.employee_id=$1 AND EXTRACT(YEAR FROM r.pay_date)=$2 AND r.status <> 'draft'`,
    [employeeId, year])).rows[0].gross;
}

export function calcItem(emp, hours, ytdGross, p = P()) {
  const gross = emp.pay_type === 'salary'
    ? r2(Number(emp.pay_rate) / emp.pay_periods_per_year)
    : r2(Number(emp.pay_rate) * Number(hours || 0));
  const ssTaxable = Math.max(0, Math.min(gross, p.SS_WAGE_BASE - ytdGross));
  const ss = r2(ssTaxable * p.SS_RATE);
  const med_ee = r2(gross * p.MED_RATE + Math.max(0, ytdGross + gross - p.MED_ADDL_THRESHOLD) > 0
    ? gross * p.MED_RATE + Math.max(0, Math.min(gross, ytdGross + gross - p.MED_ADDL_THRESHOLD)) * p.MED_ADDL_RATE
    : gross * p.MED_RATE);
  const med_er = r2(gross * p.MED_RATE);
  const futaTaxable = Math.max(0, Math.min(gross, p.FUTA_WAGE_BASE - ytdGross));
  const futa = r2(futaTaxable * p.FUTA_RATE);
  const fed = r2(gross * Number(emp.fed_wh_pct));
  const state = r2(gross * Number(emp.state_wh_pct));
  const net = r2(gross - fed - state - ss - med_ee);
  return { gross, fed_wh: fed, state_wh: state, ss_ee: ss, ss_er: ss, med_ee: r2(med_ee), med_er, futa_er: futa, net };
}

// items: [{employee_id, hours?}]
export async function createRun(orgId, { pay_date, period_start, period_end, items }) {
  const year = Number(pay_date.slice(0, 4));
  const run = (await q(
    `INSERT INTO payroll_runs (org_id, pay_date, period_start, period_end) VALUES ($1,$2,$3,$4) RETURNING *`,
    [orgId, pay_date, period_start, period_end])).rows[0];
  for (const it of items) {
    const emp = (await q('SELECT * FROM employees WHERE id=$1 AND org_id=$2 AND active', [it.employee_id, orgId])).rows[0];
    if (!emp) throw new Error(`employee ${it.employee_id} not found/active`);
    const c = calcItem(emp, it.hours, Number(await ytd(emp.id, year)));
    await q(`INSERT INTO payroll_items (run_id,employee_id,hours,gross,fed_wh,state_wh,ss_ee,ss_er,med_ee,med_er,futa_er,net)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [run.id, emp.id, it.hours || null, c.gross, c.fed_wh, c.state_wh, c.ss_ee, c.ss_er, c.med_ee, c.med_er, c.futa_er, c.net]);
  }
  return runDetail(orgId, run.id);
}

export async function runDetail(orgId, runId) {
  const run = (await q('SELECT * FROM payroll_runs WHERE id=$1 AND org_id=$2', [runId, orgId])).rows[0];
  if (!run) throw new Error('run not found');
  run.items = (await q(`SELECT i.*, e.first_name, e.last_name FROM payroll_items i
    JOIN employees e ON e.id=i.employee_id WHERE i.run_id=$1 ORDER BY e.last_name`, [runId])).rows;
  return run;
}

// Post journal: DR Wages gross, DR Payroll Tax Exp (ER), CR liab accts, CR cash net
export async function postRun(orgId, runId, cashAccountId) {
  const run = await runDetail(orgId, runId);
  if (run.status !== 'draft') throw new Error(`run is ${run.status}`);
  const sum = k => r2(run.items.reduce((s, i) => s + Number(i[k]), 0));
  const [gross, fed, state, ssee, sser, medee, meder, futa, net] =
    ['gross','fed_wh','state_wh','ss_ee','ss_er','med_ee','med_er','futa_er','net'].map(sum);
  const A = async (code, name, type) => sysAccount(orgId, code, name, type);
  const wages = await A('6000','Payroll Wages','expense');
  const taxExp = await A('6100','Payroll Tax Expense','expense');
  const fedP = await A('2200','Federal WH Payable','liability');
  const stP  = await A('2210','State WH Payable','liability');
  const ficaP= await A('2220','FICA Payable','liability');
  const futaP= await A('2230','FUTA Payable','liability');

  const entryId = await tx(async c => {
    const je = (await c.query(
      `INSERT INTO journal_entries (org_id,entry_date,memo,source) VALUES ($1,$2,$3,'payroll') RETURNING id`,
      [orgId, run.pay_date, `Payroll ${String(run.period_start).slice(0,10)}–${String(run.period_end).slice(0,10)}`])).rows[0];
    const L = (acct, d, cr) => c.query(
      'INSERT INTO entry_lines (entry_id,account_id,debit,credit) VALUES ($1,$2,$3,$4)', [je.id, acct, d, cr]);
    await L(wages, gross, 0);
    await L(taxExp, r2(sser + meder + futa), 0);
    await L(fedP, 0, fed);
    await L(stP, 0, state);
    await L(ficaP, 0, r2(ssee + sser + medee + meder));
    await L(futaP, 0, futa);
    await L(cashAccountId, 0, net);
    await c.query(`UPDATE payroll_runs SET status='posted', entry_id=$1 WHERE id=$2`, [je.id, runId]);
    return je.id;
  });
  return { entry_id: entryId, totals: { gross, fed, state, fica: r2(ssee+sser+medee+meder), futa, net } };
}

// ---- NACHA (ACH) file: PPD credits for employee net pay ----
const pad = (s, n, right = true, ch = ' ') => right ? String(s ?? '').slice(0, n).padEnd(n, ch) : String(s ?? '').slice(0, n).padStart(n, ch);
const num = (n, w) => pad(Math.round(n * 100), w, false, '0');

export async function nachaFile(orgId, runId, company) {
  const run = await runDetail(orgId, runId);
  const emps = {};
  for (const i of run.items) {
    const e = (await q('SELECT * FROM employees WHERE id=$1', [i.employee_id])).rows[0];
    if (!e.bank_routing || !e.bank_account) throw new Error(`${e.first_name} ${e.last_name}: missing bank info`);
    emps[i.employee_id] = e;
  }
  const now = new Date();
  const yymmdd = now.toISOString().slice(2, 10).replace(/-/g, '');
  const hhmm = now.toISOString().slice(11, 16).replace(':', '');
  const odfi = (company.odfi_routing || '0'.repeat(9));         // your bank's routing
  const companyId = '1' + (company.tin || '000000000').replace(/\D/g, '').padStart(9, '0').slice(0, 9);
  const effDate = new Date(run.pay_date).toISOString().slice(2, 10).replace(/-/g, '');

  const lines = [];
  lines.push('101 ' + pad(odfi, 9, false, '0') + pad(companyId, 10) + yymmdd + hhmm + 'A094101' +
    pad(company.bank_name || 'BANK', 23) + pad(company.name, 23) + pad('', 8));
  lines.push('5220' + pad(company.name, 16) + pad('', 20) + companyId + 'PPD' + pad('PAYROLL', 10) +
    yymmdd + effDate + pad('', 3) + '1' + odfi.slice(0, 8) + num(0, 0).slice(0,0) + pad(1, 7, false, '0'));
  let entryCount = 0, credits = 0, hashSum = 0, trace = 1;
  for (const i of run.items) {
    const e = emps[i.employee_id];
    const tc = e.bank_account_type === 'savings' ? '32' : '22';
    hashSum += Number(e.bank_routing.slice(0, 8));
    credits += Number(i.net);
    lines.push('6' + tc + e.bank_routing.slice(0, 8) + e.bank_routing.slice(8, 9) +
      pad(e.bank_account, 17) + num(Number(i.net), 10) + pad(e.id, 15) +
      pad(`${e.first_name} ${e.last_name}`, 22) + '  0' + odfi.slice(0, 8) + pad(trace++, 7, false, '0'));
    entryCount++;
  }
  const hash = pad(String(hashSum).slice(-10), 10, false, '0');
  lines.push('8220' + pad(entryCount, 6, false, '0') + hash + num(0, 12) + num(credits, 12) +
    companyId + pad('', 19) + pad('', 6) + odfi.slice(0, 8) + pad(1, 7, false, '0'));
  const blockCount = Math.ceil((lines.length + 1) / 10);
  lines.push('9' + pad(1, 6, false, '0') + pad(blockCount, 6, false, '0') + pad(entryCount, 8, false, '0') +
    hash + num(0, 12) + num(credits, 12) + pad('', 39));
  while (lines.length % 10 !== 0) lines.push('9'.repeat(94));
  await q('UPDATE payroll_runs SET nacha_generated_at=now(), status=$2 WHERE id=$1', [runId, 'paid']);
  return lines.map(l => pad(l, 94)).join('\n');
}

// ---- paystub PDFs ----
export function paystubsPDF(run, company) {
  const doc = new PDFDocument({ size: 'LETTER', margin: 36 });
  const m = n => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2 });
  run.items.forEach((i, idx) => {
    if (idx > 0) doc.addPage();
    doc.font('Helvetica-Bold').fontSize(13).text(company.name, 36, 40);
    doc.font('Helvetica').fontSize(10)
      .text(`Pay date: ${String(run.pay_date).slice(0,10)}   Period: ${String(run.period_start).slice(0,10)} – ${String(run.period_end).slice(0,10)}`, 36, 60)
      .font('Helvetica-Bold').text(`${i.first_name} ${i.last_name}`, 36, 80).font('Helvetica');
    let y = 110;
    const row = (k, v) => { doc.text(k, 36, y).text(`$ ${m(v)}`, 400, y, { width: 120, align: 'right' }); y += 16; };
    row('Gross pay' + (i.hours ? ` (${i.hours} hrs)` : ''), i.gross);
    row('Federal income tax withheld', -i.fed_wh);
    row('State income tax withheld', -i.state_wh);
    row('Social Security (employee)', -i.ss_ee);
    row('Medicare (employee)', -i.med_ee);
    doc.moveTo(36, y).lineTo(556, y).stroke(); y += 8;
    doc.font('Helvetica-Bold'); row('NET PAY', i.net); doc.font('Helvetica');
  });
  doc.end();
  return doc;
}

// ---- 941 quarterly worksheet + W-2 box data ----
export async function q941(orgId, year, quarter) {
  const months = { 1: ['01','03'], 2: ['04','06'], 3: ['07','09'], 4: ['10','12'] }[quarter];
  return (await q(`
    SELECT COUNT(DISTINCT i.employee_id) AS employees,
      COALESCE(SUM(i.gross),0) AS wages, COALESCE(SUM(i.fed_wh),0) AS fed_wh,
      COALESCE(SUM(i.ss_ee + i.ss_er),0) AS ss_total, COALESCE(SUM(i.med_ee + i.med_er),0) AS med_total
    FROM payroll_items i JOIN payroll_runs r ON r.id=i.run_id
    WHERE r.org_id=$1 AND r.status <> 'draft'
      AND r.pay_date BETWEEN ($2||'-'||$3||'-01')::date AND (($2||'-'||$4||'-01')::date + interval '1 month' - interval '1 day')`,
    [orgId, year, months[0], months[1]])).rows[0];
}

export async function w2Data(orgId, year) {
  return (await q(`
    SELECT e.id, e.first_name, e.last_name, e.ssn, e.address1, e.city, e.state, e.zip,
      SUM(i.gross) AS box1_wages, SUM(i.fed_wh) AS box2_fed,
      SUM(i.gross) AS box3_ss_wages, SUM(i.ss_ee) AS box4_ss_tax,
      SUM(i.gross) AS box5_med_wages, SUM(i.med_ee) AS box6_med_tax,
      SUM(i.state_wh) AS box17_state
    FROM payroll_items i JOIN payroll_runs r ON r.id=i.run_id JOIN employees e ON e.id=i.employee_id
    WHERE r.org_id=$1 AND r.status <> 'draft' AND EXTRACT(YEAR FROM r.pay_date)=$2
    GROUP BY e.id ORDER BY e.last_name`, [orgId, year])).rows;
}
