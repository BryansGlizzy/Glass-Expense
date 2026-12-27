/**
 * Unit tests for GE-Automotive + GlassExpense upgrades:
 *  1. Base Diagnostic & Travel Fee routing into `invoice.fees` (Fees, Tax & Totals)
 *  2. Mark Paid on an Estimate without finalizing + Receipt rendering + preserving Paid on confirm
 *  3. Multi-vehicle intake, prefill, normalization, SheetModel, InvoiceSheet SSR, and Page-Per-Vehicle PDF
 *  4. GE-Automotive per-field OCR target isolation & persistent job timer math
 *
 * Pure: needs no running server. Run: npx tsx tests/invoice.automotive.upgrades.test.tsx
 */
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { applyEstimateItemsToInvoice } from '../src/addons/sdk.ts';
import { createEmptyInvoice } from '../src/invoice/model.ts';
import { normalizeInvoice } from '../src/invoice/normalize.ts';
import { buildNewInvoice, refreshFromJob } from '../src/invoice/prefill.ts';
import { calculateTotals } from '../src/invoice/totals.ts';
import { defaultSettings, FIELD_PRESETS } from '../src/invoice/settings.ts';
import { recordPayment, summarizePayments } from '../src/invoice/salestax.ts';
import { confirmEstimate } from '../src/invoice/review.ts';
import { buildSheetModel } from '../src/invoice/sheet.ts';
import { renderPdf, renderSheet } from '../src/invoice/render.ts';
import { InvoiceSheet } from '../src/components/invoice/InvoiceSheet.tsx';
import { vehiclesOfIntake, type JobIntake } from '../src/invoice/intake.ts';
import { extractFromRawText, sanitizeAiOcrResult } from '../../GE-Automotive/src/lib/ocr.ts';
import { applyDraft, parseDraft, verifyAiLines } from '../src/invoice/aiDraft.ts';
import {
  computeBillableHours, createEmptyTimer, formatElapsedClock, getElapsedMs,
  pauseTimer, startTimer, stopTimerForCompletion,
} from '../../GE-Automotive/src/lib/timer.ts';
import { computeJobPaymentView, computeLocalWorkTotals } from '../../GE-Automotive/src/lib/workTotals.ts';

let passed = 0;
const t = async (name: string, fn: () => Promise<void> | void) => {
  try { await fn(); passed++; console.log('PASS ', name); }
  catch (e: any) { console.log('FAIL ', name, '\n      ', e.stack || e.message); process.exitCode = 1; }
};

await t('1. appendEstimateItems routes kind=fee into invoice.fees (Fees, Tax & Totals) and prevents duplicates', () => {
  const settings = defaultSettings();
  const built = buildNewInvoice({ job: { id: 'j1', title: 'Brake Job', invoice_number: 'AUTO-A00001' }, settings, docType: 'estimate' }).invoice;
  assert.deepEqual(built.fees, []);

  const updated = applyEstimateItemsToInvoice(built, [
    { description: 'Front pads & rotors', quantity: 2, unitPrice: 80, kind: 'labor' },
    { description: 'Base Diagnostic & Travel Fee', quantity: 1, unitPrice: 45, kind: 'fee' },
    { description: 'Part: Bosch Ceramic Pads', quantity: 1, unitPrice: 65, kind: 'materials' },
  ], 'bryan');

  assert.equal(updated.laborItems.length, 1);
  assert.equal(updated.laborItems[0].description, 'Front pads & rotors');
  assert.equal(updated.partItems.length, 1);
  assert.equal(updated.partItems[0].description, 'Part: Bosch Ceramic Pads');
  assert.equal(updated.fees?.length, 1);
  assert.equal(updated.fees?.[0].label, 'Base Diagnostic & Travel Fee');
  assert.equal(updated.fees?.[0].kind, 'flat');
  assert.equal(updated.fees?.[0].value, 45);

  const totals = calculateTotals(updated);
  assert.equal(totals.laborSubtotal, 160);
  assert.equal(totals.partsSubtotal, 65);
  assert.equal(totals.feesTotal, 45);
  assert.equal(totals.grandTotal, 270);

  // Re-appending the same Base Diagnostic & Travel Fee does not double-charge
  const again = applyEstimateItemsToInvoice(updated, [
    { description: 'Base Diagnostic & Travel Fee', quantity: 1, unitPrice: 45, kind: 'fee' },
  ], 'bryan');
  assert.equal(again.fees?.length, 1);

  // Legacy fixed-fee invoice migrates existing non-zero fixed fees cleanly into dynamic `fees`
  const legacy = createEmptyInvoice({ settings: { travelFee: 25, hazardousWasteFee: 5 } });
  assert.equal(legacy.fees, undefined);
  const migrated = applyEstimateItemsToInvoice(legacy, [
    { description: 'Base Diagnostic & Travel Fee', quantity: 1, unitPrice: 45, kind: 'fee' },
  ], 'bryan');
  assert.equal(migrated.fees?.length, 3);
  assert.equal(migrated.settings.travelFee, 0);
  assert.equal(migrated.settings.hazardousWasteFee, 0);
  assert.equal(calculateTotals(migrated).feesTotal, 75);
});

