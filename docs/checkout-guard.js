/*!
 * TradieGuides PayPal checkout guard (V15.1 draft, 26 Dec 2026).
 * Fixes: (a) "Paid" shown without checking capture status; (b) package re-read from
 * <select> after checkout. Binds package, AUD amount, currency and an order reference
 * BEFORE actions.order.create, and only shows "Paid" when the capture is COMPLETED and
 * the returned amount, currency, package and order reference all match the bound order.
 * Pure logic is exported for Node tests; the DOM wiring runs only in a browser.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.TGCheckout = api;
})(typeof window !== "undefined" ? window : null, function () {
  "use strict";

  var CURRENCY = "AUD";
  var CONTACT = "andwatco@outlook.com";
  var DO_NOT_PAY_AGAIN = "If you are not sure whether this payment went through, do NOT pay again until it is confirmed. Email " + CONTACT + " with your order reference and we will check it for you.";

  function toCents(v) {
    if (v === null || v === undefined) return null;
    var s = String(v).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
    var parts = s.split(".");
    var frac = (parts[1] || "") + "00";
    return parseInt(parts[0], 10) * 100 + parseInt(frac.slice(0, 2), 10);
  }

  function parseOption(value) {
    var v = String(value || "").split("|");
    if (v.length < 3 || !v[0] || toCents(v[1]) === null) return null;
    return { sku: v[0].trim(), price: String(v[1]).trim(), name: v.slice(2).join("|").trim() };
  }

  function makeOrderRef(prefix, now, rnd) {
    var t = (now || Date.now()).toString(36).toUpperCase();
    var r = (rnd !== undefined ? rnd : Math.floor(Math.random() * 1679616)).toString(36).toUpperCase();
    while (r.length < 4) r = "0" + r;
    return (prefix || "TG") + "-" + t + "-" + r;
  }

  // Bind BEFORE payment. Returns a frozen snapshot.
  function bindOrder(optionValue, orderRef) {
    var p = parseOption(optionValue);
    if (!p) return null;
    return Object.freeze({
      sku: p.sku,
      name: p.name,
      amount: p.price,
      cents: toCents(p.price),
      currency: CURRENCY,
      orderRef: orderRef || makeOrderRef("TG")
    });
  }

  function buildCreatePayload(bound, prefix) {
    return {
      purchase_units: [{
        reference_id: bound.sku,
        description: bound.name.slice(0, 120),
        custom_id: bound.orderRef,
        invoice_id: bound.orderRef,
        amount: { currency_code: bound.currency, value: bound.amount }
      }],
      application_context: { shipping_preference: "NO_SHIPPING", brand_name: "Andwat Co" }
    };
  }

  function result(state, bound, extra) {
    var r = { state: state, paid: state === "COMPLETED", orderRef: bound ? bound.orderRef : null,
      sku: bound ? bound.sku : null, name: bound ? bound.name : null,
      amount: bound ? bound.amount : null, currency: bound ? bound.currency : null,
      captureId: null, reasons: [] };
    if (extra) for (var k in extra) r[k] = extra[k];
    r.message = messageFor(r);
    return r;
  }

  function messageFor(r) {
    var ref = r.orderRef ? " Order reference: " + r.orderRef + "." : "";
    switch (r.state) {
      case "COMPLETED":
        return "Payment confirmed: " + r.name + ", A$" + r.amount + " " + r.currency + "." + ref +
          (r.captureId ? " PayPal transaction ID: " + r.captureId + "." : "");
      case "PENDING":
        return "Your payment is pending with PayPal and is not confirmed yet." + ref + " " + DO_NOT_PAY_AGAIN;
      case "DECLINED":
        return "PayPal declined this payment, so it is not confirmed." + ref + " You can try again with another payment method, or email " + CONTACT + ".";
      case "CANCELLED":
        return "Checkout was cancelled. No confirmed payment was recorded." + ref;
      case "MISMATCH":
        return "The payment details PayPal returned do not match the package you chose, so this order is not confirmed." + ref + " " + DO_NOT_PAY_AGAIN;
      case "DUPLICATE":
        return "This payment was already recorded. It has not been charged again by this page." + ref + " " + DO_NOT_PAY_AGAIN;
      default:
        return "We could not confirm the payment status." + ref + " " + DO_NOT_PAY_AGAIN;
    }
  }

  function allCaptures(order) {
    var out = [];
    var pus = (order && order.purchase_units) || [];
    for (var i = 0; i < pus.length; i++) {
      var caps = (pus[i].payments && pus[i].payments.captures) || [];
      for (var j = 0; j < caps.length; j++) out.push({ pu: pus[i], cap: caps[j] });
    }
    return out;
  }

  // Evaluate a capture response against the bound order.
  // seen: optional object used as a set of already-processed capture/order ids.
  function evaluateCapture(bound, order, seen) {
    if (!bound) return result("UNKNOWN", null, { reasons: ["no bound order"] });
    if (!order || typeof order !== "object") return result("UNKNOWN", bound, { reasons: ["no capture response"] });

    var caps = allCaptures(order);
    if (caps.length === 0) {
      var os = String(order.status || "").toUpperCase();
      if (os === "VOIDED") return result("CANCELLED", bound, { reasons: ["order voided, no capture"] });
      return result("UNKNOWN", bound, { reasons: ["no capture in response"] });
    }
    if (caps.length > 1) return result("MISMATCH", bound, { reasons: ["multiple captures"] });

    var pu = caps[0].pu, cap = caps[0].cap;
    var capId = cap.id || null;
    var st = String(cap.status || "").toUpperCase();
    var key = capId || order.id || null;

    if (seen && key && seen[key]) return result("DUPLICATE", bound, { captureId: capId, reasons: ["already processed"] });

    if (st === "PENDING") return result("PENDING", bound, { captureId: capId });
    if (st === "DECLINED" || st === "FAILED") return result("DECLINED", bound, { captureId: capId, reasons: [st] });
    if (st === "VOIDED") return result("CANCELLED", bound, { captureId: capId });
    if (st !== "COMPLETED") return result("UNKNOWN", bound, { captureId: capId, reasons: ["capture status " + (st || "missing")] });

    // Capture says COMPLETED: the order status must agree if present.
    var orderStatus = String(order.status || "").toUpperCase();
    if (orderStatus && orderStatus !== "COMPLETED") {
      return result("UNKNOWN", bound, { captureId: capId, reasons: ["order status " + orderStatus] });
    }

    var reasons = [];
    var amt = cap.amount || {};
    if (toCents(amt.value) === null || toCents(amt.value) !== bound.cents) reasons.push("amount " + (amt.value === undefined ? "missing" : amt.value));
    if (String(amt.currency_code || "").toUpperCase() !== bound.currency) reasons.push("currency " + (amt.currency_code || "missing"));
    if (pu.reference_id !== undefined && pu.reference_id !== bound.sku) reasons.push("package " + pu.reference_id);
    if (pu.custom_id !== undefined && pu.custom_id !== bound.orderRef) reasons.push("order reference " + pu.custom_id);
    if (pu.reference_id === undefined && pu.custom_id === undefined) reasons.push("package and order reference missing");
    if (reasons.length) return result("MISMATCH", bound, { captureId: capId, reasons: reasons });

    if (seen && key) seen[key] = true;
    return result("COMPLETED", bound, { captureId: capId });
  }

  function cancelled(bound) { return result("CANCELLED", bound); }
  function errored(bound, err) { return result("UNKNOWN", bound, { reasons: ["checkout error"] }); }

  // ---------- Browser wiring ----------
  function mount(opts) {
    opts = opts || {};
    var doc = document;
    var selEl = doc.getElementById(opts.selectId || "pkg");
    var bound = null;          // snapshot taken before payment
    var inFlight = false;
    var completed = false;
    var seen = {};
    var prefix = opts.prefix || "TG";

    function show(el, on) { if (el) el.style.display = on ? "block" : "none"; }

    function render(r) {
      var buy = doc.getElementById("buy");
      var paid = doc.getElementById("paid");
      var status = doc.getElementById("pay-status");
      if (r.state === "COMPLETED" || r.state === "DUPLICATE") {
        show(buy, false);
        if (paid) {
          var tx = doc.getElementById("txid");
          if (tx) tx.textContent = r.captureId || "";
          var pk = doc.getElementById("paid-pkg");
          if (pk) pk.textContent = (bound ? bound.name + " - A$" + bound.amount + " " + bound.currency : "");
          var orf = doc.getElementById("paid-ref");
          if (orf) orf.textContent = bound ? bound.orderRef : "";
          var h = paid.querySelector("h2");
          if (h && r.state === "DUPLICATE") h.textContent = "Payment already recorded";
          var mail = doc.getElementById("mailbtn");
          if (mail && bound) {
            mail.href = "mailto:" + CONTACT + "?subject=" + encodeURIComponent((opts.mailLabel || "Order") + " " + (r.captureId || "") + " - " + bound.name + " - ref " + bound.orderRef);
          }
          show(paid, true);
          paid.scrollIntoView();
        }
        show(status, false);
        completed = true;
        if (selEl) selEl.disabled = true;
      } else {
        show(paid, false);
        if (status) {
          status.textContent = r.message;
          status.setAttribute("data-state", r.state);
          show(status, true);
          status.scrollIntoView();
        }
      }
    }

    if (!window.paypal) {
      var box = doc.getElementById("pp-buttons");
      if (box) box.innerHTML = "<p>PayPal could not load. Email " + CONTACT + " and you will get a PayPal invoice instead.</p>";
      return null;
    }

    var buttons = paypal.Buttons({
      style: { layout: "vertical", label: "pay" },
      onClick: function (data, actions) {
        if (completed || inFlight) return actions.reject();
        return actions.resolve();
      },
      createOrder: function (data, actions) {
        if (completed) return Promise.reject(new Error("already paid"));
        bound = bindOrder(selEl.value, makeOrderRef(prefix));
        if (!bound) return Promise.reject(new Error("invalid package"));
        inFlight = true;
        if (selEl) selEl.disabled = true; // selection locked while this order is open
        var refEl = doc.getElementById("order-ref");
        if (refEl) refEl.textContent = bound.orderRef;
        return actions.order.create(buildCreatePayload(bound, prefix));
      },
      onApprove: function (data, actions) {
        var snapshot = bound; // never re-read the select after checkout
        return actions.order.capture().then(function (o) {
          inFlight = false;
          var r = evaluateCapture(snapshot, o, seen);
          if (r.state !== "COMPLETED" && r.state !== "DUPLICATE" && selEl && !completed) selEl.disabled = false;
          render(r);
          return r;
        }, function (err) {
          inFlight = false;
          if (selEl && !completed) selEl.disabled = false;
          var r = errored(snapshot, err);
          render(r);
          return r;
        });
      },
      onCancel: function () {
        inFlight = false;
        if (selEl && !completed) selEl.disabled = false;
        render(cancelled(bound));
      },
      onError: function (err) {
        inFlight = false;
        if (selEl && !completed) selEl.disabled = false;
        render(errored(bound, err));
      }
    });
    buttons.render("#pp-buttons");
    return { getBound: function () { return bound; } };
  }

  return {
    CURRENCY: CURRENCY,
    DO_NOT_PAY_AGAIN: DO_NOT_PAY_AGAIN,
    toCents: toCents,
    parseOption: parseOption,
    makeOrderRef: makeOrderRef,
    bindOrder: bindOrder,
    buildCreatePayload: buildCreatePayload,
    evaluateCapture: evaluateCapture,
    cancelled: cancelled,
    errored: errored,
    mount: mount
  };
});
