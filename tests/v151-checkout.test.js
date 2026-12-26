#!/usr/bin/env node
// V15.1 draft checkout + page checks. Offline only: no PayPal calls, no live charges.
"use strict";
const fs = require("fs");
const path = require("path");
const G = require("../docs/checkout-guard.js");
const DOCS = path.join(__dirname, "..", "docs");

let pass = 0, fail = 0;
const lines = [];
function check(name, cond, detail) {
  if (cond) { pass++; lines.push("PASS  " + name + (detail ? "  [" + detail + "]" : "")); }
  else { fail++; lines.push("FAIL  " + name + (detail ? "  [" + detail + "]" : "")); }
}

const CUT_BASIC = "cutlist-basic|46|Steel cut list & material order schedule - Basic";
const NEST_STD = "cutlist-standard|116|Steel cut list & material order schedule - Standard";

function order(bound, capStatus, over) {
  over = over || {};
  const cap = { id: over.capId || "CAP123", status: capStatus,
    amount: { currency_code: over.currency || "AUD", value: over.value !== undefined ? over.value : bound.amount } };
  if (capStatus === undefined) delete cap.status;
  return {
    id: over.orderId || "ORDER123",
    status: over.orderStatus || (capStatus === "COMPLETED" ? "COMPLETED" : capStatus),
    purchase_units: [{
      reference_id: over.sku !== undefined ? over.sku : bound.sku,
      custom_id: over.ref !== undefined ? over.ref : bound.orderRef,
      payments: over.noCapture ? {} : { captures: [cap] }
    }]
  };
}

// ---- binding ----
const b = G.bindOrder(CUT_BASIC, "TG-STEEL-TEST-0001");
check("bind: package, AUD amount, currency, order reference bound before payment",
  b && b.sku === "cutlist-basic" && b.amount === "46" && b.currency === "AUD" && b.orderRef === "TG-STEEL-TEST-0001" && Object.isFrozen(b));
const payload = G.buildCreatePayload(b);
check("bind: create payload carries bound sku, amount, AUD and order reference",
  payload.purchase_units[0].reference_id === "cutlist-basic" && payload.purchase_units[0].amount.value === "46" &&
  payload.purchase_units[0].amount.currency_code === "AUD" && payload.purchase_units[0].custom_id === b.orderRef &&
  payload.purchase_units[0].invoice_id === b.orderRef);
check("bind: invalid option rejected", G.bindOrder("garbage") === null);

// ---- 1 COMPLETED ----
let seen = {};
let r = G.evaluateCapture(b, order(b, "COMPLETED"), seen);
check("1 COMPLETED + matching details -> Paid", r.state === "COMPLETED" && r.paid === true && r.captureId === "CAP123", r.state);

// ---- 2 PENDING ----
r = G.evaluateCapture(b, order(b, "PENDING"), {});
check("2 PENDING -> not Paid, tells buyer not to pay again", r.state === "PENDING" && r.paid === false && /Please don’t pay again until we confirm it/i.test(r.message), r.state);

// ---- 3 DECLINED ----
r = G.evaluateCapture(b, order(b, "DECLINED"), {});
check("3 DECLINED -> not Paid", r.state === "DECLINED" && r.paid === false, r.state);
r = G.evaluateCapture(b, order(b, "FAILED"), {});
check("3b FAILED -> DECLINED, not Paid", r.state === "DECLINED" && r.paid === false, r.state);

// ---- 4 CANCELLED ----
r = G.cancelled(b);
check("4 CANCELLED (buyer closed PayPal) -> not Paid", r.state === "CANCELLED" && r.paid === false, r.state);
r = G.evaluateCapture(b, order(b, "VOIDED"), {});
check("4b VOIDED capture -> CANCELLED, not Paid", r.state === "CANCELLED" && r.paid === false, r.state);

// ---- 5 UNKNOWN ----
r = G.evaluateCapture(b, order(b, undefined, { noCapture: true }), {});
check("5a UNKNOWN: no capture in response -> not Paid", r.state === "UNKNOWN" && r.paid === false && /Please don’t pay again until we confirm it/i.test(r.message), r.state);
r = G.evaluateCapture(b, null, {});
check("5b UNKNOWN: empty response -> not Paid", r.state === "UNKNOWN" && r.paid === false, r.state);
r = G.evaluateCapture(b, order(b, "WEIRD_STATUS"), {});
check("5c UNKNOWN: unrecognised capture status -> not Paid", r.state === "UNKNOWN" && r.paid === false, r.state);
r = G.evaluateCapture(b, order(b, "COMPLETED", { orderStatus: "APPROVED" }), {});
check("5d capture COMPLETED but order status APPROVED -> not Paid", r.state === "UNKNOWN" && r.paid === false, r.state);
r = G.errored(b, new Error("network"));
check("5e checkout error -> UNKNOWN, not Paid, no 'nothing was charged' claim", r.state === "UNKNOWN" && r.paid === false && !/nothing was charged/i.test(r.message), r.state);
r = G.evaluateCapture(b, { id: "X", status: "COMPLETED", purchase_units: [{ reference_id: b.sku }] }, {});
check("5f order COMPLETED but no capture object -> not Paid (old code showed Paid here)", r.state === "UNKNOWN" && r.paid === false, r.state);