await t('2. Marking Estimate paid does NOT finalize, records payment method, prints on sheet/PDF, and stays Paid when later finalized', () => {
  const settings = defaultSettings();
  settings.payments.zelle.enabled = true;
  let est = buildNewInvoice({ job: { id: 'j2', title: 'Starter Replacement', invoice_number: 'AUTO-A00002' }, settings, docType: 'estimate' }).invoice;
  est = applyEstimateItemsToInvoice(est, [
    { description: 'Starter replacement', quantity: 1.5, unitPrice: 100, kind: 'labor' },
    { description: 'Base Diagnostic & Travel Fee', quantity: 1, unitPrice: 45, kind: 'fee' },
  ], 'bryan');

  // Default recordPayment still rejects estimates (existing invariant preserved)
  assert.throws(
    () => recordPayment(est, { id: 'p0', method: 'zelle', amount: 195, date: '2026-12-11' }, { mode: 'exclude' }),
    /Confirm the estimate/,
  );

  // With allowEstimate: true (GE-Automotive Mark Paid), marks Paid without finalizing!
  const res = recordPayment(est, { id: 'p1', method: 'zelle', amount: 195, date: '2026-12-11', reference: 'ZELLE-8842' }, { mode: 'exclude', allowEstimate: true });
  assert.equal(res.invoice.meta.docType, 'estimate', 'must NOT finalize estimate');
  assert.equal(res.invoice.meta.status, 'Paid');
  assert.equal(summarizePayments(res.invoice).fullyPaid, true);
  assert.equal(res.income, 195);

  // Sheet model and HTML preview display PAYMENT RECEIVED with method & reference
  const rendered = renderSheet(res.invoice, settings);
  assert.equal(rendered.model.paymentsReceived?.length, 1);
  assert.equal(rendered.model.paymentsReceived?.[0].method, 'Zelle');
  assert.equal(rendered.model.paymentsReceived?.[0].reference, 'ZELLE-8842');
  const html = renderToStaticMarkup(React.createElement(InvoiceSheet, { model: rendered.model }));
  assert.ok(html.includes('PAYMENT RECEIVED'));
  assert.ok(html.includes('Zelle'));
  assert.ok(html.includes('ZELLE-8842'));

  // Later finalizing via confirmEstimate turns it into a Paid Receipt (does not regress status back to Draft!)
  const finalized = confirmEstimate(res.invoice, { by: 'human' }, 'Reviewed after job', { settings });
  assert.equal(finalized.meta.docType, 'invoice');
  assert.equal(finalized.meta.status, 'Paid');
  const receiptPdf = renderPdf(finalized, settings);
  assert.ok(receiptPdf.filename.startsWith('receipt-'));
  const pdfText = new TextDecoder('latin1').decode(receiptPdf.bytes);
  assert.ok(pdfText.includes('PAYMENT RECEIVED'));
  assert.ok(pdfText.includes('Zelle'));
});

