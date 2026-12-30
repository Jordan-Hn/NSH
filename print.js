// NetSuite Helper: bulk print picking tickets.
//
// Runs on Shipping > Print Picking Tickets, in the page's own world (needs
// NetSuite's nlapiSearchRecord, and pdf-lib from lib/pdf-lib.min.js).
//
// Paste TO or SO numbers. Each ticket is fetched exactly as the order's own
// "Print Picking Ticket" button makes it (same form, same location), then all
// are joined into one PDF in pasted order, ready to print in one go.
// Printing a ticket marks the order "Picking Ticket Printed", the same as
// printing it by hand (the SOP's "Not Printed" search relies on this).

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

  // On the Bulk Waves pages this file only lends its ticket code (window.__nshTickets);
  // its own panel only appears on Print Picking Tickets.
  const ON_WAVE_PAGES = /\/wms\/orderrelease\/searchform\/searchorders\.nl|\/transactions\/wave\.nl/.test(location.pathname);
  if (!/pickingticket/.test(location.search) && !ON_WAVE_PAGES) return;

  const PREFILL_KEY = "nshPrintPrefill"; // list handed over from bulk waves
  const LOCATION_ID = "377"; // KBH Warehouse, as the record buttons use
  const TYPES = { TO: { search: "TrnfrOrd", tran: "trnfrord", page: "trnfrord.nl" }, SO: { search: "SalesOrd", tran: "salesord", page: "salesord.nl" } };

  // ---------- helpers ----------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  }

  const STATES = ["VIC", "NSW", "QLD", "WA", "SA", "TAS", "ACT", "NT"];
  const COURIERS = { CHILL: "CHILL", STE: "STE", STP: "STP", FW: "FW", FREEWAY: "FW", PICKUP: "PICKUP", "PICK UP": "PICKUP", PU: "PICKUP" };

  // Accepts a plain list (TO/SO numbers) or whole rows copied from a tracker.
  // From a row with one order number it also keeps the courier and state, for
  // the code stamped on corporate tickets. Dates, names, counts etc. are ignored.
  function parseOrders(text) {
    const seen = new Set();
    const good = [];
    const all = []; // every order as listed, repeats included (Copy Wave Numbers)
    const bad = [];
    const dupes = [];
    const rows = {};
    const add = (o) => {
      all.push(o);
      if (seen.has(o)) {
        if (!dupes.includes(o)) dupes.push(o);
        return false;
      }
      seen.add(o);
      good.push(o);
      return true;
    };
    // Tracker rows pasted without a line break between them ("...7CTNS SO100002 ..."):
    // split before every order number after the first, so each keeps its own courier and
    // state (25/11/2026). Plain lists with several numbers on a line are left alone.
    const splitJoined = (line) => {
      if (!/\t/.test(line)) return [line];
      const starts = [];
      const re = /(?:^|[\s,;])((?:SO|TO)\d{5,})(?=\s|$)/gi;
      let m;
      while ((m = re.exec(line))) starts.push(m.index + m[0].length - m[1].length);
      if (starts.length < 2) return [line];
      return starts.map((s, i) => line.slice(i ? s : 0, starts[i + 1] === undefined ? line.length : starts[i + 1]).replace(/[\s,;]+$/, ""));
    };
    text.split(/\r?\n/).flatMap(splitJoined).forEach((line) => {
      const up = line.toUpperCase();
      const orders = up.match(/\b(TO|SO)\d+\b/g) || [];
      if (!orders.length) {
        // A lone word on a line is probably a mistyped number; full rows without one (headers, dividers) are skipped quietly.
        const t = up.trim();
        if (t && !/[\t ]/.test(t)) bad.push(t);
        return;
      }
      if (orders.length > 1 || !/\t/.test(line)) {
        // A plain list (one or more numbers per line). Flag anything else that looks like a typo.
        const words = up.split(/[\s,;]+/).filter(Boolean);
        words.forEach((t) => {
          if (/^(TO|SO)\d+$/.test(t)) add(t);
          else if (orders.length > 1 || /^[A-Z]{1,3}\d+$/.test(t)) bad.push(t);
        });
        // One order with its code typed after it ("SO123456 VIC", "SO123456 ST"), as Bulk Waves.
        if (orders.length === 1 && orders[0].startsWith("SO") && !rows[orders[0]]) {
          const multi = words.some((w) => /^MULTI-?DROP$/.test(w));
          const state = words.find((w) => STATES.includes(w)) || "";
          const courier = words.includes("ST") ? "STE" : COURIERS[words.find((w) => COURIERS[w])] || (state ? "CHILL" : "");
          if (multi || courier) rows[orders[0]] = { state: multi ? "MULTIDROP" : state, courier };
        }
        return;
      }
      // A tracker row: cells are separated by tabs. Courier and state are whole cells.
      const order = orders[0];
      const cells = up.split("\t").map((c) => c.trim());
      // The tracker's STATE column can say MULTIDROP instead of a state.
      const multi = cells.some((c) => /^MULTI[\s-]?DROP$/.test(c));
      const state = multi ? "MULTIDROP" : cells.find((c) => STATES.includes(c)) || "";
      const courierCell = cells.find((c) => COURIERS[c]);
      if (add(order)) rows[order] = { state, courier: courierCell ? COURIERS[courierCell] : "" };
    });
    return { good, all, bad, dupes, rows };
  }

  // Store POs (2/12/2026, as Bulk Waves): a Givex PO number (9 digits starting 7 or 8) is swapped
  // for its TO, the transfer order whose memo starts "Givex Purchase Order <n>", so the list keeps
  // its order. Returns { text, found: { po: to }, missing: [po] }, or null if NetSuite can't be asked.
  function posToTOs(text) {
    const pos = [...new Set(String(text).split(/[\s,;]+/).filter((t) => /^[78]\d{8}$/.test(t)))];
    const found = {};
    if (!pos.length) return { text, found, missing: [] };
    if (typeof window.nlapiSearchRecord !== "function") return null;
    for (let i = 0; i < pos.length; i += 40) {
      const any = [];
      pos.slice(i, i + 40).forEach((n, j) => {
        if (j) any.push("OR");
        any.push(["memo", "startswith", "Givex Purchase Order " + n]);
      });
      (lk().nlapiSearchRecord("transferorder", null, [any, "AND", ["mainline", "is", "T"], "AND", ["trandate", "onorafter", "daysago730"]], [new (lk().nlobjSearchColumn)("tranid"), new (lk().nlobjSearchColumn)("memo")]) || []).forEach((r) => {
        const n = (String(r.getValue("memo")).match(/Givex Purchase Order\s+(\d{9})\b/i) || [])[1];
        if (n && pos.includes(n) && !found[n]) found[n] = String(r.getValue("tranid")).toUpperCase();
      });
    }
    const swapped = String(text).replace(/(^|[\s,;])([78]\d{8})(?=$|[\s,;])/g, (m, pre, n) => pre + (found[n] || n));
    return { text: swapped, found, missing: pos.filter((n) => !found[n]) };
  }

  // Select-all box in a tick-box column's header (2/12/2026): ticked when every box is,
  // a dash when only some are. n = ticked, total = boxes in the column.
  const thAll = (cls, label, n, total) =>
    "<th>" + (total ? '<label class="nsh-th-all"><input type="checkbox" class="' + cls + '"' + (n === total ? " checked" : "") + ' data-some="' + (n > 0 && n < total ? 1 : 0) + '" title="Tick or untick them all"> ' : "") + label + (total ? "</label>" : "") + "</th>";
  const wireAll = (root, cls, onSet) => {
    const b = root.querySelector("." + cls);
    if (!b) return;
    b.indeterminate = b.dataset.some === "1";
    b.onchange = () => onSet(b.checked);
  };

  // The code the SOP has written on a corporate ticket (SOP 1, "Mark the picking ticket").
  function courierCode(row) {
    if (!row) return "";
    // Multidrop orders get MULTIDROP plus their courier (4/12/2026; was MULTIDROP alone):
    // "MULTIDROP ST", "MULTIDROP CHILL", "MULTIDROP FW", "MULTIDROP PU".
    if (row.state === "MULTIDROP") {
      const short = { CHILL: "CHILL", STE: "ST", STP: "ST", FW: "FW", PICKUP: "PU" }[row.courier];
      return short ? "MULTIDROP " + short : "MULTIDROP";
    }
    if (!row.courier) return "";
    if (row.courier === "CHILL") return row.state === "ACT" ? "NSW" : row.state;
    if (row.courier === "STE" || row.courier === "STP") return "ST";
    if (row.courier === "FW") return "FW";
    if (row.courier === "PICKUP") return "PU";
    return "";
  }

  // NetSuite's ship-to state (short or full name) as the CHILL code: VIC, NSW...
  // ACT ships with NSW, as in the SOP.
  const STATE_NAMES = {
    VIC: "VIC", VICTORIA: "VIC", NSW: "NSW", "NEW SOUTH WALES": "NSW", QLD: "QLD", QUEENSLAND: "QLD",
    WA: "WA", "WESTERN AUSTRALIA": "WA", SA: "SA", "SOUTH AUSTRALIA": "SA", TAS: "TAS", TASMANIA: "TAS",
    ACT: "NSW", "AUSTRALIAN CAPITAL TERRITORY": "NSW", NT: "NT", "NORTHERN TERRITORY": "NT",
  };
  function stateCode(s) {
    return STATE_NAMES[String(s || "").trim().toUpperCase()] || "";
  }

  // A date box's value ("2026-12-02") as the SOP writes it on a store ticket: "2/12".
  function shortDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
    if (!m) return "";
    const fmt = setting("delFormat", "d/m"); // Settings: d/m, dd/mm or d/m/yy
    if (fmt === "dd/mm") return m[3] + "/" + m[2];
    if (fmt === "d/m/yy") return Number(m[3]) + "/" + Number(m[2]) + "/" + m[1].slice(2);
    return Number(m[3]) + "/" + Number(m[2]);
  }

  // How the stamp reads (for the check screen); on the ticket "WAVE:" is small.
  function stampText(s) {
    return [s.wave ? "WAVE: " + s.wave : "NO WAVE", s.code].filter(Boolean).join("    ");
  }

  // Look up each order: internal id, custom form, and whether its ticket was printed.
  function lookup(orders) {
    const info = {};
    for (let i = 0; i < orders.length; i += 50) {
      const chunk = orders.slice(i, i + 50);
      const any = [];
      chunk.forEach((o, j) => {
        if (j) any.push("OR");
        any.push(["tranid", "is", o]);
      });
      const base = [any, "AND", ["mainline", "is", "T"], "AND", ["type", "anyof", ["TrnfrOrd", "SalesOrd"]]];
      const cols = [
        new (lk().nlobjSearchColumn)("tranid"),
        new (lk().nlobjSearchColumn)("customform"),
        new (lk().nlobjSearchColumn)("type"),
        new (lk().nlobjSearchColumn)("transferlocation"),
        new (lk().nlobjSearchColumn)("shipstate"),
        new (lk().nlobjSearchColumn)("entity"),
        new (lk().nlobjSearchColumn)("shipcity"),
        new (lk().nlobjSearchColumn)("shipzip"),
        new (lk().nlobjSearchColumn)("shipaddress"),
        new (lk().nlobjSearchColumn)("shipmethod"),
      ];
      (lk().nlapiSearchRecord("transaction", null, base, cols) || []).forEach((r) => {
        const o = (r.getValue("tranid") || "").toUpperCase();
        const want = TYPES[o.slice(0, 2)];
        if (!chunk.includes(o) || !want || r.getValue("type") !== want.search) return;
        info[o] = {
          id: r.getId(),
          form: r.getValue("customform") || "",
          printed: false,
          store: r.getText("transferlocation") || "",
          customer: r.getText("entity") || "",
          state: r.getValue("shipstate") || "",
          codeFor: { order: o, entity: r.getValue("entity") || "", state: stateCode(r.getValue("shipstate")), city: r.getValue("shipcity") || "", zip: r.getValue("shipzip") || "", address: r.getValue("shipaddress") || "", via: r.getValue("shipmethod") || "", viaName: r.getText("shipmethod") || "" },
          wave: "",
        };
      });
    }
    // Which are printed already, when and by whom. Not worth stopping the list for.
    try {
      const got = window.nshTicketCode.printedTickets(Object.fromEntries(Object.keys(info).map((o) => [o, info[o].id])));
      Object.keys(got).forEach((o) => (info[o].printed = got[o]));
    } catch (e) {
      console.warn("[NetSuite Helper] printed tickets not checked", e);
    }
    // Each order's wave: the newest (highest number) wave that holds it.
    const byId = {};
    Object.keys(info).forEach((o) => (byId[info[o].id] = o));
    const ids = Object.keys(byId);
    for (let i = 0; i < ids.length; i += 20) {
      searchAll(ids.slice(i, i + 20), (some) => lk().nlapiSearchRecord(
        "transaction",
        null,
        [["type", "anyof", "Wave"], "AND", ["appliedtotransaction", "anyof", some]],
        [new (lk().nlobjSearchColumn)("tranid"), new (lk().nlobjSearchColumn)("appliedtotransaction")]
      )).forEach((r) => {
        const o = byId[r.getValue("appliedtotransaction")];
        const w = r.getValue("tranid");
        if (o && /^\d+$/.test(w) && Number(w) > Number(info[o].wave || 0)) info[o].wave = w;
      });
    }
    return info;
  }

  // Wave numbers (21/12/2026): a 5 or 6 digit number on a plain line (not a tracker row, whose
  // WAVE column is left alone) is swapped for every order on that wave, in the wave's own order,
  // so the tickets print wave by wave. Returns { text, found: { wave: [orders] }, missing: [wave] },
  // or null if NetSuite can't be asked.
  function wavesToOrders(text) {
    const lines = String(text).split(/\r?\n/);
    const isWave = (t) => /^\d{5,6}$/.test(t);
    const waves = [...new Set(lines.filter((l) => !/\t/.test(l)).flatMap((l) => l.split(/[\s,;]+/)).filter(isWave))];
    const found = {};
    if (!waves.length) return { text, found, missing: [] };
    if (typeof window.nlapiSearchRecord !== "function") return null;
    const col = (n, j, s) => new (lk().nlobjSearchColumn)(n, j || null, s || null);
    const seen = {};
    for (let i = 0; i < waves.length; i += 10) {
      searchAll(waves.slice(i, i + 10), (some) => {
        const any = [];
        some.forEach((w, j) => {
          if (j) any.push("OR");
          any.push(["numbertext", "is", w]);
        });
        return lk().nlapiSearchRecord("transaction", null, [["type", "anyof", "Wave"], "AND", ["mainline", "is", "F"], "AND", ["appliedtotransaction", "noneof", "@NONE@"], "AND", any], [col("tranid", null, "group"), col("tranid", "appliedtotransaction", "group"), col("line", null, "min")]);
      }).forEach((r) => {
        const w = String(r.getValue("tranid", null, "group"));
        const o = String(r.getValue("tranid", "appliedtotransaction", "group")).toUpperCase();
        if (!waves.includes(w) || !/^(SO|TO)\d+$/.test(o)) return;
        (seen[w] = seen[w] || []).push({ o, line: Number(r.getValue("line", null, "min")) || 0 });
      });
    }
    Object.keys(seen).forEach((w) => (found[w] = seen[w].sort((a, b) => a.line - b.line).map((x) => x.o).filter((o, k, a) => a.indexOf(o) === k)));
    const swapped = lines.map((l) => (/\t/.test(l) ? l : l.split(/([\s,;]+)/).map((t) => (isWave(t) && found[t] ? found[t].join("\n") : t)).join(""))).join("\n");
    return { text: swapped, found, missing: waves.filter((w) => !found[w]) };
  }

  // The page the lookups run on, with some left (ticketcode.js, 30/12/2026).
  const lk = () => (window.nshTicketCode && window.nshTicketCode.page ? window.nshTicketCode.page() : window);
  const room = (n) => (window.nshTicketCode && window.nshTicketCode.room ? window.nshTicketCode.room(300 + 4 * (n || 0)) : Promise.resolve());
  // NetSuite gives at most 1000 rows per search and says nothing about the rest (8/12/2026: with 20
  // big orders, two that had a wave looked like they didn't). A full answer = ask again in halves.
  function searchAll(list, run) {
    const res = run(list) || [];
    if (res.length < 1000 || list.length < 2) return res;
    const half = list.length >> 1;
    return searchAll(list.slice(0, half), run).concat(searchAll(list.slice(half), run));
  }

  // What goes on each ticket, from the SOPs (delivery date stays handwritten):
  //   corporate SO: wave number + courier/state code (e.g. "WAVE 49870   VIC").
  //     From a tracker row if pasted; otherwise picked by ticketcode.js (Ship Via, past
  //     shipments, where Chill delivers). It can be changed on the check screen.
  //   retail TO:    wave number + which of the store's TOs in this batch (e.g. "WAVE 50101   1/5")
  // Returns { order: { wave, code, from } }, from = "tracker" | "netsuite" | "count".
  function buildStamps(orders, info, rows) {
    const stamps = {};
    const storeCount = {};
    orders.forEach((o) => {
      if (o.startsWith("TO")) storeCount[info[o].store] = (storeCount[info[o].store] || 0) + 1;
    });
    const storeSeen = {};
    orders.forEach((o) => {
      const rec = info[o];
      if (o.startsWith("TO")) {
        storeSeen[rec.store] = (storeSeen[rec.store] || 0) + 1;
        stamps[o] = { wave: rec.wave, code: storeSeen[rec.store] + "/" + storeCount[rec.store], from: "count" };
      } else if (rows[o] && courierCode(rows[o])) {
        stamps[o] = { wave: rec.wave, code: courierCode(rows[o]), from: "tracker" };
      } else {
        stamps[o] = { wave: rec.wave, code: rec.code || stateCode(rec.state), from: "netsuite" };
      }
      // For stamps that show the order number or the store / customer (2/12/2026).
      stamps[o].order = o;
      stamps[o].name = o.startsWith("TO") ? String(rec.store || "").replace(/^Stores\s*:\s*/i, "") : rec.customer || "";
    });
    return stamps;
  }

  // The form the order's own print button uses. Sales orders give it in the
  // search; transfer orders don't, so read it from the order's page.
  async function formFor(order, rec) {
    if (rec.form) return rec.form;
    const html = await (await fetch("/app/accounting/transactions/" + TYPES[order.slice(0, 2)].page + "?id=" + encodeURIComponent(rec.id), { credentials: "include" })).text();
    const m = html.match(/hotprint\.nl\?regular=T&sethotprinter=T&formnumber=(\d+)&trantype=/);
    if (!m) throw new Error("couldn't find its picking ticket form");
    return m[1];
  }

  async function fetchTicket(order, rec) {
    const form = await formFor(order, rec);
    const url =
      "/app/accounting/print/hotprint.nl?regular=T&sethotprinter=T&formnumber=" + encodeURIComponent(form) +
      "&trantype=" + TYPES[order.slice(0, 2)].tran + "&id=" + encodeURIComponent(rec.id) +
      "&label=Picking+Ticket&printtype=pickingticket&location=" + LOCATION_ID;
    const resp = await fetch(url, { credentials: "include" });
    if (!resp.ok) throw new Error("NetSuite answered " + resp.status);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (String.fromCharCode(...bytes.slice(0, 5)) !== "%PDF-") throw new Error("NetSuite didn't send a PDF (logged out?)");
    // Tidy the crowded header block (lib/packingslip-fix.js); any problem = the ticket as NetSuite made it.
    if (!setting("tidy", true)) return bytes;
    try {
      const tidy = window.nshFixPickingTicket && (await window.nshFixPickingTicket(bytes));
      if (tidy) return tidy;
    } catch (e) {
      console.warn("[NetSuite Helper] ticket tidy skipped", e);
    }
    return bytes;
  }

  // Baselines (PDF units, from the bottom) of the "Ship To" heading (top) and of the last
  // line of its address (bottom) on a ticket page, read from the page's own text. The
  // address is 4 to 6 lines, so this moves. null = not found (callers fall back).
  function shipToBox(doc, page) {
    const L = window.PDFLib;
    let streams = page.node.Contents();
    if (!streams) return null;
    streams = streams instanceof L.PDFArray ? streams.asArray() : [streams];
    let src = "";
    for (const ref of streams) {
      const s = doc.context.lookup(ref);
      if (!s) continue;
      const bytes = s instanceof L.PDFRawStream ? L.decodePDFRawStream(s).decode() : s.getContents();
      for (let k = 0; k < bytes.length; k++) src += String.fromCharCode(bytes[k]);
      src += "\n";
    }
    const tok = /\[(?:\((?:\\.|[^\\)])*\)|[^\]])*\]|\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>|\/[^\s\/\[\]()<>]+|-?\d*\.?\d+|[A-Za-z'"*]+/g;
    const textOf = (t) => (t.match(/\((?:\\.|[^\\)])*\)/g) || []).map((x) => x.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
    let nums = [], strs = [], x = 0, y = 0, lead = 0;
    let ship = null, last = null;
    let m;
    while ((m = tok.exec(src))) {
      const t = m[0];
      if (/^-?\d*\.?\d+$/.test(t)) { nums.push(Number(t)); continue; }
      if (t[0] === "[" || t[0] === "(" || t[0] === "<" || t[0] === "/") { if (t[0] !== "/") strs.push(t); continue; }
      if (t === "BT") { x = 0; y = 0; }
      else if (t === "Td" || t === "TD") { x += nums[nums.length - 2]; y += nums[nums.length - 1]; if (t === "TD") lead = -nums[nums.length - 1]; }
      else if (t === "Tm") { x = nums[nums.length - 2]; y = nums[nums.length - 1]; }
      else if (t === "TL") { lead = nums[nums.length - 1]; }
      else if (t === "T*") { y -= lead; }
      else if (t === "Tj" || t === "TJ") {
        const text = strs.map(textOf).join("").replace(/\s+/g, " ").trim();
        if (!ship && /^Ship To$/i.test(text)) { ship = { x, y }; last = null; }
        else if (ship) {
          // Address lines sit straight under "Ship To"; anything else ends it.
          if (Math.abs(x - ship.x) < 1 && y < ship.y) last = y;
          else if (last !== null) break;
        }
      }
      nums = []; strs = [];
    }
    return { top: ship ? ship.y : null, bottom: last };
  }

  // ---------- Stamps (2/12/2026: a list of rules from Settings) ----------
  // Each rule: { what, label, tile, size, when, text }.
  //   what: wave (none = "NO WAVE", big, no label) | code (VIC, ST, FW, PU, MULTIDROP, 1/5) |
  //         del (store delivery date) | order | name (store or customer) | today | text (rule.text)
  //   tile: TL / TR = the empty strip across the top (left / right), B = beside the logo,
  //         C = beside the Ship To address (stacks up to 3 lines), D = under the Ship To address
  //         (the address is 4 to 6 lines, so its end is read from the page; if that fails, top left)
  //   when: all | store (TO) | corporate (SO) | storeFirst (first ticket of a store's block) |
  //         hasWave | noWave
  // Higher in the list wins a shared tile on a ticket; nothing is ever drawn on top of another.
  // The default list draws exactly what the fixed stamps did (code top right, DEL beside the
  // logo on the first ticket of each store, wave under the address).
  const DEFAULT_STAMPS = [
    { what: "code", label: "", tile: "TR", size: "big", when: "all" },
    { what: "del", label: "DEL:", tile: "B", size: "big", when: "storeFirst" },
    { what: "wave", label: "WAVE:", tile: "D", size: "big", when: "all" },
  ];
  function stampRules() {
    const list = setting("stamps", null);
    if (Array.isArray(list)) return list.filter((r) => r && r.what && r.tile);
    // Before the list: the three on/off switches (27/11/2026).
    const on = { wave: setting("stampWave", true), code: setting("stampCode", true), del: setting("stampDel", true) };
    return DEFAULT_STAMPS.filter((r) => on[r.what] !== false);
  }
  const STAMP_SIZE = { big: 22, medium: 16, small: 12 };
  function stampApplies(r, s) {
    const isTO = /^TO/i.test(s.order || "") || /^\d+\/\d+$/.test(s.code || "");
    switch (r.when) {
      case "store": return isTO;
      case "corporate": return !isTO;
      case "storeFirst": return isTO && (!/^\d+\/\d+$/.test(s.code || "") || /^1\//.test(s.code));
      case "hasWave": return !!s.wave;
      case "noWave": return !s.wave;
      default: return true;
    }
  }
  // { label, value } to draw, or null when the ticket has nothing for it.
  function stampValue(r, s) {
    const label = String(r.label || "").trim();
    switch (r.what) {
      case "wave": return s.wave ? { label, value: String(s.wave) } : { label: "", value: "NO WAVE" };
      case "code": return s.code ? { label, value: String(s.code) } : null;
      case "del": return s.del ? { label, value: String(s.del) } : null;
      case "order": return s.order ? { label, value: String(s.order) } : null;
      case "name": return s.name ? { label, value: String(s.name) } : null;
      case "today": {
        const d = new Date();
        return { label, value: shortDate(d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0")) };
      }
      case "text": return String(r.text || "").trim() ? { label, value: String(r.text).trim() } : null;
      default: return null;
    }
  }
  // Draws ticket s's stamps on a page. draw(text, { x, y, size }) = page.drawText with the font.
  // box = { top, bottom }: the Ship To heading's and the address's last baselines (null = unknown).
  function drawStamps(s, rules, W, H, box, width, draw) {
    const small = 10;
    const addr = box && box.bottom !== null && box.bottom !== undefined ? box.bottom : null;
    const used = {};
    let cLines = 0;
    for (const r of rules) {
      if (!stampApplies(r, s)) continue;
      const v = stampValue(r, s);
      if (!v || !v.value) continue;
      let tile = r.tile;
      if (tile === "D" && addr === null) tile = "TL"; // address not found: top left, as before
      if (tile === "C" ? cLines >= 3 : used[tile]) continue;
      const lab = v.label ? v.label + " " : "";
      const maxW = { TL: W / 2 - 50, TR: W / 2 - 50, B: 110, C: 92, D: 300 }[tile] || 200;
      let size = STAMP_SIZE[r.size] || 22;
      const wide = (sz) => (lab ? width(lab, small) : 0) + width(v.value, sz);
      while (size > 8 && wide(size) > maxW) size -= 1; // long text shrinks to fit its spot,
      if (wide(size) > maxW) {
        // and is cut short ("...") once it's as small as it goes, so it never runs into anything.
        let val = v.value;
        while (val.length > 1 && (lab ? width(lab, small) : 0) + width(val + "...", size) > maxW) val = val.slice(0, -1);
        v.value = val.trimEnd() + "...";
      }
      let x, y;
      if (tile === "TL") { x = 40; y = H - 32; }
      else if (tile === "TR") { x = W - 36 - wide(size); y = H - 32; }
      else if (tile === "B") { x = 252; y = H - 106; }
      else if (tile === "D") { x = 36; y = addr - 22; } // fits the 26 pt gap above the item table (6-line address)
      else if (tile === "C") {
        const top = box && box.top !== null && box.top !== undefined ? box.top - 14 : H - 160;
        x = 252; y = top - cLines * 26;
      } else continue;
      if (tile === "C") cLines++;
      else used[tile] = true;
      if (lab) draw(lab, { x, y, size: small });
      draw(v.value, { x: x + (lab ? width(lab, small) : 0), y, size });
    }
  }

  async function mergePdfs(parts, stamps) {
    const out = await window.PDFLib.PDFDocument.create();
    const font = await out.embedFont(window.PDFLib.StandardFonts.HelveticaBold);
    const rules = stampRules();
    for (let i = 0; i < parts.length; i++) {
      const doc = await window.PDFLib.PDFDocument.load(parts[i]);
      const pages = await out.copyPages(doc, doc.getPageIndices());
      pages.forEach((p) => out.addPage(p));
      const s = stamps && stamps[i];
      if (s && pages[0]) {
        const { width, height } = pages[0].getSize();
        let box = null;
        try {
          box = shipToBox(doc, doc.getPages()[0]);
        } catch (err) {
          box = null;
        }
        drawStamps(s, rules, width, height, box, (t, sz) => font.widthOfTextAtSize(t, sz), (t, o) => pages[0].drawText(t, Object.assign({ font }, o)));
      }
    }
    // Plain (not object-stream) layout so the AutoPrint helper can read the page size.
    return out.save({ useObjectStreams: false });
  }

  // ---------- panel ----------

  function getPanel() {
    let panel = document.getElementById("nsh-print-panel");
    if (!panel) {
      panel = document.createElement("div");
      panel.id = "nsh-print-panel";
      panel.className = "nsh-wave-panel";
      panel.innerHTML =
        '<div class="nsh-fg-title" role="button" aria-expanded="true"><span class="nsh-chevron"></span><span class="nsh-fg-text"></span></div>' +
        '<div class="nsh-fg-body"></div>';
      panel.querySelector(".nsh-fg-title").onclick = () => panel.classList.toggle("nsh-collapsed");
      const anchor = document.querySelector(".uir-page-title") || document.body.firstChild;
      anchor.parentNode.insertBefore(panel, anchor.nextSibling);
      foldTicketForm(panel);
    }
    return panel;
  }

  // NetSuite's own ticket page (its Print buttons, filters and order list) folds away under a
  // grey "NetSuite Ticket List" bar after our panel, as on Ship Orders (21/12/2026). Folded by
  // default; remembered in this browser.
  function foldTicketForm(panel) {
    if (document.getElementById("nsh-tf-fold")) return;
    const header = panel.parentNode;
    const form = header && header.parentNode;
    if (!form) return;
    const shown = (el) => !/^nsh-/.test(el.id) && !["INPUT", "SCRIPT", "STYLE", "IFRAME"].includes(el.tagName) && getComputedStyle(el).display !== "none";
    const parts = [];
    [panel, header, form].forEach((start) => {
      for (let el = start.nextElementSibling; el; el = el.nextElementSibling) if (shown(el)) parts.push(el);
    });
    if (!parts.length) return;
    const bar = document.createElement("div");
    bar.id = "nsh-tf-fold";
    bar.className = "nsh-wave-panel nsh-wc-fold";
    bar.innerHTML = '<div class="nsh-fg-title" role="button"><span class="nsh-chevron"></span><span class="nsh-fg-text">NetSuite Ticket List</span></div>';
    panel.after(bar);
    const set = (folded) => {
      bar.classList.toggle("nsh-collapsed", folded);
      bar.querySelector(".nsh-fg-title").setAttribute("aria-expanded", String(!folded));
      parts.forEach((el) => el.classList.toggle("nsh-wc-folded", folded));
    };
    let folded = true;
    try {
      folded = localStorage.getItem("nshTicketFormFolded") !== "0";
    } catch (e) {}
    set(folded);
    bar.querySelector(".nsh-fg-title").onclick = () => {
      folded = !folded;
      set(folded);
      try {
        localStorage.setItem("nshTicketFormFolded", folded ? "1" : "0");
      } catch (e) {}
    };
  }
  function fill(title, html) {
    const panel = getPanel();
    panel.querySelector(".nsh-fg-text").textContent = title;
    panel.querySelector(".nsh-fg-body").innerHTML = html;
    return panel;
  }

  let lastPdfUrl = null;

  // Same extras as Bulk Waves (7/12/2026): tickets sent to AutoPrint when they're ready (a
  // remembered tick), notes beside each order, codes and dates changed after the tickets are
  // ready without getting them again, Copy Wave Numbers.
  const AUTO_KEY = "nshPrintAutoPrint";
  const autoOn = () => localStorage.getItem(AUTO_KEY) === "1";
  const CODES = ["ST", "FW", "PU", "MULTIDROP", "VIC", "NSW", "QLD", "SA", "WA", "TAS", "NT"];
  const codeSelect = (o, v, first) =>
    '<select class="nsh-print-code" data-order="' + esc(o) + '">' +
    [first, v].concat(CODES).filter((c, i, a) => c && a.indexOf(c) === i).map((c) => '<option value="' + esc(c) + '"' + (c === v ? " selected" : "") + ">" + esc(c) + "</option>").join("") +
    '<option value=""' + (v ? "" : " selected") + ">(none)</option></select>";
  // The waves in the pasted list's order, one line per row, so they paste next to their orders.
  // No wave = 0; not found = a blank line.
  const waveLines = (all, info) => all.map((o) => (info[o] ? info[o].wave || "0" : "")).join("\n");
  async function copy(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    btn.textContent = "Copied";
    setTimeout(() => (btn.textContent = "Copy Wave Numbers"), 1200);
  }
  const copyBtn = (text) => (/[1-9]/.test(text || "") ? '<button type="button" id="nsh-print-copy">Copy Wave Numbers</button>' : "");
  const wireCopy = (text) => {
    const b = getPanel().querySelector("#nsh-print-copy");
    if (b) b.onclick = () => copy(text, b);
  };

  // Last job (5/12/2026, same as Ship Orders and Bulk Waves): the list, each ticket's result and
  // the stamps are kept in this browser (not the PDF, it's too big). Opening the page goes back
  // to it while a ticket failed or wasn't started; otherwise a blank list with "Restore it".
  // New List puts it away. Getting the tickets again is safe: they're already marked printed.
  const LAST_KEY = "nshBulkPrintLastJob";
  function saveLast(job) {
    try {
      localStorage.setItem(LAST_KEY, JSON.stringify(job));
    } catch (e) {}
  }
  function loadLast() {
    try {
      const j = JSON.parse(localStorage.getItem(LAST_KEY) || "null");
      return j && Array.isArray(j.rows) && j.rows.length ? j : null;
    } catch (e) {
      return null;
    }
  }
  const printLeft = (job) => !!job && !job.dismissed && job.rows.some((r) => r.state !== "ok");
  function putAwayLast() {
    const j = loadLast();
    if (j && !j.dismissed) saveLast(Object.assign(j, { dismissed: true }));
  }
  const whenText = (t) => {
    const d = new Date(t || Date.now());
    return d.toLocaleDateString("en-AU", { day: "numeric", month: "short" }) + " " + d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" });
  };
  function lastOffer() {
    const j = loadLast();
    if (!j) return "";
    const ok = j.rows.filter((r) => r.state === "ok").length;
    return '<p class="nsh-ship-restore">Last job (' + esc(whenText(j.saved)) + "): " + j.rows.length + " ticket" + (j.rows.length > 1 ? "s" : "") + ", " + ok + ' done. <a href="#" class="dottedlink" id="nsh-print-restore">Restore it</a></p>';
  }
  function showLast() {
    const j = loadLast();
    if (!j) return false;
    if (j.dismissed) saveLast(Object.assign(j, { dismissed: false }));
    const ok = j.rows.filter((r) => r.state === "ok").length;
    fill(
      "Ticket Printing: Restored Job, " + ok + " of " + j.rows.length + " ready",
      '<table class="nsh-wave-table"><tr><th>Order</th><th>Customer</th><th>Wave</th><th>Code</th><th></th></tr>' +
        j.rows
          .map((r) => {
            const s = (j.stamps || {})[r.order];
            return '<tr class="' + (r.state === "failed" ? "nsh-wave-bad" : r.state === "ok" ? "" : "nsh-wave-wait") + '"><td>' + esc(r.order) + "</td><td>" + esc((s && s.name) || "") + "</td><td>" + esc(s ? s.wave || "NO WAVE" : "") + "</td><td>" + esc((s && s.code) || "") + "</td><td>" + esc(r.note || r.state) + "</td></tr>";
          })
          .join("") +
        "</table>" +
        (j.sentAt ? '<p class="nsh-wave-hint">Sent to AutoPrint ' + esc(whenText(j.sentAt)) + ".</p>" : "") +
        '<div class="nsh-wave-actions"><button type="button" class="nsh-primary" id="nsh-print-again">Get Tickets Again</button>' + copyBtn(j.waves) +
        '<button type="button" id="nsh-print-new">New List</button></div>'
    );
    wireCopy(j.waves);
    const panel = getPanel();
    panel.querySelector("#nsh-print-again").onclick = (e) => {
      e.target.disabled = true;
      e.target.textContent = "Checking...";
      setTimeout(async () => {
        await room(j.orders.length);
        let info = null;
        try {
          info = lookup(j.orders);
        } catch (err) {}
        if (!info) {
          e.target.disabled = false;
          e.target.textContent = "Get Tickets Again";
          alert("Ticket Printing: couldn't look the orders up in NetSuite. Refresh the page and try again.");
          return;
        }
        build(j.orders.filter((o) => info[o]), info, j.text, j.stamps, { waves: j.waves, sentAt: j.sentAt });
      }, 30);
    };
    panel.querySelector("#nsh-print-new").onclick = () => {
      putAwayLast();
      renderInput("");
    };
    return true;
  }

  function renderInput(text) {
    const panel = fill(
      "Ticket Printing",
      '<label class="nsh-label" for="nsh-print-input">TO or SO numbers</label>' +
        '<textarea id="nsh-print-input" rows="6" placeholder="TO12345&#10;TO12346&#10;SO123456"></textarea>' +
        '<div class="nsh-wave-actions"><button type="button" id="nsh-print-check">Check List</button></div>' +
        '<div id="nsh-print-confirm"></div>' +
        lastOffer()
    );
    const ta = panel.querySelector("#nsh-print-input");
    if (text) ta.value = text;
    const restore = panel.querySelector("#nsh-print-restore");
    if (restore)
      restore.onclick = (e) => {
        e.preventDefault();
        showLast();
      };
    panel.querySelector("#nsh-print-check").onclick = () => {
      if (restore) (restore.closest("p") || restore).remove(); // a new list replaces the old job
      checkList(ta.value);
    };
    return panel;
  }

  async function checkList(text) {
    const panel = getPanel();
    const box = panel.querySelector("#nsh-print-confirm");
    const btn = panel.querySelector("#nsh-print-check");
    btn.disabled = true;
    btn.textContent = "Checking...";
    await room(text.split("\n").length);
    btn.disabled = false;
    btn.textContent = "Check List";
    let conv = null;
    try {
      conv = posToTOs(text);
      const wv = conv && wavesToOrders(conv.text);
      if (conv) conv = wv ? Object.assign(conv, { text: wv.text, waveMissing: wv.missing }) : null;
    } catch (err) {
      conv = null;
    }
    if (!conv) {
      alert("Ticket Printing: couldn't look the store POs or waves up in NetSuite. Refresh the page and try again.");
      return;
    }
    const parsed = parseOrders(conv.text);
    parsed.bad = parsed.bad.filter((t) => !conv.missing.includes(t) && !conv.waveMissing.includes(t));
    if (!parsed.good.length) {
      const why = [conv.missing.length ? "no TO found for " + conv.missing.map(esc).join(", ") : "", conv.waveMissing.length ? "no orders found on wave " + conv.waveMissing.map(esc).join(", ") : ""].filter(Boolean).join("; ");
      box.innerHTML = '<p class="nsh-wave-warn">No TO or SO numbers found' + (why ? " (" + why + ")" : "") + ".</p>";
      return;
    }
    btn.disabled = true;
    btn.textContent = "Checking...";
    setTimeout(() => {
      let info;
      try {
        info = lookup(parsed.good);
      } catch (err) {
        info = null;
      }
      // Codes for SOs pasted without a courier (7/12/2026, as Bulk Waves). Any problem = the state.
      try {
        const bare = Object.keys(info || {}).filter((o) => o.startsWith("SO") && !(parsed.rows[o] && courierCode(parsed.rows[o])));
        const picked = window.nshTicketCode ? window.nshTicketCode.codes(bare.map((o) => info[o].codeFor)) : {};
        bare.forEach((o) => {
          info[o].code = (picked[o] || {}).code || "";
          info[o].memoSay = (picked[o] || {}).say || "";
        });
      } catch (err) {
        console.warn("[NetSuite Helper] ticket codes skipped", err);
      }
      btn.disabled = false;
      btn.textContent = "Check List";
      if (!info) {
        alert("Ticket Printing: couldn't look the orders up in NetSuite. Refresh the page and try again.");
        return;
      }
      const missing = parsed.good.filter((o) => !info[o]);
      const toPrint = parsed.good.filter((o) => info[o]);
      // Print tick boxes and Customer column (2/12/2026, as Bulk Waves). Everything starts ticked;
      // unticking redraws the list, so store tickets are counted again (1/N) and the date box
      // moves to the new first ticket. Picked codes and dates are kept across redraws.
      const all = buildStamps(toPrint, info, parsed.rows);
      const noWave = toPrint.filter((o) => !info[o].wave);
      const badRow = toPrint.filter((o) => o.startsWith("SO") && parsed.rows[o] && !courierCode(parsed.rows[o]));
      const warnings = [];
      if (noWave.length) warnings.push("No wave yet (ticket stamped NO WAVE):\n  " + noWave.join("\n  "));
      if (badRow.length) warnings.push("Couldn't read the courier/state from the row (check the Code):\n  " + badRow.join("\n  "));
      const says = toPrint.filter((o) => info[o].memoSay); // the order's memo (23/12/2026)
      if (says.length) warnings.push("Check the Code:\n" + says.map((o) => "  " + o + ": " + info[o].memoSay).join("\n"));
      if (parsed.dupes.length) warnings.push("Listed more than once (printed once, in its first spot):\n  " + parsed.dupes.join("\n  "));
      if (missing.length) warnings.push("Not found in NetSuite (skipped):\n  " + missing.join("\n  "));
      if (parsed.bad.length) warnings.push("Not a TO or SO number (ignored):\n  " + parsed.bad.join("\n  "));
      if (conv.missing.length) warnings.push("Store PO with no TO in NetSuite (skipped):\n  " + conv.missing.join("\n  "));
      if (conv.waveMissing.length) warnings.push("Wave with no orders in NetSuite (skipped):\n  " + conv.waveMissing.join("\n  "));
      if (warnings.length) alert("Check your list before you print.\n\n" + warnings.join("\n\n"));

      const had = toPrint.filter((o) => info[o].printed); // printed before: said on its row (30/12/2026)
      const when = (o) => window.nshTicketCode.printedText(info[o].printed);
      // They start unticked; ticking one prints it again.
      const ticked = new Set(toPrint.filter((o) => !info[o].printed));
      const codePick = {};
      const delPick = {};
      let delAll = "";
      const poOf = {};
      Object.keys(conv.found).forEach((po) => (poOf[conv.found[po]] = po));
      const noteOf = (o) => {
        if (!info[o]) return "Not found in NetSuite. Typo?";
        const times = parsed.all.filter((x) => x === o).length;
        return [info[o].printed ? (ticked.has(o) ? "Printing again." : "Already printed. Tick to print again.") : ticked.has(o) ? "" : "Left out.", times > 1 ? "Listed " + times + " times: printed once." : ""].filter(Boolean).join(" ");
      };
      const draw = () => {
        const list = toPrint.filter((o) => ticked.has(o));
        const stamps = buildStamps(list, info, parsed.rows);
        const hasTO = list.some((o) => o.startsWith("TO"));
        const codeCell = (o) => {
          if (!ticked.has(o)) return "";
          const s = stamps[o];
          if (!o.startsWith("SO")) return esc(s.code || "");
          const v = codePick[o] !== undefined ? codePick[o] : s.code;
          return (
            codeSelect(o, v, s.code) +
            (s.from === "tracker" ? ' <span class="nsh-wave-hint">from tracker</span>' : "")
          );
        };
        // A date box only on the first ticket of each store's block (code 1/N).
        const delCell = (o) =>
          ticked.has(o) && o.startsWith("TO") && /^1\//.test(stamps[o].code || "")
            ? '<input type="date" class="nsh-print-del" data-order="' + esc(o) + '" value="' + esc(delPick[o] !== undefined ? delPick[o] : delAll) + '">'
            : "";
        const name = (o) => all[o].name || "";
        box.innerHTML =
          (toPrint.length
            ? (had.length ? '<p class="nsh-wave-had">' + had.length + (had.length === 1 ? " ticket is" : " tickets are") + " already printed, so Print is unticked. Tick it to print again.</p>" : "") + "<p><b>" + list.length + " of " + toPrint.length + " ticket" + (toPrint.length > 1 ? "s" : "") + ", in this order:</b></p>" +
              (hasTO ? '<label class="nsh-label" for="nsh-print-del-all">Delivery date (all store tickets)</label><input type="date" id="nsh-print-del-all" value="' + esc(delAll) + '">' : "") +
              '<table class="nsh-wave-table"><tr>' + thAll("nsh-print-all", "Print", list.length, toPrint.length) + "<th>Order</th><th>Customer</th><th>Wave</th>" + (had.length ? "<th>Ticket printed</th>" : "") + "<th>Code</th>" + (hasTO ? "<th>Delivery</th>" : "") + "<th></th></tr>" +
              parsed.good
                .map(
                  (o) =>
                    !info[o]
                      ? '<tr class="nsh-wave-bad"><td></td><td>' + esc(o) + "</td><td></td><td></td><td></td>" + (had.length ? "<td></td>" : "") + (hasTO ? "<td></td>" : "") + "<td>" + esc(noteOf(o)) + "</td></tr>"
                      : '<tr class="' + (info[o].printed ? "nsh-wave-again" : ticked.has(o) ? "" : "nsh-wave-wait") + '"><td><input type="checkbox" class="nsh-print-pick" data-order="' + esc(o) + '"' + (ticked.has(o) ? " checked" : "") + ' title="Print this ticket"></td>' +
                    "<td>" + esc(o) + (poOf[o] ? ' <span class="nsh-wave-hint">(PO ' + esc(poOf[o]) + ")</span>" : "") + "</td><td>" + esc(name(o)) + "</td><td>" + esc(all[o].wave || "NO WAVE") + "</td>" + (had.length ? '<td class="nsh-ticket-had">' + esc(when(o)) + "</td>" : "") + "<td>" + codeCell(o) + "</td>" +
                    (hasTO ? "<td>" + delCell(o) + "</td>" : "") + "<td>" + esc(noteOf(o)) + "</td></tr>"
                )
                .join("") +
              "</table>" +
              '<label class="nsh-print-stamp"><input type="checkbox" id="nsh-print-stamp"' + (draw.stampOff ? "" : " checked") + "> Stamp the tickets</label>" +
              '<label class="nsh-print-stamp"><input type="checkbox" id="nsh-print-autoprint"' + (autoOn() ? " checked" : "") + "> Send the tickets to AutoPrint when they're ready</label>"
            : '<p class="nsh-wave-warn">None of these can be printed.</p>') +
          (missing.length && !toPrint.length ? '<p class="nsh-wave-warn">Not found in NetSuite: ' + missing.map(esc).join(", ") + "</p>" : "") +
          (conv.missing.length ? '<p class="nsh-wave-warn">No TO in NetSuite for PO: ' + conv.missing.map(esc).join(", ") + "</p>" : "") +
          (conv.waveMissing.length ? '<p class="nsh-wave-warn">No orders in NetSuite on wave: ' + conv.waveMissing.map(esc).join(", ") + "</p>" : "") +
          (parsed.bad.length ? '<p class="nsh-wave-warn">Ignored: ' + parsed.bad.map(esc).join(", ") + "</p>" : "") +
          (toPrint.length
            ? '<div class="nsh-wave-actions"><button type="button" class="nsh-primary" id="nsh-print-go"' + (list.length ? "" : " disabled") + ">Print " +
              list.length + " Ticket" + (list.length === 1 ? "" : "s") + "</button></div>"
            : "");
        const allBox = box.querySelector("#nsh-print-del-all");
        if (allBox)
          allBox.onchange = () => {
            delAll = allBox.value;
            Object.keys(delPick).forEach((k) => delete delPick[k]);
            box.querySelectorAll(".nsh-print-del").forEach((inp) => (inp.value = allBox.value));
          };
        box.querySelectorAll(".nsh-print-del").forEach((inp) => (inp.onchange = () => (delPick[inp.dataset.order] = inp.value)));
        box.querySelectorAll(".nsh-print-code").forEach((sel) => (sel.onchange = () => (codePick[sel.dataset.order] = sel.value)));
        const stampBox = box.querySelector("#nsh-print-stamp");
        if (stampBox) stampBox.onchange = () => (draw.stampOff = !stampBox.checked);
        const autoBox = box.querySelector("#nsh-print-autoprint");
        if (autoBox)
          autoBox.onchange = () => {
            try {
              localStorage.setItem(AUTO_KEY, autoBox.checked ? "1" : "0");
              window.postMessage({ nshSetting: 1, key: "printAutoPrint", value: autoBox.checked }, location.origin);
            } catch (e) {}
          };
        wireAll(box, "nsh-print-all", (on) => {
          toPrint.forEach((o) => (on ? ticked.add(o) : ticked.delete(o)));
          draw();
        });
        box.querySelectorAll(".nsh-print-pick").forEach((cb) =>
          (cb.onchange = () => {
            if (cb.checked) ticked.add(cb.dataset.order);
            else ticked.delete(cb.dataset.order);
            draw();
          }));
        const go = box.querySelector("#nsh-print-go");
        if (go) {
          go.onclick = () => {
            if (!list.length) return;
            const opts = { waves: waveLines(parsed.all, info), auto: !!(autoBox && autoBox.checked) };
            if (!box.querySelector("#nsh-print-stamp").checked) return build(list, info, text, null, opts);
            // Use whatever code was picked in each dropdown, and each ticket's delivery date.
            const texts = {};
            list.forEach((o) => {
              const sel = box.querySelector('.nsh-print-code[data-order="' + o + '"]');
              const del = box.querySelector('.nsh-print-del[data-order="' + o + '"]');
              texts[o] = { wave: stamps[o].wave, code: sel ? sel.value : stamps[o].code, del: del ? shortDate(del.value) : "", date: del ? del.value : "", order: o, name: stamps[o].name };
            });
            build(list, info, text, texts, opts);
          };
        }
      };
      draw();
    }, 30);
  }

  // opts: waves = Copy Wave Numbers' text, auto = send when ready, sentAt = when they were last sent.
  async function build(orders, info, text, stamps, opts) {
    if (typeof window.PDFLib === "undefined") {
      alert("Ticket Printing: the PDF tool didn't load. Reload the extension and refresh this page.");
      return;
    }
    const rows = orders.map((o) => ({ order: o, state: "waiting", note: "" }));
    const waves = (opts && opts.waves) || "";
    let sentAt = (opts && opts.sentAt) || 0;
    const keep = () => saveLast({ saved: Date.now(), text, orders, stamps, waves, sentAt, rows: rows.map((r) => ({ order: r.order, state: r.state, note: r.note })) });
    keep();
    const nameOf = (o) => (stamps && stamps[o] && stamps[o].name) || (o.startsWith("TO") ? String(info[o].store || "").replace(/^Stores\s*:\s*/i, "") : info[o].customer) || "";
    const hasDel = !!stamps && orders.some((o) => o.startsWith("TO"));
    const draw = (title, extra, ready) => {
      const cells = (r) => {
        const s = stamps && stamps[r.order];
        if (!stamps) return "";
        const edit = ready && r.state === "ok" && s;
        const code = !s ? "" : edit && r.order.startsWith("SO") ? codeSelect(r.order, s.code, "") : esc(s.code || "");
        const del = !s ? "" : edit && r.order.startsWith("TO") && /^1\//.test(s.code || "") ? '<input type="date" class="nsh-print-del" data-order="' + esc(r.order) + '" value="' + esc(s.date || "") + '">' : esc(s.del || "");
        return "<td>" + code + "</td>" + (hasDel ? "<td>" + del + "</td>" : "");
      };
      fill(
        title,
        '<table class="nsh-wave-table"><tr><th>Order</th><th>Customer</th><th>Wave</th>' + (stamps ? "<th>Code</th>" + (hasDel ? "<th>Delivery</th>" : "") : "") + "<th></th></tr>" +
          rows
            .map((r) => '<tr class="' + (r.state === "failed" ? "nsh-wave-bad" : r.state === "waiting" ? "nsh-wave-wait" : "") + '"><td>' + esc(r.order) + "</td><td>" + esc(nameOf(r.order)) + "</td><td>" + esc(info[r.order].wave || "NO WAVE") + "</td>" + cells(r) + "<td>" + esc(r.note || r.state) + "</td></tr>")
            .join("") +
          "</table>" + (extra || "")
      );
    };

    const parts = [];
    const partStamps = [];
    for (let k = 0; k < rows.length; k++) {
      const r = rows[k];
      r.state = "getting";
      r.note = "Getting ticket...";
      draw("Ticket Printing: " + k + " of " + rows.length + " ready");
      try {
        parts.push(await fetchTicket(r.order, info[r.order]));
        partStamps.push(stamps ? stamps[r.order] || null : null);
        r.state = "ok";
        r.note = "Ready";
      } catch (err) {
        r.state = "failed";
        r.note = "Failed: " + err.message;
        const done = rows.filter((x) => x.state === "ok").map((x) => x.order);
        alert(
          "Ticket Printing stopped at " + r.order + ".\n\n" + err.message +
            (done.length ? "\n\nThese tickets were already fetched (and marked printed): " + done.join(", ") + ". You can still print them." : "")
        );
        rows.slice(k + 1).forEach((x) => (x.note = "Not started"));
        keep();
        break;
      }
      keep();
      await sleep(100);
    }

    const okCount = parts.length;
    if (!okCount) {
      draw("Ticket Printing: Stopped", '<div class="nsh-wave-actions"><button type="button" id="nsh-print-new">New List</button></div>');
      getPanel().querySelector("#nsh-print-new").onclick = () => {
        putAwayLast();
        renderInput(text);
      };
      return;
    }

    draw("Ticket Printing: Joining " + okCount + " tickets...");
    let pdfBytes;
    try {
      pdfBytes = await mergePdfs(parts, partStamps);
    } catch (err) {
      alert("Ticket Printing: couldn't join the tickets into one PDF. " + err.message);
      return;
    }
    const newUrl = () => {
      if (lastPdfUrl) URL.revokeObjectURL(lastPdfUrl);
      lastPdfUrl = URL.createObjectURL(new Blob([pdfBytes], { type: "application/pdf" }));
    };
    newUrl();

    const stopped = okCount < rows.length;
    draw(
      "Ticket Printing: " + (stopped ? "Stopped, " + okCount + " of " + rows.length + " ready" : okCount + " Tickets Ready"),
      '<div class="nsh-wave-actions">' +
        '<button type="button" class="nsh-primary" id="nsh-print-auto">Send to AutoPrint</button>' +
        '<button type="button" id="nsh-print-print">Print</button>' +
        '<a class="nsh-print-open" id="nsh-print-open" href="' + lastPdfUrl + '" target="_blank" rel="noopener">Open PDF</a>' +
        copyBtn(waves) +
        '<button type="button" id="nsh-print-new">New List</button></div>' +
        '<p class="nsh-wave-hint" id="nsh-print-status">' + (sentAt ? "Sent to AutoPrint " + esc(whenText(sentAt)) + "." : "") + "</p>",
      true
    );
    const panel = getPanel();
    const status = panel.querySelector("#nsh-print-status");
    const autoBtn = panel.querySelector("#nsh-print-auto");
    const printBtn = panel.querySelector("#nsh-print-print");
    const openLink = panel.querySelector("#nsh-print-open");
    wireCopy(waves);

    // A code or date changed: stamp the same tickets again. Nothing can be sent or printed until
    // the new PDF is ready, so an old stamp never goes out.
    let joining = 0;
    let sending = false;
    const lock = () => {
      autoBtn.disabled = sending || joining > 0;
      printBtn.disabled = joining > 0;
      openLink.style.visibility = joining > 0 ? "hidden" : "";
    };
    let queue = Promise.resolve();
    const restamp = () => {
      keep();
      joining++;
      lock();
      queue = queue.then(async () => {
        try {
          if (joining === 1) {
            pdfBytes = await mergePdfs(parts, partStamps);
            newUrl();
            openLink.href = lastPdfUrl;
          }
        } catch (err) {
          alert("Ticket Printing: couldn't put the change on the tickets. Use New List and check the list again. " + err.message);
          return; // stays locked: the PDF still has the old stamps
        }
        joining--;
        lock();
      });
    };
    panel.querySelectorAll(".nsh-print-code").forEach((sel) => (sel.onchange = () => {
      stamps[sel.dataset.order].code = sel.value;
      restamp();
    }));
    panel.querySelectorAll(".nsh-print-del").forEach((inp) => (inp.onchange = () => {
      Object.assign(stamps[inp.dataset.order], { date: inp.value, del: shortDate(inp.value) });
      restamp();
    }));

    // Pressing it again after a good send asks first (5/12/2026, duplicate tickets).
    const send = async () => {
      if (sending || joining) return;
      if (sentAt && !confirm("These picking tickets were already sent to AutoPrint. Send them again?")) return;
      sending = true;
      lock();
      status.textContent = "Sending to AutoPrint...";
      const res = await sendToAutoPrint(pdfBytes, "PickingTickets_" + okCount + ".pdf");
      sending = false;
      lock();
      if (res.ok) {
        sentAt = Date.now();
        keep();
        status.textContent = "Sent to AutoPrint. It should print on the page printer in a few seconds. If nothing prints, check the AutoPrint helper is running.";
      } else {
        status.textContent = "Couldn't send to AutoPrint: " + res.error;
        alert("Ticket Printing: couldn't send to AutoPrint.\n\n" + res.error + "\n\nUse Print instead.");
      }
    };
    autoBtn.onclick = send;
    printBtn.onclick = () => printPdf(lastPdfUrl);
    panel.querySelector("#nsh-print-new").onclick = () => {
      putAwayLast();
      renderInput("");
    };
    // Only a full list goes by itself: after a stop, it's sent with the button.
    if (opts && opts.auto && !stopped && !sentAt) send();
  }

  // Hand the PDF to the extension (via content.js), which saves it into
  // Downloads\AutoPrint, the folder the AutoPrint helper prints from.
  function sendToAutoPrint(bytes, name) {
    return new Promise((resolve) => {
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      const id = Date.now() + "-" + Math.random();
      const done = (res) => {
        window.removeEventListener("message", onMsg);
        clearTimeout(timer);
        resolve(res);
      };
      const onMsg = (e) => {
        if (e.source === window && e.data && e.data.type === "nsh-autoprint-result" && e.data.id === id) done(e.data);
      };
      const timer = setTimeout(() => done({ ok: false, error: "The extension didn't answer. Reload it and refresh this page." }), 15000);
      window.addEventListener("message", onMsg);
      window.postMessage({ type: "nsh-autoprint-send", id, name, dataUrl: "data:application/pdf;base64," + btoa(bin) }, location.origin);
    });
  }

  // Load the PDF in a hidden frame and open the print dialog for it.
  function printPdf(url) {
    let frame = document.getElementById("nsh-print-frame");
    if (frame) frame.remove();
    frame = document.createElement("iframe");
    frame.id = "nsh-print-frame";
    frame.style.cssText = "position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;opacity:0";
    frame.onload = () =>
      setTimeout(() => {
        try {
          frame.contentWindow.focus();
          frame.contentWindow.print();
        } catch (err) {
          window.open(url, "_blank");
        }
      }, 300);
    frame.src = url;
    document.body.appendChild(frame);
  }

  // ---------- start ----------

  // Test hook (only when a test sets it up before this script runs).
  if (window.__nshPrintTest) {
    Object.assign(window.__nshPrintTest, { parseOrders, wavesToOrders, courierCode, buildStamps, stateCode, stampText, checkList, renderInput, build, waveLines, drawStamps, stampRules, DEFAULT_STAMPS, mergePdfs, shipToBox });
    return;
  }

  // Ticket building for Bulk Waves (same tickets, stamps and order as Bulk Print).
  // ticketsPdf(orders, onProgress, dels, codes) -> { bytes, done: [orders], failed: [{order, error}] }
  // Fetching a ticket marks the order Picking Ticket Printed, like printing it by hand.
  if (ON_WAVE_PAGES) {
    window.__nshTickets = {
      async ticketsPdf(orders, onProgress, dels, codes) {
        await room(orders.length);
        if (typeof window.PDFLib === "undefined") throw new Error("the PDF tool didn't load. Reload the extension and refresh this page");
        window.__nshBusy = true;
        try {
          const info = lookup(orders);
          const list = orders.filter((o) => info[o]);
          const stamps = buildStamps(list, info, {});
          // dels = { TO: "2026-12-02" }: delivery dates picked on the Bulk Waves screen.
          list.forEach((o) => { if (dels && dels[o] && o.startsWith("TO")) stamps[o].del = shortDate(dels[o]); });
          // codes = { SO: "ST" }: codes picked on the Bulk Waves screen; "-" = no code (2/12/2026).
          list.forEach((o) => { if (codes && codes[o] && o.startsWith("SO")) stamps[o].code = codes[o] === "-" ? "" : codes[o]; });
          // The date goes on the first ticket of each store's block only; if that one was left
          // blank, the first date given for another ticket of the same store is used.
          const blockDel = {};
          list.forEach((o) => { const st = info[o].store; if (o.startsWith("TO") && stamps[o].del && !blockDel[st]) blockDel[st] = stamps[o].del; });
          list.forEach((o) => { if (!o.startsWith("TO")) return; stamps[o].del = /^1\//.test(stamps[o].code || "") ? blockDel[info[o].store] || "" : ""; });
          const parts = [];
          const partStamps = [];
          const done = [];
          const failed = orders.filter((o) => !info[o]).map((o) => ({ order: o, error: "not found in NetSuite" }));
          for (let i = 0; i < list.length; i++) {
            if (onProgress) onProgress(i, list.length);
            try {
              parts.push(await fetchTicket(list[i], info[list[i]]));
              partStamps.push(stamps[list[i]]);
              done.push(list[i]);
            } catch (err) {
              failed.push({ order: list[i], error: err.message });
            }
            await sleep(100);
          }
          if (onProgress) onProgress(list.length, list.length);
          const bytes = parts.length ? await mergePdfs(parts, partStamps) : null;
          return { bytes, done, failed };
        } finally {
          window.__nshBusy = false;
        }
      },
      sendToAutoPrint,
      printPdf,
    };
    return;
  }

  if (toolOff("bulkPrint")) return; // the Ticket Printing panel is turned off in Settings

  // A change made in Settings shows in an open panel at once, as Bulk Waves.
  window.addEventListener("nsh-own-settings", () => {
    const el = document.getElementById("nsh-print-autoprint");
    if (el) el.checked = autoOn();
  });

  function main() {
    let prefill = "";
    try {
      prefill = localStorage.getItem(PREFILL_KEY) || "";
      localStorage.removeItem(PREFILL_KEY);
    } catch (e) {}
    if (prefill) {
      renderInput(prefill);
      checkList(prefill);
    } else if (!(printLeft(loadLast()) && showLast())) renderInput("");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", main);
  else main();
})();
