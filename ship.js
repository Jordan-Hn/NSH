// NetSuite Helper: ship and bill orders from pasted CWS tracker rows
// (Corporate SOP 2, plus SOP 3/4/5/6/7/8 cases).
//
// Runs on the Item Fulfillment search page, in the page's own world (needs NetSuite's
// nlapi functions and pdf-lib). Each order is done on its real NetSuite pages
// in a hidden frame, so Ready Freight, SPS and billing run their own scripts,
// exactly as if the buttons were clicked:
//   item fulfilment (Edit) -> Status Shipped, shipping method, Ready Freight
//   packages (through Ready Freight's own Quick Add code) -> Save
//   -> labels to AutoPrint -> Bill -> Save invoice -> invoice (or Interflora
//   packing slip) to AutoPrint -> connote collected.
// A failed order stops on its own; the rest carry on. Never bills twice.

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
  if (toolOff("shipOrders")) return;

  // Lives on the Item Fulfillment search page (light; the full list page loads
  // every fulfilment since 2019): /app/common/search/search.nl?searchtype=Transaction&Transaction_TYPE=ItemShip
  if (!/Transaction_TYPE=ItemShip/i.test(location.search) || /searchid=|style=|\bresults?\b/i.test(location.search)) return;

  // ---------- constants (checked on the live pages 23/11/2026) ----------

  const METHOD = {
    CHILL: { id: "58051", name: "Chill Refrigerated Transport - General" },
    CHILL_EXPRESS: { id: "59672", name: "Chill Refrigerated Transport - Express" }, // store orders (TOs) always go Express
    STE: { id: "66829", name: "StarTrack Road Express" },
    STP: { id: "66831", name: "StarTrack Premium" },
    FW_SMALL: { id: "74678", name: "Freeway Courier <25kg Standard" },
    FW_BIG: { id: "74679", name: "Freeway 1/2 Tonne < 500kg Standard" },
    PICKUP: { id: "28953", name: "Click & Collect" },
    CUSTOM: { id: "6410", name: "Custom" }, // store orders with no packages: just pushed (Shipped, no courier)
  };
  // Ready Freight package types (customrecordrsc_freight_packagetype).
  const PKG = { CTN: { type: "7", name: "Tall Large", kg: 4 }, PLT: { type: "101", name: "Pallet", kg: 250 } };
  const INVOICE_FORM = "195";
  const KBH = "Warehouses : KBH Warehouse";
  const DRY_KEY = "nshShipDryRun"; // "1" = fill in, never save (tests)
  // Manual print (26/11/2026): "0" = don't send paperwork to AutoPrint; it's put into two
  // PDFs at the end instead (labels; invoices and packing slips), in pasted order.
  // A choice made on this page is also saved in Settings (3/12/2026), so the two never disagree
  // and a later Settings save doesn't put the old one back. content.js does the saving.
  const tellSettings = (key, value) => {
    try {
      window.postMessage({ nshSetting: 1, key, value }, location.origin);
    } catch (e) {}
  };
  const AP_KEY = "nshShipAutoPrint";
  // Store orders' packing slips (27/11/2026): tick box, remembered; "0" = don't print them.
  const TO_SLIP_KEY = "nshShipToSlips";
  const toSlipsOn = () => {
    try {
      return localStorage.getItem(TO_SLIP_KEY) !== "0";
    } catch (e) {
      return true;
    }
  };
  const autoPrintOn = () => {
    try {
      return localStorage.getItem(AP_KEY) !== "0";
    } catch (e) {
      return true;
    }
  };
  // Settings sync (5/12/2026): ticking either box saves it and tells Settings straight away (it
  // used to wait for Ship), and a change made in Settings shows in an open panel at once, so an
  // old tick can't be saved back over it.
  const SYNC_BOXES = { "nsh-ship-autoprint": [AP_KEY, "shipAutoPrint", autoPrintOn], "nsh-ship-toslips": [TO_SLIP_KEY, "toSlips", toSlipsOn] };
  if (document.addEventListener) document.addEventListener("change", (e) => {
    const b = e.target && SYNC_BOXES[e.target.id];
    if (!b) return;
    try {
      localStorage.setItem(b[0], e.target.checked ? "1" : "0");
      tellSettings(b[1], e.target.checked);
    } catch (err) {}
  }, true);
  if (window.addEventListener) window.addEventListener("nsh-own-settings", () =>
    Object.keys(SYNC_BOXES).forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.checked = SYNC_BOXES[id][2]();
    }));
  // The Dry run tick box is only for testing (25/11/2026): hidden unless this browser has it
  // switched on. Alt+Shift+D on the Ship Orders page shows / hides it (remembered).
  const DRY_SHOW_KEY = "nshShowDryRun";
  function dryShown() {
    try {
      return localStorage.getItem(DRY_SHOW_KEY) === "1" || localStorage.getItem(DRY_KEY) === "1";
    } catch (e) {
      return false;
    }
  }
  if (document.addEventListener) document.addEventListener("keydown", (e) => {
    if (!(e.altKey && e.shiftKey && !e.ctrlKey && (e.key === "D" || e.key === "d" || e.code === "KeyD"))) return;
    e.preventDefault();
    const on = !dryShown();
    try {
      if (on) localStorage.setItem(DRY_SHOW_KEY, "1");
      else localStorage.removeItem(DRY_SHOW_KEY);
    } catch (err) {}
    const row = document.getElementById("nsh-ship-dry-row");
    if (row) {
      row.style.display = on ? "" : "none";
      if (!on) row.querySelector("input").checked = false;
    }
    const note = document.createElement("div");
    note.className = "nsh-toast nsh-show";
    note.textContent = on ? "Dry run option shown" : "Dry run option hidden";
    document.body.appendChild(note);
    setTimeout(() => note.remove(), 1600);
  });

  const STATES = ["VIC", "NSW", "QLD", "WA", "SA", "TAS", "ACT", "NT"];
  // Tracker COURIER codes -> shipping method, from Settings' Couriers list (27/11/2026).
  // Carton rules (1/12/2026): "steps" = [{ from: N cartons, method }], the highest one the
  // order reaches wins, else the courier's own method; "pallet" = the method for any pallets
  // ("" = the carton rules decide). Older saved lists have "big" (more than 3 cartons or any
  // pallets), read as a from-4 step plus the pallet method. The order follows the rules of the
  // courier its chosen method belongs to (courierOfMethod: labels, Chill suburb check, pickup,
  // sleeve code); a method of no known courier gets no courier rules (OTHER).
  const DEFAULT_COURIERS = [
    { codes: "CHILL", method: "58051", name: "Chill Refrigerated Transport - General" },
    { codes: "STE", method: "66829", name: "StarTrack Road Express" },
    { codes: "STP", method: "66831", name: "StarTrack Premium" },
    { codes: "FW, FREEWAY", method: "74678", name: "Freeway Courier <25kg Standard",
      steps: [{ from: 4, method: "74679", name: "Freeway 1/2 Tonne <500kg Standard" }], pallet: "74679", palletName: "Freeway 1/2 Tonne <500kg Standard" },
    { codes: "PICKUP, PU, PICK UP", method: "28953", name: "Click & Collect" },
  ];
  function courierRules(c) {
    const m = (id, name) => ({ id: String(id), name: String(name || "") });
    let steps = Array.isArray(c.steps) ? c.steps.filter((s) => s && s.method && Number(s.from) >= 1).map((s) => ({ from: Math.floor(Number(s.from)), method: m(s.method, s.name) })) : [];
    let pallet = c.pallet ? m(c.pallet, c.palletName) : null;
    if (!Array.isArray(c.steps) && c.big) {
      steps = [{ from: 4, method: m(c.big, c.bigName) }];
      pallet = m(c.big, c.bigName);
    }
    steps.sort((a, b) => a.from - b.from);
    // Package type and weight per courier (4/12/2026); blank = the usual (PKG).
    const pk = (type, name, kg, d) => ({ type: type ? String(type) : d.type, name: type ? String(name || "") : d.name, kg: Number(kg) > 0 ? Number(kg) : d.kg });
    return { method: m(c.method, c.name), steps, pallet, CTN: pk(c.ctnType, c.ctnTypeName, c.ctnKg, PKG.CTN), PLT: pk(c.pltType, c.pltTypeName, c.pltKg, PKG.PLT) };
  }
  // Settings saved by 0.30.0-0.30.2 (method per built-in courier + own couriers) until the
  // Settings page is next opened, which turns them into the one list.
  function oldCourierSettings() {
    const cm = setting("courierMethods", null);
    const own = setting("customCouriers", null);
    if (!cm && !own) return null;
    const list = DEFAULT_COURIERS.map((c) => Object.assign({}, c));
    const keys = [["CHILL"], ["STE"], ["STP"], ["FW_SMALL", "FW_BIG"], ["PICKUP"]];
    if (cm)
      keys.forEach(([k, kb], i) => {
        const find = (id) => Object.values(METHOD).find((m) => m.id === String(id));
        if (cm[k] && find(cm[k])) Object.assign(list[i], { method: String(cm[k]), name: find(cm[k]).name });
        if (kb && cm[kb] && find(cm[kb])) Object.assign(list[i], { big: String(cm[kb]), bigName: find(cm[kb]).name });
      });
    (own || []).forEach((c) => c && c.code && c.method && list.push({ codes: String(c.code), method: String(c.method), name: String(c.name || "") }));
    return list;
  }
  const COURIERS = {};
  (setting("couriers", null) || oldCourierSettings() || DEFAULT_COURIERS).forEach((c) => {
    if (!c || !c.method) return;
    const rules = courierRules(c);
    String(c.codes || "").split(",").forEach((code) => {
      const k = code.trim().toUpperCase();
      if (k && !COURIERS[k]) COURIERS[k] = rules;
    });
  });
  // Copied tracker rows say FREEWAY (29/12/2026): read even where Settings only lists FW.
  if (COURIERS.FW && !COURIERS.FREEWAY) COURIERS.FREEWAY = COURIERS.FW;

  // Once a tab has been hidden for about a minute, Chrome runs a timer set from inside another
  // timer (5 deep) only once a minute, so every wait in a run took up to 60 s (7/12/2026).
  // Passing each wait's end through a message starts the count again. Waits are never shorter.
  const sleep = (() => {
    const plain = (ms) => new Promise((r) => setTimeout(r, ms));
    if (typeof window.MessageChannel !== "function") return plain;
    const ch = new window.MessageChannel();
    const due = [];
    ch.port1.onmessage = () => {
      const r = due.shift();
      if (r) r();
    };
    return (ms) =>
      new Promise((r) =>
        setTimeout(() => {
          due.push(r);
          ch.port2.postMessage(0);
        }, ms)
      );
  })();
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  }

  // ---------- reading the pasted rows ----------

  // Cells are read by what they look like. The connote is the cell straight
  // after the courier (empty = not shipped yet); DISPATCHED is the YES/NO cell.
  // Excel copies a cell with a line break in it inside quote marks ("" for a quote in it), so
  // one tracker row arrives on several lines. Such cells become one cell again here, with a
  // stand-in (\u0001n\u0001) that parseRows looks up in quoted[n]. Other text is left as it is.
  function unquoteCells(text, quoted) {
    let out = "";
    let i = 0;
    while (i < text.length) {
      const atStart = i === 0 || text[i - 1] === "\t" || text[i - 1] === "\n";
      if (atStart && text[i] === '"') {
        let j = i + 1;
        let value = "";
        let end = -1;
        while (j < text.length) {
          if (text[j] === '"' && text[j + 1] === '"') {
            value += '"';
            j += 2;
          } else if (text[j] === '"') {
            if (j + 1 >= text.length || /[\t\r\n]/.test(text[j + 1])) end = j;
            break;
          } else value += text[j++];
        }
        if (end > 0 && /\n/.test(value)) {
          quoted.push({ raw: text.slice(i, end + 1), value });
          out += "\u0001" + (quoted.length - 1) + "\u0001";
          i = end + 1;
          continue;
        }
      }
      out += text[i++];
    }
    return out;
  }
  const ORDER_NO = /^(SO|TO)\d{5,}$/;
  const SEVERAL = /^(?:SO|TO)\d{5,}(?:[\s,;\/&+]+(?:SO|TO)\d{5,})+$/;
  // Joined orders (12/12/2026): two or more SOs in one cell of a tracker row are shipped together.
  // The top one gets the packages, the courier and the labels; the others are just marked Shipped
  // (Custom) and billed. Only a cell Excel copied with a line break in it counts: separate rows,
  // or rows run together, never do. Orders typed on one line, or a TO in the cell,
  // are left to do by hand.
  function cellsOf(line, quoted) {
    const meta = {};
    const cells = line.split("\t").map((c) => {
      const q = /^\s*\u0001(\d+)\u0001\s*$/.exec(c);
      const v = q ? quoted[+q[1]].value : c;
      const words = v.trim().toUpperCase().split(/\s+/).filter(Boolean);
      if (q && words.length && words.every((w) => ORDER_NO.test(w))) {
        if (words.length > 1 && words.every((w) => /^SO/.test(w)) && new Set(words).size === words.length) meta.join = { top: words[0], others: words.slice(1), raw: quoted[+q[1]].raw };
        else if (words.length > 1) meta.bad = "Several orders in one cell (" + words.join(", ") + "): do it by hand";
        return words[0];
      }
      if (!q && line.includes("\t") && SEVERAL.test(v.trim().toUpperCase())) {
        meta.bad = "Several orders in one cell (" + v.trim().toUpperCase().split(/[\s,;\/&+]+/).join(", ") + "): do it by hand";
        return v.trim().toUpperCase().match(/^(SO|TO)\d+/)[0];
      }
      return q ? v.replace(/\s+/g, " ").trim() : c;
    });
    return { line: cells.join("\t"), meta: meta.join || meta.bad ? meta : null };
  }

  // Pairs whose tracker cells are really merged ("top|bottom"), read from Excel's own copy of the
  // paste (12/12/2026). The plain text can't tell a merged row from a row left blank, so only
  // these join; typed text never does.
  const mergedPairs = new Set();
  // Remembered for a week (23/12/2026), so the same rows still join after a refresh or when pasted
  // as plain text. A later copy from Excel that isn't merged takes them out again.
  const MERGED_KEY = "nshMergedPairs";
  const MERGED_DAYS = 7 * 24 * 3600 * 1000;
  let mergedAt = {};
  try {
    const saved = JSON.parse(localStorage.getItem(MERGED_KEY) || "{}") || {};
    Object.keys(saved).forEach((k) => Date.now() - saved[k] < MERGED_DAYS && ((mergedAt[k] = saved[k]), mergedPairs.add(k)));
  } catch (e) {
    mergedAt = {};
  }
  function rememberPairs(add, gone) {
    (gone || []).forEach((k) => delete mergedAt[k]);
    add.forEach((k) => (mergedAt[k] = Date.now()));
    try {
      localStorage.setItem(MERGED_KEY, JSON.stringify(mergedAt));
    } catch (e) {}
  }
  // Excel's HTML: rows are <tr>, a merged cell has rowspan=N on the top row. A row whose cells
  // after the SO span N rows is joined with the SOs in the N - 1 rows under it. (Cells before it
  // don't count: one picking date can be merged down a whole day's orders.)
  function mergedFromHtml(html) {
    if (!/<table/i.test(String(html || ""))) return null;
    const ORDER = /^(SO|TO)\d+$/;
    const rows = String(html).split(/<tr[\s>]/i).slice(1).map((tr) =>
      tr.split(/<t[dh](?=[\s>])/i).slice(1).map((cell) => {
        const end = cell.indexOf(">");
        const attrs = cell.slice(0, end);
        const text = cell.slice(end + 1).replace(/<\/t[dh]>[\s\S]*$/i, "").replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/\s+/g, " ").trim().toUpperCase();
        return { text, span: Number((attrs.match(/rowspan\s*=\s*["']?(\d+)/i) || [])[1]) || 1 };
      })
    );
    const soOf = (r) => { const c = r.find((x) => ORDER.test(x.text)); return c ? c.text : ""; };
    const sos = rows.map(soOf);
    const pairs = [];
    rows.forEach((r, i) => {
      const so = sos[i];
      if (!so) return;
      const span = Math.max(1, ...r.slice(r.findIndex((c) => c.text === so) + 1).map((c) => c.span));
      for (let k = 1; k < span && i + k < rows.length; k++) if (sos[i + k]) pairs.push(so + "|" + sos[i + k]);
    });
    return { pairs, sos: sos.filter(Boolean) };
  }
  function useMergeInfo(html) {
    const m = mergedFromHtml(html);
    if (!m) return;
    const gone = [...mergedPairs].filter((k) => k.split("|").some((so) => m.sos.includes(so)));
    gone.forEach((k) => mergedPairs.delete(k));
    m.pairs.forEach((k) => mergedPairs.add(k));
    if (gone.length || m.pairs.length) rememberPairs(m.pairs, gone);
  }

  function parseRows(text) {
    const rows = [];
    const seen = {};
    const quoted = [];
    let block = null; // { top, line }: the row whose merged cells may cover the lines under it
    text = unquoteCells(slashDates(text), quoted);
    // Two rows pasted without a line break between them ("...7CTNS SO100002 CASH SALE..."):
    // split before every order number after the first, so each order keeps its own
    // cells (otherwise the first order could pick up the second one's packages, 25/11/2026).
    const splitJoined = (line) => {
      const starts = [];
      const re = /(?:^|[\s,;])((?:SO|TO)\d{5,})(?=\s|$)/gi;
      let m;
      while ((m = re.exec(line))) starts.push(m.index + m[0].length - m[1].length);
      if (starts.length < 2) return [line];
      return starts.map((s, i) => line.slice(i ? s : 0, starts[i + 1] === undefined ? line.length : starts[i + 1]).replace(/[\s,;]+$/, ""));
    };
    const lines = text.split(/\r?\n/).flatMap((raw) => {
      const c = cellsOf(raw, quoted);
      return c.meta ? [c] : splitJoined(c.line).map((line) => ({ line, meta: null }));
    });
    lines.forEach(({ line, meta }, lineNo) => {
      if (!line.trim()) return;
      const cells = line.split("\t");
      const up = cells.map((c) => c.trim().toUpperCase());
      const soAt = up.findIndex((c) => /^(SO|TO)\d+$/.test(c));
      if (soAt < 0) return; // dates, dividers, headers
      const so = up[soAt];
      // Joined orders as merged cells in the tracker (12/12/2026): each line right under a row that
      // has only an SO, in the same column, and every other cell blank (Excel copies a merged cell's
      // value into its top row only). Same customer in NetSuite is still checked (pairJoined).
      const top = block && block.top;
      const pair = top && top.so + "|" + so;
      const under = !meta && !!top && block.line === lineNo - 1;
      const inBlock = under && mergedPairs.has(pair);
      const sameShape = under && cells.length > 2 && cells.length === top.cells.length && /^SO/.test(so) && !top.isTO && top.so !== so &&
        top.cells.map((c) => c.trim().toUpperCase()).indexOf(top.so) === soAt;
      const onlyNumber = up.every((c, i) => i === soAt || !c || /^(YES|NO)$/.test(c) || /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(c));
      // Looks merged, but the paste didn't say so (plain text): a separate order with a Join link
      // (23/12/2026). One with its own packages typed in stays separate, and doesn't end the block.
      const tail = sameShape && !inBlock && !!top.customer && !up[soAt + 1];
      const loose = tail && onlyNumber && !seen[so];
      let apart = ""; // in the merged cells, but unjoined on the Check List: a separate order
      if (inBlock) {
        block.line = lineNo;
        const blank = sameShape && onlyNumber;
        if (blank && !unjoined.has(pair)) {
          top.joinedWith = (top.joinedWith || []).concat(so);
          // Its own DISPATCH or SHIP DATE cell may not be merged (12/12/2026): those are allowed, and its NO becomes YES once done.
          rows.push(Object.assign({}, top, { line: lineNo, raw: line, cells, so, joinedWith: undefined, unjoinPairs: undefined, loosePairs: undefined, joinedTo: top.so, ownLine: true, ctn: 0, plt: 0, qtyText: "", connote: "", connoteAt: -1, dispatchedAt: up.findIndex((c, i) => i > soAt && (c === "NO" || c === "YES")), dupe: !!seen[so] }));
          seen[so] = true;
          return;
        }
        if (blank) {
          apart = pair;
          top.unjoinPairs = (top.unjoinPairs || []).concat(pair);
        }
      }
      // Store orders (TOs, Retail tracker: DATE, PO, TO, WAVE, STORE, STATE, CONNOTE #,
      // PLT/CTN, DELIVERY, SHIP DATE, COLLECTION, DISPATCH): shipped like a sales order,
      // always Chill Express, with Ready Freight's required delivery date from DELIVERY,
      // never billed, packing slip instead of an invoice.
      const isTO = /^TO/.test(so);
      const courierAt = isTO ? -1 : up.findIndex((c, i) => i > soAt && COURIERS[c]);
      const cour = courierAt >= 0 ? COURIERS[up[courierAt]] : null;
      const multi = up.some((c) => /^MULTI[\s-]?DROP$/.test(c));
      const state = multi ? "MULTIDROP" : up.find((c) => STATES.includes(c)) || "";
      let ctn = 0;
      let plt = 0;
      let qtyText = "";
      up.forEach((c) => {
        const m = c.replace(/\s+/g, "").match(/^(\d+)(CTNS?|CARTONS?|PLTS?|PALLETS?)(?:\+?(\d+)(CTNS?|CARTONS?|PLTS?|PALLETS?))?$/);
        if (!m) return;
        qtyText = cells[up.indexOf(c)].trim();
        [[m[1], m[2]], [m[3], m[4]]].forEach(([n, unit]) => {
          if (!n) return;
          if (/^P/.test(unit)) plt += Number(n);
          else ctn += Number(n);
        });
      });
      let connoteAt = courierAt >= 0 && courierAt + 1 < cells.length ? courierAt + 1 : -1;
      let delivery = "";
      let deliveryWas = "";
      let cwsLayout = false;
      let toCour = null;
      if (isTO) {
        const stateAt = up.findIndex((c, i) => i > soAt && STATES.includes(c));
        // A TO in a CWS-style row (TO, STORE, STATE, COURIER, CONNOTE #, PLT/CTN...; e.g. David
        // Jones stores, 30/11/2026): the cell after STATE is a courier, so the connote is the
        // cell after that, and there's no DELIVERY column.
        // Such rows ship like any CWS order (30/11/2026): method from the COURIER cell,
        // no DELIVERY date needed; still never billed, packing slip printed.
        cwsLayout = stateAt >= 0 && !!COURIERS[up[stateAt + 1]];
        if (cwsLayout) toCour = COURIERS[up[stateAt + 1]];
        if (cwsLayout) connoteAt = stateAt + 2 < cells.length ? stateAt + 2 : -1;
        else {
          // Retail tracker: CONNOTE # is the cell after STATE.
          connoteAt = stateAt >= 0 && stateAt + 1 < cells.length ? stateAt + 1 : -1;
          // STATE left blank (24/12/2026): counted from the TO instead (TO, WAVE, STORE, STATE,
          // CONNOTE #, PLT/CTN), when the wave and the packages are where they should be.
          if (stateAt < 0 && /^\d+$/.test(up[soAt + 1] || "") && up[soAt + 3] === "" && PKG_RE.test((up[soAt + 5] || "").replace(/\s+/g, ""))) connoteAt = soAt + 4;
          // DELIVERY is its own column (CONNOTE #, PLT/CTN, DELIVERY), never the SHIP DATE after it.
          const deliveryCell = connoteAt >= 0 ? (cells[connoteAt + 2] || "").trim() : "";
          delivery = /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(deliveryCell) ? deliveryCell : "";
          const right = delivery && monthFirst(delivery);
          if (right) {
            deliveryWas = delivery;
            delivery = right;
          }
        }
      }
      const row = {
        line: lineNo,
        raw: line,
        cells,
        so,
        isTO,
        delivery,
        deliveryWas,
        cwsLayout,
        // A row copied without its WAVE has the store right after the TO (30/12/2026).
        customer: (cells[soAt + (isTO && !cwsLayout && !STATES.includes(up[soAt + 2]) ? 2 : 1)] || "").trim(),
        state,
        courier: toCour ? courierOfMethod(toCour.method.name) : isTO ? "CHILL" : cour ? courierOfMethod(cour.method.name) : "",
        courierMethods: toCour || (isTO ? null : cour),
        connoteAt,
        // Packages, a date, YES/NO or a courier in that cell means it isn't a connote.
        connote: connoteAt >= 0 && !/^(\d+\s*(CTNS?|CARTONS?|PLTS?|PALLETS?)\b.*|\d{1,2}\/\d{1,2}\/\d{2,4}|YES|NO)$/i.test(cells[connoteAt].trim()) && !COURIERS[up[connoteAt]] ? cells[connoteAt].trim() : "",
        dispatchedAt: up.findIndex((c, i) => i > soAt && (c === "NO" || c === "YES")),
        ctn,
        plt,
        qtyText,
        // A store order's PLT/CTN cell with just a number in it (30/12/2026): asked about, as it
        // used to count as no packages.
        loneCount: isTO && !ctn && !plt && connoteAt >= 0 && /^[1-9]\d*$/.test(up[connoteAt + 1] || "") ? up[connoteAt + 1] : "",
        dupe: !!seen[so],
      };
      // Carton rules can pick another courier's method; the order follows that one (1/12/2026).
      if (row.courierMethods && !(isTO && !cwsLayout)) row.courier = courierOfMethod(methodFor(row).name);
      seen[so] = true;
      if (meta && meta.bad) row.badJoin = meta.bad;
      if (meta && meta.join && meta.join.top === so) {
        // Copy Rows gives the cell back as it was copied, both orders in it.
        row.cells = cells.slice();
        row.cells[soAt] = meta.join.raw;
        rows.push(row);
        meta.join.others.forEach((b) => {
          const off = unjoined.has(so + "|" + b);
          if (off) row.unjoinPairs = (row.unjoinPairs || []).concat(so + "|" + b);
          else row.joinedWith = (row.joinedWith || []).concat(b);
          // Unjoined: the order shares the top one's line, so it has no packages and no line of its own.
          const own = { so: b, joinedWith: undefined, unjoinPairs: off ? [so + "|" + b] : undefined, ctn: 0, plt: 0, qtyText: "", connote: "", connoteAt: -1, dispatchedAt: -1, dupe: !!seen[b] };
          rows.push(Object.assign({}, row, own, off ? { sharedLine: true } : { joinedTo: so }));
          seen[b] = true;
        });
        block = null;
        return;
      }
      if (apart) row.unjoinPairs = [apart];
      // An order taken out of a merged block doesn't end it: the ones under it are still joined.
      if (tail) {
        block.line = lineNo;
        if (loose) {
          row.loosePairs = [pair];
          top.loosePairs = (top.loosePairs || []).concat(pair);
        }
      } else if (!inBlock || !unjoined.has(pair)) block = row.badJoin ? null : { top: row, line: lineNo };
      rows.push(row);
    });
    return rows;
  }

  // Shipping method from the tracker courier (SOP 2 part C).
  // Methods can be changed per courier in Settings (27/11/2026).
  const methodById = (id, fallback) => Object.values(METHOD).find((m) => m.id === String(id)) || fallback;
  function methodFor(row) {
    if (row.isTO && !row.cwsLayout) return methodById(setting("toMethod", METHOD.CHILL_EXPRESS.id), METHOD.CHILL_EXPRESS);
    const c = row.courierMethods;
    if (!c) return null;
    let m = c.method;
    if (row.plt > 0 && c.pallet) m = c.pallet;
    else (c.steps || []).forEach((s) => { if ((row.ctn || 0) >= s.from) m = s.method; });
    return { id: m.id, name: m.name };
  }

  // Code for the back of the sleeve (SOP 2 part G / SOP 6).
  function sleeveCode(row) {
    // Store orders get the same code as sales orders (30/11/2026).
    // Last 4 digits of the order number (was 3, changed 4/12/2026). Settings picks how many,
    // or the whole number (4/12/2026).
    const n = setting("sleeveDigits", 4);
    const lastOf = (so) => {
      const digits = String(so).replace(/^\D+/, "");
      return n === "all" ? digits : digits.slice(-Math.min(9, Math.max(1, Number(n) || 4)));
    };
    // Joined orders: every number on the one sleeve, the top order first (12/12/2026).
    const last4 = [row.so].concat(row.joinedWith || []).map(lastOf).join(" + ");
    let code = "";
    if (row.courier === "CHILL") code = last4 + " " + (row.state === "ACT" ? "NSW" : row.state);
    else if (row.courier === "STE" || row.courier === "STP") code = last4 + " ST";
    else if (row.courier === "FW") code = last4 + " FW";
    else if (row.courier === "PICKUP") code = last4 + " PU";
    if (row.plt) code += " PLT";
    return code;
  }

  // A date cell for the clipboard: 7/01/2027 -> 7-Jan-2027 (31/12/2026: a tracker set to US dates
  // read it month first, so 7 January went in as 1 July). Anything that isn't a date is left alone.
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function clipDate(v) {
    const m = String(v == null ? "" : v).match(/^\s*(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\s*$/);
    if (!m || !MONTHS[m[2] - 1] || +m[1] < 1 || +m[1] > 31) return v;
    return +m[1] + "-" + MONTHS[m[2] - 1] + "-" + (m[3].length === 2 ? "20" + m[3] : m[3]);
  }
  // And back, for rows pasted here straight from a copy button.
  const slashDates = (text) => String(text || "").replace(/(^|[\s"])(\d{1,2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{4})(?=$|[\s"])/gi, (m, pre, d, mon, y) => pre + d + "/" + (MONTHS.findIndex((x) => x.toLowerCase() === mon.toLowerCase()) + 1) + "/" + y);

  // d/m/yyyy (or d/m/yy) from the tracker -> Date, or null.
  function toDate(text) {
    const m = String(text || "").trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
    if (!m) return null;
    const d = new Date(m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    return d.getDate() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 ? d : null;
  }

  // A DELIVERY cell showing month first (1/4/2027 for 4 January; 30/12/2026): when day first is
  // nowhere near today and month first is, it's month first. Gives the date day first, or ""
  // when it's fine as it is. Today, not SHIP DATE, as that cell can be month first too.
  function monthFirst(text, today) {
    const m = String(text || "").trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
    if (!m || m[1] === m[2]) return "";
    const swapped = m[2] + "/" + m[1] + "/" + m[3];
    const from = today || new Date(new Date().setHours(0, 0, 0, 0));
    const near = (d) => d && Math.round((d - from) / 86400000) >= -7 && Math.round((d - from) / 86400000) <= 21;
    return !near(toDate(text)) && near(toDate(swapped)) ? swapped : "";
  }
  // Rows copied without their order number (30/12/2026): a line with a wave number and no SO or
  // TO gets the wave's order put in, where the tracker has it. find(waves) = { wave: [orders] }.
  // notes = waves that aren't found, or hold more than one order.
  const WAVE_ONLY = /^\d{5}$/;
  // The connote sits just after the state, and a Freeway one has 5 digits too: never that cell.
  const waveAt = (cells) => {
    const st = cells.findIndex((c) => STATES.includes(c.trim().toUpperCase()));
    return cells.findIndex((c, i) => WAVE_ONLY.test(c.trim()) && !(st >= 0 && (i === st + 1 || i === st + 2)));
  };
  function addWaveOrders(text, find) {
    const lines = String(text || "").split(/\r?\n/);
    const at = lines.map((line) => (/(?:^|[\s,;])(?:SO|TO)\d{5,}(?=[\s,;]|$)/i.test(line) ? -1 : waveAt(line.split("\t"))));
    const waves = [...new Set(at.map((i, n) => (i < 0 ? "" : lines[n].split("\t")[i].trim())).filter(Boolean))];
    if (!waves.length) return { text, notes: [] };
    const has = find(waves);
    const notes = [];
    waves.forEach((w) => {
      const n = (has[w] || []).length;
      if (!n) notes.push("Wave " + w + " wasn't found in NetSuite.");
      else if (n > 1) notes.push("Wave " + w + " has " + n + " orders on it (" + has[w].join(", ") + "). Put the right one in its row.");
    });
    const out = lines.map((line, n) => {
      if (at[n] < 0) return line;
      const cells = line.split("\t");
      const got = has[cells[at[n]].trim()] || [];
      if (got.length !== 1) return line;
      // Retail: TO, WAVE, STORE. CWS: the order comes first and the wave near the end.
      const cws = /^SO/.test(got[0]) || cells.slice(0, at[n]).some((c) => STATES.includes(c.trim().toUpperCase()));
      if (cws && at[n] === 0) cells[0] = got[0];
      else cells.splice(cws ? 0 : at[n], 0, got[0]);
      return cells.join("\t");
    });
    return { text: out.join("\n"), notes };
  }
  // Grouped, as a wave otherwise gives a row per order line.
  function ordersOnWaves(waves) {
    const w = ns();
    const c = (n) => new w.nlobjSearchColumn(n, null, "group");
    const out = {};
    for (let i = 0; i < waves.length; i += 40) {
      const any = waves.slice(i, i + 40).reduce((a, x, k) => a.concat(k ? ["OR"] : [], [["tranid", "is", x]]), []);
      (w.nlapiSearchRecord("transaction", null, [["type", "anyof", "Wave"], "AND", any, "AND", ["appliedtotransaction", "noneof", "@NONE@"]], [c("tranid"), c("appliedtotransaction")]) || []).forEach((r) => {
        const o = (String(r.getText("appliedtotransaction", null, "group") || "").toUpperCase().match(/\b(?:SO|TO)\d+\b/) || [])[0];
        const n = String(r.getValue("tranid", null, "group"));
        if (o && !(out[n] = out[n] || []).includes(o)) out[n].push(o);
      });
    }
    return out;
  }

  // Store orders: Ready Freight's Required Delivery Date = the tracker's DELIVERY date.
  async function setDeliveryDate(w, p, where) {
    if (!p.row.isTO || !p.row.delivery) return; // CWS-style TO rows have no DELIVERY date
    const field = "custbodyrsc_freight_req_del_date";
    const text = w.nlapiDateToString ? w.nlapiDateToString(toDate(p.row.delivery)) : p.row.delivery;
    w.nlapiSetFieldValue(field, text);
    await sleep(500);
    if (!w.nlapiGetFieldValue(field)) throw step(where, "couldn't set the required delivery date (" + p.row.delivery + ")");
  }

  const looseName = (s) => String(s || "").toUpperCase().replace(/&/g, "AND").replace(/[^A-Z0-9]/g, "");
  function sameCustomer(tracker, netsuite) {
    const a = looseName(tracker);
    const b = looseName(String(netsuite || "").split(":").pop());
    if (!a) return true; // nothing to compare
    return a === b || b.includes(a) || a.includes(b);
  }

  // Ship Via on the order that disagrees with the tracker's courier.
  function family(name) {
    const n = String(name || "").toUpperCase();
    if (/CHILL/.test(n)) return "CHILL";
    if (/STARTRACK/.test(n)) return "ST";
    if (/FREEWAY/.test(n)) return "FW";
    if (/CLICK/.test(n)) return "PICKUP";
    return "";
  }
  const courierFamily = (c) => (c === "STE" || c === "STP" ? "ST" : c);

  // ---------- NetSuite lookups ----------

  // NetSuite lets each page do only so much lookup work: 1000 units, 10 per search or
  // lookup, so about 100. Ship Orders used to do all its lookups from this page and ran
  // out mid-run ("Script Execution Usage Limit Exceeded", 26/11/2026). Lookups now run in
  // a hidden NetSuite page of their own, which is reloaded for a fresh allowance before it
  // runs low (the same as refreshing the page). Columns have to be made in the page that
  // searches, so col() only notes the column and search() makes it.
  // Two pages take turns, so the one in use is never reloaded under a lookup still going.
  const lkFrames = [];
  let lkTurn = 0;
  let lkWin = null;
  let lkLoading = null;
  let lkMs = 0; // how long the look-ups page took to load, outside a run
  const unitsLeft = (w) => {
    try {
      return w.nlapiGetContext().getRemainingUsage();
    } catch (e) {
      return 0;
    }
  };
  function ns() {
    return lkWin && unitsLeft(lkWin) >= 40 ? lkWin : window;
  }
  function freshLookups(min) {
    if (lkWin && unitsLeft(lkWin) >= (min || 300)) return Promise.resolve();
    if (lkLoading) return lkLoading;
    lkLoading = (async () => {
      lkTurn = 1 - lkTurn;
      let lkFrame = lkFrames[lkTurn];
      if (!lkFrame || !document.body.contains(lkFrame)) {
        lkFrame = lkFrames[lkTurn] = document.createElement("iframe");
        lkFrame.id = "nsh-ship-lookups-" + lkTurn;
        lkFrame.style.display = "none";
        document.body.appendChild(lkFrame);
      }
      const stamp = "nshlookups=" + Date.now();
      const began = Date.now();
      const alone = !running;
      lkFrame.src = "/app/common/search/search.nl?searchtype=Transaction&" + stamp;
      for (let i = 0; i < 180; i++) {
        await sleep(500);
        try {
          const w = lkFrame.contentWindow;
          if (w.location.search.includes(stamp) && w.document.readyState === "complete" && w.nlapiSearchRecord && unitsLeft(w) > 0) {
            lkWin = w;
            if (alone && !running && !document.hidden) lkMs = Date.now() - began;
            break;
          }
        } catch (e) {}
      }
      lkLoading = null;
    })();
    return lkLoading;
  }
  const col = (n, join) => ({
    n,
    join: join || null,
    sort: false,
    setSort() {
      this.sort = true;
      return this;
    },
  });
  function search(type, filters, cols) {
    const w = ns();
    const made = (cols || []).map((c) => {
      const m = new w.nlobjSearchColumn(c.n, c.join);
      if (c.sort) m.setSort();
      return m;
    });
    return w.nlapiSearchRecord(type, null, filters, made) || [];
  }
  // NetSuite gives at most 1000 rows per search and says nothing about the rest (8/12/2026: with 20
  // big orders, two that had a wave looked like they didn't). A full answer = ask again in halves.
  function searchAll(list, run) {
    const res = run(list) || [];
    if (res.length < 1000 || list.length < 2) return res;
    const half = list.length >> 1;
    return searchAll(list.slice(0, half), run).concat(searchAll(list.slice(half), run));
  }
  const lookupField = (type, id, fields, text) => ns().nlapiLookupField(type, id, fields, text);
  function anyTranid(list) {
    const any = [];
    list.forEach((o, i) => {
      if (i) any.push("OR");
      any.push(["tranid", "is", o]);
    });
    return any;
  }

  function lookup(orders) {
    const info = {};
    for (let i = 0; i < orders.length; i += 40) {
      const chunk = orders.slice(i, i + 40);
      search("salesorder", [anyTranid(chunk), "AND", ["mainline", "is", "T"]], [col("tranid"), col("entity"), col("statusref"), col("shipmethod"), col("shipstate"), col("shipaddress"), col("shipaddress1"), col("shipcity"), col("shipzip")]).forEach((r) => {
        const o = String(r.getValue("tranid")).toUpperCase();
        if (!chunk.includes(o)) return;
        // state: the ship-to state, for rows pasted without one (2/12/2026).
        info[o] = { id: r.getId(), customer: r.getText("entity"), customerId: r.getValue("entity") || "", shipViaId: r.getValue("shipmethod") || "", state: stateCodeOf(r.getValue("shipstate")), shipTo: { address: r.getValue("shipaddress") || "", line: r.getValue("shipaddress1") || "", city: r.getValue("shipcity") || "", zip: r.getValue("shipzip") || "" }, status: r.getText("statusref"), statusRef: r.getValue("statusref"), shipVia: r.getText("shipmethod"), ifs: [], invoices: [], short: [], wave: "", waveStatus: "" };
      });
    }
    // Transfer orders: the "customer" is the store (the TO's To Location).
    const tos = orders.filter((o) => /^TO/.test(o));
    for (let i = 0; i < tos.length; i += 40) {
      const chunk = tos.slice(i, i + 40);
      search("transferorder", [anyTranid(chunk), "AND", ["mainline", "is", "T"]], [col("tranid"), col("transferlocation"), col("statusref"), col("shipmethod"), col("shipstate")]).forEach((r) => {
        const o = String(r.getValue("tranid")).toUpperCase();
        if (!chunk.includes(o)) return;
        info[o] = { id: r.getId(), isTO: true, customer: r.getText("transferlocation"), state: stateCodeOf(r.getValue("shipstate")), status: r.getText("statusref"), statusRef: r.getValue("statusref"), shipVia: r.getText("shipmethod"), ifs: [], invoices: [], short: [], wave: "", waveStatus: "" };
      });
    }
    const byId = {};
    Object.keys(info).forEach((o) => (byId[info[o].id] = o));
    const ids = Object.keys(byId);
    for (let i = 0; i < ids.length; i += 40) {
      const chunk = ids.slice(i, i + 40);
      search("itemfulfillment", [["createdfrom", "anyof", chunk], "AND", ["mainline", "is", "T"]], [col("tranid"), col("createdfrom"), col("statusref"), col("location"), col("custbodyrsc_freight_carrier_consid"), col("custbodyrsc_freight_carrier"), col("shipmethod")]).forEach((r) => {
        const o = byId[r.getValue("createdfrom")];
        if (o) info[o].ifs.push({ id: r.getId(), tranid: r.getValue("tranid"), status: r.getText("statusref"), statusRef: r.getValue("statusref"), location: r.getText("location"), consid: r.getValue("custbodyrsc_freight_carrier_consid"), carrier: r.getText("custbodyrsc_freight_carrier"), shipMethod: r.getText("shipmethod") });
      });
      search("invoice", [["createdfrom", "anyof", chunk], "AND", ["mainline", "is", "T"]], [col("tranid"), col("createdfrom")]).forEach((r) => {
        const o = byId[r.getValue("createdfrom")];
        if (o) info[o].invoices.push({ id: r.getId(), tranid: r.getValue("tranid") });
      });
      // Items the fulfilment doesn't cover (back ordered or taken out of the wave).
      // Shown as a note; billing only covers what's fulfilled.
      const soIds = chunk.filter((id) => !info[byId[id]].isTO);
      if (soIds.length) searchAll(soIds, (some) => search("salesorder", [["internalid", "anyof", some], "AND", ["mainline", "is", "F"], "AND", ["item.type", "anyof", ["InvtPart", "Assembly", "Kit"]]], [col("item"), col("quantity"), col("quantitypicked"), col("quantityshiprecv")])).forEach((r) => {
        const o = byId[r.getId()];
        if (!o) return;
        const want = Math.abs(Number(r.getValue("quantity")) || 0);
        const got = Math.max(Number(r.getValue("quantitypicked")) || 0, Number(r.getValue("quantityshiprecv")) || 0);
        if (got < want) info[o].short.push(r.getText("item") + " (" + got + " of " + want + ")");
      });
      // The order's newest wave and its status. Wave Complete + an item
      // fulfilment = ready to ship and bill (23/11/2026).
      searchAll(chunk, (some) => search("transaction", [["type", "anyof", "Wave"], "AND", ["appliedtotransaction", "anyof", some]], [col("tranid"), col("statusref"), col("appliedtotransaction")])).forEach((r) => {
        const o = byId[r.getValue("appliedtotransaction")];
        const w = r.getValue("tranid");
        if (o && /^\d+$/.test(w) && Number(w) > Number(info[o].wave || 0)) {
          info[o].wave = w;
          info[o].waveId = r.getId();
          info[o].waveStatus = r.getText("statusref") || r.getValue("statusref") || "";
        }
      });
    }
    return info;
  }

  // What to do with each row: { action: "ship" | "skip" | "flag", why, method, iff }
  function plan(rows, info) {
    const plans = rows.map((row) => {
      const rec = info[row.so];
      // A row with no state (e.g. just the order number): the order's ship-to state (2/12/2026).
      if (!row.state && rec && rec.state) row.state = rec.state;
      const p = { row, rec, method: methodFor(row), code: sleeveCode(row), warn: [] };
      const out = (action, why) => Object.assign(p, { action, why });
      // Already done (1/12/2026): still skipped, but shows what it shipped with, like a
      // finished order: the item fulfilment, its method, the sleeve code, connote and invoice.
      const doneAs = (why, f) => {
        f = f || rec.ifs.find((x) => x.statusRef === "shipped" && x.consid) || rec.ifs.find((x) => x.statusRef === "shipped");
        const method = (f && f.shipMethod) || "";
        let courier = courierOfMethod(method);
        if (courier === "OTHER" && /custom/i.test(method) && !p.push) courier = "PICKUP"; // shipped on Custom = a pickup
        if (courier === "OTHER") courier = row.courier;
        p.done = { iff: f || null, method, connote: (f && f.consid) || row.connote || "", invoice: rec.invoices[0] || null };
        p.code = p.push ? "" : sleeveCode(Object.assign({}, row, { courier }));
        return out("skip", why);
      };
      if (row.dupe) return out("skip", "Listed twice (done once)");
      if (row.badJoin) return out("flag", row.badJoin);
      if (!rec) return out("flag", row.isTO ? "No transfer order with this number" : "No sales order with this number");
      if (row.joinedTo) return planJoined(p, rec, out, doneAs);
      if (row.connote) return doneAs("Has a connote already (shipped)");
      // A store order with no PLT/CTN (the store's other TOs in the delivery): pushed, i.e.
      // Shipped with method Custom and saved, so the store gets its paperwork. No packages,
      // labels or connote (retail SOP 3; 25/11/2026).
      // Custom picked on the Check List for an order with no packages (23/12/2026): just marked
      // Shipped (Custom) and billed. No labels, connote or sleeve.
      const bare = !row.ctn && !row.plt && !row.isTO && !row.joinedWith && !row.sharedLine && customOnly.has(row.so);
      if (bare) {
        p.noPkgs = p.custom = true;
        p.method = METHOD.CUSTOM;
        p.code = "";
      } else if (row.loneCount && !rec.ifs.some((f) => f.statusRef === "shipped")) {
        p.askUnit = true;
        return out("flag", "PLT/CTN is just " + row.loneCount + ": pick CTN or PLT");
      } else if (!row.ctn && !row.plt && row.isTO) {
        p.push = true;
        p.method = METHOD.CUSTOM;
      } else if (!row.ctn && !row.plt) return out("skip", "No PLT/CTN (not picked yet)");
      if (!row.isTO && !sameCustomer(row.customer, rec.customer)) p.warn.push("Customer in NetSuite is " + rec.customer);
      if (row.isTO && !row.cwsLayout && !p.push && !row.delivery) {
        p.askDate = row.connoteAt >= 0;
        return out("flag", "No DELIVERY date in the row (Ready Freight needs it)");
      }
      if (row.isTO && !row.cwsLayout && !p.push && !toDate(row.delivery)) return out("flag", "DELIVERY date " + row.delivery + " not understood");
      if (row.deliveryWas && !p.push) {
        const d = toDate(row.delivery);
        p.warn.push("DELIVERY " + row.deliveryWas + " is month first, so it's " + d.getDate() + " " + ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][d.getMonth()]);
      }
      if (row.state === "MULTIDROP") return out("flag", "MULTIDROP: do it by hand");
      if (!row.courier && !bare) return out("flag", "Courier not recognised");
      if (row.courier === "FW" && row.plt) return out("flag", "Freeway on a pallet: pick the method by hand");
      // Ready Freight refuses pallets on StarTrack (22 kg, 105 cm limit; checked 23/11/2026).
      if ((row.courier === "STE" || row.courier === "STP") && row.plt) return out("flag", "StarTrack on a pallet: Ready Freight won't take it (22 kg limit), do it by hand");
      if (/^MYER/i.test(rec.customer) && (row.courier !== "CHILL" || !row.plt)) return out("flag", "Myer should be Chill and pallets");
      const fam = row.isTO ? "" : family(rec.shipVia);
      // Only a warning since 7/12/2026: the courier is often changed after the order is entered.
      if (fam && !bare && row.courier !== "OTHER" && fam !== courierFamily(row.courier)) p.warn.push("Ship Via says " + { CHILL: "Chill", ST: "StarTrack", FW: "Freeway", PICKUP: "Click & Collect" }[fam]);
      // Several fulfilments where exactly one is from a warehouse and the rest are from
      // Warehouses : Online (two since 25/11/2026, any number since 27/11/2026): the Online
      // ones are just marked Shipped (Custom, no packages); the warehouse one gets the
      // courier, the packages, the labels and the invoice (its Bill button, as usual).
      // An order picked in two goes at the same warehouse (18/12/2026, e.g. two fulfilments on two
      // days, one PLT/CTN in the row): the first one gets the courier, packages and labels and the
      // others are just marked Shipped (Custom), as with Online. Only when none is shipped yet.
      let ifs = rec.ifs;
      if (ifs.length >= 2 && !row.isTO) {
        let online = ifs.filter((f) => /online/i.test(f.location || ""));
        let house = ifs.filter((f) => !/online/i.test(f.location || ""));
        const num = (f) => Number(String(f.tranid).replace(/\D/g, "")) || 0;
        let split = false;
        if (house.length > 1 && new Set(house.map((f) => f.location || "")).size === 1 && house.every((f) => f.statusRef !== "shipped")) {
          house = house.slice().sort((x, y) => num(x) - num(y));
          online = online.concat(house.slice(1));
          house = house.slice(0, 1);
          split = true;
        }
        if (online.length >= 1 && house.length === 1) {
          ifs = house;
          const todo = online.filter((f) => f.statusRef !== "shipped");
          if (todo.length) {
            p.onlineIfs = todo;
            p.onlineIf = todo[0];
          }
          const onl = online.filter((f) => /online/i.test(f.location || "")).map((f) => f.tranid);
          const names = [onl.length ? onl.join(", ") + " (Online)" : "", online.filter((f) => !/online/i.test(f.location || "")).map((f) => f.tranid).join(", ")].filter(Boolean).join(", ");
          if (split) p.warn.push("Picked in " + (online.filter((f) => !/online/i.test(f.location || "")).length + 1) + " goes at " + (house[0].location || "the warehouse").split(" : ").pop());
          p.warn.push((online.length + 1) + " fulfilments: " + names + " " + (todo.length ? (todo.length === online.length ? "" : todo.map((f) => f.tranid).join(", ") + " ") + (todo.length > 1 ? "are" : "is") + " just marked Shipped (Custom, no packages)" : "already Shipped") + "; " + house[0].tranid + (bare ? " is too, and gets the invoice" : " gets the courier, packages, labels and the invoice"));
        }
      }
      const open = ifs.filter((f) => f.statusRef !== "shipped");
      if (ifs.length > 1) return out("flag", ifs.length + " item fulfilments, some already shipped or from different warehouses, do it by hand");
      // Store orders only (retail SOP 3): a wave that isn't Complete, or a wave with no item
      // fulfilment yet, gets its Ready pick tasks marked Done first (25/11/2026). SOs: flagged.
      if (!ifs.length && rec.wave) {
        if (!row.isTO) return out("flag", "Wave " + rec.wave + " but no item fulfilment, check it");
        p.finishWave = true;
        p.warn.push("Wave " + rec.wave + " has no item fulfilment yet: its Ready and Picked pick tasks get marked Done first");
      }
      if (!ifs.length && !rec.wave) return out("skip", "No wave or item fulfilment (not picked yet)");
      if (ifs.length && !open.length) {
        // Shipped but stuck on Aus Post Express (state problem) and not billed: carry on and fix it.
        const f = ifs[0];
        if (p.push) {
          return doneAs("Item fulfilment already Shipped (pushed)", f);
        } else if (row.isTO && f.consid) {
          return doneAs("Item fulfilment already Shipped with connote " + f.consid + " (check the tracker)", f);
        } else if (bare && !rec.invoices.length) {
          if (f.consid) return out("flag", "Already shipped with connote " + f.consid + ", so it can't go on Custom. Pick its courier");
          p.warn.push("Already Shipped, gets billed");
        } else if (!rec.invoices.length && !f.consid && row.courier !== "PICKUP") {
          // (a voided consignment leaves the old carrier name behind, so check the connote first)
          p.warn.push("Already shipped with no consignment: the address state is checked, it gets the courier and packages and is saved again, then carries on");
        } else if (!rec.invoices.length && /AUSTRALIA POST|EXPRESS POST/i.test(f.carrier || "")) {
          p.warn.push("Already shipped on Aus Post Express: the consignment gets voided, then it stops so you can fix the address");
        } else if (!rec.invoices.length) {
          // Shipped with its connote, just not billed: bill it and print the paperwork, not the labels again.
          p.warn.push("Already shipped (connote " + (f.consid || "none") + ") but not billed: it gets billed and the invoice printed. Labels only if you tick Print labels");
          p.skipLabels = true;
        } else {
          return doneAs("Item fulfilment already Shipped (check the tracker)", f);
        }
      }
      // Fulfilment location doesn't matter (e.g. Warehouses : Online) as long as the wave is Complete (23/11/2026).
      if (rec.invoices.length) return out("flag", "Already has an invoice (" + rec.invoices[0].tranid + "), do it by hand");
      // A wave still Released (never started) next to an item fulfilment: the order was
      // fulfilled outside the wave (e.g. its own Fulfill button), so the wave is a leftover
      // and the fulfilment is what ships (25/11/2026).
      const leftoverWave = rec.wave && /released/i.test(rec.waveStatus) && ifs.length;
      if (leftoverWave && !row.isTO) p.warn.push("Wave " + rec.wave + " was never picked (still Released); shipping item fulfilment " + ifs[0].tranid + ", which was made outside the wave");
      if (rec.wave && !/complete/i.test(rec.waveStatus) && !(leftoverWave && !row.isTO)) {
        if (!row.isTO) return out("flag", "Wave " + rec.wave + " is " + (rec.waveStatus || "not complete") + ", not Complete");
        if (!p.finishWave) p.warn.push("Wave " + rec.wave + " is " + (rec.waveStatus || "not complete") + ": its Ready and Picked pick tasks get marked Done first");
        p.finishWave = true;
      }
      // Items left off a done wave are ignored (23/11/2026): the pick tasks are Done, so it ships.
      p.iff = ifs[0];
      p.isTO = !!row.isTO;
      paperFor(p, rec);
      p.listAfter = /^MYER/i.test(rec.customer) ? "Myer ASN" : /^COLES/i.test(rec.customer) ? "Coles portal" : "";
      if (row.joinedWith) p.warn.push("Joined with " + row.joinedWith.join(", ") + ": this one gets the packages, courier and labels");
      if (row.loosePairs && row.customer) {
        const sos = row.loosePairs.map((k) => k.split("|")[1]);
        p.warn.push("Not joined with " + sos.join(", ") + ". If " + (sos.length > 1 ? "they go" : "it goes") + " with this one, click " + (sos.length > 1 ? "Join all" : "Join"));
      }
      return out("ship", "");
    });
    return pairJoined(plans, info);
  }
  // Paperwork by customer (Settings, 27/11/2026; Interflora gets a packing slip by default):
  // "slip" = packing slip instead of the invoice, "both" = slip and invoice, else invoice.
  function paperFor(p, rec) {
    const rule = (setting("paperwork", [{ name: "Interflora", paper: "slip" }]) || []).find(
      (r) => r && String(r.name || "").trim() && String(rec.customer || "").toUpperCase().startsWith(String(r.name).trim().toUpperCase())
    );
    p.paper = rule ? rule.paper : "invoice";
    p.interflora = p.paper === "slip" || p.paper === "both"; // gets a packing slip after the labels
  }
  // The orders joined to a top one: marked Shipped on Custom (no packages or labels), billed, and
  // their invoices printed like any order. No sleeve: the top order's sleeve covers them all.
  function planJoined(p, rec, out, doneAs) {
    p.custom = true;
    p.method = METHOD.CUSTOM;
    p.code = "";
    const ifs = rec.ifs;
    if (ifs.length > 1) return out("flag", ifs.length + " item fulfilments, do it by hand");
    if (!ifs.length) return out("flag", rec.wave ? "Wave " + rec.wave + " but no item fulfilment, check it" : "Not picked yet (no wave or item fulfilment)");
    const f = ifs[0];
    if (f.statusRef === "shipped" && rec.invoices.length) {
      doneAs("Item fulfilment already Shipped and billed", f);
      p.code = "";
      return p;
    }
    if (rec.invoices.length) return out("flag", "Already has an invoice (" + rec.invoices[0].tranid + "), do it by hand");
    const leftoverWave = rec.wave && /released/i.test(rec.waveStatus);
    if (rec.wave && !/complete/i.test(rec.waveStatus) && !leftoverWave) return out("flag", "Wave " + rec.wave + " is " + (rec.waveStatus || "not complete") + ", not Complete");
    p.iff = f;
    p.isTO = false;
    paperFor(p, rec);
    p.warn.push("Joined with " + p.row.joinedTo + ": " + (f.statusRef === "shipped" ? "already Shipped, gets billed" : "just marked Shipped (Custom, no packages) and billed"));
    return out("ship", "");
  }
  // A ready row's notes on the Check List: a customer that doesn't match, or orders under it that
  // aren't joined, come first in bold on their own line, so they aren't missed (23/12/2026).
  const CUSTOMER_NOTE = /^(Customer in NetSuite is|Different customers joined)/;
  const LOUD_NOTE = /^(Customer in NetSuite is|Different customers joined|Not joined with)/;
  // Those rows are shaded too: every row of a joined group with different customers.
  const shaded = (p) => !!p.nsCustomer || (p.action === "ship" && p.warn.some((w) => LOUD_NOTE.test(w)));
  function notesHtml(p) {
    const loud = p.warn.filter((w) => LOUD_NOTE.test(w));
    const rest = (p.picked ? ["No courier pasted, check the method"] : []).concat(p.warn.filter((w) => !LOUD_NOTE.test(w)));
    return loud.map((w) => '<span class="nsh-ship-loud">' + esc(w) + "</span>").join("") + esc(rest.join("; ") || (loud.length ? "" : "Ready"));
  }
  // Joined orders all ship, or none of them does.
  function pairJoined(plans, info) {
    plans.forEach((top) => {
      if (!top.row.joinedWith) return;
      const others = top.row.joinedWith.map((so) => plans.find((x) => x.row.joinedTo === top.row.so && x.row.so === so)).filter(Boolean);
      if (!others.length) return;
      const all = [top].concat(others);
      const byHand = all.length > 2 ? "do them all by hand" : "do both by hand";
      const stop = (x, why) => {
        x.warn = [];
        Object.assign(x, { action: "flag", why });
      };
      const stopRest = (x, why) => all.forEach((y) => y !== x && y.action === "ship" && stop(y, "Joined with " + x.row.so + ", " + why));
      const a = info[top.row.so];
      const odd = others.filter((x) => a && info[x.row.so] && String(info[x.row.so].customerId) !== String(a.customerId));
      const waiting = (x) => x.action === "skip" && !x.done;
      const bad = all.find((x) => x.action === "flag");
      const late = others.find(waiting);
      if (bad) stopRest(bad, "which needs a look (" + bad.why + "): " + byHand);
      else if (waiting(top)) others.forEach((x) => x.action === "ship" && Object.assign(x, { action: "skip", why: "Joined with " + top.row.so + ", which isn't ready (" + top.why + ")", warn: [] }));
      else if (late) stopRest(late, "which isn't ready (" + late.why + ")");
      // Different customers in NetSuite: a warning, not a stop (23/12/2026). It names them, and
      // where the label goes, since the whole group travels on the top order's. Each row then
      // shows its own NetSuite customer (nsCustomer), as merged cells only give the top one's name.
      const first = odd.length && all.find((x) => x.action === "ship");
      if (first) {
        const names = {};
        all.forEach((x) => {
          const r = info[x.row.so];
          if (!r) return;
          names[r.customerId] = names[r.customerId] || r.customer;
          x.nsCustomer = r.customer;
        });
        const to = first === top && !/click/i.test((top.method && top.method.name) || "") && a.shipTo && a.shipTo.line;
        first.warn = first.warn.filter((w) => !CUSTOMER_NOTE.test(w)); // said below with the rest
        first.warn.push("Different customers joined: " + Object.values(names).join(" and ") + (to ? ". The label goes to " + to : ""));
      }
    });
    return plans;
  }

  // ---------- keeping up on a slower PC (7/12/2026) ----------
  // Three orders at once means three NetSuite pages loading together. A good PC gets through
  // the list sooner that way; on a slow one every page crawled and orders ran out of time.
  // So the waits below are long (they cost nothing when pages load normally), and a run that
  // sees slow pages takes on fewer orders at once. Orders already started always carry on.
  const PAGE_WAIT = 180000;
  const SAVE_WAIT = 240000;
  const PACE_KEY = "nshShipPace"; // { n, at }: this PC's last lower number, tried again after a good run
  const SLOW_PAGE = 30000; // a good laptop took up to 23 s with three loading together
  const QUICK_PAGE = 15000;
  const pace = { n: 3, on: false, loads: 0, slowest: 0, dropped: false };
  function savedPace() {
    try {
      const v = JSON.parse(localStorage.getItem(PACE_KEY) || "null");
      if (v && v.n >= 1 && v.n < WORKERS && Date.now() - v.at < 7 * 86400000) return Math.floor(v.n);
    } catch (e) {}
    return 0;
  }
  function savePace(n) {
    try {
      if (n >= WORKERS) localStorage.removeItem(PACE_KEY);
      else localStorage.setItem(PACE_KEY, JSON.stringify({ n, at: Date.now() }));
    } catch (e) {}
  }
  function paceStart() {
    let n = savedPace() || WORKERS;
    // The look-ups page loaded on its own before the run (under 3 s on a good laptop).
    if (lkMs >= 18000) n = 1;
    else if (lkMs >= 9000) n = Math.min(n, 2);
    Object.assign(pace, { n, on: true, loads: 0, slowest: 0, dropped: false });
  }
  // was = how many at once when the page started loading, so pages loading together only
  // bring the number down by one between them. A very slow page goes straight to one.
  function slowPage(ms, was, limit) {
    if (!pace.on || ms < limit) return;
    const n = Math.max(1, Math.min(pace.n, ms >= limit * 2 ? 1 : was - 1));
    if (n === pace.n) return;
    pace.n = n;
    pace.dropped = true;
    savePace(n);
  }
  function pageTook(ms, was) {
    if (!pace.on) return;
    pace.loads++;
    pace.slowest = Math.max(pace.slowest, ms);
    slowPage(ms, was, SLOW_PAGE);
  }
  function paceEnd() {
    const n = savedPace();
    if (n && !pace.dropped && pace.loads && pace.slowest < QUICK_PAGE) savePace(n + 1);
    pace.on = false;
  }

  // ---------- the hidden frame ----------

  // One hidden frame per worker (several orders are worked on at once, v0.17).
  const frames = [];
  function getFrame(slot) {
    slot = slot || 0;
    if (frames[slot] && document.body.contains(frames[slot])) return frames[slot];
    const f = document.createElement("iframe");
    f.id = "nsh-ship-frame-" + slot;
    f.style.cssText = "position:fixed;left:0;top:0;width:1280px;height:900px;border:0;opacity:0;pointer-events:none;z-index:-1";
    document.body.appendChild(f);
    frames[slot] = f;
    return f;
  }

  // Resolves once the frame's next page has loaded and its scripts are up.
  // skip (optional): true = this load isn't the page being waited for, keep waiting.
  // The promise has cancel(): stop waiting (it then never settles).
  // took (optional): told how long the load took, or the whole wait if it never came.
  function nextLoad(timeout, what, slot, skip, took) {
    const f = getFrame(slot);
    let cancel = () => {};
    const began = Date.now();
    const promise = new Promise((resolve, reject) => {
      let stopped = false;
      const timer = setTimeout(() => {
        f.removeEventListener("load", onLoad);
        if (took) took(Date.now() - began);
        reject(new Error("NetSuite took too long to load " + (what || "the page")));
      }, timeout || 60000);
      const onLoad = async () => {
        if (skip && skip()) return;
        clearTimeout(timer);
        f.removeEventListener("load", onLoad);
        if (took) took(Date.now() - began);
        try {
          const w = f.contentWindow;
          for (let i = 0; i < 40 && !stopped && !(w.document.readyState === "complete" && w.nlapiGetFieldValue); i++) await sleep(250);
          if (stopped) return;
          await sleep(800); // page init scripts
          resolve(w);
        } catch (e) {
          // Chrome's own "can't reach this site" page can't be read; without this the order hung.
          reject(new Error("the browser couldn't load " + (what || "the page")));
        }
      };
      cancel = () => {
        stopped = true;
        clearTimeout(timer);
        f.removeEventListener("load", onLoad);
      };
      f.addEventListener("load", onLoad);
    });
    promise.cancel = cancel;
    return promise;
  }

  async function openPage(url, what, slot) {
    const f = getFrame(slot);
    // The page being left may still be loading (7/12/2026): its load, or a blank page's,
    // isn't the one asked for.
    let old = null;
    try {
      old = f.contentWindow.document;
    } catch (e) {}
    const was = pace.n;
    const isOld = () => {
      try {
        const w = f.contentWindow;
        return (old && w.document === old) || w.location.href === "about:blank";
      } catch (e) {
        return false;
      }
    };
    const loaded = nextLoad(PAGE_WAIT, what, slot, isOld, (ms) => pageTook(ms, was));
    f.src = url;
    return loaded;
  }

  // NetSuite finishes setting an edit page up a second or more after it loads (longer on a slow
  // PC, and up to a minute while this tab is hidden), so nothing is changed before that
  // (7/12/2026). After 2 min it carries on regardless.
  async function formReady(w) {
    const until = Date.now() + 120000;
    const giveUp = Date.now() + 2000; // a page without NetSuite's form tool
    while (Date.now() < until) {
      let has = false;
      try {
        has = !!(w.NS && w.NS.form && w.NS.form.isInited);
        if (has && w.NS.form.isInited()) return true;
      } catch (e) {}
      if (!has && Date.now() > giveUp) return false;
      await sleep(200);
    }
    return false;
  }

  // Ready Freight fills in the carrier just after its service, on NetSuite's timers, which Chrome
  // holds back while this tab is hidden. Never Save in between: wait for it, 75 s at most.
  async function carrierFilled(w) {
    const text = (f) => {
      try {
        return w.nlapiGetFieldText(f) || "";
      } catch (e) {
        return "";
      }
    };
    const until = Date.now() + 75000;
    while (text("custbodyrsc_freight_carrier_service") && !text("custbodyrsc_freight_carrier") && Date.now() < until) await sleep(250);
  }

  // The item fulfilment's label link and Bill address, read without loading the page in the
  // frame (7/12/2026: every page load runs about 8 MB of scripts). Anything missing comes
  // back "", and the caller opens the page as before.
  const labelLink = (doc) => [...doc.querySelectorAll("a")].find((a) => a.textContent.trim() === "Download Labels");
  async function readFulfilment(ifId, soId) {
    const out = { label: "", billUrl: "" };
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 20000);
    try {
      const resp = await fetch("/app/accounting/transactions/itemship.nl?id=" + encodeURIComponent(ifId), { credentials: "include", cache: "no-store", signal: stop.signal });
      if (!resp.ok) return out;
      const doc = new DOMParser().parseFromString(await resp.text(), "text/html");
      const link = labelLink(doc);
      out.label = (link && link.getAttribute("href")) || "";
      const bill = button({ document: doc }, "Bill");
      const url = bill ? billUrlOf(bill) : "";
      // Only a Bill address for exactly this order and fulfilment.
      const q = new URLSearchParams(url.split("?")[1] || "");
      if (q.get("id") === String(soId) && q.get("itemship") === String(ifId) && q.get("transform") === "salesord") out.billUrl = url;
    } catch (e) {
    } finally {
      clearTimeout(timer);
    }
    return out;
  }
  function billUrlOf(bill) {
    const m = String(bill.getAttribute("onclick") || "").match(/'(\/app\/accounting\/transactions\/custinvc\.nl[^']*)'/);
    return m ? m[1] : "";
  }

  // Catch the page's alerts and confirms (they'd block the run otherwise).
  function catchDialogs(w) {
    const said = [];
    w.alert = (m) => said.push(String(m));
    w.confirm = (m) => {
      said.push(String(m));
      return false; // say no to anything unexpected; the order is flagged
    };
    return said;
  }

  // Red/orange message boxes NetSuite and Ready Freight show on the page.
  const MESSAGE_BOXES = ".uir-alert-box, .uir-message-error, .uir-message-warning, .x-window, .uir-message-popup";
  // Put away before saving again, or the old message would count against the new Save (7/12/2026).
  function hideMessages(w) {
    [...w.document.querySelectorAll(MESSAGE_BOXES)].forEach((e) => e.style && e.style.setProperty("display", "none", "important"));
  }
  function pageMessages(w) {
    return [...w.document.querySelectorAll(MESSAGE_BOXES)]
      .filter((e) => e.offsetParent !== null)
      .map((e) => e.innerText.replace(/\s+/g, " ").trim())
      // NetSuite's green "Confirmation ... successfully Saved" box isn't an error.
      .filter((t) => t && !/^Confirmation\b|successfully (saved|voided)|has been voided/i.test(t));
  }

  function leavePage(w) {
    try {
      w.setWindowChanged(w, false);
    } catch (e) {}
    try {
      w.NS.form.setChanged(false);
    } catch (e) {}
    w.onbeforeunload = null;
  }

  function button(w, label) {
    return [...w.document.querySelectorAll("input[type=button],input[type=submit],button")].find((b) => (b.value || b.textContent || "").trim() === label);
  }

  // Package type and weight for a row: its courier's (Settings), else the usual. Store orders
  // without a courier cell use the CHILL courier's (4/12/2026).
  function pkgFor(row, kind) {
    const rules = row.courierMethods || COURIERS[row.courier] || COURIERS.CHILL;
    return (rules && rules[kind]) || PKG[kind];
  }
  // Ready Freight package types, for the Settings page's package boxes (content.js copies it).
  function packageTypes() {
    try {
      const list = (search("customrecordrsc_freight_packagetype", [["isinactive", "is", "F"]], [col("name").setSort()]) || []).map((r) => ({ id: r.getId(), name: String(r.getValue("name")).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&") }));
      if (list.length) localStorage.setItem("nshPkgTypeList", JSON.stringify(list));
      return list;
    } catch (e) {
      return [];
    }
  }

  // Ready Freight's own Quick Add: open its popup code, but hand the values
  // straight to the page the way the popup's Submit does.
  async function quickAdd(w, pkg, qty, replace) {
    const ctx = "/SuiteBundles/Bundle 311355/RSC_ReadyFreight_C_IF_Buttons";
    const getMod = () => new Promise((res, rej) => w.require.config({ context: ctx })([ctx], res, rej));
    // NetSuite's script loader can give up on a slow PC: ask once more before failing.
    const mod = await getMod().catch(() => sleep(3000).then(getMod));
    const d = w.nlapiLookupField("customrecordrsc_freight_packagetype", pkg.type, ["custrecordrsc_freight_pkgtype_length", "custrecordrsc_freight_pkgtype_width", "custrecordrsc_freight_pkgtype_height"]);
    const fake = { focus() {}, close() {} };
    const realOpen = w.open;
    w.open = () => fake;
    try {
      mod.RSC_ReadyFreight_C_IF_displayQuickAddPopup();
    } finally {
      w.open = realOpen;
    }
    if (typeof fake.callback !== "function") throw new Error("Ready Freight Quick Add didn't start");
    fake.callback({
      freightPackage: {
        pkgType: pkg.type,
        weight: pkg.kg,
        length: d.custrecordrsc_freight_pkgtype_length,
        width: d.custrecordrsc_freight_pkgtype_width,
        height: d.custrecordrsc_freight_pkgtype_height,
        containsDG: false,
        dgClass: "",
      },
      quantity: qty,
      replaceExistingPackages: replace,
    });
    for (let i = 0; i < 80; i++) {
      await sleep(250);
      if (countPackages(w, pkg.type) >= qty) return;
      if (i >= 19 && pageMessages(w).length) break; // refused
    }
    // Ready Freight refused it (e.g. a size or weight limit for the carrier): pass its message on.
    const msg = pageMessages(w).join(" ");
    if (msg) throw step("Shipping", "Ready Freight: " + msg.replace(/^.*?:\s*/, "").slice(0, 250));
  }
  function countPackages(w, type) {
    const n = w.nlapiGetLineItemCount("custpage_rfpackages");
    let c = 0;
    for (let i = 1; i <= n; i++) if (!type || w.nlapiGetLineItemValue("custpage_rfpackages", "custpage_rfpkgtype", i) === type) c++;
    return c;
  }

  // ---------- printing ----------

  async function fetchPdf(url) {
    const resp = await fetch(url, { credentials: "include" });
    if (!resp.ok) throw new Error("NetSuite answered " + resp.status);
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (String.fromCharCode(...bytes.slice(0, 5)) !== "%PDF-") throw new Error("didn't get a PDF");
    return bytes;
  }

  function toDataUrl(bytes) {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return "data:application/pdf;base64," + btoa(bin);
  }

  // Through content.js to background.js. msg: {name, dataUrl} or {name, url}.
  // 3/12/2026: when the plugin reloads (an update) a NetSuite page that was already open can't
  // reach it any more. Billing then fell back to a pop-up, which Chrome blocked, and the message
  // blamed pop-ups. Now it's checked before a run and named plainly if it happens mid-run.
  const LOST_PLUGIN = "the plugin was updated while this page was open, so the page can't reach it. Refresh the page, then Restore it and Retry Failed";
  function toExtension(type, msg, timeout) {
    return new Promise((resolve) => {
      const id = Date.now() + "-" + Math.random();
      const done = (res) => {
        window.removeEventListener("message", onMsg);
        clearTimeout(timer);
        resolve(res);
      };
      const onMsg = (e) => {
        if (e.source === window && e.data && e.data.type === type + "-result" && e.data.id === id) {
          const res = Object.assign({}, e.data);
          if (!res.ok && /was reloaded|context invalidated|receiving end does not exist/i.test(String(res.error || ""))) Object.assign(res, { noAnswer: true, error: LOST_PLUGIN });
          done(res);
        }
      };
      const timer = setTimeout(() => done({ ok: false, noAnswer: true, error: LOST_PLUGIN }), timeout || 60000);
      window.addEventListener("message", onMsg);
      window.postMessage(Object.assign({ type: type + "-send", id }, msg), location.origin);
    });
  }
  async function autoPrint(bytes, name) {
    const res = await toExtension("nsh-autoprint", { name, dataUrl: toDataUrl(bytes) });
    if (res.noAnswer) throw new Error(LOST_PLUGIN);
    if (!res.ok) throw new Error("AutoPrint: " + res.error);
  }
  async function autoPrintUrl(url, name) {
    const res = await toExtension("nsh-autoprint-url", { name, url });
    if (res.noAnswer) throw new Error(LOST_PLUGIN);
    if (!res.ok) throw new Error("AutoPrint: " + res.error);
  }

  // ---------- manual print: two PDFs at the end ----------

  let manualPdfs = null;
  async function mergeForManual(jobs) {
    const P = window.PDFLib;
    const out = { labels: null, papers: null, missed: [] };
    const groups = { labels: jobs.filter((j) => /^Labels_/.test(j.name)), papers: jobs.filter((j) => !/^Labels_/.test(j.name)) };
    for (const k of Object.keys(groups)) {
      if (!groups[k].length) continue;
      const doc = await P.PDFDocument.create();
      let n = 0;
      for (const j of groups[k]) {
        try {
          const bytes = j.bytes || (await fetchPdf(j.url));
          const src = await P.PDFDocument.load(bytes);
          (await doc.copyPages(src, src.getPageIndices())).forEach((pg) => doc.addPage(pg));
          n++;
        } catch (e) {
          out.missed.push(j.name);
        }
      }
      // Plain layout, so AutoPrint can read the page size when it's sent with the toolbar icon: without
      // it the labels went to the page printer (24/12/2026). The title becomes the file name.
      if (k === "labels") doc.setTitle("Labels");
      if (n) out[k] = { url: URL.createObjectURL(new Blob([await doc.save({ useObjectStreams: false })], { type: "application/pdf" })), count: n };
    }
    return out;
  }

  // ---------- printing in pasted order ----------

  const WORKERS = Math.min(3, Math.max(1, Number(setting("workers", 3)) || 3)); // orders worked on at once (Settings)
  // Each order collects its PDFs here as it goes ({bytes, name} or {url, name}).
  function queuePrint(p, job) {
    (p.prints = p.prints || []).push(job);
  }
  // Send queued paperwork in pasted order: stop at the first order that isn't finished.
  // Failed orders are skipped (their paperwork waits for Retry Failed).
  // One flush at a time; each call waits for the one before it.
  let printChain = Promise.resolve();
  function flushPrints(work, draw, title, send) {
    const sendJob = send || ((job) => (job.bytes ? autoPrint(job.bytes, job.name) : autoPrintUrl(job.url, job.name)));
    printChain = printChain.then(async () => {
      for (const p of work) {
        if (!p.finished) break;
        // A failed order's paperwork is held back, so a half-done order never prints out of
        // step with the rest; it all prints together once Retry Failed finishes it.
        if (p.result === "failed") continue;
        const jobs = p.prints || [];
        p.printedCount = p.printedCount || 0;
        while (p.printedCount < jobs.length) {
          const job = jobs[p.printedCount++];
          try {
            await sendJob(job);
          } catch (err) {
            p.printError = (p.printError ? p.printError + "; " : "") + job.name + ": " + err.message;
            p.note = (p.note || "") + " (didn't print: " + job.name + ")";
            if (draw) draw(title());
          }
        }
      }
    });
    return printChain;
  }

  // Small "CONNOTE:" + larger number, top left above the logo (same as the Auto Print button).
  async function stampConnote(bytes, connote) {
    const P = window.PDFLib;
    const doc = await P.PDFDocument.load(bytes);
    const font = await doc.embedFont(P.StandardFonts.HelveticaBold);
    const page = doc.getPage(0);
    const { height } = page.getSize();
    const label = "CONNOTE: ";
    page.drawText(label, { x: 40, y: height - 52, size: 8, font });
    page.drawText(connote, { x: 40 + font.widthOfTextAtSize(label, 8), y: height - 52, size: 15, font });
    return doc.save({ useObjectStreams: false });
  }

  const invoicePdfUrl = (id) =>
    "/app/accounting/print/hotprint.nl?regular=T&sethotprinter=T&formnumber=" + INVOICE_FORM + "&trantype=custinvc&id=" + encodeURIComponent(id) + "&label=Invoice&printtype=transaction";
  // Packing slips: the template's overlapping placeholder text is tidied (lib/packingslip-fix.js);
  // if that ever fails, the slip prints as NetSuite made it.
  async function tidySlip(bytes) {
    if (!setting("tidy", true)) return bytes;
    try {
      return (window.nshFixPackingSlip && (await window.nshFixPackingSlip(bytes))) || bytes;
    } catch (e) {
      console.warn("[NetSuite Helper] packing slip tidy skipped", e);
      return bytes;
    }
  }
  const packingSlipUrl = (soId, ifId, orgType) =>
    "/app/accounting/print/hotprint.nl?regular=T&sethotprinter=T&id=" + encodeURIComponent(soId) + "&label=Packing%20Slip&printtype=packingslip&trantype=itemship&orgtrantype=" + (orgType || "SalesOrd") + "&auxtrans=" + encodeURIComponent(ifId);

  // ---------- address state (Aus Post Express fix) ----------

  const STATE_FULL = {
    VICTORIA: "VIC", "NEW SOUTH WALES": "NSW", QUEENSLAND: "QLD", "WESTERN AUSTRALIA": "WA", "SOUTH AUSTRALIA": "SA",
    TASMANIA: "TAS", "AUSTRALIAN CAPITAL TERRITORY": "ACT", "NORTHERN TERRITORY": "NT",
  };
  // Australian postcode -> state code ("" if unknown).
  function stateFromPostcode(zip) {
    const n = Number(String(zip || "").trim());
    if (!/^\d{3,4}$/.test(String(zip || "").trim())) return "";
    if ((n >= 200 && n <= 299) || (n >= 2600 && n <= 2618) || (n >= 2900 && n <= 2920)) return "ACT";
    if (n >= 800 && n <= 999) return "NT";
    if (n >= 1000 && n <= 2999) return "NSW";
    if ((n >= 3000 && n <= 3999) || (n >= 8000 && n <= 8999)) return "VIC";
    if ((n >= 4000 && n <= 4999) || (n >= 9000 && n <= 9999)) return "QLD";
    if (n >= 5000 && n <= 5999) return "SA";
    if (n >= 6000 && n <= 6999) return "WA";
    if (n >= 7000 && n <= 7999) return "TAS";
    return "";
  }
  function stateCodeOf(state) {
    const up = String(state || "").trim().toUpperCase();
    return STATES.includes(up) ? up : STATE_FULL[up] || "";
  }
  // True when the state isn't stored as a proper code, or disagrees with the postcode.
  function badState(state, zip) {
    const s = String(state || "").trim();
    if (!STATES.includes(s)) return true;
    const byZip = stateFromPostcode(zip);
    return !!byZip && byZip !== s;
  }
  // On an item fulfilment edit page: set the ship-to state to its code. Returns
  // "Victoria → VIC" when changed, "" when it was already right.
  // ---------- suburb / postcode against Ready Freight's Chill list ----------
  // 24/11/2026: fix a suburb/postcode that doesn't match Chill's list (the
  // "Ready Freight Suburbs Chill" search, record customrecordrsc_freight_sortcode_chill),
  // the fix SOP 4 does by hand. The list writes "St" for Saint and "Mount" in full, and
  // one postcode can cover several suburbs.
  //   valid pair            -> fine (use the list's spelling if only that differs)
  //   suburb with 1 postcode in the state, postcode wrong -> correct the postcode
  //   anything unclear      -> stop before Save and show the closest options
  const CHILL_TYPE = "customrecordrsc_freight_sortcode_chill";
  const CHILL_SUBURB = "custrecordrsc_freight_sort_chi_suburb";
  const CHILL_STATE = "custrecordrsc_freight_sort_chi_state";
  const CHILL_POSTCODE = "custrecordrsc_freight_sort_chi_postcode";
  const CHILL_ZONE = "custrecordrsc_freight_sort_chi_zone";
  const CHILL_TENANCY = "custrecordrsc_freight_sort_chi_tenancy";
  function chillFind(field, value) {
    const f = field === "postcode" ? CHILL_POSTCODE : CHILL_SUBURB;
    return search(CHILL_TYPE, [[f, "is", value]], [col(CHILL_SUBURB), col(CHILL_STATE), col(CHILL_POSTCODE), col(CHILL_ZONE), col(CHILL_TENANCY)]).map((r) => ({
      suburb: r.getValue(CHILL_SUBURB),
      state: r.getValue(CHILL_STATE),
      postcode: r.getValue(CHILL_POSTCODE),
      area: (r.getText(CHILL_ZONE) || r.getValue(CHILL_ZONE) || "") + "|" + (r.getText(CHILL_TENANCY) || r.getValue(CHILL_TENANCY) || ""),
    }));
  }
  const WORD_FIX = { SAINT: "ST", MT: "MOUNT", PT: "POINT", STH: "SOUTH", NTH: "NORTH", HTS: "HEIGHTS", PK: "PARK" };
  const suburbKey = (s) =>
    String(s || "")
      .toUpperCase()
      .replace(/[^A-Z0-9 ]/g, " ")
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => WORD_FIX[w] || w)
      .join(" ");
  // street: the address lines and addressee, for the airport rule below.
  function chillCheck(city, zip, state, find, street) {
    if (!city || !zip) return { stop: "the address has no " + (city ? "postcode" : "suburb") + ". Fix the address by hand" };
    const key = suburbKey(city);
    const byPostcode = find("postcode", zip);
    const pair = byPostcode.find((r) => suburbKey(r.suburb) === key);
    // Capitals alone don't matter (the list matches either way): only reword real
    // spelling differences like Mt -> Mount or Saint -> St.
    const sameWords = (a, b) => String(a).toUpperCase().replace(/\s+/g, " ").trim() === String(b).toUpperCase().replace(/\s+/g, " ").trim();
    if (pair) return sameWords(pair.suburb, city) ? { city } : { city: pair.suburb };
    // Airports (21/12/2026, e.g. "T2 Landside Loading Dock, Arrivals Drive, MELBOURNE 3045"): an
    // address at a terminal whose postcode has one "... Airport" suburb on the list gets that
    // suburb, even though the city's own suburb is in another zone.
    if (/\bairport\b|\bterminal\b|\bT[1-4]\b|\barrivals?\b|\bdepartures?\b/i.test(String(street || ""))) {
      const air = find("postcode", zip).filter((r) => (!state || r.state === state) && /\bairport\s*$/i.test(r.suburb));
      if (air.length === 1) return { city: air[0].suburb };
    }
    // The suburb as written, and as the list would write it (Mt -> Mount, Saint -> St).
    const tries = [...new Set([city, key.replace(/\b\w+/g, (w) => w[0] + w.slice(1).toLowerCase())])];
    let bySuburb = [];
    tries.forEach((t) => (bySuburb = bySuburb.concat(find("suburb", t))));
    bySuburb = bySuburb.filter((r, i, a) => suburbKey(r.suburb) === key && a.findIndex((x) => x.postcode === r.postcode && x.suburb === r.suburb) === i);
    const inState = state ? bySuburb.filter((r) => r.state === state) : bySuburb;
    const postcodeSuburbs = state ? byPostcode.filter((r) => r.state === state) : byPostcode;
    const fmt = (r) => r.suburb + " " + r.state + " " + r.postcode;
    const stop = (why, options) => ({
      stop: why + (options.length ? ". " + [...new Set(options)].join(", ") : "") + ". Fix the address by hand, then Retry",
    });

    // Works both ways (24/11/2026: often the postcode is right and the suburb
    // wrong, sometimes a neighbouring suburb, e.g. North Ryde 2138 needed Rhodes).
    // Each list entry has a zone + tenancy (e.g. Metro Area 1 / NSW). When everything
    // involved is in the same zone, Chill treats it the same, so the postcode wins and
    // the suburb is taken from it: the clear best spelling match, else the first.
    const oneArea = (rows) => rows.length > 0 && rows.every((r) => r.area && r.area !== "|" && r.area === rows[0].area);
    const suburbFromPostcode = () => {
      if (postcodeSuburbs.length === 1) return postcodeSuburbs[0].suburb;
      const scored = postcodeSuburbs.map((r) => ({ r, score: likeness(key, suburbKey(r.suburb)) })).sort((a, b) => b.score - a.score);
      const next = scored[1] ? scored[1].score : 0;
      if (scored[0].score >= 0.75 && scored[0].score - next >= 0.15) return scored[0].r.suburb;
      return oneArea(postcodeSuburbs) ? postcodeSuburbs.map((r) => r.suburb).sort()[0] : null;
    };
    // Both on the list, just not together.
    if (inState.length && postcodeSuburbs.length) {
      const pick = oneArea(inState.concat(postcodeSuburbs)) && suburbFromPostcode();
      if (pick) return { city: pick };
      return stop(
        "suburb " + city + " and postcode " + zip + " don't go together on Chill's list. Either fix the postcode (" + inState.map(fmt).join(", ") +
          ") or the suburb (" + postcodeSuburbs.map(fmt).join(", ") + ")",
        []
      );
    }
    // Only the suburb is on the list: the postcode is wrong. Fix it if the suburb has one.
    if (inState.length) {
      const postcodes = [...new Set(inState.map((r) => r.postcode))];
      if (postcodes.length === 1) return { city: inState[0].suburb, zip: postcodes[0] };
      return stop("suburb " + city + " has more than one postcode on Chill's list. Closest:", inState.map(fmt));
    }
    // Only the postcode is on the list: the suburb is wrong.
    if (postcodeSuburbs.length) {
      const pick = suburbFromPostcode();
      if (pick) return { city: pick };
      return stop("suburb " + city + " isn't on Chill's list for postcode " + zip + ". Suburbs for " + zip + ":", postcodeSuburbs.map(fmt));
    }
    return stop("suburb " + city + " / postcode " + zip + " isn't on Chill's list" + (bySuburb.length ? ". Closest:" : ""), bySuburb.map(fmt));
  }
  // How alike two suburb names are, 0..1 (edit distance), e.g. DANDENONG STH vs DANDENONG SOUTH.
  function likeness(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++)
      for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return 1 - d[a.length][b.length] / Math.max(a.length, b.length);
  }

  // The address subrecord isn't ready straight after the page loads (NetSuite throws
  // SSS_INVALID_FIELD_ON_SUBRECORD_OPERATION), so wait and try again a few times.
  // Ready Freight swaps the method (e.g. to Australia Post Express Post) when it can't use the
  // courier for the address. Put ours back once; if it won't stay, stop and say why, instead of
  // Aus Post's size and weight errors on Save (4/12/2026).
  async function keepMethod(w, p, where) {
    if (w.nlapiGetFieldValue("shipmethod") === p.method.id) return;
    const was = w.nlapiGetFieldText("shipmethod") || "another method";
    w.nlapiSetFieldValue("shipmethod", p.method.id);
    await sleep(2000);
    await carrierFilled(w);
    if (w.nlapiGetFieldValue("shipmethod") !== p.method.id)
      throw step(where, "Ready Freight changed the method to " + was + ", which usually means it can't use " + p.method.name + " for this address. Check the address (SOP 3)");
  }
  // The state and the postcode disagree (9/12/2026, e.g. North Sydney VIC 2060): when the suburb
  // goes with that postcode on the list, two of the three agree and the state is the mistake.
  // Returns the right state, or "" when it isn't clear (e.g. Melbourne VIC 2000).
  function rightState(city, zip, state, find) {
    const byZip = stateFromPostcode(zip);
    const was = stateCodeOf(state);
    if (!city || !byZip || !was || was === byZip) return "";
    const pair = find("postcode", String(zip).trim()).filter((r) => suburbKey(r.suburb) === suburbKey(city));
    return pair.length && pair.every((r) => stateCodeOf(r.state) === byZip) ? byZip : "";
  }
  // The row follows a corrected state: sleeve code and the STATE cell for Copy Rows.
  function useState(row, was, now) {
    if (row.state !== was) return;
    row.state = now;
    const at = row.cells.findIndex((c) => c.trim().toUpperCase() === was);
    if (at >= 0) row.cells[at] = now;
  }
  async function fixStateWhenReady(w, where, keepLine3, chill, startrack) {
    for (let i = 0; ; i++) {
      try {
        return fixState(w, where, keepLine3, chill, startrack);
      } catch (err) {
        if (err && err.where) throw err; // a real address problem
        if (i >= 8) throw err;
        await sleep(1000);
      }
    }
  }
  // StarTrack takes at most 40 characters in Addressee and Attention ('"Attention" exceeds the
  // maximum length of 40 characters for StarTrack', 30/11/2026). Both are cut to the last
  // whole word that fits.
  // Freeway takes 32 ('"Attention" exceeds the maximum length of 32 characters for Freeway',
  // 4/12/2026). Any other courier's limit is read from that message and fixed on Save.
  const ST_MAX = 40;
  const NAME_MAX = { STE: 40, STP: 40, FW: 32 };
  const nameMax = (courier) => NAME_MAX[courier] || 0;
  function shortName(text, max) {
    const n = Number(max) || ST_MAX;
    const t = String(text || "").trim();
    if (t.length <= n) return t;
    const cut = t.slice(0, n + 1);
    const space = cut.lastIndexOf(" ");
    return (space > 10 ? cut.slice(0, space) : t.slice(0, n)).replace(/[\s\-,:;&+.]+$/, "");
  }
  // Attention and Addressee cut to max; returns what changed (the subrecord is committed).
  function shortenNames(w, max) {
    const s = w.nlapiEditSubrecord("shippingaddress");
    if (!s) return [];
    const changes = [];
    ["attention", "addressee"].forEach((f) => {
      const v = String(s.getFieldValue(f) || "").trim();
      if (v.length > max) {
        const short = shortName(v, max);
        s.setFieldValue(f, short);
        changes.push(f + ' "' + v + '" → "' + short + '"');
      }
    });
    if (changes.length) s.commit();
    else s.cancel();
    return changes;
  }
  // ---------- fields too long for the courier (7/12/2026) ----------
  // Ready Freight refuses the Save when a field is longer than the courier takes ("The delivery
  // instructions length (103) exceeds the maximum (75)"). Its limits sit on each carrier's
  // connector record, so they're read once per page and everything is made to fit before Save.
  // These are the numbers as of 7/12/2026, used if they can't be read. 0 = no limit.
  const INSTRUCTIONS = "custbodyrsc_freight_deliveryinstr";
  const LIMIT_FIELDS = { addressee: "addresseemax", attention: "attentionmax", line: "addressmaxlen", phone: "phonemaxlen", instructions: "spinmaxlen" };
  const LIMITS = {
    1: { addressee: 40, attention: 40, line: 40, phone: 20, instructions: 128 }, // Australia Post
    5: { addressee: 50, attention: 64, line: 128, phone: 20, instructions: 250 }, // Chill
    7: { addressee: 40, attention: 40, line: 40, phone: 10, instructions: 75 }, // StarTrack
    9: { addressee: 32, attention: 32, line: 96, phone: 30, instructions: 128 }, // Freeway
  };
  let limitsRead = false;
  function limitsOf(carrierId) {
    if (!limitsRead) {
      limitsRead = true;
      try {
        const join = "custrecordrsc_freight_carrier_connector";
        const keys = Object.keys(LIMIT_FIELDS);
        const name = (k) => "custrecordrsc_freight_conn_" + LIMIT_FIELDS[k];
        search("customrecordrsc_freight_carrier", null, keys.map((k) => col(name(k), join))).forEach((r) => {
          const l = {};
          keys.forEach((k) => (l[k] = Number(r.getValue(name(k), join)) || 0));
          if (keys.some((k) => l[k])) LIMITS[r.getId()] = l;
        });
      } catch (err) {
        console.warn("[NetSuite Helper] carrier limits", err);
      }
    }
    return LIMITS[carrierId] || null;
  }
  // The same number written shorter: "+61 2 9999 9999" = "0299999999". With words or a second
  // number in the box, the first whole number. Anything unclear is left as it is.
  function fitPhone(text, max) {
    const t = String(text || "").trim().replace(/(\d)\.(?=\d)/g, "$1 ");
    if (!t || ((!max || t.length <= max) && !/[^0-9() +-]/.test(t))) return t;
    const found = (t.match(/\+?[\d(][\d() -]*/g) || []).map((x) => x.trim()).find((x) => x.replace(/\D/g, "").length >= 8);
    if (!found) return t;
    let d = found.replace(/\D/g, "");
    if (/^\(?\+/.test(found) && !d.startsWith("61")) return t; // overseas
    if (/^61\d{9}$/.test(d)) d = "0" + d.slice(2);
    else if (/^610\d{9}$/.test(d)) d = d.slice(2);
    return d.length <= 10 && (!max || d.length <= max) ? d : t;
  }
  // Two street lines shared out again so both fit, every word kept. null = fine, or can't fit.
  function fitLines(one, two, max) {
    const a = String(one || "").trim();
    const b = String(two || "").trim();
    if (!max || (a.length <= max && b.length <= max)) return null;
    const out = [""];
    for (const word of (a + " " + b).split(/\s+/).filter(Boolean)) {
      const last = out[out.length - 1];
      if (!last) out[out.length - 1] = word;
      else if (last.length + 1 + word.length <= max) out[out.length - 1] = last + " " + word;
      else out.push(word);
    }
    return out.length <= 2 && out.every((l) => l.length <= max) ? [out[0], out[1] || ""] : null;
  }
  // Delivery instructions: extra spaces go first, then the end is cut at a whole word.
  function fitInstructions(w, max) {
    const v = String(w.nlapiGetFieldValue(INSTRUCTIONS) || "");
    if (!max || v.length <= max) return "";
    const tidy = v.replace(/\s+/g, " ").trim();
    const short = tidy.length <= max ? tidy : shortName(tidy, max);
    w.nlapiSetFieldValue(INSTRUCTIONS, short);
    return tidy === short ? "" : 'instructions "' + tidy + '" → "' + short + '"';
  }
  // After the method is set, so Ready Freight has filled in the carrier. Returns what changed.
  // If the address can't be edited here, Save still says what's wrong, as before.
  async function fitToCourier(w) {
    const max = limitsOf(w.nlapiGetFieldValue("custbodyrsc_freight_carrier"));
    if (!max) return "";
    const changes = [];
    let s = null;
    try {
      s = w.nlapiEditSubrecord("shippingaddress");
      const get = (f) => String((s && s.getFieldValue(f)) || "").trim();
      const set = (f, label, to) => {
        const was = get(f);
        if (was === to) return;
        s.setFieldValue(f, to);
        changes.push(label + ' "' + was + '" → "' + to + '"');
      };
      if (s) {
        ["attention", "addressee"].forEach((f) => max[f] && get(f).length > max[f] && set(f, f, shortName(get(f), max[f])));
        set("addrphone", "phone", fitPhone(get("addrphone"), max.phone));
        const lines = fitLines(get("addr1"), get("addr2"), max.line);
        if (lines) {
          set("addr1", "address line 1", lines[0]);
          set("addr2", "address line 2", lines[1]);
        }
        if (changes.length) s.commit();
        else s.cancel();
      }
    } catch (err) {
      console.warn("[NetSuite Helper] fit to courier", err);
      changes.length = 0;
      try {
        s && s.cancel();
      } catch (e) {}
    }
    if (changes.length) {
      await sleep(1500);
      await carrierFilled(w);
    }
    const ins = fitInstructions(w, max.instructions);
    if (ins) changes.push(ins);
    return changes.join(", ");
  }
  // Also removes a third street line (23/11/2026): the couriers take two
  // ("number of address lines entered (3) exceeds the selected carrier maximum (2)").
  function fixState(w, where, keepLine3, chill, startrack) {
    const s = w.nlapiEditSubrecord("shippingaddress");
    if (!s) return "";
    const country = s.getFieldValue("country") || "AU";
    const state = String(s.getFieldValue("state") || "").trim();
    let zip = String(s.getFieldValue("zip") || "").trim();
    const city = String(s.getFieldValue("city") || "").trim();
    const line3 = String(s.getFieldValue("addr3") || "").trim();
    const changes = [];
    let code = "";
    if (country === "AU" && badState(state, zip)) {
      const byName = stateCodeOf(state);
      const byZip = stateFromPostcode(zip);
      const right = byName && byZip && byName !== byZip ? rightState(city, zip, state, chillFind) : "";
      if (right) w.__nshState = { was: byName, now: right };
      if (byName && byZip && byName !== byZip && !right) {
        s.cancel();
        throw step(where, "the address says " + state + " but postcode " + zip + " is in " + byZip + ". Fix the address by hand");
      }
      code = right || byName || byZip;
      if (!code) {
        s.cancel();
        throw step(where, 'the address state "' + state + '" isn\'t a state, and postcode "' + zip + "\" doesn't say which. Fix the address by hand");
      }
      s.setFieldValue("state", code);
      changes.push((state || "(blank)") + " → " + code);
    }
    if (line3 && !keepLine3) {
      s.setFieldValue("addr3", "");
      changes.push('line 3 removed: "' + line3 + '"');
    }
    // Name length limit: true = StarTrack's 40 (older callers), or the courier's number.
    const maxLen = startrack === true ? ST_MAX : Number(startrack) || 0;
    if (maxLen) {
      const attention = String(s.getFieldValue("attention") || "").trim();
      if (attention.length > maxLen) {
        const short = shortName(attention, maxLen);
        s.setFieldValue("attention", short);
        changes.push('attention "' + attention + '" → "' + short + '"');
      }
      const addressee = String(s.getFieldValue("addressee") || "").trim();
      if (addressee.length > maxLen) {
        const short = shortName(addressee, maxLen);
        s.setFieldValue("addressee", short);
        changes.push('addressee "' + addressee + '" → "' + short + '"');
      }
    }
    // Chill orders: suburb + postcode must be a pair on Ready Freight's Chill list.
    if (chill && country === "AU") {
      const street = ["addressee", "addr1", "addr2", "addr3"].map((f) => s.getFieldValue(f) || "").join(" ");
      const res = chillCheck(city, zip, code || stateCodeOf(state) || stateFromPostcode(zip), chillFind, street);
      if (res.stop) {
        s.cancel();
        throw step(where, res.stop);
      }
      if (res.city && res.city !== city) {
        s.setFieldValue("city", res.city);
        changes.push("suburb " + city + " → " + res.city);
      }
      if (res.zip && res.zip !== zip) {
        s.setFieldValue("zip", res.zip);
        changes.push("postcode " + zip + " → " + res.zip);
        zip = res.zip;
      }
    }
    if (!changes.length) {
      s.cancel();
      return "";
    }
    s.commit();
    if (code && w.nlapiGetFieldValue("shipstate") !== code) throw step(where, "couldn't change the address state to " + code);
    return changes.join(", ");
  }

  // Carrier names as text; the connote as its value (a text lookup leaves free-text fields out).
  function carrierOf(ifId) {
    const c = w2f(lookupField("itemfulfillment", ifId, ["custbodyrsc_freight_carrier", "custbodyrsc_freight_carrier_service"], true));
    c.custbodyrsc_freight_carrier_consid = lookupField("itemfulfillment", ifId, "custbodyrsc_freight_carrier_consid") || "";
    return c;
  }
  const isAusPost = (rf) => /AUSTRALIA POST|EXPRESS POST|AUS POST/i.test(rf.custbodyrsc_freight_carrier + " " + rf.custbodyrsc_freight_carrier_service);
  function addressOf(ifId) {
    const r = search("itemfulfillment", [["internalid", "anyof", ifId], "AND", ["mainline", "is", "T"]], [col("shipstate"), col("shipzip"), col("shipcity")])[0];
    const a = { state: r ? r.getValue("shipstate") : "", zip: r ? r.getValue("shipzip") : "", city: r ? r.getValue("shipcity") : "" };
    a.text = [a.city, a.state, a.zip].filter(Boolean).join(" ");
    return a;
  }

  // Click Save on an item fulfilment edit page and check it really saved.
  // say (3/12/2026): progress messages while it waits for NetSuite to confirm, so the
  // table doesn't keep showing "Saving..." after the save has gone through.
  // quick (7/12/2026): only for a fulfilment that wasn't Shipped before this Save. Carries on
  // as soon as NetSuite has started the saved page AND says Shipped, without waiting for that
  // page to finish loading. Returns the page's load promise then, else null.
  function shippedEarly(oldDoc, ifId, slot) {
    let stopped = false;
    const promise = new Promise((resolve) => {
      (async () => {
        for (let i = 0, looks = 0; i < 480 && looks < 3 && !stopped; i++) {
          await sleep(250);
          if (stopped) return;
          let started = false;
          try {
            const now = getFrame(slot).contentWindow;
            started = now.document !== oldDoc && /\/itemship\.nl$/.test(now.location.pathname);
          } catch (e) {}
          if (!started) continue;
          looks++;
          try {
            if (lookupField("itemfulfillment", ifId, "statusref") === "shipped") return resolve("early");
          } catch (e) {}
          await sleep(1000);
        }
      })();
    });
    return { promise, stop: () => (stopped = true) };
  }
  async function saveFulfilment(w, ifId, where, slot, say, quick) {
    const tell = typeof say === "function" ? say : () => {};
    const said = catchDialogs(w);
    const saveBtn = w.document.getElementById("btn_multibutton_submitter") || w.document.getElementById("submitter");
    if (!saveBtn) throw step(where, "no Save button on the item fulfilment");
    const oldDoc = w.document;
    const loaded = nextLoad(SAVE_WAIT, "the saved item fulfilment", slot);
    loaded.catch(() => {});
    saveBtn.click();
    const early = quick ? shippedEarly(oldDoc, ifId, slot) : { promise: new Promise(() => {}), stop() {} };
    const res = await Promise.race([loaded.catch(() => null), early.promise, sleep(8000).then(() => null)]);
    if (res === "early") return { loaded };
    if (!res) {
      let msg = "";
      try {
        msg = said.concat(pageMessages(w)).join(" ");
      } catch (e) {}
      // A name too long for the courier: cut it to the length in the message and save again,
      // once (4/12/2026).
      const tooLong = msg && msg.match(/"(?:Attention|Addressee)" exceeds the maximum length of (\d+)/i);
      if (tooLong && !w.__nshNamesCut) {
        w.__nshNamesCut = true;
        let cut = [];
        try {
          cut = shortenNames(w, Number(tooLong[1]));
        } catch (e) {}
        if (cut.length) {
          early.stop();
          loaded.cancel();
          hideMessages(w);
          tell("Name too long for the courier, shortened: " + cut.join(", ") + ". Saving again...");
          return saveFulfilment(w, ifId, where, slot, say, quick);
        }
      }
      // The same for delivery instructions (7/12/2026), if they weren't made to fit before Save.
      const longIns = msg && msg.match(/delivery instructions length \(\d+\) exceeds the maximum \((\d+)\)/i);
      if (longIns && !w.__nshInsCut) {
        w.__nshInsCut = true;
        const cut = fitInstructions(w, Number(longIns[1]));
        if (String(w.nlapiGetFieldValue(INSTRUCTIONS) || "").length <= Number(longIns[1])) {
          early.stop();
          loaded.cancel();
          hideMessages(w);
          tell("Delivery instructions too long for the courier, shortened" + (cut ? ": " + cut : "") + ". Saving again...");
          return saveFulfilment(w, ifId, where, slot, say, quick);
        }
      }
      if (msg) {
        early.stop();
        leavePage(w);
        throw step(where, reason(msg));
      }
      try {
        if ((await Promise.race([loaded, early.promise])) === "early") return { loaded };
      } catch (e) {}
    }
    early.stop();
    // NetSuite decides, not the page address: after Save the saved fulfilment can
    // show at the edit address (that wrongly failed 6 good saves, 23/11/2026).
    // 27/11/2026: three good-looking saves weren't saved (done by hand after). With several
    // orders and billing tabs going at once NetSuite can be slow, so wait up to ~20 s, and if
    // the frame is still sitting on the edit form, press Save once more (safe: it isn't
    // shipped yet). If it still fails, say what the page shows instead of a bare "didn't save".
    const isShipped = async (tries) => {
      for (let i = 0; i < tries; i++) {
        try {
          if (lookupField("itemfulfillment", ifId, "statusref") === "shipped") return true;
        } catch (e) {}
        await sleep(2000);
      }
      return false;
    };
    tell("Checking NetSuite has it as Shipped...");
    let shipped = await isShipped(10);
    let fw = getFrame(slot).contentWindow;
    const stillEditing = (win) => {
      try {
        return !!(win.document.getElementById("btn_multibutton_submitter") || win.document.getElementById("submitter"));
      } catch (e) {
        return false;
      }
    };
    if (!shipped && stillEditing(fw) && !pageMessages(fw).length && !said.length) {
      tell("Not shipped yet, pressing Save again...");
      const again = nextLoad(SAVE_WAIT, "the saved item fulfilment", slot);
      again.catch(() => {});
      (fw.document.getElementById("btn_multibutton_submitter") || fw.document.getElementById("submitter")).click();
      try {
        await again;
      } catch (e) {}
      shipped = await isShipped(10);
      fw = getFrame(slot).contentWindow;
    }
    if (!shipped) {
      let msg = "";
      try {
        msg = said.concat(pageMessages(fw)).join(" ");
        if (!msg) {
          const err = fw.document.querySelector(".uir-page-error, #div__alert, [role=alert], .uir-error-page");
          if (err && err.innerText.trim()) msg = err.innerText.replace(/\s+/g, " ").trim().slice(0, 200);
        }
      } catch (e) {}
      const page = stillEditing(fw) ? " (NetSuite stayed on the edit page after Save)" : "";
      throw step(where, (reason(msg) || "the item fulfilment didn't save") + page);
    }
    return null;
  }

  // The connote after a Save. It can come a little after Shipped, so look for about 12 s; if the
  // saved page was still loading, never give up before it has loaded plus 4 s.
  async function waitConnote(ifId, saved) {
    const look = () => lookupField("itemfulfillment", ifId, "custbodyrsc_freight_carrier_consid") || "";
    let c = look();
    for (let i = 0; !c && i < 6; i++) {
      await sleep(2000);
      c = look();
    }
    if (!c && saved) {
      try {
        await saved.loaded;
      } catch (e) {}
      await sleep(4000);
      c = look();
    }
    return c;
  }
  // Done with a saved page that may still be loading: stop it, so it doesn't slow the PC down.
  function dropPage(saved, slot) {
    if (saved) saved.loaded.cancel();
    getFrame(slot).src = "about:blank";
  }

  // ---------- one order ----------

  // p.done remembers finished steps, so Retry never repeats one.
  async function runOrder(p, dry, say, slot) {
    const d = (p.done = p.done || {});
    if (p.skipLabels) d.labels = true; // shipped before this run: its labels are already out
    if (p.finishWave && !d.waveDone) {
      const goOn = await finishWave(p, dry, say, slot);
      if (!goOn) {
        p.dryResult = { status: "Wave " + p.rec.wave + ": would mark " + p.pickDone + " Ready or Picked pick task(s) Done", method: "then ship its item fulfilment (it doesn't exist until then, so the rest can't be shown in a dry run)", carrier: "", packages: "-", weight: "-" };
        return "dry";
      }
      if (!dry) d.waveDone = true;
    }
    const ifId = p.iff.id;
    const ifUrl = "/app/accounting/transactions/itemship.nl?id=" + ifId;
    if (p.push) return pushOrder(p, dry, say, slot);
    // The Online fulfilments, or the other ones of an order picked in two goes: just Shipped (Custom) first.
    const onlineIfs = p.onlineIfs || (p.onlineIf ? [p.onlineIf] : []);
    const dryOnline = [];
    for (const oif of onlineIfs) {
      if (d["online_" + oif.id] || (oif === p.onlineIf && d.onlineDone)) continue;
      const r = await shipAsCustom(oif, dry, say, slot);
      if (dry) dryOnline.push((/online/i.test(oif.location || "") ? "Online fulfilment " : "Fulfilment ") + oif.tranid + ": " + r.status + ", " + r.method);
      else d["online_" + oif.id] = true;
    }
    if (dry && dryOnline.length) p.dryOnline = dryOnline.join("; ");
    // Joined to a top order, or Custom with no packages: Shipped on Custom, then billed like any order.
    if (p.custom) {
      const r = d.shipped ? "done" : await shipAsCustom(p.iff, dry, say, slot);
      if (dry) {
        p.dryResult = Object.assign({}, r, { method: "Custom, then billed", carrier: "" });
        return "dry";
      }
      d.shipped = d.labels = true;
      return billAndPrint(p, slot, say, null);
    }

    // 1. Ship (skipped if NetSuite already shows it shipped).
    let justSaved = false;
    let saved = null; // the saved page, if it was still loading when the order carried on
    let f =w2f(lookupField("itemfulfillment", ifId, ["statusref", "custbodyrsc_freight_carrier_consid"]));
    if (f.statusref !== "shipped") {
      say("Opening " + p.iff.tranid + "...");
      let w = await openPage(ifUrl + "&e=T", "the item fulfilment (edit)", slot);
      if (!w.nlapiSetFieldValue) throw step("Shipping", "the item fulfilment didn't open in edit mode");
      await formReady(w);
      // A state typed as a word ("Queensland") makes Ready Freight fall back to Aus Post Express as
      // soon as the method is set, so fix the address first (4/12/2026: it was fixed after the
      // packages, Ready Freight had already switched, and 2 pallets failed Aus Post's limits).
      say("Checking the address...");
      const fixed = await fixStateWhenReady(w, "Shipping", p.row.courier === "PICKUP", p.row.courier === "CHILL", nameMax(p.row.courier));
      if (fixed) p.fixedState = fixed;
      followState(p, w);
      say("Setting Shipped, " + p.method.name + "...");
      w.nlapiSetFieldValue("shipstatus", "C");
      await sleep(1200);
      w.nlapiSetFieldValue("shipmethod", p.method.id);
      await sleep(2000);
      await carrierFilled(w);
      if (w.nlapiGetFieldValue("shipmethod") !== p.method.id) throw step("Shipping", "couldn't set the shipping method");
      p.fitted = await fitToCourier(w);
      say("Adding packages...");
      if (countPackages(w)) throw step("Shipping", "it already has Ready Freight packages, check it by hand");
      if (p.row.plt) await quickAdd(w, pkgFor(p.row, "PLT"), p.row.plt, true);
      if (p.row.ctn) await quickAdd(w, pkgFor(p.row, "CTN"), p.row.ctn, !p.row.plt);
      const want = p.row.plt + p.row.ctn;
      if (countPackages(w) !== want) throw step("Shipping", "Quick Add made " + countPackages(w) + " packages, expected " + want);
      await setDeliveryDate(w, p, "Shipping");
      await keepMethod(w, p, "Shipping");
      if (dry) {
        p.dryResult = {
          status: w.nlapiGetFieldText("shipstatus"),
          method: w.nlapiGetFieldText("shipmethod") + (p.row.isTO ? ", delivery " + w.nlapiGetFieldValue("custbodyrsc_freight_req_del_date") : ""),
          carrier: [w.nlapiGetFieldText("custbodyrsc_freight_carrier"), w.nlapiGetFieldText("custbodyrsc_freight_carrier_service")].filter(Boolean).join(" / "),
          packages: countPackages(w),
          weight: w.nlapiGetFieldValue("custbodyrsc_freight_totalweight"),
        };
        leavePage(w);
        getFrame(slot).src = "about:blank";
        await sleep(300);
        return "dry";
      }
      say("Saving...");
      saved = await saveFulfilment(w, ifId, "Shipping", slot, say, true);
      justSaved = true;
      if (p.row.courier !== "PICKUP") say("Shipped. Getting the connote...");
    }
    d.shipped = true;
    if (dry) {
      // Already shipped before this run: say what would happen, change nothing.
      const a = addressOf(ifId);
      const c = carrierOf(ifId);
      p.dryResult = {
        status: "Already Shipped",
        method: !c.custbodyrsc_freight_carrier_consid && p.row.courier !== "PICKUP" ? "no consignment: would check the state (" + a.text + ") and save again with " + p.method.name : isAusPost(c) ? "would void the Aus Post consignment and stop for the address (" + a.text + ") to be fixed by hand" : "would carry on to labels and billing",
        carrier: [c.custbodyrsc_freight_carrier, c.custbodyrsc_freight_carrier_service].filter(Boolean).join(" / "),
        packages: "?",
        weight: "?",
      };
      return "dry";
    }

    // 2. Consignment (not for pickups). The state was checked and fixed before Save, so if
    //    Ready Freight still picks Aus Post Express, void it and stop: the address needs a
    //    person (23/11/2026). Retry (or pasting the row again) saves it with the courier.
    //    It never voids and re-saves in a loop: each Aus Post result stops the order.
    const voidAndStop = async () => {
      const addr = addressOf(ifId).text;
      say("Aus Post Express: voiding the consignment...");
      let w = await openPage(ifUrl, "the item fulfilment", slot);
      const role = w.nlapiGetRole ? w.nlapiGetRole() : "";
      // Ready Freight's void page (what Void Consignment opens after its "Are you sure?"): press its Submit.
      w = await openPage(
        "/app/site/hosting/scriptlet.nl?script=customscriptrsc_readyfreight_s_void&deploy=1&custpage_rsc_freight_shipmentref=" + encodeURIComponent(ifId) +
          "&custpage_rsc_freight_shipmentreftype=itemfulfillment&custpage_rsc_freight_role=" + encodeURIComponent(role),
        "the void consignment page",
        slot
      );
      const submit = w.document.getElementById("submitter") || button(w, "Submit");
      if (!submit) throw step("Shipped, not billed", "Aus Post Express instead of the courier, and the void page had no Submit button. Void it and fix the address (" + addr + ") by hand");
      catchDialogs(w);
      const voided = nextLoad(PAGE_WAIT, "the page after voiding", slot);
      submit.click();
      await voided;
      await sleep(1500);
      if (carrierOf(ifId).custbodyrsc_freight_carrier_consid) throw step("Shipped, not billed", "Aus Post Express instead of the courier, and it couldn't be voided. Void it and fix the address (" + addr + ") by hand");
      getFrame(slot).src = "about:blank";
      throw step("Shipped, consignment voided, not billed", "Ready Freight chose Aus Post Express instead of the courier. The consignment is voided; check and fix the address (" + addr + "), then Retry. No label printed");
    };

    // Aus Post Express is only a problem when nobody chose it (it's Ready Freight's fallback
    // for a bad address). Picked in the Method box on purpose: leave it.
    const wantAusPost = /AUSTRALIA POST|EXPRESS POST/i.test((p.method && p.method.name) || "");
    // The connote first: an Aus Post one that came late would get past the check below.
    if (justSaved && p.row.courier !== "PICKUP") await waitConnote(ifId, saved);
    let rf = carrierOf(ifId);
    if (p.row.courier !== "PICKUP" && !d.labels) {
      if (isAusPost(rf) && rf.custbodyrsc_freight_carrier_consid && !wantAusPost) await voidAndStop();
      if (!justSaved && !rf.custbodyrsc_freight_carrier_consid) {
        // Shipped earlier with no consignment (e.g. voided, address now fixed): check the
        // state, give it the courier and packages, save again.
        say("Checking the address state...");
        const w = await openPage(ifUrl + "&e=T", "the item fulfilment (edit)", slot);
        if (!w.nlapiSetFieldValue) throw step("Shipped, no consignment, not billed", "the item fulfilment didn't open in edit mode");
        await formReady(w);
        const fixed = await fixStateWhenReady(w, "Shipped, no consignment, not billed", p.row.courier === "PICKUP", p.row.courier === "CHILL", nameMax(p.row.courier));
        if (fixed) p.fixedState = fixed;
        followState(p, w);
        w.nlapiSetFieldValue("shipmethod", p.method.id);
        await sleep(2000);
        await carrierFilled(w);
        if (w.nlapiGetFieldValue("shipmethod") !== p.method.id) throw step("Shipped, no consignment, not billed", "couldn't set the shipping method to " + p.method.name);
        p.fitted = await fitToCourier(w);
        const want = p.row.plt + p.row.ctn;
        if (countPackages(w) !== want) {
          if (p.row.plt) await quickAdd(w, pkgFor(p.row, "PLT"), p.row.plt, true);
          if (p.row.ctn) await quickAdd(w, pkgFor(p.row, "CTN"), p.row.ctn, !p.row.plt);
        }
        if (countPackages(w) !== want) throw step("Shipped, no consignment, not billed", "packages are " + countPackages(w) + ", expected " + want);
        await setDeliveryDate(w, p, "Shipped, no consignment");
        await keepMethod(w, p, "Shipped, no consignment, not billed");
        say("Saving again...");
        await saveFulfilment(w, ifId, "Shipped, no consignment, not billed", slot, say);
        say("Shipped. Getting the connote...");
        rf = carrierOf(ifId);
        if (!rf.custbodyrsc_freight_carrier_consid) {
          await sleep(4000);
          rf = carrierOf(ifId);
        }
        if (isAusPost(rf) && rf.custbodyrsc_freight_carrier_consid && !wantAusPost) await voidAndStop();
      }
    }
    let consid = rf.custbodyrsc_freight_carrier_consid;
    if (p.row.courier !== "PICKUP") {
      if (!consid) {
        await sleep(4000);
        rf = carrierOf(ifId);
        consid = rf.custbodyrsc_freight_carrier_consid;
        if (consid && !d.labels && isAusPost(rf) && !wantAusPost) await voidAndStop();
      }
      if (!consid) throw step("Shipped, no consignment, not billed", "no Consignment ID after saving");
      p.connote = consid;
    }
    if (justSaved) dropPage(saved, slot);
    let page = null; // label link and Bill address, read once for both
    if (p.row.courier !== "PICKUP") {
      // 3. Labels: the item fulfilment's Download Labels link.
      if (!d.labels) {
        say("Getting the labels...");
        page = await readFulfilment(ifId, p.rec.id);
        let href = page.label;
        for (let i = 0; i < 2 && !href; i++) {
          const w = await openPage(ifUrl, "the item fulfilment", slot); // refreshed once
          const link = labelLink(w.document);
          href = (link && link.getAttribute("href")) || "";
        }
        if (!href) throw step("Shipped, labels not printed, not billed", "no Download Labels link on the item fulfilment");
        const url = new URL(href, location.href);
        // "_pallet" tells AutoPrint to print pallet copies without having to read the label (17/12/2026).
        const name = "Labels_" + p.row.so + "_" + consid + (p.row.plt ? "_pallet" : "") + ".pdf";
        // The link points at NetSuite's extforms host; the same file path works on this
        // host with the login, so the PDF can be checked before printing.
        if (/\.netsuite\.com$/i.test(url.hostname)) queuePrint(p, { bytes: await fetchPdf(url.pathname + url.search), name });
        else queuePrint(p, { url: url.href, name });
        d.labels = true;
      }
    }

    // Store orders (TOs): packing slip after the labels, and that's it: never billed.
    if (p.row.isTO) {
      if (!d.paper && !p.noToSlip) {
        say("Getting the packing slip...");
        queuePrint(p, { bytes: await tidySlip(await fetchPdf(packingSlipUrl(p.rec.id, ifId, "TrnfrOrd"))), name: "PackingSlip_" + p.row.so + ".pdf" });
        d.paper = true;
      }
      getFrame(slot).src = "about:blank";
      return "done";
    }

    return billAndPrint(p, slot, say, page);
  }

  // Steps 4 to 6: packing slip (Interflora), bill, invoice. page = the fulfilment already read, or null.
  async function billAndPrint(p, slot, say, page) {
    const d = (p.done = p.done || {});
    const ifId = p.iff.id;
    const ifUrl = "/app/accounting/transactions/itemship.nl?id=" + ifId;
    const noFreight = p.row.courier === "PICKUP" || p.custom; // no connote on the invoice
    // 4. Interflora: packing slip straight after the labels (SOP 2 part F prints it before Bill).
    if (p.interflora && !d.slip && !d.paper) {
      say("Getting the packing slip...");
      queuePrint(p, { bytes: await tidySlip(await fetchPdf(packingSlipUrl(p.rec.id, ifId))), name: "PackingSlip_" + p.row.so + ".pdf" });
      d.slip = true;
      if (p.paper !== "both") d.paper = true; // slip instead of the invoice
    }

    // 5. Bill (never twice: check NetSuite for an invoice first).
    const findInvoice = () => search("invoice", [["createdfrom", "anyof", p.rec.id], "AND", ["mainline", "is", "T"]], [col("tranid")])[0];
    let inv = findInvoice();
    if (!inv) {
      const notBilled = noFreight ? "Shipped, not billed" : "Shipped, labels printed, not billed";
      say("Billing: opening the invoice...");
      if (!page) page = await readFulfilment(ifId, p.rec.id);
      let billUrl = page.billUrl;
      // Not found that way: open the page. Only the real page decides there's no Bill button.
      const bill = billUrl ? null : button(await openPage(ifUrl, "the item fulfilment", slot), "Bill");
      if (!billUrl && !bill) {
        // Nothing to bill on this order (no Bill button, e.g. a replacement on a cash sale):
        // print its packing slip instead and finish it, not billed (25/11/2026).
        if (!d.paper) {
          say("No Bill button: getting the packing slip...");
          queuePrint(p, { bytes: await tidySlip(await fetchPdf(packingSlipUrl(p.rec.id, ifId))), name: "PackingSlip_" + p.row.so + ".pdf" });
          d.paper = true;
        }
        p.noBill = true;
        getFrame(slot).src = "about:blank";
        return "done";
      }
      // The Bill button goes to custinvc.nl?...transform=salesord&itemship=<IF>. Open that
      // in a pop-up window, not the hidden frame: NetSuite's invoice set-up script crashes
      // inside a frame (NLDropdown, 23/11/2026), so its Save would never work there.
      if (!billUrl) billUrl = billUrlOf(bill) || "/app/accounting/transactions/custinvc.nl?id=" + encodeURIComponent(p.rec.id) + "&memdoc=0&transform=salesord&e=T&itemship=" + encodeURIComponent(ifId) + "&whence=";
      getFrame(slot).src = "about:blank";
      // A background tab first (25/11/2026): it saves itself and closes. If the extension
      // can't open one, the pop-up below as before.
      inv = await billInBackgroundTab(billUrl, notBilled, findInvoice, say);
      if (!inv) {
      const pop = window.open(billUrl, "nshBillWindow" + (slot || 0), "width=1000,height=760,left=" + (80 + 40 * (slot || 0)) + ",top=" + (60 + 40 * (slot || 0)));
      if (!pop) throw step(notBilled, "the browser blocked the billing pop-up. Allow pop-ups for NetSuite, then Retry");
      let said = [];
      try {
        // Ready = NetSuite says the page finished setting up (Save is ignored before that).
        let ready = false;
        for (let i = 0; i < 240 && !ready; i++) {
          await sleep(250);
          try {
            ready = /custinvc\.nl/.test(pop.location.pathname) && pop.document.readyState === "complete" && pop.NS && pop.NS.form && pop.NS.form.isInited();
          } catch (e) {}
        }
        if (!ready) throw step(notBilled, "the invoice page didn't finish loading. Nothing was billed, so Retry is safe");
        await sleep(500);
        say("Billing: saving the invoice...");
        said = catchDialogs(pop);
        const saveBtn = pop.document.getElementById("btn_multibutton_submitter") || pop.document.getElementById("submitter");
        if (!saveBtn) throw step(notBilled, "no Save button on the invoice");
        saveBtn.click();
        // NetSuite decides: wait for the invoice to exist (by hand it's a few seconds).
        for (let i = 0; i < 60 && !(inv = findInvoice()); i++) {
          await sleep(1500);
          let msgs = [];
          try {
            if (/transform=/.test(pop.location.search) && pop.document.readyState === "complete") msgs = said.concat(pageMessages(pop));
          } catch (e) {}
          if (i >= 3 && msgs.length) break; // still on the unsaved invoice with a message
        }
        if (!inv) {
          let msg = "";
          try {
            msg = reason(said.concat(pageMessages(pop)).join(" "));
          } catch (e) {}
          throw step(notBilled, msg || "the invoice didn't save. Check the sales order for an invoice before Retry");
        }
      } finally {
        try {
          leavePage(pop);
          pop.close();
        } catch (e) {}
      }
      }
    }
    p.invoice = { id: inv.getId(), tranid: inv.getValue("tranid") };
    if (p.row.courier === "PICKUP" && !p.custom) p.connote = p.invoice.tranid; // SOP 6: invoice number goes in CONNOTE #
    d.billed = true;

    // 6. Invoice (1 copy), connote stamped. Interflora already has its packing slip.
    if (!d.paper) {
      say("Getting the invoice...");
      {
        let pdf = await fetchPdf(invoicePdfUrl(p.invoice.id));
        if (!noFreight && setting("connote", true)) pdf = await stampConnote(pdf, p.connote);
        queuePrint(p, { bytes: pdf, name: "Invoice_" + p.invoice.tranid + ".pdf" });
      }
      d.paper = true;
    }
    getFrame(slot).src = "about:blank";
    return "done";
  }

  // Was anything picked for this order on the wave? (29/12/2026: a wave nobody had picked got
  // all its pick tasks marked Done, so it was Complete with no item fulfilment to ship.) Read
  // from the pick tasks, as the order's own picked quantity stays 0 until there's a fulfilment.
  // Tasks that aren't Ready go first, and it stops at the first picked line.
  async function anyPicked(waveId, orderId) {
    const seen = new Set();
    const tasks = search("picktask", [["wavename", "anyof", waveId]], [col("status")]).filter((r) => !seen.has(r.getId()) && seen.add(r.getId()));
    const ready = (r) => (/^ready$/i.test(r.getValue("status") || "") ? 1 : 0);
    tasks.sort((a, b) => ready(a) - ready(b));
    for (const t of tasks) {
      await freshLookups(300);
      const r = ns().nlapiLoadRecord("picktask", t.getId());
      const n = r.getLineItemCount("pickactions");
      for (let i = 1; i <= n; i++) {
        if (String(r.getLineItemValue("pickactions", "ordernumber", i)) === String(orderId) && Number(r.getLineItemValue("pickactions", "pickedquantity", i)) > 0) return true;
      }
    }
    return false;
  }
  // After its last pick tasks are marked Done, NetSuite keeps updating the item fulfilment for a
  // bit, and a Save in that time fails with "Record has been changed" (29/12/2026: 5 in one run).
  // So wait until the wave is Complete and the fulfilment's quantity has stopped moving, at least
  // 15 s and at most about a minute. If it still changes after that, the retry at the end gets it.
  async function waitSettled(p, say, pause) {
    say("Letting NetSuite finish " + p.iff.tranid + "...");
    let last = null;
    let same = 0;
    for (let i = 1; i <= 12; i++) {
      await sleep(pause || 5000);
      let now = "";
      try {
        const wave = String(lookupField("transaction", p.rec.waveId, "statusref") || "");
        const qty = search("itemfulfillment", [["internalid", "anyof", p.iff.id], "AND", ["mainline", "is", "F"]], [col("quantity")]).reduce((a, r) => a + Math.abs(Number(r.getValue("quantity")) || 0), 0);
        if (/complete/i.test(wave) && qty) now = String(qty);
      } catch (e) {}
      same = now && now === last ? same + 1 : 0;
      last = now;
      if (i >= 3 && same) return true;
    }
    return false;
  }

  // Pick tasks that were collected but never staged: In Progress, with a line for this order at
  // Picked (29/12/2026). They hold the wave open just like a Ready one. Also gives the staging
  // bin the order's other lines went to, and how many tasks are stuck on anything else.
  async function collectedTasks(waveId, orderId) {
    const out = { ids: [], bins: new Set(), stuck: 0 };
    const seen = new Set();
    for (const r of search("picktask", [["wavename", "anyof", waveId], "AND", ["status", "anyof", "INPROGRESS"]], [col("status")])) {
      const id = r.getId();
      if (seen.has(id)) continue;
      seen.add(id);
      await freshLookups(300);
      const t = ns().nlapiLoadRecord("picktask", id);
      let picked = false;
      let other = false;
      for (let i = 1; i <= t.getLineItemCount("pickactions"); i++) {
        const g = (f) => t.getLineItemValue("pickactions", f, i);
        if (String(g("ordernumber")) !== String(orderId)) continue;
        if (g("status") === "PICKED" && Number(g("pickedquantity")) > 0) picked = true;
        else if (g("status") !== "DONE") other = true;
        else if (g("stagingbin")) out.bins.add(String(g("stagingbin")));
      }
      if (picked) out.ids.push(id);
      else if (other) out.stuck++;
    }
    return out;
  }
  // Pick tasks that would be closed short (30/12/2026: two at 0 were marked Done before anyone could
  // adjust them): not started, or collected with some missing. Lines the picker already marked Done
  // short are settled, so they don't count. [{ id, item, picked, of }]
  async function shortTasks(waveId, orderId) {
    const out = [];
    const seen = new Set();
    for (const r of search("picktask", [["wavename", "anyof", waveId], "AND", ["status", "anyof", ["READY", "INPROGRESS"]]], [col("status"), col("item"), col("totalpickedquantity"), col("totalremainingquantity")])) {
      const id = String(r.getId());
      const left = Number(r.getValue("totalremainingquantity")) || 0;
      const ready = r.getValue("status") === "READY";
      if (seen.has(id) || !(ready || left > 0)) continue;
      seen.add(id);
      if (!ready) {
        await freshLookups(300);
        const t = ns().nlapiLoadRecord("picktask", id);
        let open = false;
        for (let i = 1; i <= t.getLineItemCount("pickactions"); i++)
          if (String(t.getLineItemValue("pickactions", "ordernumber", i)) === String(orderId) && t.getLineItemValue("pickactions", "status", i) !== "DONE") open = true;
        if (!open) continue;
      }
      const picked = Number(r.getValue("totalpickedquantity")) || 0;
      out.push({ id, item: r.getText("item") || "pick task " + id, picked, of: picked + left });
    }
    return out;
  }
  const shortText = (x) => x.item + " (" + x.picked + " of " + x.of + ")";
  const shortList = (list) => list.slice(0, 4).map(shortText).join(", ") + (list.length > 4 ? " and " + (list.length - 4) + " more" : "");
  // On the check list, for a wave that isn't finished: what's wrong, and mark it Done or leave it.
  const OLD_WAVE_NOTE = /its Ready and Picked pick tasks get marked Done first/;
  const waveWhy = (p) =>
    p.short ? "Not fully picked: " + shortList(p.short)
      : p.waveCheck === "failed" ? "Its pick tasks couldn't be checked"
      : p.waveCheck === "closed" ? "Its pick tasks are all Done but there's no item fulfilment. It may need a new wave"
      : "Everything's collected, it just needs marking Done";
  function waveHtmlFor(p, i, on) {
    const links = p.short && p.short.map((x) => '<a href="/app/accounting/wms/picktask/picktask.nl?id=' + encodeURIComponent(x.id) + '&e=T" target="_blank" class="dottedlink">' + esc(shortText(x)) + "</a>").join(", ");
    return (
      '<span class="nsh-wave-open">Wave ' + esc(p.rec.wave) + " isn't finished</span>" +
      (links ? "Not fully picked: " + links + ". To adjust, click " + (p.short.length > 1 ? "one" : "it") + ", then Check List again." : esc(waveWhy(p)) + ".") +
      '<br><select class="nsh-ship-wave" data-i="' + i + '" aria-label="Wave for ' + esc(p.row.so) + '"><option value="1"' + (on ? " selected" : "") + ">" + (p.short ? "Mark Done as it is, and ship" : "Mark the wave Done, and ship") + '</option><option value=""' + (on ? "" : " selected") + ">Leave the wave, don't ship</option></select>"
    );
  }

  // The staging bin for collected lines: where the order's other lines went, else the store's own
  // ("staging HIGHPOINT"), else "staging aCWS". "" = none found.
  function stagingBin(used, store, location) {
    if (used.size === 1) return [...used][0];
    const plain = (x) => String(x || "").split(" : ").pop().replace(/^staging/i, "").replace(/[^a-z0-9]/gi, "").toUpperCase();
    const bins = search("bin", [["binnumber", "startswith", "staging"], "AND", ["location", "anyof", location]], [col("binnumber")]).map((r) => ({ id: r.getId(), name: plain(r.getValue("binnumber")) }));
    const hit = bins.find((b) => b.name === plain(store)) || bins.find((b) => b.name === "ACWS");
    return hit ? hit.id : "";
  }

  // Store orders only (retail SOP 3): the wave's Ready pick tasks (stock that wasn't
  // picked) and collected ones are set to Done on each pick task's own page, line by line, then Save. A pick
  // task that also holds another order is never touched. Then the order's item fulfilment
  // is used (it appears once the wave is finished). Returns false in a dry run when there's
  // no item fulfilment yet (nothing more to show).
  async function finishWave(p, dry, say, slot) {
    const readyTasks = () => (p.rec.waveId ? search("picktask", [["wavename", "anyof", p.rec.waveId], "AND", ["status", "anyof", "READY"]], [col("status")]) : []);
    const tasks = readyTasks();
    let marked = 0;
    // With a fulfilment already there, something was picked.
    if (!p.iff && p.rec.waveId) {
      say("Wave " + p.rec.wave + ": checking it was picked...");
      if (!(await anyPicked(p.rec.waveId, p.rec.id)))
        throw step("Not picked", tasks.length
          ? "nothing on wave " + p.rec.wave + " has been picked, so it was left alone. Pick it first, then Retry"
          : "wave " + p.rec.wave + " was closed with nothing picked. The order needs a new wave");
    }
    // Short ones are only closed when the order was ticked knowing about them.
    if (p.rec.waveId) {
      const ok = p.shortOk || [];
      const short = (await shortTasks(p.rec.waveId, p.rec.id)).filter((x) => !ok.includes(x.id));
      if (short.length) throw step("Not fully picked", shortList(short) + ". Nothing was changed. Adjust the pick task" + (short.length > 1 ? "s" : "") + ", then Retry. To send it as it is, paste it again and pick Mark Done as it is");
    }
    const got = p.rec.waveId ? await collectedTasks(p.rec.waveId, p.rec.id) : { ids: [], bins: new Set(), stuck: 0 };
    const ids = got.ids.concat(tasks.map((t) => t.getId()).filter((id) => !got.ids.includes(id)));
    let bin = null;
    for (const id of ids) {
      say("Wave " + p.rec.wave + ": pick task " + (marked + 1) + " of " + ids.length + " to Done...");
      const w = await openPage(window.nlapiResolveURL("RECORD", "picktask", id, true), "the pick task", slot);
      if (!w.nlapiGetLineItemCount) throw step("Pick tasks", "a pick task on wave " + p.rec.wave + " didn't open in edit mode");
      const n = w.nlapiGetLineItemCount("pickactions");
      for (let i = 1; i <= n; i++) {
        if (String(w.nlapiGetLineItemValue("pickactions", "ordernumber", i)) !== String(p.rec.id)) {
          throw step("Pick tasks", "a pick task on wave " + p.rec.wave + " also holds another order. Mark it Done by hand, then Retry");
        }
      }
      const said = catchDialogs(w);
      for (let i = 1; i <= n; i++) {
        w.nlapiSelectLineItem("pickactions", i);
        if (w.nlapiGetCurrentLineItemValue("pickactions", "status") === "DONE") continue;
        // Collected stock needs its staging bin, like the picker's own finish gives it.
        if (Number(w.nlapiGetCurrentLineItemValue("pickactions", "pickedquantity")) > 0 && !w.nlapiGetCurrentLineItemValue("pickactions", "stagingbin")) {
          if (bin === null) bin = stagingBin(got.bins, p.rec.customer, w.nlapiGetFieldValue("location"));
          if (!bin) throw step("Pick tasks", "no staging bin found for the picked stock on wave " + p.rec.wave + ". Mark it Done by hand, then Retry");
          w.nlapiSetCurrentLineItemValue("pickactions", "stagingbin", bin);
          await sleep(400);
        }
        w.nlapiSetCurrentLineItemValue("pickactions", "status", "DONE");
        await sleep(400);
        w.nlapiCommitLineItem("pickactions");
        await sleep(300);
      }
      marked++;
      if (dry) {
        leavePage(w);
        continue;
      }
      const save = w.document.getElementById("btn_multibutton_submitter") || w.document.getElementById("submitter");
      if (!save) throw step("Pick tasks", "no Save button on the pick task");
      const saved = nextLoad(PAGE_WAIT, "the saved pick task", slot);
      save.click();
      await saved;
      await sleep(800);
      if (said.length) throw step("Pick tasks", "NetSuite said: " + said.join(" ").slice(0, 200));
    }
    p.pickDone = marked;
    getFrame(slot).src = "about:blank";
    if (!dry && readyTasks().length) throw step("Pick tasks", "some pick tasks on wave " + p.rec.wave + " are still Ready after saving. Check the wave, then Retry");
    if (!p.iff) {
      if (dry) return false;
      say("Waiting for the item fulfilment...");
      for (let i = 0; i < 20 && !p.iff; i++) {
        const f = search("itemfulfillment", [["createdfrom", "anyof", p.rec.id], "AND", ["mainline", "is", "T"]], [col("tranid")])[0];
        if (f) p.iff = { id: f.getId(), tranid: f.getValue("tranid") };
        else await sleep(3000);
      }
      if (!p.iff) throw step("Pick tasks Done", got.stuck
        ? got.stuck + " pick task" + (got.stuck > 1 ? "s" : "") + " on wave " + p.rec.wave + " can't be finished from here (not Ready, Picked or Done). Check " + (got.stuck > 1 ? "them" : "it") + ", then Retry"
        : "the pick tasks are Done but no item fulfilment has appeared on wave " + p.rec.wave + " yet. Check it, then Retry");
    }
    if (!dry && marked) await waitSettled(p, say);
    return true;
  }

  // Marks one item fulfilment Shipped with method Custom and saves it: no courier, packages,
  // labels or connote. Used for store orders with no packages (retail SOP 3, "push") and
  // for the Online fulfilment of an order that also has a warehouse one (25/11/2026).
  // Returns "done", or in a dry run what it would do (nothing saved).
  async function shipAsCustom(iff, dry, say, slot) {
    const url = "/app/accounting/transactions/itemship.nl?id=" + iff.id;
    const f = w2f(lookupField("itemfulfillment", iff.id, ["statusref"]));
    if (f.statusref === "shipped") return dry ? { status: "Already Shipped", method: "nothing to do", carrier: "", packages: "-", weight: "-" } : "done";
    say("Opening " + iff.tranid + "...");
    const w = await openPage(url + "&e=T", "the item fulfilment (edit)", slot);
    if (!w.nlapiSetFieldValue) throw step("Marking shipped", iff.tranid + " didn't open in edit mode");
    await formReady(w);
    say("Setting " + iff.tranid + " Shipped, Custom...");
    w.nlapiSetFieldValue("shipstatus", "C");
    await sleep(1200);
    if (w.nlapiGetFieldValue("shipmethod") !== METHOD.CUSTOM.id) {
      w.nlapiSetFieldValue("shipmethod", METHOD.CUSTOM.id);
      await sleep(2000);
    }
    if (w.nlapiGetFieldValue("shipmethod") !== METHOD.CUSTOM.id) throw step("Marking shipped", "couldn't set " + iff.tranid + " to Custom");
    if (dry) {
      const info = { status: w.nlapiGetFieldText("shipstatus"), method: w.nlapiGetFieldText("shipmethod") + ", no packages", carrier: "none", packages: countPackages(w), weight: "0" };
      leavePage(w);
      getFrame(slot).src = "about:blank";
      await sleep(300);
      return info;
    }
    say("Saving " + iff.tranid + "...");
    const saved = await saveFulfilment(w, iff.id, "Marking shipped", slot, say, true);
    say(iff.tranid + " Shipped.");
    dropPage(saved, slot);
    return "done";
  }

  // Store order with no packages (retail SOP 3, "push"): Shipped, method Custom, Save.
  // Nothing prints; never billed.
  async function pushOrder(p, dry, say, slot) {
    const d = (p.done = p.done || {});
    const r = await shipAsCustom(p.iff, dry, say, slot);
    if (dry) {
      p.dryResult = r;
      return "dry";
    }
    d.shipped = d.labels = d.paper = true;
    return "done";
  }

  // Bills in a background tab next to this one (autobill.js saves it there, once). Returns
  // the invoice, null if the tab couldn't be opened (use the pop-up), or throws.
  // NetSuite's invoice scripts sometimes hit their usage limit on a load (25/11/2026: two
  // orders, both fine when billed by hand straight after). One automatic retry, only after
  // checking NetSuite has no invoice for it.
  async function billInBackgroundTab(billUrl, notBilled, findInvoice, say) {
    try {
      return await billInBackgroundTabOnce(billUrl, notBilled, findInvoice, say);
    } catch (err) {
      if (!err.usageLimit || findInvoice()) throw err;
      say("Billing: NetSuite hit a script limit, trying the invoice once more...");
      await sleep(3000);
      return await billInBackgroundTabOnce(billUrl, notBilled, findInvoice, say);
    }
  }
  async function billInBackgroundTabOnce(billUrl, notBilled, findInvoice, say) {
    const billKey = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const key = "nshBill:" + billKey;
    const open = await toExtension("nsh-tab-open", { url: billUrl + "#nshbill=" + billKey }, 45000);
    if (open && open.noAnswer) throw step(notBilled, LOST_PLUGIN); // not the pop-up: it would only be blocked
    if (!open || !open.ok || !open.tabId) return null;
    const state = () => {
      try {
        return JSON.parse(localStorage.getItem(key) || "null");
      } catch (e) {
        return null;
      }
    };
    let inv = null;
    // Wakes as soon as the invoice tab reports (7/12/2026); the 1 s timer is only the back-up,
    // since Chrome can slow timers right down while this tab is hidden.
    let news = false;
    let wake = null;
    const onReport = (e) => {
      if (e.key !== key) return;
      news = true;
      if (wake) wake();
    };
    const nextReport = async (ms) => {
      if (!news) await Promise.race([sleep(ms), new Promise((r) => (wake = r))]);
      news = false;
      wake = null;
    };
    window.addEventListener("storage", onReport);
    try {
      say("Billing: invoice opening in a background tab...");
      // No NetSuite lookups while waiting (26/11/2026): each lookup from this page uses up
      // its NetSuite allowance, and polling here every 1.5 s ran it out ("Script Execution
      // Usage Limit Exceeded"). The invoice tab says when it has saved (localStorage, free);
      // then the invoice is looked up once (a few tries, a few seconds apart).
      const started = Date.now();
      const was = pace.n;
      let savingAt = 0;
      let savedAt = 0;
      for (;;) {
        await nextReport(1000);
        const st = state();
        if (st && st.state === "error") {
          // It reports an error when the Save takes over 25 s, which a slow PC can do, so look
          // once before failing the order.
          try {
            inv = findInvoice();
          } catch (e) {}
          if (inv) break;
          const said = (st.msgs || []).join(" ");
          const err = step(notBilled, reason(said) || "the invoice didn't save. Check the sales order for an invoice before Retry");
          err.usageLimit = /usage limit|USAGE_LIMIT/i.test(said);
          throw err;
        }
        if (st && st.state === "saving" && !savingAt) {
          savingAt = Date.now();
          slowPage(savingAt - started, was, SLOW_PAGE * 2);
          say("Billing: saving the invoice...");
        }
        if (st && st.state === "saved") {
          if (!savedAt) savedAt = Date.now();
          if ((inv = findInvoice())) break;
          await sleep(3000);
          if (Date.now() - savedAt > 20000) throw step(notBilled, "the invoice tab saved, but NetSuite doesn't show the invoice yet. Check the sales order before Retry");
          continue;
        }
        // Longer than autobill.js waits (4 min to load, then 2.5 min to save), so it reports first.
        if (Date.now() - (savingAt || started) > (savingAt ? 180000 : 270000)) {
          // Last look before giving up (one lookup), in case the tab couldn't report back.
          if ((inv = findInvoice())) break;
          throw step(notBilled, st && st.state === "saving" ? "the invoice didn't save in time. Check the sales order for an invoice before Retry" : "the invoice page didn't finish loading. Nothing was billed, so Retry is safe");
        }
      }
    } finally {
      window.removeEventListener("storage", onReport);
      toExtension("nsh-tab-close", { tabId: open.tabId }, 5000);
      try {
        localStorage.removeItem(key);
      } catch (e) {}
    }
    return inv;
  }

  function w2f(v) {
    return v || {};
  }
  function step(where, why) {
    const e = new Error(why);
    e.where = where;
    return e;
  }
  // Plain-words messages for the known errors (no SOP numbers, 23/11/2026).
  function reason(msg) {
    msg = String(msg || "").replace(/\s+/g, " ").trim();
    if (!msg) return "";
    if (/suburb|postcode|post code/i.test(msg)) return "Ready Freight can't match the suburb and postcode. Fix the address so it matches Chill's list (" + msg.slice(0, 200) + ")";
    if (/credit/i.test(msg)) return "Credit hold or limit: " + msg.slice(0, 200);
    return msg.slice(0, 300);
  }

  // ---------- copying (same as Bulk Waves) ----------

  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    if (btn && btn.tagName === "BUTTON") {
      const old = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => (btn.textContent = old), 1200);
    }
  }
  // A connote or invoice number you can click to copy.
  const copyable = (v) => (v ? '<span class="nsh-copyable nsh-ship-num" title="Click to copy">' + esc(v) + "</span>" : "");
  function bindCopyables(root) {
    root.querySelectorAll(".nsh-ship-num").forEach((el) => {
      el.onclick = () => {
        const v = el.dataset.value || el.textContent;
        el.dataset.value = v;
        copyText(v);
        el.textContent = "Copied";
        setTimeout(() => (el.textContent = v), 1000);
      };
    });
  }

  // ---------- paste-back block ----------

  // Each pasted row whole, connote in the cell after the courier, NO -> YES.
  // Rows that weren't finished come back exactly as pasted.
  function pasteBack(plans) {
    return plans
      .map((p) => {
        if (p.row.sharedLine) return null;
        if (p.row.joinedTo && !p.row.ownLine) return null; // a joined cell's row is the top order's
        if (p.row.ownLine) {
          const own = p.row.cells.slice(); // a merged row comes back as pasted, DISPATCH YES once done
          if (p.result === "done" && p.row.dispatchedAt >= 0) own[p.row.dispatchedAt] = "YES";
          return own.join("\t");
        }
        const cells = p.row.cells.slice();
        // A courier we filled in: the tracker says FREEWAY, sleeves keep FW (29/12/2026).
        if (p.picked && cells[p.row.connoteAt - 1] === "FW") cells[p.row.connoteAt - 1] = "FREEWAY";
        if (p.result === "done" && p.connote && p.row.connoteAt >= 0) {
          cells[p.row.connoteAt] = p.connote;
          if (p.row.dispatchedAt >= 0) cells[p.row.dispatchedAt] = "YES";
        }
        return cells.join("\t");
      })
      .filter((line) => line !== null)
      .join("\n");
  }

  // ---------- panel (NetSuite look, shared CSS in content.css) ----------

  function getPanel() {
    let panel = document.getElementById("nsh-ship-panel");
    if (!panel) {
      panel = document.createElement("div");
      panel.id = "nsh-ship-panel";
      panel.className = "nsh-wave-panel";
      panel.innerHTML =
        '<div class="nsh-fg-title" role="button" aria-expanded="true"><span class="nsh-chevron"></span><span class="nsh-fg-text"></span></div>' +
        '<div class="nsh-fg-body"></div>';
      panel.querySelector(".nsh-fg-title").onclick = () => panel.classList.toggle("nsh-collapsed");
      // From the Bulk Open shortcut: start folded so only that tool shows (4/12/2026).
      if (location.hash === "#nsh-open-panel") panel.classList.add("nsh-collapsed");
      const anchor = document.querySelector(".uir-page-title") || document.body.firstChild;
      anchor.parentNode.insertBefore(panel, anchor.nextSibling);
      foldSearchForm(panel);
    }
    return panel;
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

  function fill(title, html) {
    const panel = getPanel();
    panel.querySelector(".nsh-fg-text").textContent = title;
    panel.querySelector(".nsh-fg-body").innerHTML = html;
    return panel;
  }

  function renderInput(text) {
    const panel = fill(
      "Ship Orders",
      '<label class="nsh-label" for="nsh-ship-input">Rows from the CWS or Retail tracker</label>' +
        '<textarea id="nsh-ship-input" rows="6" placeholder="SO123456&#9;Customer name&#9;VIC&#9;CHILL&#9;&#9;3CTNS"></textarea>' +
        '<div class="nsh-wave-actions"><button type="button" id="nsh-ship-check">Check List</button></div>' +
        '<div id="nsh-ship-confirm"></div>' +
        restoreOffer()
    );
    const ta = panel.querySelector("#nsh-ship-input");
    if (text) ta.value = text;
    // Which cells are merged comes with Excel's copy; the plain text is pasted as usual.
    ta.addEventListener("paste", (e) => {
      try {
        useMergeInfo(e.clipboardData && e.clipboardData.getData("text/html"));
      } catch (err) {
        console.warn("[NetSuite Helper] merged cells not read", err);
      }
    });
    const restore = panel.querySelector("#nsh-ship-restore");
    panel.querySelector("#nsh-ship-check").onclick = () => {
      // A new list replaces the old job: stop offering to restore it (24/11/2026).
      // The saved job itself stays until a new run saves over it.
      const offer = restore && (restore.closest("p, div.nsh-ship-restore") || restore);
      if (offer) offer.remove();
      checkList(ta.value);
    };
    if (restore)
      restore.onclick = (e) => {
        e.preventDefault();
        showLastJob();
      };
  }
  function showLastJob() {
    const job = loadJob();
    if (!job) return false;
    const plans = restoreJob(job);
    (job.merged || []).forEach((k) => mergedPairs.add(k));
    (job.unjoined || []).forEach((k) => unjoined.add(k));
    const work = plans.filter((p) => p.action === "ship");
    const done = work.filter((p) => p.result === "done").length;
    showFinished(plans, work, job.text, job.dry, true, (job.dry ? "Restored Dry Run" : "Restored Job: " + done + " of " + work.length + " done"));
    return true;
  }
  // Same as Bulk Waves (5/12/2026): opening the page goes straight back to the last job while
  // it has something left to do (orders not finished or failed, paperwork not printed), so
  // Retry Failed is one click. A job that's all done, or one put away with New List, opens on
  // a blank list with "Last job... Restore it". Nothing ever carries on by itself.
  // An unfinished job saved in the last few minutes may still be running in another tab, so
  // that one only gets the Restore it link.
  function leftToDo(job, now) {
    if (!job || job.dry || job.dismissed) return false;
    const unfinished = job.plans.some((p) => p.action === "ship" && (p.result === "" || p.result == null));
    if (unfinished && (now || Date.now()) - (job.saved || 0) < 180000) return false;
    return job.plans.some((p) => {
      if (p.action !== "ship") return false;
      if (p.result === "" || p.result == null || p.result === "failed") return true;
      return p.result === "done" && (p.queuedNames || []).length > (p.printedNames || []).length;
    });
  }
  function putAwayJob() {
    try {
      const j = JSON.parse(localStorage.getItem(JOB_KEY) || "null");
      if (j && !j.dismissed) localStorage.setItem(JOB_KEY, JSON.stringify(Object.assign(j, { dismissed: true })));
    } catch (e) {}
  }

  // Order number that opens the sales order in a new tab (24/11/2026), so the list stays put.
  const orderLink = (p) =>
    p.rec && p.rec.id
      ? '<a class="nsh-order-link" href="/app/accounting/transactions/transaction.nl?id=' + encodeURIComponent(p.rec.id) + '" target="_blank">' + esc(p.row.so) + "</a>"
      : esc(p.row.so);

  // Every active shipping method, read from NetSuite once per page (25/11/2026: the check
  // list's Method column is a dropdown, e.g. for Freeway VIP / Premium).
  let methodList = null;
  function shipMethods() {
    if (methodList) return methodList;
    try {
      methodList = search("shipitem", [["isinactive", "is", "F"]], [col("itemid").setSort()]).map((r) => ({
        id: r.getId(),
        // NetSuite hands the names over HTML-escaped ("&lt;25kg"): undo that before showing them.
        name: String(r.getValue("itemid")).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&"),
      }));
      // Kept for the Settings page's method boxes (content.js copies it across).
      if (methodList.length) localStorage.setItem("nshShipMethodList", JSON.stringify(methodList));
    } catch (e) {
      methodList = [];
    }
    return methodList;
  }
  // Which courier rules a method follows (labels, Chill suburb check, pickup, sleeve code).
  function courierOfMethod(name) {
    const n = String(name || "").toUpperCase();
    if (/CLICK/.test(n)) return "PICKUP";
    if (/CHILL/.test(n)) return "CHILL";
    if (/STARTRACK.*PREMIUM/.test(n)) return "STP";
    if (/STARTRACK/.test(n)) return "STE";
    if (/FREEWAY/.test(n)) return "FW";
    return "OTHER"; // e.g. DHL, Australia Post, Custom: no courier-specific rules
  }
  function followState(p, w) {
    if (!w.__nshState) return;
    useState(p.row, w.__nshState.was, w.__nshState.now);
    p.code = sleeveCode(p.row);
  }
  // A method picked by hand: the order follows that courier's rules.
  function useMethod(p, m) {
    p.method = { id: m.id, name: m.name };
    p.methodChosen = true;
    p.row.courier = courierOfMethod(m.name, p.row.courier);
    p.code = sleeveCode(p.row);
    // A courier we put in the row follows the method, so Copy Rows gives the one it went on.
    if (p.picked && p.row.connoteAt > 0) p.row.cells[p.row.connoteAt - 1] = courierCodes().find((k) => COURIERS[k].method.id === m.id) || courierCodes().find((k) => courierOfMethod(COURIERS[k].method.name) === p.row.courier && p.row.courier !== "OTHER") || "";
  }
  function methodCell(p, i) {
    if (p.action !== "ship" || p.push || p.custom || !p.method) return esc(p.method ? p.method.name : "");
    const list = shipMethods().slice();
    if (!list.some((m) => m.id === p.method.id)) list.unshift(p.method);
    return '<select class="nsh-ship-method" data-i="' + i + '" aria-label="Shipping method for ' + esc(p.row.so) + '">' +
      list.map((m) => '<option value="' + esc(m.id) + '"' + (m.id === p.method.id ? " selected" : "") + ">" + esc(m.name) + "</option>").join("") + "</select>";
  }

  const pkgText = (row) => [row.plt ? row.plt + " PLT" : "", row.ctn ? row.ctn + " CTN" : ""].filter(Boolean).join(" + ");

  // Fill in the blanks (2/12/2026): a sales order pasted without its packages or courier
  // (e.g. just SO123456) gets boxes for them on the check list. Leaving the packages box (or
  // Enter) adds them to the pasted line and checks the list again, so every usual check still
  // runs. No button and no example text in the box since 11/12/2026: the grey 3CTNS read as filled in.
  const PKG_RE = /^(\d+)(CTNS?|CARTONS?|PLTS?|PALLETS?)(?:\+?(\d+)(CTNS?|CARTONS?|PLTS?|PALLETS?))?$/;
  const canFill = (p) => !p.row.isTO && !p.row.dupe && !p.row.sharedLine && !p.row.joinedWith && !p.row.joinedTo && p.rec && !p.done && (p.why === "No PLT/CTN (not picked yet)" || p.why === "Courier not recognised");
  const badCourier = (p) => p.action === "flag" && /on a pallet|^Myer should/.test(p.why);
  const courierOnly = (p) => p.why === "Courier not recognised";
  // The first code of each Couriers row (CHILL, STE, STP, FW, PICKUP, ...).
  const courierCodes = () => [...new Set((setting("couriers", null) || oldCourierSettings() || DEFAULT_COURIERS).map((c) => String((c && c.codes) || "").split(",")[0].trim().toUpperCase()).filter((k) => COURIERS[k]))];
  // No courier pasted: the one Bulk Waves, Bulk Print and the tracker rows would pick
  // (ticketcode.js, 9/12/2026). Kept per order, so checking the list again never changes it.
  const courierPicks = {};
  const courierSays = {}; // where the order's memo asks for something else (23/12/2026), or the pick is unsure
  // Joined orders split up on the Check List ("top|other"), kept with the saved job (12/12/2026).
  const unjoined = new Set();
  // Orders set to Custom with no packages on the Check List (23/12/2026).
  const customOnly = new Set();
  const NO_PKGS = "__custom";
  // The Method box of an order with no packages: the couriers (or the pasted one) and Custom.
  function noPkgSelect(p, i, chosen) {
    const own = p.row.courier && COURIERS[p.row.courier];
    const codes = own ? [] : courierCodes();
    const opt = (v, label) => '<option value="' + esc(v) + '"' + (v === chosen ? " selected" : "") + ">" + esc(label) + "</option>";
    return '<select class="' + (own ? "nsh-ship-own-cour" : "nsh-ship-fill-cour") + '" data-i="' + i + '" aria-label="Courier for ' + esc(p.row.so) + '">' +
      opt("", own ? (methodFor(p.row) || own.method).name : "Courier...") + codes.map((k) => opt(k, k)).join("") +
      opt(NO_PKGS, codes.includes("CUSTOM") ? "CUSTOM (no packages)" : "CUSTOM") + "</select>";
  }
  const joinPairs = (row) => (row.joinedWith ? row.joinedWith.map((so) => row.so + "|" + so) : [row.joinedTo + "|" + row.so]);
  function pickCouriers(plans) {
    const ask = plans.filter((p) => courierPicks[p.row.so] === undefined);
    if (ask.length) {
      let got = {};
      try {
        if (window.nshTicketCode)
          got = window.nshTicketCode.couriers(ask.map((p) => Object.assign({ order: p.row.so, entity: p.rec.customerId, state: p.rec.state, via: p.rec.shipViaId, viaName: p.rec.shipVia }, p.rec.shipTo)), ns(), courierSays);
      } catch (e) {
        console.warn("[NetSuite Helper] couriers not picked", e);
      }
      const codes = courierCodes();
      ask.forEach((p) => {
        const fam = family(p.rec.shipVia);
        const want = got[p.row.so] || (fam === "ST" ? "STE" : fam);
        const code = want && (codes.find((k) => k === want) || codes.find((k) => courierOfMethod(COURIERS[k].method.name) === want));
        if (code) courierPicks[p.row.so] = code;
      });
    }
    plans.forEach((p) => (p.pick = courierPicks[p.row.so] || ""));
  }
  // Is the row's courier really blank? Something there we don't know (UBER, a typo, a connote
  // with no courier) is never swapped for a pick: that one is chosen by hand.
  const NOT_COURIER = /^(|\d+\s*(CTNS?|CARTONS?|PLTS?|PALLETS?)\b.*|\d{1,2}\/\d{1,2}\/\d{2,4}|YES|NO)$/i;
  const stateCell = (row) => row.cells.findIndex((c) => STATES.includes(c.trim().toUpperCase()));
  function courierBlank(row) {
    const s = stateCell(row);
    const so = row.cells.findIndex((c) => c.trim().toUpperCase() === row.so);
    const look = s >= 0 ? row.cells.slice(s + 1, NOT_COURIER.test((row.cells[s + 1] || "").trim()) && (row.cells[s + 1] || "").trim() ? s + 2 : s + 3) : row.cells.slice(so + 2);
    return look.every((c) => NOT_COURIER.test(c.trim()));
  }
  // The row with the courier in its own (blank) cell, or added on like a filled-in row.
  function withCourier(row, code) {
    const s = stateCell(row);
    const cells = row.cells.slice();
    let line;
    if (s >= 0 && cells[s + 1] !== undefined && !cells[s + 1].trim() && cells[s + 2] !== undefined && !cells[s + 2].trim()) {
      cells[s + 1] = code;
      line = cells.join("\t");
    } else line = filledLine(row, code, row.qtyText);
    return Object.assign(parseRows(line)[0], { line: row.line, raw: row.raw, customer: row.customer });
  }
  // plan(), with a courier picked for the rows that have packages but no courier. They're ready
  // to ship, and the Method box changes it. A pick that can't ship as it is (StarTrack or Freeway
  // on a pallet, Myer not on Chill) leaves the courier to be chosen.
  function planList(rows, info) {
    // A wrong state in the address is put right before the courier and the sleeve code.
    rows.forEach((row) => {
      const rec = info[row.so];
      if (!rec || !rec.shipTo || row.isTO) return;
      if (!rec.stateWas) {
        let right = "";
        try {
          right = rightState(rec.shipTo.city, rec.shipTo.zip, rec.state, chillFind);
        } catch (e) {
          console.warn("[NetSuite Helper] state not checked", e);
        }
        if (right) Object.assign(rec, { stateWas: rec.state, state: right });
      }
      if (rec.stateWas) useState(row, rec.stateWas, rec.state);
    });
    const plans = planCouriers(rows, info);
    plans.forEach((p) => p.action === "ship" && !p.noPkgs && p.rec.stateWas && p.warn.push("State is " + p.rec.state + ", not " + p.rec.stateWas + " (fixed when it ships)"));
    return plans;
  }
  function planCouriers(rows, info) {
    const plans = plan(rows, info);
    const need = plans.filter((p) => canFill(p) && !p.row.courier);
    if (need.length) pickCouriers(need);
    return plans.map((p) => {
      if (!p.pick || p.why !== "Courier not recognised") return p;
      if (!courierBlank(p.row)) return Object.assign(p, { pick: "" });
      const q = plan([withCourier(p.row, p.pick)], info)[0];
      if (badCourier(q)) return Object.assign(p, { pick: "" });
      if (courierSays[p.row.so] && q.warn) q.warn.push(courierSays[p.row.so]);
      return Object.assign(q, { picked: p.pick });
    });
  }
  function fillCells(p, i, typed) {
    const needCourier = !p.row.courier || !COURIERS[p.row.courier];
    const pick = typed && typed.courier != null ? typed.courier : p.pick;
    const courier = !p.row.ctn && !p.row.plt
      ? noPkgSelect(p, i, needCourier ? pick : "")
      : needCourier
      ? '<select class="nsh-ship-fill-cour" data-i="' + i + '" aria-label="Courier for ' + esc(p.row.so) + '"><option value="">Courier...</option>' +
        courierCodes().map((k) => '<option value="' + esc(k) + '"' + (k === pick ? " selected" : "") + ">" + esc(k) + "</option>").join("") + "</select>"
      : esc(p.method ? p.method.name : p.row.courier);
    const pkgs = pkgPicker("nsh-ship-fill-pkg", i, (typed && typed.pkgs) || p.row.qtyText, p.row.so);
    return { courier, pkgs };
  }
  // The pasted line with the filled-in details added: state (if missing), courier (if missing), packages.
  function filledLine(row, courier, pkgs) {
    const add = [];
    if (!row.state || !row.cells.some((c) => STATES.includes(c.trim().toUpperCase()))) add.push(row.state || "");
    if (courier) add.push(courier, ""); // the empty cell is the CONNOTE # column
    add.push(pkgs);
    // Packages already in the row are blanked, so they aren't counted twice.
    const cells = row.cells.map((c) => (PKG_RE.test(c.replace(/\s+/g, "").toUpperCase()) ? "" : c));
    while (cells.length > 1 && !cells[cells.length - 1].trim()) cells.pop();
    // A line that's only the order number gets the tracker's order: SO, (customer), state, courier, connote, packages.
    if (cells.length === 1) cells.push("");
    return cells.concat(add).join("\t");
  }
  // What's typed in the fill-in boxes right now, by order, and which box has focus (11/12/2026).
  function liveFill(box, skip) {
    const out = { fill: {}, focus: null };
    if (!box || !box.querySelectorAll) return out;
    box.querySelectorAll("tr[data-so]").forEach((tr) => {
      const so = tr.dataset.so;
      const pk = tr.querySelector(".nsh-ship-fill-pkg");
      const co = tr.querySelector(".nsh-ship-fill-cour");
      if (so === skip || (!pk && !co)) return;
      out.fill[so] = { pkgs: pk ? pkgValue(tr, "nsh-ship-fill-pkg") : "", courier: co ? co.value : null };
      const a = document.activeElement;
      if (a && (a === pk || a === co)) out.focus = { so, cls: a === pk ? "nsh-ship-fill-pkg" : "nsh-ship-fill-cour", at: a === pk ? a.selectionStart : null };
    });
    return out;
  }
  // Enter in a packages box = check it straight away. Caught on window, capture phase: in NetSuite's
  // page form, Enter in a text box would submit the search (and freeze the tab).
  let fillEnter = null;
  let pkgEnter = null;
  let pushEnter = null;
  // Packages can be changed on a ready order after Check List (12/12/2026). Not on rows with no
  // packages (store pushes, the bottom of a joined pair) or rows copied from a two-line cell.
  const canEditPkgs = (p) => p.action === "ship" && !p.push && !p.custom && !p.row.joinedTo && !!p.row.qtyText && !(p.row.ctn && p.row.plt) && p.row.raw.indexOf("\u0001") < 0;
  // Packages are a number and a CTN / PLT list (12/12/2026).
  // Written into the row the tracker's way: 1CTN, 3CTNS, 1PLT, 2PLTS.
  const pkgParts = (text) => {
    const m = String(text || "").replace(/\s+/g, "").toUpperCase().match(/^(\d+)(C|P)/);
    return m ? { n: m[1], unit: m[2] === "P" ? "PLT" : "CTN" } : { n: "", unit: "CTN" };
  };
  // Packages for a store order that has none, or just a number (30/12/2026): they go in its
  // PLT/CTN cell (added on the end when the row has no such cell). "" empties the cell.
  const canAddPkgs = (p) => !!(p.askUnit || (p.push && p.action === "ship")) && p.row.raw.indexOf("\u0001") < 0;
  const addPkgs = (row, pkgs) => {
    const cells = row.raw.split("\t");
    const at = row.connoteAt >= 0 ? row.connoteAt + 1 : cells.length;
    while (cells.length <= at) cells.push("");
    cells[at] = pkgs;
    return cells.join("\t");
  };
  // The delivery date picked for a row without one goes in its DELIVERY cell (30/12/2026).
  const canAddDate = (p) => !!p.askDate && p.row.raw.indexOf("\u0001") < 0;
  const addDate = (row, iso) => {
    const [y, m, d] = String(iso).split("-");
    const cells = row.raw.split("\t");
    while (cells.length <= row.connoteAt + 2) cells.push("");
    cells[row.connoteAt + 2] = d + "/" + m + "/" + y;
    return cells.join("\t");
  };
  const pushPicker = (p, i) => {
    const html = pkgPicker("nsh-ship-push-pkg", i, "", p.row.so);
    if (!p.askUnit) return html;
    return html.replace('value=""', 'value="' + esc(p.row.loneCount) + '"').replace("<option selected>CTN", '<option value="" selected>Pick...</option><option>CTN');
  };
  const pkgWrite = (n, unit) => n + unit + (Number(n) > 1 ? "S" : "");
  const pkgPicker = (cls, i, text, so) => {
    const v = pkgParts(text);
    return '<input type="text" inputmode="numeric" class="' + cls + '" data-i="' + i + '" size="3" value="' + esc(v.n) + '" aria-label="How many packages for ' + esc(so) + '"> ' +
      '<select class="nsh-ship-pkg-unit" data-i="' + i + '" aria-label="Cartons or pallets for ' + esc(so) + '">' +
      ["CTN", "PLT"].map((u) => "<option" + (u === v.unit ? " selected" : "") + ">" + u + "</option>").join("") + "</select>";
  };
  // What's in a row's packages box and list, the tracker's way ("" = nothing typed). Packages typed
  // in full in the box (2PLT) still count.
  const pkgValue = (tr, cls) => {
    const box = tr && tr.querySelector("." + cls);
    const unit = tr && tr.querySelector(".nsh-ship-pkg-unit");
    const typed = String(box ? box.value : "").replace(/\s+/g, "").toUpperCase();
    if (/^\d+$/.test(typed)) return Number(typed) > 0 ? pkgWrite(String(Number(typed)), unit ? unit.value : "CTN") : typed;
    return typed;
  };
  if (window.addEventListener) ["keydown", "keypress", "keyup"].forEach((type) =>
    window.addEventListener(type, (e) => {
      const t = e.target;
      const edit = t && t.classList && t.classList.contains("nsh-ship-pkg-edit");
      const push = t && t.classList && t.classList.contains("nsh-ship-push-pkg");
      if (!t || !t.classList || (!edit && !push && !t.classList.contains("nsh-ship-fill-pkg")) || e.key !== "Enter") return;
      e.stopImmediatePropagation();
      e.preventDefault();
      const run = edit ? pkgEnter : push ? pushEnter : fillEnter;
      if (type === "keydown" && run) run(+t.dataset.i);
    }, true));

  // kept = what was already changed on the list (checking a filled-in row again): the boxes filled in,
  // the methods picked and the orders unticked, by order number.
  let checkTurn = 0;
  async function checkList(text, kept) {
    const turn = ++checkTurn;
    kept = kept || { fill: {}, method: {}, off: {} };
    const box = getPanel().querySelector("#nsh-ship-confirm");
    await freshLookups(500);
    if (turn !== checkTurn) return; // checked again since, with more filled in
    let waveNotes = [];
    try {
      const got = addWaveOrders(text, ordersOnWaves);
      waveNotes = got.notes;
      if (got.text !== text) {
        const ta = getPanel().querySelector("#nsh-ship-input");
        if (ta.value === text) ta.value = got.text;
        text = got.text;
      }
    } catch (err) {
      console.warn("[NetSuite Helper] waves not looked up", err);
    }
    const waveHtml = waveNotes.map((n) => '<p class="nsh-wave-warn">' + esc(n) + "</p>").join("");
    const rows = parseRows(text);
    if (!rows.length) {
      box.innerHTML = waveHtml || '<p class="nsh-wave-warn">No SO, TO or wave numbers found.</p>';
      return;
    }
    let info;
    try {
      info = lookup([...new Set(rows.map((r) => r.so))]);
    } catch (err) {
      alert("Ship orders: couldn't look the orders up in NetSuite. Refresh the page and try again.\n\n" + err.message);
      return;
    }
    const plans = planList(rows, info);
    plans.forEach((p) => {
      const m = p.action === "ship" && !p.push && !p.custom && kept.method[p.row.so];
      if (m) useMethod(p, m);
    });
    // Store orders whose wave isn't finished get a choice on their row (30/12/2026): mark it Done,
    // or leave it. Anything not fully picked starts on leave it, so it can be adjusted first.
    for (const p of plans) {
      if (p.action !== "ship" || !p.finishWave || !p.rec.waveId) continue;
      p.waveCheck = "ready";
      try {
        const list = await shortTasks(p.rec.waveId, p.rec.id);
        if (list.length) p.short = list;
        else if (!p.iff && !search("picktask", [["wavename", "anyof", p.rec.waveId], "AND", ["status", "anyof", ["READY", "INPROGRESS"]]], [col("status")]).length) p.waveCheck = "closed";
      } catch (err) {
        console.warn("[NetSuite Helper] pick tasks not checked", err);
        p.waveCheck = "failed";
      }
      p.hold = !!p.short || p.waveCheck !== "ready";
      p.warn = p.warn.filter((w) => !OLD_WAVE_NOTE.test(w));
    }
    if (turn !== checkTurn) return;
    const startOff = (p) => !!p.hold && !(kept.on || {})[p.row.so];
    const isOn = (p) => !startOff(p) && !kept.off[p.row.so];
    const openWaves = plans.filter((p) => p.action === "ship" && p.waveCheck);
    const picked = plans.filter((p) => p.picked && p.action === "ship");
    const toShip = plans.filter((p) => p.action === "ship");
    const flagged = plans.filter((p) => p.action === "flag" && !canFill(p) && !p.askUnit && !canAddDate(p));
    // Checking again after a change only pops up warnings that weren't shown yet (12/12/2026).
    const seenWarn = kept.applied && kept.seenWarn ? kept.seenWarn : new Set();
    const warned = toShip.filter((p) => p.warn.length && !seenWarn.has(p.row.so + "|" + p.warn.join("; ")));
    toShip.forEach((p) => p.warn.length && seenWarn.add(p.row.so + "|" + p.warn.join("; ")));
    const fills = plans.map((p, i) => (canFill(p) ? fillCells(p, i, kept.fill[p.row.so]) : null));
    // Connote and Invoice columns (3/12/2026), as in the finished table, when any row is already
    // done; those rows then just say "Already done".
    // Boxes typed in while this check ran keep their text, and the box being typed in keeps focus.
    const live = liveFill(box, kept.applied);
    Object.assign(kept.fill, live.fill);
    const doneCols = plans.some((p) => p.done);
    const doneCells = (p) =>
      !doneCols ? "" : "<td>" + (p.done && p.done.connote ? copyable(p.done.connote) : "") + "</td><td>" + (p.done && p.done.invoice ? copyable(p.done.invoice.tranid) : "") + "</td>";
    box.innerHTML = waveHtml +
      (openWaves.length ? '<p class="nsh-wave-open">' + (openWaves.length === 1 ? "1 order's wave isn't finished. Choose what to do with it on its row." : openWaves.length + " orders have a wave that isn't finished. Choose what to do on each row.") + "</p>" : "") +
      '<table class="nsh-wave-table"><tr><th>' +
      // Select-all box (2/12/2026): ticks or unticks every order that can ship; a dash when only some are.
      (plans.some((p) => p.action === "ship") ? '<label class="nsh-th-all"><input type="checkbox" class="nsh-ship-all" checked title="Tick or untick them all"> Ship</label>' : "Ship") +
      "</th><th>Order</th><th>Customer</th><th>Method</th><th>Packages</th><th>Sleeve</th>" + (doneCols ? "<th>Connote</th><th>Invoice</th>" : "") + "<th></th></tr>" +
      plans
        .map(
          (p, i) =>
            // Ship tick box (25/11/2026): ticked to start; untick to leave an order out of this run.
            '<tr data-i="' + i + '" data-so="' + esc(p.row.so) + '" class="' + (p.action === "flag" ? "nsh-wave-bad" : p.action === "skip" ? "nsh-wave-wait" : p.waveCheck ? "nsh-wave-again" : "") + (shaded(p) ? " nsh-ship-mixed" : "") + '"><td>' +
            (p.action === "ship" ? '<input type="checkbox" class="nsh-ship-pick"' + (startOff(p) ? "" : " checked") + ' aria-label="Ship ' + esc(p.row.so) + '">' : "") +
            "</td><td>" + orderLink(p) + (p.done && p.done.iff ? ' <a href="/app/accounting/transactions/itemship.nl?id=' + esc(p.done.iff.id) + '" target="_blank">' + esc(p.done.iff.tranid) + "</a>" : "") + "</td><td>" + esc(p.nsCustomer || p.row.customer) +
            "</td><td>" + (fills[i] ? fills[i].courier : p.noPkgs && !p.done ? noPkgSelect(p, i, NO_PKGS) + (p.action === "ship" ? "<br>No packages: marked Shipped and billed" : "") : p.done ? esc(p.done.method) : methodCell(p, i)) + (fills[i] ? "" : p.push ? "<br>Store order, no packages: marked Shipped only. Add packages to send it on a courier" : p.done ? "" : p.row.isTO ? "<br>Store order: packing slip, not billed" : p.interflora ? (p.paper === "both" ? "<br>Packing slip and invoice" : "<br>Packing slip, not invoice") : "") +
            "</td><td>" + (fills[i] ? fills[i].pkgs : canEditPkgs(p) && text.indexOf(p.row.raw) >= 0 ? pkgPicker("nsh-ship-pkg-edit", i, p.row.qtyText, p.row.so) : canAddPkgs(p) && text.indexOf(p.row.raw) >= 0 ? pushPicker(p, i) : esc(pkgText(p.row))) + '</td><td class="nsh-ship-sleeve">' + esc(p.action === "ship" || p.done ? p.code : "") + "</td>" + doneCells(p) + '<td><span class="nsh-ship-status">' +
            (fills[i]
              ? esc(p.why === "Courier not recognised" ? "Pick the courier" : "No PLT/CTN: type how many and pick CTN or PLT, or set Method to Custom") + (p.pick && courierSays[p.row.so] ? '<span class="nsh-ship-loud">' + esc(courierSays[p.row.so]) + "</span>" : "") + "</span><span>"
              : p.done
              ? "Already done"
              : p.action === "ship"
              ? (p.waveCheck ? waveHtmlFor(p, i, isOn(p)) + (p.warn.length || p.picked ? "<br>" + notesHtml(p) : "") : notesHtml(p))
              : canAddDate(p) && text.indexOf(p.row.raw) >= 0
              ? 'No delivery date. Pick it: <input type="date" class="nsh-ship-del" data-i="' + i + '" aria-label="Delivery date for ' + esc(p.row.so) + '">'
              : esc((p.askUnit ? "" : p.action === "flag" ? "Not shipped: " : "Skipped: ") + p.why)) + "</span>" +
            // Unjoin, in case orders were joined by mistake; Join again puts them back. On the top
            // order it's for all of them, on the others just that one.
            (p.row.joinedWith || p.row.joinedTo
              ? ' <a href="#" class="nsh-ship-unjoin" data-pair="' + esc(joinPairs(p.row).join(",")) + '">' + (p.row.joinedWith && p.row.joinedWith.length > 1 ? "Unjoin all" : "Unjoin") + "</a>"
              : p.row.unjoinPairs
              ? ' <a href="#" class="nsh-ship-unjoin" data-join="1" data-pair="' + esc(p.row.unjoinPairs.join(",")) + '">Join again</a>'
              : "") +
            (p.row.loosePairs
              ? ' <a href="#" class="nsh-ship-unjoin" data-join="1" data-pair="' + esc(p.row.loosePairs.join(",")) + '">' + (p.row.loosePairs.length > 1 ? "Join all" : "Join") + "</a>"
              : "") +
            // Already shipped by someone (or a run that stopped early): their labels may not be out.
            (p.action === "ship" && p.skipLabels
              ? '<br><label class="nsh-ship-labels"><input type="checkbox" data-order="' + esc(p.row.so) + '"> Print labels too (they didn\'t print)</label>'
              : "") +
            "</td></tr>"
        )
        .join("") +
      "</table>" +
      (toShip.length
        ? '<label class="nsh-print-stamp" id="nsh-ship-dry-row"' + (dryShown() ? "" : ' style="display:none"') + '><input type="checkbox" id="nsh-ship-dry"' + (localStorage.getItem(DRY_KEY) === "1" ? " checked disabled" : "") + "> Dry run (fill each order in, don't save anything)</label>" +
          '<label class="nsh-print-stamp"><input type="checkbox" id="nsh-ship-autoprint"' + (autoPrintOn() ? " checked" : "") + "> Send paperwork to AutoPrint</label>" +
          (toShip.some((p) => p.row.isTO && !p.push)
            ? '<label class="nsh-print-stamp"><input type="checkbox" id="nsh-ship-toslips"' + (toSlipsOn() ? " checked" : "") + "> Print packing slips for store orders</label>"
            : "") +
          '<div class="nsh-wave-actions"><button type="button" class="nsh-primary" id="nsh-ship-go">' + (toShip.every((p) => p.row.isTO) ? "Ship " : "Ship and Bill ") + toShip.filter((p) => !startOff(p)).length + " Order" + (toShip.filter((p) => !startOff(p)).length === 1 ? "" : "s") + "</button></div>"
        : '<p class="nsh-wave-warn">Nothing to ship in this list.</p>');
    const msgs = [];
    // Checking again after a change doesn't repeat orders already listed (12/12/2026).
    const newFlags = flagged.filter((p) => !seenWarn.has("flag|" + p.row.so + "|" + p.why));
    flagged.forEach((p) => seenWarn.add("flag|" + p.row.so + "|" + p.why));
    if (newFlags.length) msgs.push("Not shipped (do these by hand):\n" + newFlags.map((p) => "  " + p.row.so + ": " + p.why).join("\n"));
    const newWaves = openWaves.filter((p) => !seenWarn.has("wave|" + p.row.so + "|" + waveWhy(p)));
    newWaves.forEach((p) => seenWarn.add("wave|" + p.row.so + "|" + waveWhy(p)));
    if (newWaves.length) msgs.push("WAVE NOT FINISHED (choose what to do on the row):\n" + newWaves.map((p) => "  " + p.row.so + ", wave " + p.rec.wave + ": " + waveWhy(p) + ". " + (isOn(p) ? "Set to mark it Done and ship" : "Left alone for now")).join("\n"));
    if (warned.length) msgs.push("Check these before you start:\n" + warned.map((p) => "  " + p.row.so + ": " + p.warn.join("; ")).join("\n"));
    const tell = picked.filter((p) => !kept.told);
    if (tell.length) msgs.push("No courier pasted, so one was picked. Change it under Method if it's wrong:\n" + tell.map((p) => "  " + p.row.so + ": " + p.picked).join("\n"));
    if (msgs.length) alert("Ship orders: check your list.\n\n" + msgs.join("\n\n"));
    bindCopyables(box);
    if (live.focus) {
      const el = box.querySelector('tr[data-so="' + live.focus.so + '"] .' + live.focus.cls);
      if (el) {
        el.focus();
        if (live.focus.at != null && el.setSelectionRange) el.setSelectionRange(live.focus.at, live.focus.at);
      }
    }
    // The details go into the pasted line, then the list is checked again.
    const ta = getPanel().querySelector("#nsh-ship-input");
    const used = new Set();
    // auto = the box was left: nothing typed is fine, a typo is said on the row instead of a pop-up.
    const useFill = (i, auto) => {
      if (used.has(i)) return;
      const p = plans[i];
      const tr = box.querySelector('tr[data-i="' + i + '"]');
      const pkgBox = tr.querySelector(".nsh-ship-fill-pkg");
      const courBox = tr.querySelector(".nsh-ship-fill-cour");
      const pkgs = pkgValue(tr, "nsh-ship-fill-pkg");
      if (customOnly.has(p.row.so)) return; // just set to Custom, being checked again
      if (!PKG_RE.test(pkgs)) {
        if (auto) {
          if (pkgs) tr.querySelector(".nsh-ship-status").textContent = "Type a number, e.g. 3";
          return;
        }
        alert("Ship orders: type how many cartons or pallets " + p.row.so + " has, e.g. 3, and pick CTN or PLT.");
        return pkgBox.focus();
      }
      if (courBox && !courBox.value) {
        if (auto) {
          tr.querySelector(".nsh-ship-status").textContent = "Pick the courier";
          return;
        }
        alert("Ship orders: pick the courier for " + p.row.so + ".");
        return courBox.focus();
      }
      const line = filledLine(p.row, courBox ? courBox.value : "", pkgs);
      // A courier that can't take it: say so and leave the box to choose again.
      const q = courBox && plan(parseRows(line), info)[0];
      if (q && badCourier(q)) {
        courBox.value = "";
        alert("Ship orders: " + p.row.so + ": " + q.why + ".\n\nPick another courier, or leave it out of this run.");
        return courBox.focus();
      }
      const at = ta.value.indexOf(p.row.raw);
      if (at < 0) return alert("Ship orders: couldn't find " + p.row.so + " in the box. Add the details to its row and click Check List.");
      used.add(i);
      ta.value = ta.value.slice(0, at) + line + ta.value.slice(at + p.row.raw.length);
      recheck(p, tr);
    };
    // What's been changed on the other rows is kept through the check (boxes, methods, unticked orders).
    const recheck = (p, tr, fill) => {
      const keep = { fill: {}, method: {}, off: {}, on: {}, told: true, applied: p.row.so, seenWarn };
      plans.forEach((x, n) => {
        const r = box.querySelector('tr[data-i="' + n + '"]');
        if (r && x.hold && (r.querySelector(".nsh-ship-pick") || {}).checked) keep.on[x.row.so] = true;
        if (!r || x === p) return;
        const pk = r.querySelector(".nsh-ship-fill-pkg");
        const co = r.querySelector(".nsh-ship-fill-cour");
        const on = r.querySelector(".nsh-ship-pick");
        if (pk) keep.fill[x.row.so] = { pkgs: pkgValue(r, "nsh-ship-fill-pkg"), courier: co ? co.value : null };
        if (x.methodChosen) keep.method[x.row.so] = x.method;
        if (on && !on.checked) keep.off[x.row.so] = true;
      });
      if (p.methodChosen) keep.method[p.row.so] = p.method;
      if (fill) keep.fill[p.row.so] = fill;
      tr.querySelector(".nsh-ship-status").textContent = "Checking...";
      setTimeout(() => checkList(ta.value, keep), 30); // lets "Checking..." show first
    };
    // Packages changed on a ready order: the new amount goes in the pasted row's packages cell
    // (any other packages cell is blanked), then the list is checked again.
    const editPkgs = (i) => {
      if (used.has(i)) return;
      const p = plans[i];
      const tr = box.querySelector('tr[data-i="' + i + '"]');
      const pkgs = pkgValue(tr, "nsh-ship-pkg-edit");
      const was = pkgParts(p.row.qtyText), now = pkgParts(pkgs);
      if (now.n === was.n && now.unit === was.unit && PKG_RE.test(pkgs)) return;
      if (!PKG_RE.test(pkgs)) return (tr.querySelector(".nsh-ship-status").textContent = "Type a number, e.g. 3");
      const at = ta.value.indexOf(p.row.raw);
      if (at < 0) return alert("Ship orders: couldn't find " + p.row.so + " in the box. Change the packages in its row and click Check List.");
      let put = false;
      const line = p.row.raw.split("\t").map((c) => (!PKG_RE.test(c.replace(/\s+/g, "").toUpperCase()) ? c : put ? "" : ((put = true), pkgs))).join("\t");
      used.add(i);
      ta.value = ta.value.slice(0, at) + line + ta.value.slice(at + p.row.raw.length);
      recheck(p, tr);
    };
    // Packages added to a store order that had none: then it's a normal store shipment.
    const addToPush = (i) => {
      if (used.has(i)) return;
      const p = plans[i];
      const tr = box.querySelector('tr[data-i="' + i + '"]');
      const n = tr.querySelector(".nsh-ship-push-pkg").value.trim();
      const pkgs = n ? pkgValue(tr, "nsh-ship-push-pkg") : "";
      if (!n && !p.askUnit) return;
      if (n && !PKG_RE.test(pkgs)) {
        const unit = tr.querySelector(".nsh-ship-pkg-unit").value;
        return (tr.querySelector(".nsh-ship-status").textContent = /^\d+$/.test(n) && Number(n) && !unit ? "Pick CTN or PLT" : "Type a number, e.g. 3");
      }
      const at = ta.value.indexOf(p.row.raw);
      if (at < 0) return alert("Ship orders: couldn't find " + p.row.so + " in the box. Add the packages to its row and click Check List.");
      used.add(i);
      ta.value = ta.value.slice(0, at) + addPkgs(p.row, pkgs) + ta.value.slice(at + p.row.raw.length);
      recheck(p, tr);
    };
    box.querySelectorAll(".nsh-ship-del").forEach((el) => el.addEventListener("change", () => {
      const i = +el.dataset.i;
      const p = plans[i];
      // While the year is being typed it reads 0002, 0020...
      if (used.has(i) || !/^20[2-9]\d-\d\d-\d\d$/.test(el.value)) return;
      const at = ta.value.indexOf(p.row.raw);
      if (at < 0) return alert("Ship orders: couldn't find " + p.row.so + " in the box. Add the delivery date to its row and click Check List.");
      used.add(i);
      ta.value = ta.value.slice(0, at) + addDate(p.row, el.value) + ta.value.slice(at + p.row.raw.length);
      recheck(p, el.closest("tr"));
    }));
    pushEnter = addToPush;
    box.querySelectorAll(".nsh-ship-push-pkg").forEach((el) => el.addEventListener("change", () => addToPush(+el.dataset.i)));
    fillEnter = useFill;
    pkgEnter = editPkgs;
    box.querySelectorAll(".nsh-ship-unjoin").forEach((a) => (a.onclick = (e) => {
      e.preventDefault();
      const pairs = a.dataset.pair.split(",");
      pairs.forEach((k) => {
        if (!a.dataset.join) return unjoined.add(k);
        unjoined.delete(k);
        mergedPairs.add(k);
      });
      if (a.dataset.join) rememberPairs(pairs);
      const tr = a.closest("tr");
      recheck(plans[+tr.dataset.i], tr);
    }));
    box.querySelectorAll(".nsh-ship-pkg-edit").forEach((el) => el.addEventListener("change", () => editPkgs(+el.dataset.i)));
    // Picking CTN or PLT counts as a change once there's a number.
    box.querySelectorAll(".nsh-ship-pkg-unit").forEach((sel) => sel.addEventListener("change", () => {
      const i = +sel.dataset.i;
      const tr = sel.closest("tr");
      if (tr.querySelector(".nsh-ship-pkg-edit")) return editPkgs(i);
      if (tr.querySelector(".nsh-ship-push-pkg")) return addToPush(i);
      const pk = tr.querySelector(".nsh-ship-fill-pkg");
      if (!pk || !pk.value.trim()) return;
      if (!courierOnly(plans[i])) return useFill(i, true);
      const co = tr.querySelector(".nsh-ship-fill-cour");
      if (co && co.value) useFill(i);
    }));
    box.querySelectorAll(".nsh-ship-fill-pkg").forEach((pk) => {
      const i = +pk.dataset.i;
      if (!courierOnly(plans[i])) pk.addEventListener("change", () => useFill(i, true));
    });
    // Custom with no packages, and back again (23/12/2026). True = handled here.
    const setCustom = (sel) => {
      const p = plans[+sel.dataset.i];
      const on = sel.value === NO_PKGS;
      if (on === !!p.noPkgs && on === customOnly.has(p.row.so)) return on;
      customOnly[on ? "add" : "delete"](p.row.so);
      const tr = sel.closest("tr");
      recheck(p, tr, on ? null : { pkgs: pkgValue(tr, "nsh-ship-fill-pkg"), courier: sel.value });
      return true;
    };
    box.querySelectorAll(".nsh-ship-own-cour").forEach((sel) => sel.addEventListener("change", () => setCustom(sel)));
    // Only the courier missing (9/12/2026): choosing it is enough, there's no button.
    box.querySelectorAll(".nsh-ship-fill-cour").forEach((sel) => {
      const i = +sel.dataset.i;
      if (!courierOnly(plans[i])) return sel.addEventListener("change", () => !setCustom(sel) && sel.value && useFill(i, true));
      const pkgBox = box.querySelector('.nsh-ship-fill-pkg[data-i="' + i + '"]');
      sel.addEventListener("change", () => sel.value && useFill(i));
      pkgBox.addEventListener("change", () => sel.value && useFill(i));
    });
    const go = box.querySelector("#nsh-ship-go");
    // Unticking an order greys its row, says "Left out" and updates the button's count.
    const ticked = () => [...box.querySelectorAll(".nsh-ship-pick")].filter((cb) => cb.checked).map((cb) => plans[+cb.closest("tr").dataset.i]);
    box.querySelectorAll(".nsh-ship-pick").forEach((cb) => {
      const tr = cb.closest("tr");
      const status = tr.querySelector(".nsh-ship-status");
      const ready = status.innerHTML;
      const wave = tr.querySelector(".nsh-ship-wave"); // the row's choice and its Ship tick go together
      if (wave)
        wave.addEventListener("change", () => {
          if (cb.checked === !!wave.value) return;
          cb.checked = !!wave.value;
          cb.dispatchEvent(new Event("change"));
        });
      cb.addEventListener("change", () => {
        if (wave) wave.value = cb.checked ? "1" : "";
        else {
          tr.classList.toggle("nsh-ship-left-out", !cb.checked);
          if (cb.checked) status.innerHTML = ready;
          else status.textContent = "Left out";
        }
        const list = ticked();
        if (go) go.textContent = (list.length && list.every((x) => x.row.isTO) ? "Ship " : "Ship and Bill ") + list.length + " Order" + (list.length === 1 ? "" : "s");
      });
    });
    const picks = [...box.querySelectorAll(".nsh-ship-pick")];
    const shipAll = box.querySelector(".nsh-ship-all");
    const isShort = (cb) => !!plans[+cb.closest("tr").dataset.i].hold;
    const syncAll = () => {
      if (!shipAll) return;
      // Orders not fully picked are only ticked one by one.
      const some = picks.filter((cb) => !isShort(cb));
      const n = some.filter((cb) => cb.checked).length;
      shipAll.checked = !!some.length && n === some.length;
      shipAll.indeterminate = n > 0 && n < some.length;
    };
    syncAll();
    picks.forEach((cb) => cb.addEventListener("change", syncAll));
    // Joined orders are ticked and unticked together.
    picks.forEach((cb) => {
      const p = plans[+cb.closest("tr").dataset.i];
      const topOf = (x) => x.row.joinedTo || (x.row.joinedWith ? x.row.so : "");
      const group = topOf(p);
      if (!group) return;
      cb.addEventListener("change", () => {
        picks.forEach((o) => {
          if (o.checked === cb.checked || topOf(plans[+o.closest("tr").dataset.i]) !== group) return;
          o.checked = cb.checked;
          o.dispatchEvent(new Event("change"));
        });
      });
    });
    if (shipAll)
      shipAll.onchange = () => {
        picks.forEach((cb) => {
          if (cb.checked === shipAll.checked || (shipAll.checked && isShort(cb))) return;
          cb.checked = shipAll.checked;
          cb.dispatchEvent(new Event("change"));
        });
        syncAll();
      };
    picks.forEach((cb) => {
      if (!kept.off[plans[+cb.closest("tr").dataset.i].row.so]) return;
      cb.checked = false;
      cb.dispatchEvent(new Event("change"));
    });
    // Method dropdowns: the order ships with the chosen method and follows its courier's rules.
    box.querySelectorAll(".nsh-ship-method").forEach((sel) => {
      sel.addEventListener("change", () => {
        const p = plans[+sel.dataset.i];
        const m = shipMethods().find((x) => x.id === sel.value) || { id: sel.value, name: sel.options[sel.selectedIndex].text };
        useMethod(p, m);
        const tr = sel.closest("tr");
        const sleeve = tr.querySelector(".nsh-ship-sleeve");
        if (sleeve) sleeve.textContent = p.code;
        if ((p.row.courier === "STE" || p.row.courier === "STP") && p.row.plt) alert("Ship orders: " + p.row.so + " has pallets, and Ready Freight won't take pallets on StarTrack (22 kg limit). Pick another method or untick it.");
      });
    });
    if (go)
      go.onclick = () => {
        const list = ticked();
        if (!list.length) return alert("Ship orders: no orders are ticked.");
        list.forEach((p) => p.short && (p.shortOk = p.short.map((x) => x.id)));
        plans.forEach((p) => {
          if (p.action === "ship" && !list.includes(p)) Object.assign(p, { action: "skip", why: "Left out of this run" });
        });
        box.querySelectorAll(".nsh-ship-labels input").forEach((cb) => {
          const p = plans.find((x) => x.row.so === cb.dataset.order);
          if (p) p.skipLabels = !cb.checked;
        });
        // A hidden Dry run box never counts (it can't be seen, so it can't be meant).
        const slipBox = box.querySelector("#nsh-ship-toslips");
        if (slipBox) {
          try {
            localStorage.setItem(TO_SLIP_KEY, slipBox.checked ? "1" : "0");
            tellSettings("toSlips", slipBox.checked);
          } catch (e) {}
          plans.forEach((x) => x.row.isTO && (x.noToSlip = !slipBox.checked));
        }
        const apBox = box.querySelector("#nsh-ship-autoprint");
        if (apBox)
          try {
            localStorage.setItem(AP_KEY, apBox.checked ? "1" : "0");
            tellSettings("shipAutoPrint", apBox.checked);
          } catch (e) {}
        const dryBox = box.querySelector("#nsh-ship-dry");
        start(plans, text, (dryShown() && dryBox && dryBox.checked) || localStorage.getItem(DRY_KEY) === "1");
      };
  }

  async function helperReady() {
    const res = await toExtension("nsh-autoprint-state", {}, 20000);
    return res.ok && res.state === "running" ? "" : res.error || "The AutoPrint helper isn't running (AP? on the extension button).";
  }

  async function start(plans, text, dry) {
    const work = plans.filter((p) => p.action === "ship");
    // Is the plugin still reachable from this page? (Any answer will do, even "AutoPrint is off".)
    const ping = await toExtension("nsh-autoprint-state", {}, 15000);
    if (ping.noAnswer) {
      alert("Ship orders: the plugin was updated while this page was open, so this page can't reach it. Nothing was shipped.\n\nRefresh the page, then paste the list and try again.");
      return;
    }
    if (!dry) {
      const manual = !autoPrintOn();
      const notReady = manual ? "" : await helperReady();
      if (notReady) {
        alert("Ship orders: AutoPrint isn't ready, so labels and invoices wouldn't print. Nothing was shipped.\n\n" + notReady + "\n\nTo print them yourself instead, untick Send paperwork to AutoPrint.");
        return;
      }
      const how = manual ? "Labels and invoices go into two PDFs at the end for you to print." : "Labels and invoices print through AutoPrint as each order finishes.";
      if (!confirm("Ship and bill " + work.length + " order" + (work.length > 1 ? "s" : "") + " in NetSuite now?\n\n" + how)) return;
    }
    if (typeof window.PDFLib === "undefined") {
      alert("Ship orders: the PDF tool didn't load. Reload the extension and refresh this page.");
      return;
    }
    await run(plans, work, text, dry);
  }

  // ---------- remembering the last job (survives a page refresh) ----------
  // 24/11/2026: after a refresh, offer to bring back the last job, finished or
  // cut off mid-run. Saved in this browser as the run goes (PDF bytes aren't kept).
  const JOB_KEY = "nshShipLastJob";
  let saveTimer = null;
  function saveJob(plans, text, dry, now) {
    const write = () => {
      saveTimer = null;
      try {
        const slim = plans.map((p) => {
          const q = Object.assign({}, p);
          const jobs = p.prints || [];
          q.printedNames = jobs.slice(0, p.printedCount || 0).map((j) => j.name);
          q.queuedNames = jobs.map((j) => j.name);
          delete q.prints;
          return q;
        });
        localStorage.setItem(JOB_KEY, JSON.stringify({ saved: Date.now(), text, dry, plans: slim, merged: [...mergedPairs], unjoined: [...unjoined] }));
      } catch (e) {}
    };
    if (now) {
      clearTimeout(saveTimer);
      return write();
    }
    if (!saveTimer) saveTimer = setTimeout(write, 1000);
  }
  function loadJob() {
    try {
      const j = JSON.parse(localStorage.getItem(JOB_KEY) || "null");
      return j && Array.isArray(j.plans) ? j : null;
    } catch (e) {
      return null;
    }
  }
  // Rebuild a saved job. Anything not finished, or whose paperwork hadn't gone out, comes
  // back as failed so Retry Failed carries on: it checks NetSuite first (never ships or
  // bills twice) and only re-prints paperwork that never printed.
  function restoreJob(job) {
    const plans = job.plans;
    plans.forEach((p) => {
      if (p.action !== "ship") return;
      const printed = p.printedNames || [];
      const unsent = (p.queuedNames || []).length > printed.length;
      const d = (p.done = p.done || {});
      if (!p.skipLabels) d.labels = printed.some((n) => /^Labels_/.test(n));
      d.paper = printed.some((n) => /^(Invoice|PackingSlip)_/.test(n));
      p.prints = [];
      p.printedCount = 0;
      p.finished = true;
      if (!job.dry && (p.result === "" || p.result == null)) {
        p.result = "failed";
        p.note = "Stopped when the page was refreshed" + (p.lastStep ? " (while: " + p.lastStep + ")" : "") + ". Retry Failed carries on from there";
      } else if (!job.dry && p.result === "done" && unsent) {
        p.result = "failed";
        p.note = "Done, but its paperwork hadn't printed when the page was refreshed. Retry Failed prints it";
      }
    });
    return plans;
  }
  function restoreOffer() {
    const job = loadJob();
    if (!job || running) return "";
    const work = job.plans.filter((p) => p.action === "ship");
    if (!work.length) return "";
    const done = work.filter((p) => p.result === "done").length;
    const d = new Date(job.saved);
    const when = d.toLocaleDateString("en-AU", { day: "numeric", month: "short" }) + " " + d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" });
    return (
      '<p class="nsh-ship-restore">Last job (' + esc(when) + "): " + work.length + " order" + (work.length > 1 ? "s" : "") + ", " +
      (job.dry ? "dry run" : done + " done") + '. <a href="#" class="dottedlink" id="nsh-ship-restore">Restore it</a></p>'
    );
  }

  // What was changed on the order to get it through, as a few words ("phone, instructions").
  // The old and new text shows when the mouse is over them (7/12/2026: the full text was too long).
  function changedWords(p) {
    const names = [];
    [p.fixedState, p.fitted].forEach((text) => {
      const t = String(text || "").replace(/"[^"]*"/g, '"'); // without the quoted old and new text
      if (/^(?!suburb |postcode )[^",]+ → [A-Z]{2,3}(,|$)/.test(t)) names.push("state");
      const re = /(?:^|, )(?:(attention|addressee|phone|instructions) "|(address line) [12] "|(line 3) removed: |(suburb|postcode) )/g;
      let m;
      while ((m = re.exec(t))) names.push(m[1] || (m[2] && "street") || (m[3] && "address line 3") || m[4]);
    });
    return [...new Set(names)].join(", ");
  }
  function noteHtml(p) {
    const note = p.note || "Waiting";
    const at = note.indexOf("Changed: ");
    const full = [p.fixedState, p.fitted].filter(Boolean).join(", ");
    if (at < 0 || !full) return esc(note);
    return esc(note.slice(0, at)) + '<span class="nsh-ship-changed" title="' + esc(full) + '">' + esc(note.slice(at)) + "</span>";
  }

  function drawJob(work, title) {
    fill(
      title,
      '<table class="nsh-wave-table"><tr><th>Order</th><th>Customer</th><th>Sleeve</th><th>Connote</th><th>Invoice</th><th></th></tr>' +
        work
          .map((p) => {
            const cls = p.result === "failed" ? "nsh-wave-bad" : p.result ? "" : "nsh-wave-wait";
            const link = p.iff ? ' <a href="/app/accounting/transactions/itemship.nl?id=' + esc(p.iff.id) + '" target="_blank">' + esc(p.iff.tranid) + "</a>" : "";
            // Customer as pasted from the tracker (NetSuite's name if the row had none).
            const customer = p.row.customer || (p.rec && p.rec.customer) || "";
            return '<tr class="' + cls + '"><td>' + orderLink(p) + link + (pkgText(p.row) ? '<br><span class="nsh-ship-pkgs">' + esc(pkgText(p.row)) + "</span>" : "") + "</td><td>" + esc(customer) + "</td><td>" + esc(p.code) + "</td><td>" + copyable(p.connote) + "</td><td>" + copyable(p.invoice && p.invoice.tranid) + "</td><td>" + noteHtml(p) + "</td></tr>";
          })
          .join("") +
        "</table><div id=\"nsh-ship-after\"></div>"
    );
    bindCopyables(getPanel());
  }

  let running = false;
  async function run(plans, work, text, dry) {
    if (running) return;
    running = true;
    window.__nshBusy = true; // the extension holds back its self-update while this is set
    window.onbeforeunload = () => "Orders are still being shipped.";
    const draw = (title) => {
      drawJob(work, title);
      saveJob(plans, text, dry);
    };
    // Faster (24/11/2026): WORKERS orders are worked on at once, each in its own
    // hidden frame and billing window; their labels and invoices print strictly in the
    // pasted order (an order's paperwork waits until every order above it is finished
    // and printed). Orders finished in an earlier run count as finished.
    const todo = [];
    work.forEach((p, k) => {
      if (p.result === "done" || p.result === "dry") p.finished = true;
      else {
        p.finished = false;
        p.result = "";
        todo.push(k);
      }
    });
    let finishedCount = work.length - todo.length;
    // Manual print: nothing goes to AutoPrint. Either way the two PDFs are offered at the end.
    const manual = !dry && !autoPrintOn();
    const send = manual ? async () => {} : undefined;
    manualPdfs = null;
    paceStart();
    const title = () =>
      (dry ? "Dry Run: " : "Shipping: ") + finishedCount + " of " + work.length + " done" + (pace.on && pace.n < Math.min(WORKERS, todo.length) ? " (pages are loading slowly, so " + pace.n + " at a time)" : "");
    let nextTodo = 0;
    // If NetSuite still says its usage limit was hit, no more orders are started: the
    // rest would only fail too. They're left for Retry Failed.
    let limitHit = false;
    const worker = async (slot) => {
      await sleep(slot * 1500); // stagger the start so the pages don't all load at once
      // Slot 0 always carries on; the others stop taking orders when fewer are done at once.
      while (nextTodo < todo.length && !limitHit && slot < pace.n) {
        const k = todo[nextTodo++];
        await oneOrder(work[k], slot);
        if (work[k].result === "failed" && /usage limit|USAGE_LIMIT/i.test(work[k].note || "")) limitHit = true;
        work[k].finished = true;
        finishedCount++;
        draw(title());
        flushPrints(work, draw, title, send);
      }
    };
    await Promise.all(Array.from({ length: Math.min(WORKERS, todo.length) }, (_, slot) => worker(slot)));
    if (limitHit)
      todo.slice(nextTodo).forEach((k) => {
        Object.assign(work[k], { result: "failed", finished: true, note: "Not started: NetSuite's usage limit was hit. Use Retry Failed." });
      });
    // A save NetSuite didn't take gets one more go by itself, one order at a time, before
    // the run ends (27/11/2026). Finished steps aren't repeated (p.done), and its paperwork
    // prints once it's through.
    // Also NetSuite's "Record has been changed": the item fulfilment changed while it was open,
    // e.g. one just made by finishing its wave, still being updated (TO, 30/11/2026). Those
    // wait 15 s first so NetSuite can finish.
    if (!limitHit && !dry && setting("autoRetry", true)) {
      const changed = (k) => /has been changed/i.test(work[k].note || "");
      const again = todo.filter((k) => work[k].result === "failed" && (/didn't save/.test(work[k].note || "") || changed(k)));
      for (const k of again) {
        if (changed(k)) {
          work[k].note = "NetSuite was still updating it. Trying again shortly...";
          draw(title());
          await sleep(15000);
        }
        work[k].note = "Trying again...";
        draw(title());
        await oneOrder(work[k], 0);
        if (work[k].result !== "failed") {
          work[k].note += " (worked on the second try)";
          draw(title());
        }
        flushPrints(work, draw, title, send);
      }
    }
    await flushPrints(work, draw, title, send);
    // Every finished order's paperwork in pasted order (earlier runs of this job too, so
    // the PDFs after a Retry Failed hold the whole list). Offered with AutoPrint on as well.
    const allJobs = work.filter((p) => p.result === "done").flatMap((p) => p.prints || []);
    if (allJobs.length) {
      try {
        manualPdfs = await mergeForManual(allJobs);
        manualPdfs.manual = manual;
      } catch (err) {
        alert("Ship orders: couldn't put the paperwork into PDFs: " + err.message + "\n\nThe orders themselves are fine. Print the paperwork from NetSuite.");
      }
    }

    async function oneOrder(p, slot) {
      p.lastStep = "";
      const say = (s) => {
        p.note = s;
        p.lastStep = s.replace(/\.\.\.$/, "");
        draw(title());
      };
      try {
        await freshLookups(500);
        p.result = await runOrder(p, dry, say, slot);
        p.note = p.result === "dry"
          ? "Dry run OK: " + p.dryResult.status + ", " + p.dryResult.method + (p.dryResult.carrier ? " (" + p.dryResult.carrier + ")" : "") + ", " + p.dryResult.packages + " packages, " + p.dryResult.weight + " kg." + (p.dryOnline ? " " + p.dryOnline + "." : "") + " Not saved."
          : "Done" + (p.noBill ? ", not billed (no Bill button on the order), packing slip printed" : "") + (p.listAfter ? ", now " + p.listAfter : "");
        const changed = changedWords(p);
        if (changed) p.note += (p.note.endsWith(".") ? " " : ". ") + "Changed: " + changed;
      } catch (err) {
        p.result = "failed";
        // Say how far it got, from what's done (e.g. a page that timed out).
        const d = p.done || {};
        const where = err.where || (d.billed ? "Shipped and billed, invoice not printed" : d.shipped ? "Shipped, not billed" : "Not shipped");
        // NetSuite's own errors (nlobjError) have no .message: use their code and details.
        let why = err && err.message;
        if (!why && err && typeof err.getDetails === "function") why = "NetSuite error " + (err.getCode ? err.getCode() + ": " : "") + err.getDetails();
        if (!why) why = String(err);
        p.note = where + ": " + why + (p.lastStep ? " (while: " + p.lastStep + ")" : "");
        try {
          leavePage(getFrame(slot).contentWindow);
          getFrame(slot).src = "about:blank";
        } catch (e) {}
      }
    }
    paceEnd();
    running = false;
    window.__nshBusy = false;
    window.onbeforeunload = null;
    saveJob(plans, text, dry, true);
    showFinished(plans, work, text, dry, false);
  }

  // The finished view (also used for a restored job; quiet = no pop-ups).
  function showFinished(plans, work, text, dry, quiet, heading) {
    const failed = work.filter((p) => p.result === "failed");
    const done = work.filter((p) => p.result === "done");
    const later = done.filter((p) => p.listAfter);
    drawJob(work, heading || (dry ? "Dry Run Finished (nothing saved)" : "Shipping Finished: " + done.length + " of " + work.length + " done"));
    const after = getPanel().querySelector("#nsh-ship-after");
    after.innerHTML =
      (later.length
        ? '<p><b>Still to do:</b></p><table class="nsh-wave-table"><tr><th>Order</th><th>Connote</th><th>Invoice</th><th></th></tr>' +
          later.map((p) => "<tr><td>" + orderLink(p) + "</td><td>" + copyable(p.connote) + "</td><td>" + copyable(p.invoice && p.invoice.tranid) + "</td><td>" + esc(p.listAfter) + "</td></tr>").join("") + "</table>"
        : "") +
      (!dry && done.length
        ? '<label class="nsh-label" for="nsh-ship-out">Paste back over the same rows in the tracker</label><textarea id="nsh-ship-out" rows="5" readonly></textarea>'
        : "") +
      '<div class="nsh-wave-actions">' +
      (!dry && done.length
        ? '<button type="button" class="nsh-primary" id="nsh-ship-copy-connotes">Copy Connotes</button>' +
          '<button type="button" id="nsh-ship-copy-both">Copy Orders + Connotes</button>' +
          '<button type="button" id="nsh-ship-copy">Copy Rows</button>'
        : "") +
      (manualPdfs && manualPdfs.labels ? '<button type="button"' + (manualPdfs.manual ? ' class="nsh-primary"' : "") + ' id="nsh-ship-pdf-labels">Open Labels PDF (' + manualPdfs.labels.count + ")</button>" : "") +
      (manualPdfs && manualPdfs.papers ? '<button type="button"' + (manualPdfs.manual ? ' class="nsh-primary"' : "") + ' id="nsh-ship-pdf-papers">Open Invoices and Packing Slips PDF (' + manualPdfs.papers.count + ")</button>" : "") +
      (failed.length ? '<button type="button" id="nsh-ship-retry">Retry Failed</button>' : "") +
      (dry && localStorage.getItem(DRY_KEY) !== "1" && work.some((p) => p.result === "dry")
        ? '<button type="button" class="nsh-primary" id="nsh-ship-real">' + (work.every((w) => w.row.isTO) ? "Ship" : "Ship and Bill") + (dryShown() ? " for Real" : "") + "</button>"
        : "") +
      '<button type="button" id="nsh-ship-new">New List</button></div>' +
      "";
    bindCopyables(after);
    const out = after.querySelector("#nsh-ship-out");
    if (out) out.value = pasteBack(plans);
    const connoteOf = (p) => (p.result === "done" && p.connote ? p.connote : p.row.connote || "");
    const copyConnotes = after.querySelector("#nsh-ship-copy-connotes");
    const rowPlans = plans.filter((p) => (!p.row.joinedTo || p.row.ownLine) && !p.row.sharedLine); // one per pasted row
    if (copyConnotes) copyConnotes.onclick = (e) => copyText(rowPlans.map(connoteOf).join("\n"), e.target);
    const copyBoth = after.querySelector("#nsh-ship-copy-both");
    if (copyBoth) copyBoth.onclick = (e) => copyText(rowPlans.map((p) => p.row.so + "\t" + connoteOf(p)).join("\n"), e.target);
    const copy = after.querySelector("#nsh-ship-copy");
    if (copy) copy.onclick = (e) => copyText(out.value.split("\n").map((l) => l.split("\t").map(clipDate).join("\t")).join("\n"), e.target);
    // After a dry run: run the same pasted list for real, no re-pasting. It's
    // checked against NetSuite again first (something may have changed since).
    const real = after.querySelector("#nsh-ship-real");
    if (real)
      real.onclick = async () => {
        let fresh;
        try {
          const rows = parseRows(text);
          await freshLookups(500);
          // Couriers picked before the dry run stay the same.
          plans.forEach((x) => x.noPkgs && customOnly.add(x.row.so));
          plans.forEach((x) => x.picked && (courierPicks[x.row.so] = x.picked));
          fresh = planList(rows, lookup([...new Set(rows.map((r) => r.so))]));
          // Orders unticked before the dry run stay left out.
          const leftOut = new Set(plans.filter((x) => x.why === "Left out of this run").map((x) => x.row.so));
          fresh.forEach((x) => {
            if (x.action === "ship" && leftOut.has(x.row.so)) Object.assign(x, { action: "skip", why: "Left out of this run" });
          });
          // So does the store-order packing slip choice.
          fresh.forEach((x) => x.row.isTO && (x.noToSlip = !toSlipsOn()));
          // And the orders ticked to go out short.
          plans.filter((x) => x.shortOk).forEach((old) => fresh.filter((x) => x.row.so === old.row.so).forEach((x) => (x.shortOk = old.shortOk)));
          // Methods picked in the dropdown before the dry run carry over too.
          plans.filter((x) => x.methodChosen).forEach((old) => {
            const x = fresh.find((f) => f.row.so === old.row.so && f.action === "ship" && !f.push && !f.custom);
            if (x) useMethod(x, old.method);
          });
        } catch (err) {
          alert("Ship orders: couldn't look the orders up in NetSuite again. Refresh the page and try again.");
          return;
        }
        const changed = fresh.filter((p) => p.action !== "ship" && work.some((w) => w.row.so === p.row.so && w.result === "dry"));
        if (changed.length) alert("Ship orders: these changed since the dry run and won't be shipped:\n\n" + changed.map((p) => p.row.so + ": " + p.why).join("\n"));
        if (!fresh.some((p) => p.action === "ship")) return;
        await start(fresh, text, false);
      };
    [["#nsh-ship-pdf-labels", "labels"], ["#nsh-ship-pdf-papers", "papers"]].forEach(([sel, k]) => {
      const b = after.querySelector(sel);
      if (b) b.onclick = () => window.open(manualPdfs[k].url, "_blank");
    });
    const retry = after.querySelector("#nsh-ship-retry");
    if (retry) retry.onclick = () => run(plans, work, text, dry);
    after.querySelector("#nsh-ship-new").onclick = () => {
      putAwayJob();
      renderInput("");
    };
    if (quiet) return;
    if (manualPdfs && manualPdfs.manual && manualPdfs.missed.length) alert("Ship orders: these couldn't go into the PDFs, so print them from NetSuite:\n\n" + manualPdfs.missed.join("\n"));
    const printProblems = work.filter((p) => p.printError);
    if (printProblems.length) {
      alert("Ship orders: some paperwork didn't print (the orders themselves are fine):\n\n" + printProblems.map((p) => p.row.so + ": " + p.printError).join("\n") + "\n\nPrint these by hand, or check AutoPrint is running.");
    }
    if (failed.length) {
      alert(
        "Ship orders: " + failed.length + (failed.length > 1 ? " orders need" : " order needs") + " doing by hand (the rest carried on):\n\n" +
          failed.map((p) => p.row.so + ": " + p.note).join("\n\n") +
          "\n\nFix the problem, then click Retry Failed. Finished steps are never repeated."
      );
    }
  }

  // ---------- start ----------

  if (window.__nshShipTest) {
    Object.assign(window.__nshShipTest, { customOnly, noPkgSelect, joinPairs, pkgParts, pkgWrite, shortTasks, waveHtmlFor, addWaveOrders, monthFirst, clipDate, slashDates, parseRows, addDate, canAddDate, addPkgs, pushPicker, canAddPkgs, pkgPicker, pkgValue, unjoined, mergedPairs, mergedFromHtml, useMergeInfo, unquoteCells, pairJoined, notesHtml, shaded, rememberPairs, billAndPrint, changedWords, noteHtml, shortName, fitPhone, fitLines, fitToCourier, limitsOf, courierOfMethod, parseRows, methodFor, sleeveCode, pkgFor, sameCustomer, plan, pasteBack, family, stateFromPostcode, badState, stateCodeOf, fixState, openPage, nextLoad, formReady, readFulfilment, saveFulfilment, waitConnote, runOrder, shipAsCustom, billInBackgroundTab, canFill, filledLine, planList, rightState, followState, courierBlank, useMethod, queuePrint, flushPrints, mergeForManual, restoreJob, leftToDo, chillCheck, suburbKey, anyPicked, collectedTasks, stagingBin, waitSettled, finishWave });
    return;
  }
  // For checking the suburb/postcode rules against the live Chill list (read-only).
  window.__nshChillCheck = (city, zip, state) => chillCheck(city, zip, state, chillFind);
  if (!(leftToDo(loadJob()) && showLastJob())) renderInput("");
  // Read the shipping methods once a day for the Settings page's method boxes (one search).
  try {
    const old = JSON.parse(localStorage.getItem("nshShipMethodListAt") || "0");
    if (Date.now() - old > 864e5 || !localStorage.getItem("nshPkgTypeList"))
      setTimeout(() => {
        try {
          if (shipMethods().length && packageTypes().length) localStorage.setItem("nshShipMethodListAt", String(Date.now()));
        } catch (e) {}
      }, 4000);
  } catch (e) {}
})();