await t('3. Multi-vehicle intake, prefill, normalization, SheetModel, InvoiceSheet, and Page-Per-Vehicle PDF', () => {
  const settings = defaultSettings();
  settings.shop.name = 'Precision Mobile Auto';
  settings.detailSets = [{ id: 'auto', name: 'Automotive', title: 'Vehicle Details', match: 'AUTO', fields: FIELD_PRESETS.automotive.fields }];

  const intake: JobIntake = {
    v: 1,
    source: 'manual',
    contact: { name: 'Jane Doe', phone: '+17035551234', email: 'jane@example.com' },
    services: ['Brakes', 'Oil Change'],
    partsPolicy: 'unknown',
    extra: {},
    warnings: [],
    vehicle: { year: 2020, make: 'Ford', model: 'F-150', vin: '1FTFW1E50KFA00000', engine: '3.5L V6' },
    vehicles: [
      { id: 'veh-1', year: 2020, make: 'Ford', model: 'F-150', vin: '1FTFW1E50KFA00000', licensePlate: 'VA-TRK1', mileage: '84250', engine: '3.5L V6' },
      { id: 'veh-2', year: 2018, make: 'Honda', model: 'Civic', vin: '2HGFC2F59JH500001', licensePlate: 'VA-CIV2', mileage: '61400', engine: '2.0L I4' },
    ],
  };

  assert.equal(vehiclesOfIntake(intake).length, 2);

  let inv = buildNewInvoice({
    job: { id: 'j3', title: 'Fleet Visit', invoice_number: 'AUTO-A00003' },
    intake,
    settings,
    docType: 'invoice',
  }).invoice;

  assert.equal(inv.vehicles?.length, 2);
  assert.equal(inv.meta.pagePerVehicle, true);

  inv = applyEstimateItemsToInvoice(inv, [
    { description: 'Front brakes & rotors', quantity: 2, unitPrice: 90, kind: 'labor', vehicleId: 'veh-1' },
    { description: 'Ceramic pads', quantity: 1, unitPrice: 65, kind: 'materials', vehicleId: 'veh-1' },
    { description: 'Synthetic oil change', quantity: 1, unitPrice: 75, kind: 'labor', vehicleId: 'veh-2' },
    { description: '5W-20 Oil & Filter', quantity: 1, unitPrice: 38, kind: 'materials', vehicleId: 'veh-2' },
    { description: 'Base Diagnostic & Travel Fee', quantity: 1, unitPrice: 45, kind: 'fee' },
  ], 'bryan');

  // Round-trip through normalizeInvoice preserves vehicles, vehicleId, and pagePerVehicle
  const norm = normalizeInvoice(inv, { keepGe: true });
  assert.equal(norm.vehicles?.length, 2);
  assert.equal(norm.meta.pagePerVehicle, true);
  assert.equal(norm.laborItems[0].vehicleId, 'veh-1');
  assert.equal(norm.laborItems[1].vehicleId, 'veh-2');

  // Totals still aggregate all vehicles cleanly
  const totals = calculateTotals(norm);
  assert.equal(totals.laborSubtotal, 255);
  assert.equal(totals.partsSubtotal, 103);
  assert.equal(totals.feesTotal, 45);
  assert.equal(totals.grandTotal, 403);

  // SheetModel builds 2 vehicle sections with accurate per-vehicle subtotals
  const model = buildSheetModel(norm, totals);
  assert.equal(model.vehicleSections?.length, 2);
  assert.equal(model.pagePerVehicle, true);
  assert.equal(model.vehicleSections?.[0].sectionSubtotal, '$245.00');
  assert.equal(model.vehicleSections?.[1].sectionSubtotal, '$113.00');

  // HTML preview includes both vehicles and the page break divider
  const html = renderToStaticMarkup(React.createElement(InvoiceSheet, { model }));
  assert.ok(html.includes('1FTFW1E50KFA00000'));
  assert.ok(html.includes('2HGFC2F59JH500001'));
  assert.ok(html.includes('sh-page-break'));
  assert.ok(html.includes('Vehicle 2 of 2'));

  // PDF creates at least 2 pages (Page 1 of 2, Page 2 of 2) with both vehicles
  const pdf = renderPdf(norm, settings);
  const pdfText = new TextDecoder('latin1').decode(pdf.bytes);
  assert.ok(pdfText.includes('Page 1 of 2'));
  assert.ok(pdfText.includes('Page 2 of 2'));
  assert.ok(pdfText.includes('1FTFW1E50KFA00000'));
  assert.ok(pdfText.includes('2HGFC2F59JH500001'));
  assert.ok(pdfText.includes('Vehicle 1 Subtotal:'));
  assert.ok(pdfText.includes('Vehicle 2 Subtotal:'));

  // refreshFromJob pulls a newly added 3rd vehicle without clobbering Vehicle 1/2
  const intakeWith3 = { ...intake, vehicles: [...intake.vehicles!, { id: 'veh-3', year: 2022, make: 'Toyota', model: 'RAV4' }] };
  const fresh3 = buildNewInvoice({ job: { id: 'j3', invoice_number: 'AUTO-A00003' }, intake: intakeWith3, settings, docType: 'invoice' }).invoice;
  const refreshed = refreshFromJob(norm, fresh3);
  assert.equal(refreshed.invoice.vehicles?.length, 3);
  assert.ok(refreshed.changed.includes('vehicles'));

  // Single-vehicle invoice keeps vehicleSections undefined (backward compatible)
  const single = createEmptyInvoice({ vehicle: { year: '2020', make: 'Ford', model: 'F-150' } });
  assert.equal(buildSheetModel(single).vehicleSections, undefined);

  // Per-vehicle photo pairing on InvoiceSheet HTML preview & Page-Per-Vehicle PDF
  const sheetPhotos = [
    { id: 'ph-1', url: 'blob:1', category: 'before', caption: 'F-150 worn rotor', vehicleId: 'veh-1', vehicleLabel: '#1 2020 Ford F-150' },
    { id: 'ph-2', url: 'blob:2', category: 'after', caption: 'Civic oil filter', vehicleId: 'veh-2', vehicleLabel: '#2 2018 Honda Civic' },
    { id: 'ph-3', url: 'blob:3', category: 'general', caption: 'Shop driveway overview' },
  ];
  const htmlWithPhotos = renderToStaticMarkup(React.createElement(InvoiceSheet, { model, photos: sheetPhotos }));
  const v1PhotoIdx = htmlWithPhotos.indexOf('Vehicle 1 Photos');
  const pageBreakIdx = htmlWithPhotos.indexOf('class="sh-page-break"');
  const v2PhotoIdx = htmlWithPhotos.indexOf('Vehicle 2 Photos');
  const genPhotoIdx = htmlWithPhotos.indexOf('General Job Photos');
  assert.ok(v1PhotoIdx > 0 && pageBreakIdx > v1PhotoIdx, 'Vehicle 1 Photos must render before Vehicle 2 page break');
  assert.ok(v2PhotoIdx > pageBreakIdx, 'Vehicle 2 Photos must render inside Vehicle 2 section');
  assert.ok(genPhotoIdx > v2PhotoIdx, 'Unassigned photos must render under General Job Photos at the end');
  assert.ok(htmlWithPhotos.includes('F-150 worn rotor'));
  assert.ok(htmlWithPhotos.includes('Civic oil filter'));
  assert.ok(htmlWithPhotos.includes('Shop driveway overview'));

  const fakeJpeg = { bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), width: 400, height: 300, components: 3 as const };
  const pdfWithPhotos = renderPdf(norm, settings, {
    photos: [
      { category: 'before', caption: 'F-150 worn rotor', vehicleId: 'veh-1', image: fakeJpeg },
      { category: 'after', caption: 'Civic oil filter', vehicleId: 'veh-2', image: fakeJpeg },
      { category: 'general', caption: 'Shop driveway overview', image: fakeJpeg },
    ],
  });
  const pdfPhotosText = new TextDecoder('latin1').decode(pdfWithPhotos.bytes);
  assert.ok(pdfPhotosText.includes('VEHICLE 1 PHOTOS'));
  assert.ok(pdfPhotosText.includes('VEHICLE 2 PHOTOS'));
  assert.ok(pdfPhotosText.includes('GENERAL JOB PHOTOS'));
  assert.ok(pdfPhotosText.includes('F-150 worn rotor'));
  assert.ok(pdfPhotosText.includes('Civic oil filter'));
  assert.ok(pdfPhotosText.includes('Shop driveway overview'));
});

