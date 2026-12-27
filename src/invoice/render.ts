import { calculateTotals } from './totals';
import { generateSheetPdf } from './pdf/sheetPdf';
import { buildSheetModel, type SheetModel } from './sheet';
import { payOptions, type PayOption } from './paylinks';
import { summarizePayments } from './salestax';
import { sheetLabelsFor, type InvoicingSettings } from './settings';
import { formatCurrency } from './format';
import { decodeLogo } from './logo';
import type { Invoice } from './types';

/** Shop details always come from Settings → Invoices (they are not edited per document); a document keeps its own only if it already has them. */
export function withShop(invoice: Invoice, s: InvoicingSettings): Invoice {
  const have = (v: string) => v.trim() !== '';
  const sh = invoice.shop;
  return { ...invoice, shop: { name: have(sh.name) ? sh.name : s.shop.name, address: have(sh.address) ? sh.address : s.shop.address, phone: have(sh.phone) ? sh.phone : s.shop.phone, email: have(sh.email) ? sh.email : s.shop.email, licenseNumber: have(sh.licenseNumber) ? sh.licenseNumber : s.shop.licenseNumber } };
}

/** Everything that turns an invoice + the user's settings into the three things people see: the sheet, the PDF and the e-mail. Pure. */

/** True when a final invoice is already marked Paid — rendered and e-mailed as a Receipt with no payment links. */
export const isPaidInvoice = (invoice: Invoice): boolean =>
  invoice.meta.docType === 'invoice' && invoice.meta.status === 'Paid';

/** Payment instructions for UNPAID FINAL invoices only, for the balance still due. */
export function payInfo(invoice: Invoice, s: InvoicingSettings): { options: PayOption[]; boxes: string[] } {
  if (invoice.meta.docType !== 'invoice' || isPaidInvoice(invoice)) return { options: [], boxes: [] };
  const balance = summarizePayments(invoice).balance;
  return { options: payOptions(s, invoice.meta.invoiceNumber, balance), boxes: Object.values(s.payments).filter(m => m.enabled).map(m => m.label) };
}

/** File name for a downloaded document: `invoice-<number>.pdf` (characters a file system dislikes become `_`). */
export function pdfFilename(invoice: Invoice): string {
  const n = String(invoice?.meta?.invoiceNumber || 'draft').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_');
  return `invoice-${n}.pdf`;
}

