import PDFDocument from 'pdfkit';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';

// Layout: standard business voucher check — check on top 3.5", two voucher stubs below.
// MICR: drop GnuMICR.ttf into /fonts (free E-13B font). Without it, MICR line is skipped
// (fine if using pre-printed check stock with MICR already on it).
const MICR_FONT = fileURLToPath(new URL('../../fonts/GnuMICR.ttf', import.meta.url));

const money = n => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const ONES = ['','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen'];
const TENS = ['','','twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety'];
function words(n) {
  n = Math.floor(n);
  if (n === 0) return 'zero';
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n/10)] + (n%10 ? '-' + ONES[n%10] : '');
  if (n < 1000) return ONES[Math.floor(n/100)] + ' hundred' + (n%100 ? ' ' + words(n%100) : '');
  if (n < 1e6) return words(Math.floor(n/1000)) + ' thousand' + (n%1000 ? ' ' + words(n%1000) : '');
  return words(Math.floor(n/1e6)) + ' million' + (n%1e6 ? ' ' + words(n%1e6) : '');
}
export function amountWords(amt) {
  const d = Math.round((amt % 1) * 100);
  const w = words(Math.floor(amt));
  return `${w.charAt(0).toUpperCase() + w.slice(1)} and ${String(d).padStart(2,'0')}/100`;
}

// check: { check_no, date, amount, memo, payee:{name,address1,city,state,zip}, account:{name,bank_routing,bank_account} }
// company: { name, address1, city, state, zip }  from env or settings
export function renderCheck(doc, chk, company, y = 36) {
  const L = 36, W = 540;
  doc.font('Helvetica-Bold').fontSize(10).text(company.name, L, y);
  doc.font('Helvetica').fontSize(8)
     .text(company.address1 || '', L, y + 12)
     .text([company.city, company.state, company.zip].filter(Boolean).join(', '), L, y + 22);

  doc.font('Helvetica-Bold').fontSize(11).text(String(chk.check_no), L + W - 60, y, { width: 60, align: 'right' });
  doc.font('Helvetica').fontSize(9).text(`Date: ${chk.date}`, L + W - 140, y + 20, { width: 140, align: 'right' });

  // Pay to the order of + amount box
  doc.fontSize(8).text('PAY TO THE\nORDER OF', L, y + 52);
  doc.font('Helvetica-Bold').fontSize(11).text(chk.payee.name, L + 60, y + 55, { width: 330 });
  doc.rect(L + W - 110, y + 50, 110, 20).stroke();
  doc.text(`$ ${money(chk.amount)}`, L + W - 105, y + 55, { width: 100 });

  // amount in words + fill line
  const w = amountWords(Number(chk.amount));
  doc.font('Helvetica').fontSize(10).text(`${w} ${'*'.repeat(Math.max(0, 70 - w.length))} DOLLARS`, L, y + 82, { width: W });

  // payee address block
  doc.fontSize(9)
     .text(chk.payee.name, L + 20, y + 105)
     .text(chk.payee.address1 || '', L + 20, y + 117)
     .text([chk.payee.city, chk.payee.state, chk.payee.zip].filter(Boolean).join(', '), L + 20, y + 129);

  doc.fontSize(8).text(`MEMO  ${chk.memo || ''}`, L, y + 150);
  doc.moveTo(L + 330, y + 158).lineTo(L + W, y + 158).stroke();
  doc.fontSize(7).text('AUTHORIZED SIGNATURE', L + 330, y + 161);

  // MICR line: ⑈check⑈ ⑆routing⑆ account⑈
  if (existsSync(MICR_FONT) && chk.account.bank_routing) {
    doc.font(MICR_FONT).fontSize(12)
       .text(`C${String(chk.check_no).padStart(6,'0')}C A${chk.account.bank_routing}A ${chk.account.bank_account}C`, L + 40, y + 185);
    doc.font('Helvetica');
  }
}

function renderStub(doc, chk, y) {
  const L = 36;
  doc.font('Helvetica').fontSize(9)
     .text(`Check ${chk.check_no}   ${chk.date}   ${chk.payee.name}   $${money(chk.amount)}`, L, y)
     .text(`Memo: ${chk.memo || ''}`, L, y + 14)
     .text(`Account: ${chk.account.name}`, L, y + 28);
}

export function checksPDF(checks, company) {
  const doc = new PDFDocument({ size: 'LETTER', margin: 0 });
  checks.forEach((chk, i) => {
    if (i > 0) doc.addPage();
    renderCheck(doc, chk, company, 36);        // top 3.5" — check
    doc.moveTo(0, 264).lineTo(612, 264).dash(3, { space: 3 }).stroke().undash();
    renderStub(doc, chk, 280);                 // voucher stub 1
    doc.moveTo(0, 528).lineTo(612, 528).dash(3, { space: 3 }).stroke().undash();
    renderStub(doc, chk, 544);                 // voucher stub 2
  });
  doc.end();
  return doc;
}