await t('4. GE-Automotive per-field OCR strictly scopes output and never leaks door-sticker digits into odometer', () => {
  const doorStickerText = `
    MFD. BY FORD MOTOR CO.
    DATE: 08/19  GVWR: 6600 LB / 2994 KG
    FRONT GAWR: 3450 LB  REAR GAWR: 3800 LB
    VIN: 1HGCM82633A004352
    TIRE PRESSURE: 35 PSI
  `;

  // Target = 'vin' MUST extract only VIN, NEVER odometer (6600/3450/2994) or plate!
  const vinOnly = extractFromRawText(doorStickerText, 'vin');
  assert.equal(vinOnly.vin, '1HGCM82633A004352');
  assert.equal(vinOnly.vinChecksumValid, true);
  assert.equal(vinOnly.odometer, '');
  assert.equal(vinOnly.license_plate, '');

  // OCR confusion repair: O -> 0, I -> 1 inside VIN
  const noisyVin = extractFromRawText('VIN: 1HGCM82633AOO4352', 'vin');
  assert.equal(noisyVin.vin, '1HGCM82633A004352');
  assert.equal(noisyVin.vinChecksumValid, true);

  // Target = 'plate' ignores state name & slogan, never sets odometer or VIN
  const plateOnly = extractFromRawText('VIRGINIA\nVA-KTR4821\nVIRGINIA IS FOR LOVERS 2026', 'plate');
  assert.equal(plateOnly.license_plate, 'VA-KTR4821');
  assert.equal(plateOnly.vin, '');
  assert.equal(plateOnly.odometer, '');

  // Target = 'odometer' reads comma-formatted total mileage, skips Trip A decimal 142.6
  const odoOnly = extractFromRawText('TRIP A 142.6\nODO 84,250 MI\n72°F', 'odometer');
  assert.equal(odoOnly.odometer, '84250');
  assert.equal(odoOnly.vin, '');
  assert.equal(odoOnly.license_plate, '');

  // AI Vision sanitizer also strictly enforces target isolation
  const aiVin = sanitizeAiOcrResult({ vin: '1HGCM82633A004352', license_plate: 'ABC123', odometer: '6600' }, 'vin');
  assert.equal(aiVin.vin, '1HGCM82633A004352');
  assert.equal(aiVin.license_plate, '');
  assert.equal(aiVin.odometer, '');
});