/** "11/9/26, 6:10 PM" — the footer stamp, same style the browser prints. */
export function footerStamp(now: Date = new Date()): string {
  return now.toLocaleString('en-US', { year: '2-digit', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** The downloaded / e-mailed PDF is drawn from the same sheet model as the preview and the print view, so all three match. */
export function renderPdf(
  rawInvoice: Invoice,
  s: InvoicingSettings,
  opts: { now?: Date; photos?: Array<{ caption?: string; category?: string; vehicleId?: string; vehicleLabel?: string; image: NonNullable<ReturnType<typeof decodeLogo>> }> } = {},
): { bytes: Uint8Array; filename: string } {
  const invoice = withShop(rawInvoice, s);
  const { model, payLines, paymentBoxes } = renderSheet(rawInvoice, s);
  const bytes = generateSheetPdf(model, { logo: decodeLogo(s.shop.logo), payLines, paymentBoxes, photos: opts.photos, generatedAt: footerStamp(opts.now) });
  const prefix = invoice.meta.docType === 'estimate' ? 'estimate-' : isPaidInvoice(invoice) ? 'receipt-' : 'invoice-';
  return { bytes, filename: pdfFilename(invoice).replace(/^invoice-/, prefix) };
}

export function renderSheet(rawInvoice: Invoice, s: InvoicingSettings): { model: SheetModel; payLines: Array<{ text: string; url?: string }>; paymentBoxes: string[] } {
  const invoice = withShop(rawInvoice, s);
  const pay = payInfo(invoice, s);
  const paymentLabels = Object.fromEntries(Object.entries(s.payments).map(([k, v]) => [k, v.label]));
  return { model: buildSheetModel(invoice, calculateTotals(invoice), sheetLabelsFor(s), { logo: s.shop.logo, paymentLabels }), payLines: pay.options.map(o => ({ text: o.text, url: o.url })), paymentBoxes: pay.boxes };
}

const docTitle = (i: Invoice) => (i.meta.docType === 'estimate' ? 'Estimate' : isPaidInvoice(i) ? 'Receipt' : 'Invoice');

export interface NoteLink { label?: string; url: string }

const URL_RE = /https?:\/\/[^\s<>"]+/gi;

function trimUrlPunct(raw: string): string {
  let u = raw.replace(/[.,;:!?'"\]>]+$/, '');
  while (u.endsWith(')') && (u.match(/\(/g)?.length ?? 0) < (u.match(/\)/g)?.length ?? 0)) {
    u = u.slice(0, -1);
  }
  return u;
}

/** Extracts unique `http(s)://` links from invoice notes, keeping a concise inline label when one precedes the URL on the same line. */
export function extractNoteLinks(notesText: string | null | undefined, excludeUrls: ReadonlyArray<string> = []): NoteLink[] {
  if (!notesText || typeof notesText !== 'string') return [];
  const seen = new Set(excludeUrls.map(u => u.trim().toLowerCase()));
  const out: NoteLink[] = [];
  for (const line of notesText.split(/\r?\n/)) {
    const matches = [...line.matchAll(URL_RE)];
    if (matches.length === 0) continue;
    for (const m of matches) {
      const clean = trimUrlPunct(m[0]);
      let parsed: URL;
      try { parsed = new URL(clean); } catch { continue; }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let label: string | undefined;
      if (matches.length === 1 && typeof m.index === 'number') {
        const before = line.slice(0, m.index)
          .replace(/^[\s\-*•]+/, '')
          .replace(/[\s:–—-]+$/, '')
          .trim();
        if (before.length >= 2 && before.length <= 60 && !/[.!?]$/.test(before)) {
          label = before;
        }
      }
      out.push(label ? { label, url: clean } : { url: clean });
    }
  }
  return out;
}

export function formatNoteLinksBlock(links: ReadonlyArray<NoteLink>): string {
  if (links.length === 0) return '';
  return `Links from your notes:\n${links.map(l => (l.label ? `- ${l.label}: ${l.url}` : `- ${l.url}`)).join('\n')}`;
}

export const PAID_INVOICE_EMAIL_NOTE = 'This invoice has already been paid, thank you.';

/** Fills `{{docTitle}} {{invoice.number}} {{shop.name}} {{shop.phone}} {{customer.name}} {{customer.firstName}} {{total}} {{payOptions}} {{noteLinks}}`. Unknown placeholders stay. */
export function fillEmailTemplate(
  tpl: string,
  invoice: Invoice,
  s: InvoicingSettings,
  opts: { autoIncludeNoteLinks?: boolean } = {},
): string {
  const paid = isPaidInvoice(invoice) || invoice.meta.status === 'Paid';
  const total = calculateTotals(invoice).grandTotal;
  const due = invoice.meta.docType === 'invoice' && !paid ? summarizePayments(invoice).balance : total;
  const pay = payInfo(invoice, s);
  const payUrls = pay.options.map(o => o.url).filter((u): u is string => !!u);
  const noteLinks = extractNoteLinks(invoice.notes.customerNotes, payUrls);
  const noteLinksBlock = formatNoteLinksBlock(noteLinks);

  const vars: Record<string, string> = {
    docTitle: docTitle(invoice),
    'invoice.number': invoice.meta.invoiceNumber,
    'shop.name': invoice.shop.name || s.shop.name,
    'shop.phone': invoice.shop.phone || s.shop.phone,
    'customer.name': invoice.customer.name,
    'customer.firstName': invoice.customer.name.trim().split(/\s+/)[0] || 'there',
    total: formatCurrency(due),
    payOptions: paid
      ? PAID_INVOICE_EMAIL_NOTE
      : pay.options.length
        ? `You can pay with:\n${pay.options.map(o => `- ${o.text}`).join('\n')}`
        : '',
    noteLinks: noteLinksBlock,
  };
  let rendered = tpl.replace(/\{\{([\w.]+)\}\}/g, (m, k) => (k in vars ? vars[k] : m)).replace(/\n{3,}/g, '\n\n').trim();

  if (opts.autoIncludeNoteLinks && !tpl.includes('{{noteLinks}}') && noteLinks.length > 0) {
    const missing = noteLinks.filter(l => !rendered.toLowerCase().includes(l.url.toLowerCase()));
    if (missing.length > 0) {
      const block = formatNoteLinksBlock(missing);
      const signoff = rendered.search(/\n\n(?:Thank you|Thanks|Best|Regards|Sincerely)[,!.\s]/i);
      rendered = signoff >= 0
        ? `${rendered.slice(0, signoff)}\n\n${block}${rendered.slice(signoff)}`
        : `${rendered}\n\n${block}`;
    }
  }
  return rendered.replace(/\n{3,}/g, '\n\n').trim();
}
