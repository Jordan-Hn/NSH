// NetSuite Helper: tells Ship Orders an invoice has saved as soon as NetSuite starts showing
// the saved invoice, so its tab can close without loading the whole page (7/12/2026).
// Only acts in a tab where autobill.js has just pressed Save (nshBillKey in this tab's
// sessionStorage); any other invoice page is left alone. If this misses it, autobill.js
// reports it once the page has loaded.
(function () {
  "use strict";
  try {
    if (localStorage.getItem("nshOff") === "1") return;
    const key = sessionStorage.getItem("nshBillKey");
    if (!key || /^#nshbill=/.test(location.hash)) return;
    const q = new URLSearchParams(location.search);
    if (!q.get("id") || q.get("transform") || q.get("e") === "T") return;
    localStorage.setItem(key, JSON.stringify({ at: Date.now(), state: "saved", invoiceId: q.get("id") }));
    sessionStorage.removeItem("nshBillKey");
  } catch (e) {}
})();