// ---- 6 MISMATCH ----
r = G.evaluateCapture(b, order(b, "COMPLETED", { value: "116.00" }), {});
check("6a MISMATCH amount -> not Paid", r.state === "MISMATCH" && r.paid === false, r.reasons.join("; "));
r = G.evaluateCapture(b, order(b, "COMPLETED", { currency: "USD" }), {});
check("6b MISMATCH currency -> not Paid", r.state === "MISMATCH" && r.paid === false, r.reasons.join("; "));
r = G.evaluateCapture(b, order(b, "COMPLETED", { sku: "cutlist-standard" }), {});
check("6c MISMATCH package -> not Paid", r.state === "MISMATCH" && r.paid === false, r.reasons.join("; "));
r = G.evaluateCapture(b, order(b, "COMPLETED", { ref: "TG-STEEL-OTHER" }), {});
check("6d MISMATCH order reference -> not Paid", r.state === "MISMATCH" && r.paid === false, r.reasons.join("; "));
r = G.evaluateCapture(b, order(b, "COMPLETED", { value: undefined }), {});
// value undefined falls back to bound amount in helper; build explicitly missing amount
const missAmt = order(b, "COMPLETED"); delete missAmt.purchase_units[0].payments.captures[0].amount;
r = G.evaluateCapture(b, missAmt, {});
check("6e MISMATCH missing amount -> not Paid", r.state === "MISMATCH" && r.paid === false, r.reasons.join("; "));

// ---- 7 DUPLICATE ----
seen = {};
r = G.evaluateCapture(b, order(b, "COMPLETED"), seen);
const r2 = G.evaluateCapture(b, order(b, "COMPLETED"), seen);
check("7 DUPLICATE: same capture processed twice -> second flagged DUPLICATE", r.state === "COMPLETED" && r2.state === "DUPLICATE" && r2.paid === false, r2.state);

// ---- 8 changed product selection mid-checkout ----
const boundAtCreate = G.bindOrder(CUT_BASIC, "TG-STEEL-TEST-0008");
const selectAfterChange = NEST_STD; // buyer (or script) changes <select> to A$116 after order created
const changed = G.parseOption(selectAfterChange);
r = G.evaluateCapture(boundAtCreate, order(boundAtCreate, "COMPLETED"), {});
check("8a changed selection after checkout: result keeps ORIGINAL package A$46, not re-read A$116",
  changed.price === "116" && r.state === "COMPLETED" && r.amount === "46" && r.sku === "cutlist-basic" && /A\$46/.test(r.message), r.name + " A$" + r.amount);
r = G.evaluateCapture(boundAtCreate, order(boundAtCreate, "COMPLETED", { sku: "cutlist-standard", value: "116.00", ref: boundAtCreate.orderRef }), {});
check("8b capture reflects the changed package instead of bound one -> MISMATCH, not Paid", r.state === "MISMATCH" && r.paid === false, r.reasons.join("; "));