await t('5. GE-Automotive persistent job timer accumulates across pause/resume and rounds to 0.25 hr standard', () => {
  const t0 = new Date('2026-12-11T10:00:00.000Z');
  const t1 = new Date('2026-12-11T10:35:00.000Z'); // 35 min
  const t2 = new Date('2026-12-11T11:00:00.000Z'); // 25 min pause
  const t3 = new Date('2026-12-11T11:40:00.000Z'); // +40 min -> 75 min total = 1.25 hrs

  let timer = createEmptyTimer(t0);
  timer = startTimer(timer, t0);
  assert.equal(timer.status, 'running');
  assert.equal(formatElapsedClock(getElapsedMs(timer, t1.getTime())), '35:00');

  // Calling startTimer again while running (e.g. diagnosing -> in_progress) does NOT reset
  const stillRunning = startTimer(timer, t1);
  assert.equal(stillRunning.startedAt, t0.toISOString());

  timer = pauseTimer(timer, 'diagnosing', t1);
  assert.equal(timer.status, 'paused');
  assert.equal(timer.accumulatedMs, 35 * 60_000);

  timer = startTimer(timer, t2);
  const done = stopTimerForCompletion(timer, 'in_progress', t3);
  assert.equal(done.totalMs, 75 * 60_000);
  assert.equal(done.billableHours, 1.25);
  assert.equal(done.timer.status, 'stopped');
  assert.equal(done.timer.lastCompletedHours, 1.25);
  assert.equal(done.timer.appliedToLabor, false);

  // Standard 0.25h rounding checks
  assert.equal(computeBillableHours(5 * 60_000, 0.25), 0.25);   // minimum 0.25h
  assert.equal(computeBillableHours(22 * 60_000, 0.25), 0.25);  // 0.367h -> 0.25h
  assert.equal(computeBillableHours(23 * 60_000, 0.25), 0.5);   // 0.383h -> 0.5h
  assert.equal(computeBillableHours(55 * 60_000, 0.25), 1.0);   // 0.917h -> 1.0h
  assert.equal(computeBillableHours(45 * 60_000, 0.1), 0.8);    // 0.75h -> 0.8h
});

