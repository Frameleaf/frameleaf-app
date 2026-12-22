import type { InvoiceRow } from 'src/repositories/photography-invoice.repository.js';
import { emailText } from 'src/emails/components/email-locale.js';
import { createClientsPdf, pdfLocale } from 'src/utils/photography-contract-pdf.js';

/** FL-2115: a large diagonal mark over each page, see-through so the text under it stays readable. */
function stampEveryPage(doc: PDFKit.PDFDocument, text: string) {
  const { start, count } = doc.bufferedPageRange();
  for (let index = start; index < start + count; index++) {
    doc.switchToPage(index);
    const { width, height } = doc.page;
    doc.font('sans').fontSize(100);
    const size = Math.min(150, (100 * width * 0.85) / doc.widthOfString(text));
    doc.fontSize(size);
    doc
      .save()
      .rotate(-35, { origin: [width / 2, height / 2] })
      .fillColor('#b3261e', 0.3)
      .text(text, (width - doc.widthOfString(text)) / 2, (height - doc.currentLineHeight()) / 2, { lineBreak: false })
      .restore();
  }
}

/** FL-1081: an invoice as PDF/A-3b, rendered on request from its stored lines and totals (FL-1075 renderer). */
export function renderInvoicePdf(input: {
  row: InvoiceRow;
  label: string;
  studio: { name: string; email: string };
  locale: string;
  money: (amount: number) => string;
  date: (value: string) => string;
  /** When it was first sent; nothing for a draft. */
  issued?: string;
}) {
  const { row, studio, money, date } = input;
  const locale = pdfLocale(input.locale);
  const t = (key: Parameters<typeof emailText>[1], values?: Record<string, string>) => emailText(locale, key, values);
  const title = t('invoice_pdf_title', { number: input.label });
  const { doc, done } = createClientsPdf(locale, { Title: title, Author: studio.name }, true);
  const right = (text: string, y: number) =>
    doc.text(text, doc.page.margins.left, y, { width: doc.page.width - doc.page.margins.left * 2, align: 'right' });
  const pair = (label: string, value: string, bold = false) => {
    const y = doc.y;
    doc
      .font(bold ? 'sans' : 'serif')
      .fontSize(11)
      .fillColor('#111111')
      .text(label, doc.page.margins.left, y);
    right(value, y);
    doc.moveDown(0.3);
  };

  doc.font('sans').fontSize(10).fillColor('#555555').text([studio.name, studio.email].filter(Boolean).join(' · '));
  doc.moveDown(0.5).font('sans').fontSize(20).fillColor('#111111').text(title);
  doc
    .moveDown(0.3)
    .font('serif')
    .fontSize(11)
    .text(t('invoice_pdf_prepared_for', { name: row.clientName }));
  if (input.issued) {
    doc.text(t('invoice_pdf_issued', { date: input.issued }));
  }
  doc.moveDown();
  for (const line of row.lines) {
    const y = doc.y;
    doc
      .font('serif')
      .fontSize(11)
      .fillColor('#111111')
      .text(line.description, doc.page.margins.left, y, { width: 330 });
    right(money(line.quantity * line.unitPrice), y);
    doc
      .font('serif')
      .fontSize(9)
      .fillColor('#555555')
      .text(`${line.quantity} × ${money(line.unitPrice)}`);
    doc.moveDown(0.4);
  }
  doc.moveDown(0.5);
  pair(t('invoice_pdf_subtotal'), money(row.subtotal));
  pair(t('invoice_pdf_tax', { rate: String(row.taxBasisPoints / 100) }), money(row.tax));
  pair(t('invoice_pdf_total'), money(row.total), true);
  if (row.paid > 0) {
    pair(t('invoice_pdf_paid'), money(row.paid));
    pair(t('invoice_pdf_balance'), money(row.total - row.paid), true);
  }
  doc.moveDown().font('sans').fontSize(12).fillColor('#111111').text(t('invoice_pdf_schedule'), doc.page.margins.left);
  doc.moveDown(0.3);
  for (const item of row.schedule) pair(t('invoice_pdf_due', { date: date(item.dueOn) }), money(item.amount));
  if (row.status === 'void') stampEveryPage(doc, t('invoice_pdf_void'));
  doc.end();
  return done;
}
