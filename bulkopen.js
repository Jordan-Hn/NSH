// NetSuite Helper: bulk open records in new tabs.
//
// Runs on the Item Fulfillment search page (the Ship Orders page), in the
// page's own world (needs nlapiSearchRecord). Paste TO/SO/IF/PO/INV numbers or
// whole tracker rows; each record opens in its own tab, in pasted order.
// Needs pop-ups allowed for NetSuite (one tab per record).

(function () {
  "use strict";
  try {
    if (localStorage.getItem("nshOff") === "1") return;
  } catch (e) {}
  // This browser's Settings (copied into the page by content.js, 27/11/2026). Anything not
  // set falls back to how the tool worked before there were settings.
  const SET = (() => {
    try {
      return JSON.parse(localStorage.getItem("nshSettings") || "{}") || {};
    } catch (e) {
      return {};
    }
  })();
  const setting = (k, d) => (SET[k] === undefined ? d : SET[k]);
  const toolOff = (k) => !!(SET.tools && SET.tools[k] === false);
  if (toolOff("bulkOpen")) return;

  if (!/Transaction_TYPE=ItemShip/i.test(location.search) || /searchid=|style=|\bresults?\b/i.test(location.search)) return;

  // Record numbers (the transaction's own number). Every prefix in use in this account
  // (checked 30/11/2026), plus VB / JE.
  const RECORD = /\b(?:TO|SO|PO|IF|INV|IA|CS|IR|CR|CRV|RMA|VRMA|CM|VB|JE|WO|WOC|WOI|WC|IT|IW|BINT|BPW|DEPA)\d+\b/gi;
  // On a line with no record number, these work too (25/11/2026):
  //   Givex (store) POs: 9 digits starting 7 or 8 -> the TO whose memo is "Givex Purchase Order <n>"
  //   connotes -> the item fulfilment with that Consignment ID: Chill KKB123456 / RETAIL_KKB123456,
  //     StarTrack Y7KZ12345678, Home Delivery KKBLCK-123456789, Aus Post HDS 12D3C4567890, DHL 10 digits
  //   wave numbers: 5 digits -> the wave
  const EXTRA = /\b(RETAIL_KKB\d{6}|KKBLCK-\d{9}|KKB\d{6}|Y\dKZ\d{8}|\d{2}D\dC\d{7}|[78]\d{8}|\d{10}|\d{5})\b/gi;
  // Anything else on such a line (a code with a digit in it, 3+ characters): its record number,
  // a customer's PO number on an order, or an item code (30/11/2026). A line with no digits at
  // nothing else on it is taken as a name: customer, item or vendor.
  const OTHER = /[A-Z0-9][A-Z0-9_\-\/.]*\d[A-Z0-9_\-\/.]*|\d[A-Z0-9_\-\/.]*/g;
  const NAME = "name:";
  const kindOf = (n) =>
    n.startsWith(NAME) ? "name" : new RegExp("^" + RECORD.source + "$", "i").test(n) ? "record" : /^[78]\d{8}$/.test(n) ? "givex" : /^\d{5}$/.test(n) ? "wave" : /^(?:RETAIL_KKB\d{6}|KKBLCK-\d{9}|KKB\d{6}|Y\dKZ\d{8}|\d{2}D\dC\d{7}|\d{10})$/.test(n) ? "connote" : "other";
  const WARN_OVER = 25; // ask first when opening more tabs than this

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  }

  // Every record number in the text, in order, each once.
  function parseNumbers(text) {
    const seen = new Set();
    const list = [];
    const dupes = [];
    const found = [];
    String(text)
      .toUpperCase()
      .split(/\r?\n/)
      .forEach((line) => {
        const records = line.match(RECORD) || [];
        // Whole tracker rows: only their TO/SO/... (not the row's PO, connote or wave as well).
        if (records.length) return found.push(...records);
        const clean = line.replace(/\d{1,2}\/\d{1,2}\/\d{2,4}/g, " ");
        const extra = clean.match(EXTRA) || [];
        if (extra.length) return found.push(...extra);
        const other = (clean.match(OTHER) || []).map((t) => t.replace(/[.\-\/]+$/, "")).filter((t) => t.length >= 3);
        if (other.length) return found.push(...other);
        const name = line.trim().replace(/\s+/g, " ");
        if (name.length >= 3) found.push(NAME + name);
      });
    found.forEach((n) => {
      if (seen.has(n)) {
        if (!dupes.includes(n)) dupes.push(n);
        return;
      }
      seen.add(n);
      list.push(n);
    });
    return { list, dupes };
  }

  // Each number -> { id, as } (as = the record it opens, when that's not the number itself).
  function lookup(list) {
    const ids = {};
    const col = (n) => new window.nlobjSearchColumn(n);
    const anyOf = (field, values, op) => {
      const any = [];
      values.forEach((v, j) => {
        if (j) any.push("OR");
        any.push([field, op || "is", v]);
      });
      return any;
    };
    const inChunks = (values, fn) => {
      for (let i = 0; i < values.length; i += 40) fn(values.slice(i, i + 40));
    };
    const of = (kind) => list.filter((n) => kindOf(n) === kind);
    inChunks(of("record"), (chunk) =>
      (window.nlapiSearchRecord("transaction", null, [anyOf("tranid", chunk), "AND", ["mainline", "is", "T"]], [col("tranid")]) || []).forEach((r) => {
        const n = String(r.getValue("tranid")).toUpperCase();
        if (chunk.includes(n) && !ids[n]) ids[n] = { id: r.getId() };
      })
    );
    // Givex POs: the TO's memo starts "Givex Purchase Order <n>", sometimes with a word after
    // it ("... 800023836 Christmas"). Last 2 years, so it stays quick.
    inChunks(of("givex"), (chunk) =>
      (window.nlapiSearchRecord("transferorder", null, [anyOf("memo", chunk.map((n) => "Givex Purchase Order " + n), "startswith"), "AND", ["mainline", "is", "T"], "AND", ["trandate", "onorafter", "daysago730"]], [col("tranid"), col("memo")]) || []).forEach((r) => {
        const n = (String(r.getValue("memo")).match(/Givex Purchase Order\s+(\d{9})\b/i) || [])[1];
        if (n && chunk.includes(n) && !ids[n]) ids[n] = { id: r.getId(), as: r.getValue("tranid") };
      })
    );
    inChunks(of("connote"), (chunk) =>
      (window.nlapiSearchRecord("itemfulfillment", null, [anyOf("custbodyrsc_freight_carrier_consid", chunk.concat(chunk.filter((n) => /^KKB\d{6}$/.test(n)).map((n) => "RETAIL_" + n))), "AND", ["mainline", "is", "T"]], [col("tranid"), col("custbodyrsc_freight_carrier_consid")]) || []).forEach((r) => {
        // Store connotes are RETAIL_KKB123456 in NetSuite, but often written without the RETAIL_ (30/12/2026).
        const full = String(r.getValue("custbodyrsc_freight_carrier_consid")).toUpperCase();
        const n = chunk.includes(full) ? full : full.replace(/^RETAIL_/, "");
        if (chunk.includes(n) && !ids[n]) ids[n] = { id: r.getId(), as: r.getValue("tranid") };
      })
    );
    inChunks(of("wave"), (chunk) =>
      (window.nlapiSearchRecord("transaction", null, [["type", "anyof", "Wave"], "AND", anyOf("tranid", chunk), "AND", ["mainline", "is", "T"]], [col("tranid")]) || []).forEach((r) => {
        const n = String(r.getValue("tranid"));
        if (chunk.includes(n) && !ids[n]) ids[n] = { id: r.getId(), as: "Wave " + n };
      })
    );

    // Everything else, tried in turn until found (30/11/2026).
    const left = (kinds) => list.filter((n) => kinds.includes(kindOf(n)) && !ids[n]);
    const byTranid = (values, keyOf) =>
      inChunks(values, (chunk) =>
        (window.nlapiSearchRecord("transaction", null, [anyOf("tranid", chunk.map(keyOf)), "AND", ["mainline", "is", "T"]], [col("tranid")]) || []).forEach((r) => {
          const t = String(r.getValue("tranid")).toUpperCase();
          chunk.forEach((n) => {
            if (!ids[n] && keyOf(n).toUpperCase() === t) ids[n] = { id: r.getId(), as: n === t ? "" : t };
          });
        })
      );
    // 1. Its own record number (any other transaction type, e.g. ".JE123" journals).
    byTranid(left(["other"]), (n) => n);
    // 2. A customer's PO number on a sales order or invoice.
    inChunks(left(["other"]), (chunk) =>
      (window.nlapiSearchRecord("transaction", null, [anyOf("otherrefnum", chunk, "equalto"), "AND", ["mainline", "is", "T"], "AND", ["type", "anyof", "SalesOrd", "TrnfrOrd", "CustInvc", "PurchOrd"]], [col("tranid"), col("otherrefnum")]) || []).forEach((r) => {
        const n = String(r.getValue("otherrefnum")).toUpperCase();
        if (chunk.includes(n) && !ids[n]) ids[n] = { id: r.getId(), as: r.getValue("tranid") };
      })
    );
    // 3. An item code (or the item's own name, when it's written like a code).
    const items = (values, by) =>
      inChunks(values, (chunk) =>
        ["displayname", "itemid"].forEach((field) =>
          (window.nlapiSearchRecord("item", null, anyOf(field, chunk.map(by)), [col("itemid"), col("displayname")]) || []).forEach((r) => {
            const hit = [r.getValue("displayname"), r.getValue("itemid")].map((v) => String(v || "").toUpperCase());
            chunk.forEach((n) => {
              if (!ids[n] && hit.includes(by(n).toUpperCase())) ids[n] = { id: r.getId(), as: r.getValue("itemid") + (r.getValue("displayname") ? " (" + r.getValue("displayname") + ")" : ""), url: "/app/common/item/item.nl?id=" };
            });
          })
        )
      );
    items(left(["other"]), (n) => n);
    // 4. A number without its letters: SO, TO, IF, INV or PO in front (also a 5-digit
    //    number that isn't a wave: TOs have 5 digits too).
    //    One search for every guess; 5-digit numbers are TOs first (TO numbers have 5 digits,
    //    sales orders 6), anything else SO first.
    const bare = left(["other", "wave"]).filter((n) => /^\d{4,8}$/.test(n));
    const prefixes = (n) => (n.length === 5 ? ["TO", "SO", "PO", "IF", "IR", "WO", "INV", "CS"] : ["SO", "TO", "IF", "INV", "PO", "IR", "WO", "CS"]);
    inChunks(bare, (chunk) => {
      const guesses = [].concat(...chunk.map((n) => prefixes(n).map((pre) => pre + n)));
      const hits = {};
      for (let i = 0; i < guesses.length; i += 40)
        (window.nlapiSearchRecord("transaction", null, [anyOf("tranid", guesses.slice(i, i + 40)), "AND", ["mainline", "is", "T"]], [col("tranid")]) || []).forEach((r) => {
          hits[String(r.getValue("tranid")).toUpperCase()] = r.getId();
        });
      chunk.forEach((n) => {
        const t = prefixes(n).map((pre) => pre + n).find((g) => hits[g]);
        if (t && !ids[n]) ids[n] = { id: hits[t], as: t };
      });
    });
    // 5. Names: a customer, an item, then a supplier.
    const nameOf = (n) => n.slice(NAME.length);
    const entities = (type, url) =>
      inChunks(left(["name"]), (chunk) =>
        ["entityid", "companyname"].forEach((field) =>
          (window.nlapiSearchRecord(type, null, anyOf(field, chunk.map(nameOf)), [col("entityid"), col("companyname")]) || []).forEach((r) => {
            const hit = [r.getValue("entityid"), r.getValue("companyname")].map((v) => String(v || "").toUpperCase());
            chunk.forEach((n) => {
              if (!ids[n] && hit.includes(nameOf(n))) ids[n] = { id: r.getId(), as: r.getValue("entityid"), url };
            });
          })
        )
      );
    entities("customer", "/app/common/entity/custjob.nl?id=");
    items(left(["name"]), nameOf);
    entities("vendor", "/app/common/entity/vendor.nl?id=");
    return ids;
  }

  function panel() {
    let p = document.getElementById("nsh-open-panel");
    if (p) return p;
    p = document.createElement("div");
    p.id = "nsh-open-panel";
    p.className = "nsh-wave-panel";
    p.innerHTML =
      '<div class="nsh-fg-title" role="button" aria-expanded="true"><span class="nsh-chevron"></span><span class="nsh-fg-text">Quick Open</span></div>' +
      '<div class="nsh-fg-body">' +
      '<label class="nsh-label" for="nsh-open-input">Any numbers, codes or names</label>' +
      '<textarea id="nsh-open-input" rows="4" placeholder="TO12345&#10;SO123456"></textarea>' +
      '<div class="nsh-wave-actions"><button type="button" class="nsh-primary" id="nsh-open-go">Open in Tabs</button>' +
      '<button type="button" id="nsh-open-details">Show Details</button>' +
      '<button type="button" id="nsh-open-rows">Copy Tracker Rows</button></div>' +
      '<div id="nsh-open-result"></div>' + lastOffer() + '</div>';
    p.querySelector(".nsh-fg-title").onclick = () => p.classList.toggle("nsh-collapsed");
    // From the Ship Orders shortcut: start folded so only that tool shows (4/12/2026).
    if (location.hash === "#nsh-ship-panel") p.classList.add("nsh-collapsed");
    // Under the Ship Orders panel if it's there, else under the page title.
    const ship = document.getElementById("nsh-ship-panel");
    const anchor = ship || document.querySelector(".uir-page-title") || document.body.firstChild;
    anchor.parentNode.insertBefore(p, anchor.nextSibling);
    foldSearchForm(p);
    p.querySelector("#nsh-open-go").onclick = () => {
      const offer = p.querySelector(".nsh-open-last");
      if (offer) offer.remove(); // a new list replaces the old job
      openAll(p);
    };
    wireRestore(p);
    const detBtn = p.querySelector("#nsh-open-details");
    detBtn.onclick = () => showDetails(p, detBtn);
    const rowsBtn = p.querySelector("#nsh-open-rows");
    rowsBtn.onclick = () => copyRows(p, rowsBtn);
    return p;
  }

  // The search page's own form (Submit, Export, the search fields) folds away under a grey
  // "Transaction Search" bar after our panels, like Wave Criteria on Bulk Waves (4/12/2026).
  // Folded by default; remembered in this browser. Same code in ship.js and bulkopen.js:
  // whichever panel comes first makes the bar, the other panel goes in above it.
  function foldSearchForm(panel) {
    if (document.getElementById("nsh-sf-fold")) return;
    const header = panel.parentNode;
    const form = header && header.parentNode;
    if (!form) return;
    const parts = [];
    for (let el = panel.nextElementSibling; el; el = el.nextElementSibling) {
      if (!/^nsh-/.test(el.id)) parts.push(el);
    }
    for (let el = header.nextElementSibling; el; el = el.nextElementSibling) {
      if (el.tagName === "INPUT" || el.tagName === "SCRIPT" || el.tagName === "STYLE") continue;
      if (getComputedStyle(el).display === "none") continue;
      parts.push(el);
    }
    const low = document.getElementById("tbl_secondarysubmitter");
    if (low && !parts.some((p) => p.contains(low))) {
      let top = low;
      while (top.parentElement && !top.parentElement.contains(panel)) top = top.parentElement;
      if (!top.contains(panel)) parts.push(top);
    }
    if (!parts.length) return;
    const bar = document.createElement("div");
    bar.id = "nsh-sf-fold";
    bar.className = "nsh-wave-panel nsh-wc-fold";
    bar.innerHTML = '<div class="nsh-fg-title" role="button"><span class="nsh-chevron"></span><span class="nsh-fg-text">Transaction Search</span></div>';
    panel.after(bar);
    const set = (folded) => {
      bar.classList.toggle("nsh-collapsed", folded);
      bar.querySelector(".nsh-fg-title").setAttribute("aria-expanded", String(!folded));
      parts.forEach((p) => p.classList.toggle("nsh-wc-folded", folded));
    };
    let folded = true;
    try {
      folded = localStorage.getItem("nshSearchFormFolded") !== "0";
    } catch (e) {}
    // Opened from a Helper shortcut: start folded, without changing what's remembered (4/12/2026).
    if (/^#nsh-(ship|open)-panel$/.test(location.hash)) folded = true;
    set(folded);
    bar.querySelector(".nsh-fg-title").onclick = () => {
      folded = !folded;
      set(folded);
      try {
        localStorage.setItem("nshSearchFormFolded", folded ? "1" : "0");
      } catch (e) {}
    };
  }

  const IS_ORDER = /^(SO|TO)\d+$/;
  const orderIn = (text) => (String(text || "").toUpperCase().match(/\b(?:SO|TO)\d+\b/) || [""])[0];
  const inFields = (field, values, op) => values.reduce((any, v, i) => any.concat(i ? ["OR"] : [], [[field, op || "is", v]]), []);
  const find = (type, filters, cols) => window.nlapiSearchRecord(type, null, filters, cols) || [];
  // Every order on each wave, and every TO of each store PO (a PO can have two): number -> [orders].
  function ordersOf(list) {
    const out = {};
    const add = (n, o) => o && (out[n] = out[n] || []).indexOf(o) < 0 && out[n].push(o);
    const col = (n, s) => new window.nlobjSearchColumn(n, null, s || null);
    const chunks = (kind, fn) => {
      const all = list.filter((n) => kindOf(n) === kind);
      for (let i = 0; i < all.length; i += 40) fn(all.slice(i, i + 40));
    };
    // Grouped: a wave gives one row per order line otherwise, and searches stop at 1000 rows.
    chunks("wave", (chunk) =>
      find("transaction", [["type", "anyof", "Wave"], "AND", inFields("tranid", chunk), "AND", ["appliedtotransaction", "noneof", "@NONE@"]], [col("tranid", "group"), col("appliedtotransaction", "group")]).forEach((r) =>
        add(String(r.getValue("tranid", null, "group")), orderIn(r.getText("appliedtotransaction", null, "group"))))
    );
    chunks("givex", (chunk) =>
      find("transferorder", [inFields("memo", chunk.map((n) => "Givex Purchase Order " + n), "startswith"), "AND", ["mainline", "is", "T"], "AND", ["trandate", "onorafter", "daysago730"]], [col("tranid"), col("memo")]).forEach((r) => {
        const n = (String(r.getValue("memo")).match(/Givex Purchase Order\s+(\d{9})\b/i) || [])[1];
        if (chunk.includes(n)) add(n, orderIn(r.getValue("tranid"))); // skips "Memorized" ones
      })
    );
    return out;
  }
  // The SOs and TOs in the box, in pasted order, each once. Store POs become their TO, waves the
  // orders on them, and connotes, fulfilments, invoices, customer POs and numbers without their
  // letters the order they're for (30/12/2026). other = found, but not for an order.
  function ordersFor(text) {
    const { list } = parseNumbers(text);
    const nums = list.filter((n) => kindOf(n) !== "name");
    const has = ordersOf(nums);
    const rest = nums.filter((n) => !IS_ORDER.test(n) && !has[n]);
    const ids = rest.length ? lookup(rest) : {};
    const from = {};
    const ask = rest.filter((n) => ids[n] && !ids[n].url && !IS_ORDER.test(String(ids[n].as || "")));
    for (let i = 0; i < ask.length; i += 200)
      find("transaction", [["internalid", "anyof", ask.slice(i, i + 200).map((n) => ids[n].id)], "AND", ["mainline", "is", "T"]], [new window.nlobjSearchColumn("createdfrom")]).forEach((r) => (from[r.getId()] = orderIn(r.getText("createdfrom"))));
    const orders = [];
    const missing = [];
    const other = [];
    nums.forEach((n) => {
      const hit = ids[n];
      const as = hit && String(hit.as || "").toUpperCase();
      const got = IS_ORDER.test(n) ? [n] : has[n] || (hit ? [IS_ORDER.test(as) ? as : from[hit.id]].filter(Boolean) : []);
      if (!got.length) (hit ? other : missing).push(n);
      got.forEach((o) => orders.includes(o) || orders.push(o));
    });
    return { orders, missing, other };
  }

  const notOrders = (found) => (found.other.length ? '<p class="nsh-wave-hint">Not for an SO or TO: ' + found.other.map(esc).join(", ") + "</p>" : "");
  // Show Details (30/12/2026): where each order is up to, with what the trackers need.
  const DONE = /^Shipped/;
  function detailsHtml(found, info) {
    const link = (page, id, text) => '<a href="/app/accounting/transactions/' + page + ".nl?id=" + esc(id) + '" target="_blank" class="dottedlink">' + esc(text) + "</a>";
    const rows = found.orders.filter((o) => info[o]);
    const missing = found.missing.concat(found.orders.filter((o) => !info[o]));
    const count = {};
    rows.forEach((o) => (count[info[o].stage] = (count[info[o].stage] || 0) + 1));
    const cell = (v) => "<td>" + v + "</td>";
    return (
      (rows.length
        ? "<p>" + rows.length + " order" + (rows.length === 1 ? "" : "s") + ": " + Object.keys(count).sort((a, b) => count[b] - count[a]).map((k) => count[k] + " " + esc(k.charAt(0).toLowerCase() + k.slice(1))).join(" | ") + "</p>" +
          '<div class="nsh-open-scroll"><table class="nsh-wave-table"><tr>' + ["Order", "Status", "Customer", "State", "PO", "Wave", "Courier", "Connote", "PLT/CTN", "Ship date", "Fulfilment", "Invoice"].map((h) => "<th>" + h + "</th>").join("") + "</tr>" +
          rows.map((o) => {
            const d = info[o];
            const on = d.ifs.map((f) => (f.shipped ? f.shippedOn : "")).filter(Boolean).pop();
            return "<tr>" +
              cell(link(d.isTO ? "trnfrord" : "salesord", d.id, o)) +
              cell('<span class="' + (DONE.test(d.stage) ? "nsh-open-done" : "nsh-open-todo") + '">' + esc(d.stage) + "</span>" + (on ? " " + esc(on) : "") + (d.own && d.own.toLowerCase() !== d.stage.toLowerCase() ? '<br><span class="nsh-wave-hint">' + esc(d.own) + "</span>" : "")) +
              cell(esc(d.toStore ? d.store : d.customer)) + cell(esc(d.state)) + cell(esc(d.po || d.ref)) + cell(esc(d.wave)) +
              cell(d.courier ? esc(d.courier === "FW" ? "FREEWAY" : d.courier) : d.courierLikely ? '<span class="nsh-wave-hint" title="Not shipped yet: the courier the other tools would pick">' + esc(d.courierLikely === "FW" ? "FREEWAY" : d.courierLikely) + " (likely)</span>" : "") +
              cell(d.connotes.map(esc).join("<br>")) + cell(esc(d.packages)) + cell(esc(d.shipDate)) +
              cell(d.ifs.map((f) => link("itemship", f.id, f.tranid) + (d.ifs.length > 1 ? " " + esc(f.shipped ? "Shipped" : f.status) : "")).join("<br>")) +
              cell(d.invoices.map(esc).join("<br>")) + "</tr>";
          }).join("") + "</table></div>"
        : "") +
      (missing.length ? '<p class="nsh-wave-warn">Not found in NetSuite: ' + missing.map(esc).join(", ") + "</p>" : "") +
      notOrders(found)
    );
  }
  async function showDetails(p, btn) {
    const box = p.querySelector("#nsh-open-result");
    const ex = window.__nshOrderExport;
    if (!ex || !ex.orderDetails) return alert("Show details: not ready yet. Refresh the page and try again.");
    const offer = p.querySelector(".nsh-open-last");
    if (offer) offer.remove();
    btn.disabled = true;
    box.innerHTML = "<p>Looking them up...</p>";
    await new Promise((r) => setTimeout(r, 30)); // lets that show first
    try {
      const found = ordersFor(p.querySelector("#nsh-open-input").value);
      if (!found.orders.length && !found.missing.length && !found.other.length) {
        box.innerHTML = '<p class="nsh-wave-warn">No order, PO or wave numbers found in the box.</p>';
        return;
      }
      if (found.orders.length) await ex.room(found.orders.length * 2);
      box.innerHTML = detailsHtml(found, found.orders.length ? ex.orderDetails(found.orders) : {});
    } catch (err) {
      console.warn("[NetSuite Helper] details", err);
      box.innerHTML = "";
      alert("Show details: couldn't look the orders up in NetSuite. Refresh the page and try again.");
    } finally {
      btn.disabled = false;
    }
  }

  // Copy Tracker Rows (2/12/2026): the same row as the order page's Copy Tracker Row button,
  // for every SO and TO in the box. SOs first, then the TOs after a blank line.
  let readyRows = null; // rows that took too long: copied on the next click
  async function copyRows(p, btn) {
    const box = p.querySelector("#nsh-open-result");
    const label = "Copy Tracker Rows";
    if (readyRows) {
      const r = readyRows;
      readyRows = null;
      btn.textContent = label;
      return r.copy(btn);
    }
    const ex = window.__nshOrderExport;
    if (!ex || !ex.trackerExport) return alert("Copy tracker rows: not ready yet. Refresh the page and try again.");
    const started = Date.now();
    let found;
    let rows;
    try {
      found = ordersFor(p.querySelector("#nsh-open-input").value);
      if (!found.orders.length && !found.missing.length && !found.other.length) {
        box.innerHTML = '<p class="nsh-wave-warn">No SO, TO, store PO or wave numbers found in the box.</p>';
        return;
      }
      if (found.orders.length) await ex.room(found.orders.length);
      rows = found.orders.length ? ex.trackerExport(found.orders, { fromOrder: true, guessCourier: true }) : null;
    } catch (err) {
      return alert("Copy tracker rows: couldn't look the orders up in NetSuite. Refresh the page and try again.");
    }
    const missing = found.missing.concat(rows ? rows.missing : []);
    box.innerHTML =
      (rows && rows.count ? "<p>" + rows.count + " row" + (rows.count === 1 ? "" : "s") + " ready.</p>" : "") +
      (missing.length ? '<p class="nsh-wave-warn">Not found in NetSuite: ' + missing.map(esc).join(", ") + "</p>" : "") + notOrders(found);
    if (!rows || !rows.count) return;
    // Browsers only allow copying shortly after a click: after a long lookup the plugin copies
    // them, and if it can't, one more click is needed.
    if (Date.now() - started > 4000) {
      if (rows.copyLate && (await rows.copyLate(btn))) return;
      readyRows = rows;
      btn.textContent = "Click again to copy";
      return;
    }
    rows.copy(btn);
  }

  // Last job (5/12/2026, same as the other tools): the pasted list and what happened are kept in
  // this browser. Opening the page shows "Last job... Restore it" (puts the list and the result
  // back, nothing opens by itself); if the browser blocked tabs last time, it's restored straight
  // away so they can be opened again.
  const LAST_KEY = "nshBulkOpenLastJob";
  function loadLast() {
    try {
      const j = JSON.parse(localStorage.getItem(LAST_KEY) || "null");
      return j && j.text ? j : null;
    } catch (e) {
      return null;
    }
  }
  function lastOffer() {
    const j = loadLast();
    if (!j) return "";
    const d = new Date(j.saved || Date.now());
    const when = d.toLocaleDateString("en-AU", { day: "numeric", month: "short" }) + " " + d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" });
    return '<p class="nsh-ship-restore nsh-open-last">Last job (' + esc(when) + "): " + j.found + " to open, " + (j.found - j.blocked) + ' opened. <a href="#" class="dottedlink" id="nsh-open-restore">Restore it</a></p>';
  }
  function restoreLast(p) {
    const j = loadLast();
    if (!j) return;
    p.querySelector("#nsh-open-input").value = j.text;
    p.querySelector("#nsh-open-result").innerHTML = j.html || "";
    const offer = p.querySelector(".nsh-open-last");
    if (offer) offer.remove();
  }
  function wireRestore(p) {
    const a = p.querySelector("#nsh-open-restore");
    if (a)
      a.onclick = (e) => {
        e.preventDefault();
        restoreLast(p);
      };
    const j = loadLast();
    if (j && j.blocked && !j.dismissed) restoreLast(p);
  }

  function openAll(p) {
    const box = p.querySelector("#nsh-open-result");
    const { list, dupes } = parseNumbers(p.querySelector("#nsh-open-input").value);
    if (!list.length) {
      box.innerHTML = '<p class="nsh-wave-warn">Nothing to open was found in the box.</p>';
      return;
    }
    let ids;
    try {
      ids = lookup(list);
    } catch (err) {
      alert("Quick Open: couldn't look the numbers up in NetSuite. Refresh the page and try again.");
      return;
    }
    const missing = list.filter((n) => !ids[n]);
    // A PO and its TO (or a connote and its IF) pasted together open once.
    const seenId = new Set();
    const found = list.filter((n) => ids[n] && !seenId.has(ids[n].id) && seenId.add(ids[n].id));
    if (found.length > WARN_OVER && !confirm("Open " + found.length + " tabs?")) return;
    // Open every tab straight away, inside this click, so the browser counts them as one action.
    let blocked = 0;
    found.forEach((n) => {
      const w = window.open((ids[n].url || "/app/accounting/transactions/transaction.nl?id=") + encodeURIComponent(ids[n].id), "_blank");
      if (!w) blocked++;
    });
    const label = (n) => (n.startsWith(NAME) ? n.slice(NAME.length) : n);
    const mapped = found.filter((n) => ids[n].as && !/^Wave /.test(ids[n].as) && ids[n].as.toUpperCase() !== label(n));
    box.innerHTML =
      "<p>Opened " + (found.length - blocked) + " of " + found.length + " tab" + (found.length === 1 ? "" : "s") + ".</p>" +
      (blocked ? '<p class="nsh-wave-warn">The browser blocked ' + blocked + ". Allow pop-ups for NetSuite and try again.</p>" : "") +
      (mapped.length ? '<p class="nsh-wave-hint">Opened as: ' + mapped.map((n) => esc(label(n)) + " = " + esc(ids[n].as)).join(", ") + "</p>" : "") +
      (missing.length ? '<p class="nsh-wave-warn">Not found in NetSuite: ' + missing.map(label).map(esc).join(", ") + "</p>" : "") +
      (dupes.length ? '<p class="nsh-wave-hint">Listed more than once (opened once): ' + dupes.map(label).map(esc).join(", ") + "</p>" : "");
    try {
      localStorage.setItem(LAST_KEY, JSON.stringify({ saved: Date.now(), text: p.querySelector("#nsh-open-input").value, html: box.innerHTML, found: found.length, blocked }));
    } catch (e) {}
    if (missing.length) alert("Quick Open: not found in NetSuite (not opened):\n  " + missing.map(label).join("\n  "));
  }

  if (window.__nshOpenTest) {
    Object.assign(window.__nshOpenTest, { parseNumbers, kindOf, lookup, ordersFor, detailsHtml });
    return;
  }
  // Wait a moment so the Ship Orders panel is placed first.
  setTimeout(() => {
    const p = panel();
    // From the Home page's Bulk Open link: jump to this box and put the cursor in it.
    if (location.hash === "#nsh-open-panel") {
      p.scrollIntoView({ block: "center" });
      p.querySelector("#nsh-open-input").focus();
    }
  }, 300);
})();