await t('6. AI-suggested estimate lines do not inflate totals & GE-Automotive derives Total Due / Expenses from its own fields', () => {
  const settings = defaultSettings();
  let est = buildNewInvoice({ job: { id: 'j6', title: 'Brake Service', invoice_number: 'AUTO-A00006' }, settings, docType: 'estimate' }).invoice;
  const draft = parseDraft('{"summary":"Estimated brake job","confidence":"medium","labor":[{"description":"AI Suggested Pads & Rotors","hours":{"expected":3}}],"parts":[{"description":"Brake Pads","quantity":1}]}', { partsPolicy: 'unknown' });
  est = applyDraft(est, draft, 80, 'test-model');

  // Unverified AI lines stay visible on the estimate, but do NOT count toward the estimate total
  assert.equal(est.laborItems.length, 1);
  assert.equal(calculateTotals(est).laborSubtotal, 0);
  assert.equal(calculateTotals(est).grandTotal, 0);

  // Actual clocked labor logged from GE-Automotive DOES count toward the estimate total
  est = applyEstimateItemsToInvoice(est, [
    { description: 'Actual front pad swap', quantity: 1.25, unitPrice: 80, kind: 'labor' },
    { description: 'Base Diagnostic & Travel Fee', quantity: 1, unitPrice: 45, kind: 'fee' },
  ], 'bryan');
  assert.equal(calculateTotals(est).laborSubtotal, 100);
  assert.equal(calculateTotals(est).feesTotal, 45);
  assert.equal(calculateTotals(est).grandTotal, 145);

  // Once the user verifies the AI lines in GlassExpense, all remaining lines count
  assert.equal(calculateTotals(verifyAiLines(est)).laborSubtotal, 340);

  // GE-Automotive NEVER pulls an unfinalized estimate's total into Payment Status
  const emptyLocal = computeLocalWorkTotals([], []);
  const estSummary = {
    invoiceId: 'inv-1', docType: 'estimate' as const, status: 'Estimate', invoiceNumber: 'AUTO-A00006',
    grandTotal: 499, paid: 0, balance: 499, fullyPaid: false, payments: [], paymentMethods: [],
  };
  const viewBeforeWork = computeJobPaymentView(emptyLocal, estSummary);
  assert.deepEqual([viewBeforeWork.totalDue, viewBeforeWork.balance, viewBeforeWork.partsExpenseTotal, viewBeforeWork.fromLocalFields], [0, 0, 0, true]);

  // Once technician logs actual labor + parts in GE-Automotive, Total Due & Parts Expense come from GE-Auto's own fields
  const localWithWork = computeLocalWorkTotals(
    [{ description: 'Actual front pad swap', hours: 1.25, rate: 80, includeBaseFee: true, baseFee: 45, created_at: '2026-12-22T10:00:00Z' }],
    [{ name: 'Bosch Pads', quantity: 1, unitCost: 42.5, unitPrice: 65, created_at: '2026-12-22T10:05:00Z' }],
  );
  assert.deepEqual(localWithWork, { laborTotal: 100, baseFeeTotal: 45, partsClientTotal: 65, partsCostTotal: 42.5, grandTotal: 210 });
  const viewWithWork = computeJobPaymentView(localWithWork, estSummary);
  assert.deepEqual([viewWithWork.totalDue, viewWithWork.balance, viewWithWork.partsExpenseTotal, viewWithWork.fullyPaid, viewWithWork.fromLocalFields], [210, 210, 42.5, false, true]);

  // Recording payment on an Estimate for the actual GE-Auto amount succeeds even if the Estimate draft total is lower
  const paidEst = recordPayment(est, { id: 'p-actual', method: 'cash', amount: 210, date: '2026-12-22' }, { mode: 'exclude', allowEstimate: true });
  assert.equal(paidEst.invoice.meta.status, 'Paid');
  assert.equal(paidEst.invoice.meta.docType, 'estimate');
  const viewAfterPay = computeJobPaymentView(localWithWork, { ...estSummary, status: 'Paid', paid: 210, balance: 0, fullyPaid: true });
  assert.deepEqual([viewAfterPay.totalDue, viewAfterPay.paid, viewAfterPay.balance, viewAfterPay.fullyPaid], [210, 210, 0, true]);
});

console.log(`${passed} automotive + invoicing upgrade checks passed`);