// ---- source checks: pages use guard, old bug patterns gone ----
const checkoutPages = ["steel-takeoff-service.html", "trades-resume-writing-service.html", "excel-data-cleanup-pdf-to-excel-service.html", "pdf-to-autocad-dwg-conversion-service.html"];
for (const f of checkoutPages) {
  const t = fs.readFileSync(path.join(DOCS, f), "utf8");
  check("src " + f + ": uses checkout-guard.js", t.includes('src="checkout-guard.js"') && /TGCheckout\.mount\(/.test(t));
  check("src " + f + ": old unconditional Paid handler removed", !/onApprove/.test(t) && !/function sel\(\)/.test(t));
  check("src " + f + ": status box + order reference present", t.includes('id="pay-status"') && t.includes('id="order-ref"'));
  check("src " + f + ": script tags well formed", !t.includes("<\\/script>") && (t.match(/<\/script>/g) || []).length === (t.match(/<script/g) || []).length);
}
const guard = fs.readFileSync(path.join(DOCS, "checkout-guard.js"), "utf8");
check("src checkout-guard.js: strict capture.status COMPLETED check", /st !== "COMPLETED"/.test(guard));
check("src checkout-guard.js: binds before actions.order.create", guard.indexOf("bound = bindOrder") < guard.indexOf("actions.order.create(buildCreatePayload"));
check("src checkout-guard.js: onApprove uses snapshot, not select", /var snapshot = bound;/.test(guard) && !/onApprove[\s\S]*selEl\.value/.test(guard));
check("src checkout-guard.js: duplicate-click guard", /if \(completed \|\| inFlight\) return actions\.reject\(\)/.test(guard));

// ---- pricing agreement ----
const htmlFiles = fs.readdirSync(DOCS).filter(f => f.endsWith(".html")).map(f => path.join(DOCS, f))
  .concat(fs.readdirSync(DOCS).filter(f => fs.statSync(path.join(DOCS, f)).isDirectory()).flatMap(d => fs.readdirSync(path.join(DOCS, d)).filter(f => f.endsWith(".html")).map(f => path.join(DOCS, d, f))));
let nest46 = [];
for (const f of htmlFiles) {
  const t = fs.readFileSync(f, "utf8");
  if (/cut list nested to stock lengths from A\$46/.test(t)) nest46.push(path.relative(DOCS, f));
  if (/From A\$46\. Excel takeoffs, cut lists nested/.test(t)) nest46.push(path.relative(DOCS, f));
}
check("pricing: no page says nesting from A$46", nest46.length === 0, nest46.join(", ") || "0 pages");
const svc = fs.readFileSync(path.join(DOCS, "steel-takeoff-service.html"), "utf8");
const opts = [...svc.matchAll(/<option value="([^|"]+)\|([^|"]+)\|([^"]+)">([^<]+)<\/option>/g)].map(m => ({ sku: m[1], price: m[2], label: m[4] }));
const expect = { "cutlist-basic": "46", "cutlist-standard": "116", "cutlist-premium": "232", "takeoff-basic": "62", "takeoff-standard": "147", "takeoff-premium": "341", "check-basic": "54", "check-standard": "139", "check-premium": "310" };
check("pricing: steel checkout options match service tables (9 packages)", opts.length === 9 && opts.every(o => expect[o.sku] === o.price && o.label.includes("A$" + o.price)), opts.map(o => o.sku + "=" + o.price).join(" "));
check("pricing: steel tables list A$46 grouped Basic, A$116 nested Standard, A$62 takeoff, A$54 check",
  /<td>Cut list by section size<\/td><td>1 business day<\/td><td><b>A\$46<\/b>/.test(svc) && /nested to 6 m \/ 12 m stock with offcut totals<\/td><td>2 business days<\/td><td><b>A\$116<\/b>/.test(svc) && svc.includes("<b>A$62</b>") && svc.includes("<b>A$54</b>"));
const xl = fs.readFileSync(path.join(DOCS, "excel-data-cleanup-pdf-to-excel-service.html"), "utf8");
check("pricing: PDF-to-Excel Basic A$29 and spreadsheet clean-up A$25 on Excel service page", xl.includes('value="pdf-basic|29|') && /clean-up is A\$25 for Basic/.test(xl));

// ---- V15.1 copy ----
check("copy: V15.1 headline above the fold", svc.includes("<h1>Steel takeoffs and cut lists for Australian fabrication shops</h1>"));
check("copy: V15.1 offer paragraph", svc.includes("Send your drawings for a fixed-price quote before paying. Get a clearly scoped Excel material schedule or cut list with drawing references and assumptions. Grouped cut lists from A$46, nesting from A$116 and structural takeoffs from A$62, subject to scope."));
check("copy: CTA 'Request a fixed-price quote'", svc.includes("Request a fixed-price quote</b></a>"));
check("copy: trust line 'Brisbane | Cert III Engineering (2017)'", svc.includes("Brisbane | Cert III Engineering (2017)"));
check("copy: fictional example 4 x 1,250 + 3 x 800 = 7,400 labelled fictional", /Fictional example/.test(svc) && svc.includes("4 pieces at 1,250 mm and 3 at 800 mm total 7,400 mm") && (4 * 1250 + 3 * 800) === 7400);
check("copy: nesting needs stock lengths, kerf and end trim", /stock lengths, saw kerf and end trim/.test(svc));
check("copy: no 'every job is checked' / 'for years' / 'since he was 8' claims on steel page", !/every job is checked/i.test(svc) && !/for years/i.test(svc) && !/since he was 8/i.test(svc));
check("copy: payment and file receipt tracked separately", svc.includes('id="file-receipt"') && /files count as received only when we reply/.test(svc));

// ---- links ----
let broken = [];
let checkedLinks = 0;
for (const f of htmlFiles) {
  const t = fs.readFileSync(f, "utf8");
  for (const m of t.matchAll(/(?:href|src)="([^"#?]+)(?:[?#][^"]*)?"/g)) {
    let u = m[1];
    if (/^(https?:|mailto:|tel:|data:|\/\/)/.test(u)) continue;
    checkedLinks++;
    const target = u.startsWith("/") ? path.join(DOCS, u) : path.join(path.dirname(f), u);
    const cands = [target, path.join(target, "index.html")];
    if (!cands.some(c => fs.existsSync(c))) broken.push(path.relative(DOCS, f) + " -> " + u);
  }
}
check("links: all internal href/src targets exist (" + checkedLinks + " checked)", broken.length === 0, broken.slice(0, 10).join("; ") || "0 broken");
for (const f of checkoutPages) check("links: checkout-guard.js reachable from " + f, fs.existsSync(path.join(DOCS, "checkout-guard.js")));

console.log(lines.join("\n"));
console.log("\nTOTAL: " + (pass + fail) + "  PASS: " + pass + "  FAIL: " + fail);
process.exit(fail ? 1 : 0);
