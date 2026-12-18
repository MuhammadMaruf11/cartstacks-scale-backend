// 12CF: export / report samples built with the REAL builders (createZip, zipEntryNames, buildReport, the send result / delivery CSV
// builders, and - from the frontend - the generate / export-problem / send-result CSVs) from fixture data. The PDFs inside the ZIPs are the
// pdf-lib LAYOUT REPLAYS of invoice-samples.mjs (not PDFKit output). Nothing here talks to a database or a mail server.
// Run: PDFS=samples/12cf FRONTEND=../frontend node --import ./scripts/lib/register-ts-resolver.mjs scripts/export-samples.mjs [outDir]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createZip, readZip } from "../src/modules/order-offloading/offload.zip.ts";
import { zipEntryNames, buildReport } from "../src/modules/invoices/export/invoice-export.core.ts";
import { buildResultsCsv, buildDeliveryReportCsv, maskEmail } from "../src/modules/invoices/send/invoice-send.core.ts";
const FE = path.resolve(process.env.FRONTEND ?? "../frontend");
const fe = await import(path.join(FE, "src/lib/invoiceSend.ts"));
const OUT = process.argv[2] ?? "samples/12cf/exports"; mkdirSync(OUT, { recursive: true });
const PDFS = process.env.PDFS ?? "samples/12cf";
const NOW = new Date("2026-11-28T10:15:00Z");

// ---- separate-PDF ZIP: one PDF per invoice + EXPORT-REPORT.txt (what the Invoice Management / All Orders "ZIP" produces)
const numbers = ["INV-202611-00001", "INV-202611-00002", "INV-202611-00003"];
const files = ["invoice-standard-cod.pdf", "invoice-thirdparty-paid.pdf", "invoice-long-multipage.pdf"];
const names = zipEntryNames(numbers);
const problems = [
  { id: "o9", orderNumber: "BK-1009", invoiceNumber: null, code: "ORDER_DELETED", reason: "The order is deleted; restore it first" },
  { id: "o10", orderNumber: "BK-1010", invoiceNumber: null, code: "NOT_INVOICEABLE", reason: "Pending orders cannot be invoiced yet" },
];
const summary = { source: "ORDERS", mode: "ids", format: "SEPARATE_ZIP", requested: 5, included: 3, issuedNow: 1, skipped: 2, duplicatesIgnored: 0, templateId: "INVOICE", paper: "A4" };
const zip = createZip([...names.map((n, i) => ({ name: n, data: readFileSync(path.join(PDFS, files[i])) })), { name: "EXPORT-REPORT.txt", data: buildReport(summary, problems, NOW) }], NOW);
writeFileSync(`${OUT}/invoices-separate-sample.zip`, zip);
const back = readZip(zip); // real reader, with its zip-bomb / path limits
if (back.size !== 4 || !back.get("EXPORT-REPORT.txt")) throw new Error("zip round-trip failed");
console.log("zip entries:", [...back.keys()].join(", "));

// ---- send reports (server builders) and generate / export / send reports (frontend builders)
const row = (id, outcome, o = {}) => ({ id, orderId: id, orderNumber: `BK-${id}`, invoiceId: `inv-${id}`, invoiceNumber: `INV-${id}`, outcome, code: null, reason: null, recipient: maskEmail(`${id}@example.com`), deliveryId: `d-${id}`, attempts: 1, retryable: false, issuedNow: false, sentAt: null, ...o });
const results = [
  row("1001", "SENT", { sentAt: NOW.toISOString(), issuedNow: true }), row("1002", "ALREADY_SENT", { code: "ALREADY_SENT", reason: "Already sent on 2026-11-20. Use \"Send again\" to send another copy.", sentAt: "2026-11-20T09:00:00.000Z" }),
  row("1003", "FAILED", { code: "ECONNREFUSED", reason: "Email failed: connect ECONNREFUSED", attempts: 2, retryable: true }),
  row("1004", "FAILED", { code: "REJECTED", reason: "The mail server refused this address. Correct the customer email on the order, then send again." }),
  row("1005", "UNKNOWN", { code: "ETIMEDOUT", reason: "The mail server did not confirm. The invoice may or may not have reached the customer; confirm to send it again." }),
  row("1006", "SKIPPED", { code: "NO_EMAIL", reason: "The order has no customer email address", recipient: null, deliveryId: null, attempts: 0 }),
  row("1007", "SKIPPED", { code: "ORDER_DELETED", reason: "The order is deleted", recipient: null, deliveryId: null, attempts: 0 }),
  row("1008", "NOT_ATTEMPTED", { code: "TIME_BUDGET", reason: "The time limit of this request was reached before this record. Send it again to continue.", retryable: true, deliveryId: null, attempts: 0 }),
];
writeFileSync(`${OUT}/send-results-sample.csv`, buildResultsCsv(results));
writeFileSync(`${OUT}/send-results-sample.frontend.csv`, fe.sendResultsCsv(results));
const D = (id, status, o = {}) => ({ id: `d-${id}`, batchId: "batch-sample-0001", invoiceId: `inv-${id}`, orderId: id, invoiceNumber: `INV-${id}`, orderNumber: `BK-${id}`, channel: "EMAIL", recipient: `${id}@example.com`, status, attempts: 1, errorCode: null, errorMessage: null, requestedById: "admin-1", lastAttemptAt: NOW, sentAt: status === "SENT" ? NOW : null, ...o });
writeFileSync(`${OUT}/delivery-history-batch-sample.csv`, buildDeliveryReportCsv([D("1001", "SENT"), D("1003", "FAILED", { attempts: 2, errorCode: "ECONNREFUSED", errorMessage: "Email failed: connect ECONNREFUSED" }), D("1005", "UNKNOWN", { errorCode: "ETIMEDOUT", errorMessage: "timeout" })]));
writeFileSync(`${OUT}/generate-results-sample.csv`, fe.generateResultsCsv([{ orderId: "o1", orderNumber: "BK-1001", outcome: "CREATED", invoiceNumber: "INV-202611-00001" }, { orderId: "o9", orderNumber: "BK-1009", outcome: "SKIPPED", reason: "Order is deleted" }]));
writeFileSync(`${OUT}/export-skipped-sample.csv`, fe.exportProblemsCsv(problems));
console.log("written to", OUT);
