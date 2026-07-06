import PDFDocument from 'pdfkit';

// Recipient Copy B substitute + payer records. NOTE: Copy A to IRS must be e-filed
// (IRIS, mandatory at 10+ forms) or filed on official scannable red forms — this PDF
// is for recipient/payer copies. IRIS CSV export below covers the IRS side.

export function nec1099PDF(rows, payer, year) {
  const doc = new PDFDocument({ size: 'LETTER', margin: 36 });
  rows.forEach((r, i) => {
    if (i > 0) doc.addPage();
    const L = 36, W = 540;
    doc.rect(L, 40, W, 300).stroke();
    doc.font('Helvetica-Bold').fontSize(14).text(`Form 1099-NEC (${year})`, L + 10, 50);
    doc.fontSize(10).text('Nonemployee Compensation — Copy B (For Recipient)', L + 10, 70);
    doc.moveTo(L, 90).lineTo(L + W, 90).stroke();

    doc.font('Helvetica').fontSize(8).text("PAYER'S name, address, TIN", L + 10, 98);
    doc.fontSize(10).text(`${payer.name}\n${payer.address1 || ''}\n${[payer.city, payer.state, payer.zip].filter(Boolean).join(', ')}\nTIN: ${payer.tin || ''}`, L + 10, 110);

    doc.fontSize(8).text("RECIPIENT'S name, address, TIN", L + 280, 98);
    doc.fontSize(10).text(`${r.name}\n${r.address1 || ''}\n${[r.city, r.state, r.zip].filter(Boolean).join(', ')}\nTIN: ${r.tin || 'MISSING — collect W-9'}`, L + 280, 110);

    doc.moveTo(L, 180).lineTo(L + W, 180).stroke();
    doc.font('Helvetica-Bold').fontSize(11).text('Box 1 — Nonemployee compensation', L + 10, 192);
    doc.fontSize(16).text(`$ ${Number(r.total_paid).toLocaleString('en-US', { minimumFractionDigits: 2 })}`, L + 10, 210);

    doc.font('Helvetica').fontSize(7).text(
      'This is important tax information and is being furnished to the IRS. If you are required to file a return, ' +
      'a negligence penalty or other sanction may be imposed on you if this income is taxable and the IRS determines it has not been reported.',
      L + 10, 300, { width: W - 20 });
  });
  doc.end();
  return doc;
}

// IRIS-friendly CSV (upload/mapping source for IRS IRIS portal or e-file provider)
export function irisCSV(rows, payer, year) {
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['TaxYear','PayerName','PayerTIN','PayerAddress','PayerCity','PayerState','PayerZip',
    'RecipientName','RecipientTIN','RecipientAddress','RecipientCity','RecipientState','RecipientZip','Box1_NEC'];
  const lines = rows.map(r => [year, payer.name, payer.tin, payer.address1, payer.city, payer.state, payer.zip,
    r.name, r.tin, r.address1, r.city, r.state, r.zip, Number(r.total_paid).toFixed(2)].map(esc).join(','));
  return [head.join(','), ...lines].join('\n');
}
