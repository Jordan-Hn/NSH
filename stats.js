// NetSuite Helper: pending orders summary on the saved search the warehouse uses
// ("KKB BDU Sales Order Status (LS) Not Printed", searchid 146970).
//
// Runs in the page's own world (needs nlapiSearchRecord). Adds:
//   - a summary panel: how many orders are overdue / ship today / tomorrow /
//     later, Samples orders (a count only, they sit in the date sections), by department,
//     and how many are short of stock;
//     click a count to show only those rows.
//   - overdue rows highlighted (ship date before today).
//   - a STOCK column: Ready, or Short with the items, worked out like this
//     (checked against NetSuite's own Back Ordered column, 24/11/2026):
//       not committed yet = ordered - committed - already fulfilled, per stock line
//       "Back ordered" alone isn't a shortage: NetSuite often hasn't committed stock
//       that's sitting there (e.g. 60 back ordered with 1,109 available). So the
//       uncommitted amount is checked against what's Available at the line's
//       warehouse, shared out in ship-date order so two orders can't both count
//       the same stock. Not enough left = Short. Kits have no stock of their own,
//       so an uncommitted kit line shows "Check".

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

  // The pages this file dresses (4/12/2026: the online orders search too). Each one gets its
  // own copy of everything below: its own filter, remembered View and Helper view switch.
  // On the Home dashboard each search's portlet is dressed by its own copy.
  const PROFILES = [
    {
      id: "status", style: "pending", tool: "pending", searchIds: ["146970"], title: "Pending Orders", file: "Sales-Order-Status",
      keys: { view: "nshPendingView", layout: "nshPendingLayout", home: "nshHomePendingView", homeLayout: "nshHomeLayout" },
      stockAfter: ["AMOUNT"], facts: false, syncSettings: "pendingView",
    },
    {
      // "Online - Non-Shopify Sales Orders Pending" (146261) and the copy with Commit Confirmed (202745).
      id: "online", style: "online", tool: "online", searchIds: ["202745", "146261"], title: "Online Orders", file: "Online-Orders",
      keys: { view: "nshOnlineView", layout: "nshOnlineLayout", home: "nshHomeOnlineView", homeLayout: "nshHomeOnlineLayout" },
      stockAfter: ["AMT INCL. GST", "AMOUNT"], facts: true, syncSettings: "onlineView",
    },
  ];
  // More saved searches dressed the same way (Settings, 4/12/2026): each copies the Pending or
  // Online page, with its own remembered View and Helper view switch. It needs a Document
  // Number column; Ship Date makes the sections. Summary choices follow the page it copies.
  (setting("searchPages", []) || []).forEach((s) => {
    const id = String((s && s.id) || "").replace(/\D/g, "");
    if (!id || PROFILES.some((p) => p.searchIds.includes(id))) return;
    const base = PROFILES.find((p) => p.style === (s.style === "online" ? "online" : "pending"));
    const title = String(s.name || "").trim() || base.title;
    PROFILES.push(Object.assign({}, base, {
      id: "s" + id, tool: null, searchIds: [id], title, file: title.replace(/[^\w]+/g, "-").replace(/^-|-$/g, "") || "Orders",
      keys: { view: "nshView_" + id, layout: "nshLayout_" + id, home: "nshHomeView_" + id, homeLayout: "nshHomeLayout_" + id },
      stockAfter: ["AMT INCL. GST", "AMOUNT", "AMOUNT (GROSS)", "AMOUNT (NET)", "AMOUNT (FOREIGN CURRENCY)"], syncSettings: false, hideKey: base.id,
    }));
  });
  const HOME = /\/app\/center\/card\.nl$/i.test(location.pathname);
  const SEARCH_ID = (location.search.match(/[?&]searchid=(\d+)(?:&|$)/) || [])[1];
  // Pending Picking (7/12/2026): orders with a wave that isn't finished. No saved search: the
  // Helper menu opens the Pending Orders search with nshpage=picking and its list is swapped for
  // this one. With the tool off in Settings that address is just the Pending Orders page.
  const PICKING = {
    id: "picking", style: "picking", tool: "picking", searchIds: [], title: "Pending Picking", file: "Pending-Picking", picking: true,
    keys: { view: "nshPickingView", layout: "nshPickingLayout", home: "nshHomePickingView", homeLayout: "nshHomePickingLayout" },
    stockAfter: [], facts: false, syncSettings: false,
  };
  const ON_PICKING = !HOME && /[?&]nshpage=picking(&|$)/.test(location.search) && !toolOff("picking");
  if (HOME) PROFILES.forEach((p) => !toolOff(p.tool) && pendingPage(p));
  else {
    const p = ON_PICKING ? PICKING : PROFILES.find((x) => x.searchIds.includes(SEARCH_ID));
    if (p && !toolOff(p.tool)) pendingPage(p);
  }

  function pendingPage(P) {
  const onHome = HOME;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const col = (n, j) => new window.nlobjSearchColumn(n, j || null);

  // dd/mm/yyyy -> day number (local), or null.
  function dayOf(text) {
    const m = String(text || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!m) return null;
    return Math.floor(new Date(+m[3], +m[2] - 1, +m[1]).getTime() / 86400000);
  }
  const today = () => {
    const d = new Date();
    return Math.floor(new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 86400000);
  };

  // ---------- the list on the page ----------

  // The results table itself (the Summary uses the same NetSuite classes, so never
  // look rows or headers up across the whole page).
  // On the Home page this points at the portlet's table while it's being worked on.
  let ROOT = null;
  const resultsTable = () => ROOT || document.getElementById("div__body") || document;

  function readRows() {
    const head = resultsTable().querySelector("tr.uir-list-headerrow");
    if (!head) return null;
    const names = [...head.cells].map((c) => c.innerText.trim().toUpperCase());
    const at = (n) => names.indexOf(n);
    const iDoc = at("DOCUMENT NUMBER");
    if (iDoc < 0) return null;
    const iDate = at("SHIP DATE");
    const iName = at("NAME");
    const iDept = at("DEPARTMENT");
    const iMemo = at("MEMO");
    // Not the search's Total row (4/12/2026: the online orders search has one).
    return [...resultsTable().querySelectorAll("tr.uir-list-row-tr")].filter((tr) => tr.id !== "totalRow").map((tr, n) => {
      const cell = (i) => (i >= 0 && tr.cells[i] ? tr.cells[i].innerText.trim() : "");
      return { tr, n, so: cell(iDoc).toUpperCase(), date: cell(iDate), day: dayOf(cell(iDate)), name: cell(iName), dept: cell(iDept), memo: iMemo >= 0 ? cell(iMemo) : null };
    });
  }

  const isSamples = (r) => /^Samples\b/i.test(r.name);

  // Sections (Settings, 4/12/2026): Tomorrow can be left out, and a "Next N days" section added.
  const TOMORROW_ON = setting("tomorrowSection", true) !== false;
  const SOON_DAYS = Math.min(14, Math.max(0, Number(setting("soonDays", 0)) || 0));
  function bucket(r, t) {
    if (r.day == null) return "nodate";
    if (r.day < t - (Number(setting("overdueGrace", 0)) || 0)) return "overdue"; // Settings: days of grace
    if (r.day < t) return "today"; // inside the grace days: still to go today
    if (r.day === t) return "today";
    if (r.day === t + 1 && TOMORROW_ON) return "tomorrow";
    if (SOON_DAYS && r.day <= t + SOON_DAYS) return "soon";
    return "later";
  }

  // ---------- stock ----------

  // { SO: { state: "ready" | "uncommitted" | "short" | "check", lines: [text] } }
  // "uncommitted" (4/12/2026): every line is covered by what's available, but some of it
  // isn't committed to the order yet (it needs Commit Orders before it can be waved).
  const STOCK_WORD = { short: "Short", check: "Check", uncommitted: "Not committed", ready: "Ready" };
  const STOCK_COLOUR = { short: "#b00020", check: "#8a5a00", uncommitted: "#1f5fa8", ready: "#1b7f3b" };
  // Stock area tinted per state with a mark before the word (5/12/2026: the states looked alike
  // on tiles). Overdue stays the row/tile's pink; only the stock area takes these.
  // Faint on purpose (5/12/2026: strong fills made big empty boxes "a bit much").
  // Group headings (Overdue, Later...) as a dark bar so they stand out from the grey row bands (5/12/2026).
  const GROUP_BG = "#3d4757";
  const STOCK_TINT = { short: "#fcebed", check: "#fdf3e0", uncommitted: "#eaf1fb", ready: "#ecf7ef" };
  const STOCK_MARK = { short: "✕", check: "!", uncommitted: "●", ready: "✓" };
  const markOf = (state) => (STOCK_MARK[state] ? STOCK_MARK[state] + " " : "");
  // Code style, long lists (5/12/2026): two columns inside the tile. Each column is as wide as
  // the longest line, so the browser only splits when both fit; a narrow tile stays one column.
  let colProbe = null;
  function stockAllOpen(lines) {
    if (stockLabelNow() !== "code") return '<div class="nsh-stock-all">';
    if (lines.length <= 6) return '<div class="nsh-stock-all nsh-stock-codes">';
    colProbe = colProbe || document.createElement("canvas").getContext("2d");
    colProbe.font = '12px "Open Sans", Helvetica, Arial, sans-serif';
    const w = Math.ceil(Math.max(...lines.map((l) => colProbe.measureText(lineText(l)).width))) + 6;
    return '<div class="nsh-stock-all nsh-stock-codes nsh-stock-cols" style="--nsh-col-w:' + w + 'px">';
  }
  // Every stock line always shows (5/12/2026: orders get sent off and people need to see
  // all that's short). The "+N more" fold is off; set STOCK_SHOW to a number to bring it back.
  const STOCK_SHOW = Infinity;
  // Enlarge one tile (5/12/2026, "like full screen"): a bigger copy over the page; Esc, the cross
  // or a click outside closes it. Links in it still work.
  function zoomTile(tr) {
    const old = document.getElementById("nsh-tile-zoom");
    if (old) old.remove();
    const wrap = document.createElement("div");
    wrap.id = "nsh-tile-zoom";
    const table = tr.closest("table") || document.getElementById("div__body");
    // Close button sits in its own bar above the tile so the tile never covers it (5/12/2026).
    wrap.innerHTML = '<div class="nsh-zoom-box"><div class="nsh-zoom-bar"><a href="#" class="nsh-zoom-close" title="Close (Esc)">\u2715</a></div><div class="nsh-zoom-scroll"><table class="' + table.className + ' nsh-zoom-table"><tbody></tbody></table></div></div>';
    const copy = tr.cloneNode(true);
    copy.style.display = "";
    wrap.querySelector("tbody").appendChild(copy);
    const close = (e) => {
      if (e) e.preventDefault();
      wrap.remove();
      document.removeEventListener("keydown", key, true);
    };
    const key = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close(e);
      }
    };
    wrap.addEventListener("click", (e) => {
      if (e.target === wrap || (e.target.closest && e.target.closest(".nsh-zoom-close"))) close(e);
    });
    document.addEventListener("keydown", key, true);
    document.body.appendChild(wrap);
  }
  document.addEventListener("click", (e) => {
    const z = e.target.closest && e.target.closest("a.nsh-tile-zoom");
    if (z) {
      e.preventDefault();
      e.stopPropagation();
      zoomTile(z.closest("tr"));
    }
  }, true);
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a.nsh-stock-more");
    if (!a) return;
    e.preventDefault();
    e.stopPropagation();
    const td = a.closest("td");
    const open = td.classList.toggle("nsh-stock-open");
    a.textContent = open ? "Show less" : "+" + a.dataset.n + " more";
    drawBands(td.closest("table"));
  }, true);
  // Grey band behind each row of tiles (5/12/2026: hard to tell where one row ends).
  // Tiles have their own heights, so the bands are placed from where the tiles actually sit, and
  // redrawn whenever the list changes size (filter, expand, stock, window).
  // Also the Home page lists (5/12/2026: their tiles had no bands or enlarge button).
  function drawBands(table) {
    if (!table || !table.tagName) table = document.getElementById("div__body");
    const old = table && table.__nshBands;
    const tiles = !!(table && table.classList.contains("nsh-view-tiles") && table.tBodies[0]);
    if (table) table.classList.toggle("nsh-banded", tiles);
    if (table && table.parentElement) {
      // White behind the bands: NetSuite's own grey on this box beats a stylesheet, so set it here.
      const box = table.parentElement;
      box.classList.toggle("nsh-bands-host", tiles);
      if (tiles) box.style.setProperty("background-color", "#fff", "important");
      else box.style.removeProperty("background-color");
    }
    if (!tiles) {
      if (old) old.remove();
      return;
    }
    const host = table.parentElement;
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
    let layer = old;
    if (!layer || layer.parentElement !== host) {
      if (old) old.remove();
      layer = document.createElement("div");
      layer.className = "nsh-row-bands";
      host.insertBefore(layer, table);
      table.__nshBands = layer;
    }
    // An enlarge button on each tile (beside Edit | View).
    table.querySelectorAll('tr.uir-list-row-tr > td[data-area="edit"]').forEach((td) => {
      if (td.querySelector(".nsh-tile-zoom")) return;
      const b = document.createElement("a");
      b.href = "#";
      b.className = "nsh-tile-zoom";
      b.title = "Enlarge this order";
      b.textContent = "\u2922";
      td.appendChild(b);
    });
    const hr = host.getBoundingClientRect();
    const tb = table.tBodies[0].getBoundingClientRect();
    const rows = {};
    [...table.tBodies[0].children].forEach((tr) => {
      if (!tr.classList.contains("uir-list-row-tr") || tr.style.display === "none") return;
      const r = tr.getBoundingClientRect();
      if (!r.height) return;
      const k = Math.round(r.top);
      (rows[k] = rows[k] || []).push(r);
    });
    layer.innerHTML = Object.values(rows)
      .map((list) => {
        const top = Math.min(...list.map((r) => r.top)) - 8;
        const bottom = Math.max(...list.map((r) => r.bottom)) + 8;
        // The list area scrolls on its own, so add how far it's scrolled.
        return '<div style="top:' + Math.round(top - hr.top + host.scrollTop) + "px;height:" + Math.round(bottom - top) + "px;left:" + Math.round(tb.left - hr.left + host.scrollLeft + 8) + "px;width:" + Math.round(tb.width - 16) + 'px"></div>';
      })
      .join("");
    if (!table.__nshBandsWatch && window.ResizeObserver) {
      table.__nshBandsWatch = new ResizeObserver(() => requestAnimationFrame(() => drawBands(table)));
      table.__nshBandsWatch.observe(table);
    }
  }
  // Sleeves are made while the order is picked, so having none in stock isn't a shortage (7/12/2026).
  // Only the sleeve itself (a plain stock item): "Gift Box with Custom Sleeve" is an assembly and still counts.
  const isSleeve = (type, name) => type === "InvtPart" && /\bsleeves?\b/i.test(name || "");
  // NetSuite gives at most 1000 rows per search and says nothing about the rest (8/12/2026: with 20
  // big orders, two that had a wave looked like they didn't). A full answer = ask again in halves.
  function searchAll(list, run) {
    const res = run(list) || [];
    if (res.length < 1000 || list.length < 2) return res;
    const half = list.length >> 1;
    return searchAll(list.slice(0, half), run).concat(searchAll(list.slice(half), run));
  }
  // after = true: a second lot of orders that only gets what the first lot left (printed, no wave).
  let taken = {};
  // How much of a short order is missing (8/12/2026, Settings, off by default): units missing out of
  // the units still to ship. Part stock counts as there. Sleeves and kits are left out: sleeves are
  // made while picking, and a kit has no stock of its own. Never 0, and 100 only when it's all missing.
  const SHORT_PCT = setting("shortPercent", false) === true;
  function missingPct(mine, avail, rates) {
    const left = {};
    let total = 0;
    let missing = 0;
    mine.forEach((l) => {
      if (l.sleeve || l.kit || (l.need && !rates[l.item])) return;
      total += l.open;
      if (!l.need) return;
      const key = l.item + "|" + l.loc;
      if (left[key] === undefined) left[key] = l.loc ? avail[key] || 0 : 0;
      const got = Math.min(left[key], l.need);
      left[key] -= got;
      missing += l.need - got;
    });
    if (!total || !missing) return 0;
    return missing >= total ? 100 : Math.min(99, Math.max(1, Math.round((missing / total) * 100)));
  }
  // NetSuite gives order quantities in single units, but available stock in the item's stock unit
  // (9/12/2026: 2 cartons of 6 read as "need 12, have 10" with 10 cartons there). Everything is
  // compared in single units and shown in the order line's own unit, as on the order.
  const unitKey = (t) => String(t || "").trim().toLowerCase();
  const tidy = (n) => Math.round(n * 100) / 100;
  // { item: single units in one stock unit }. The order line says it when it's in the same unit,
  // otherwise it's looked up. An item left out = not known.
  function stockRates(lines) {
    const rates = {};
    lines.forEach((l) => {
      if (!l.unit && !l.stockUnit) rates[l.item] = 1; // no units on the item
      else if (l.unit === l.stockUnit) rates[l.item] = l.rate;
    });
    const rest = lines.filter((l) => l.need > 0 && !l.kit && !rates[l.item]);
    if (!rest.length) return rates;
    try {
      const size = {};
      searchAll([...new Set(rest.map((l) => l.unitType).filter(Boolean))], (some) => some.length ? window.nlapiSearchRecord("unitstype", null, [["internalid", "anyof", some]], [col("unitname"), col("conversionrate")]) : [])
        .forEach((r) => (size[r.getId() + "|" + unitKey(r.getValue("unitname"))] = Number(r.getValue("conversionrate")) || 0));
      rest.forEach((l) => {
        const n = size[l.unitType + "|" + l.stockUnit];
        if (n) rates[l.item] = n;
      });
    } catch (err) {
      console.warn("[NetSuite Helper] stock units", err);
    }
    return rates;
  }
  // Work orders not built yet (12/12/2026): Planned, Released or In Process, made from the order
  // for that line's item. { "soId|item": [{ no, status }] }. Can't look it up = none shown.
  const OPEN_WO = ["WorkOrd:A", "WorkOrd:B", "WorkOrd:D"];
  function openWorkOrders(lines) {
    const out = {};
    const ids = [...new Set(lines.filter((l) => l.soId && l.need > 0).map((l) => l.soId))];
    try {
      for (let i = 0; i < ids.length; i += 200)
        searchAll(ids.slice(i, i + 200), (some) => window.nlapiSearchRecord("workorder", null, [["mainline", "is", "T"], "AND", ["createdfrom", "anyof", some], "AND", ["status", "anyof", OPEN_WO]], [col("createdfrom"), col("item"), col("tranid"), col("statusref")])).forEach((r) => {
          const key = r.getValue("createdfrom") + "|" + r.getValue("item");
          (out[key] = out[key] || []).push({ no: String(r.getValue("tranid") || ""), status: r.getText("statusref") || "" });
        });
    } catch (err) {
      console.warn("[NetSuite Helper] work orders", err);
      return {};
    }
    return out;
  }
  function stockFor(rows, after) {
    if (!after) taken = {};
    const orders = [...new Set(rows.map((r) => r.so).filter((o) => /^SO\d+$/.test(o)))];
    const lines = [];
    for (let i = 0; i < orders.length; i += 60) {
      const anyOf = (list) => list.flatMap((o, j) => (j ? ["OR"] : []).concat([["tranid", "is", o]]));
      searchAll(orders.slice(i, i + 60), (some) => window.nlapiSearchRecord(
        "salesorder",
        null,
        [anyOf(some), "AND", ["mainline", "is", "F"], "AND", ["item.type", "anyof", ["InvtPart", "Assembly", "Kit"]], "AND", ["closed", "is", "F"]],
        [col("tranid"), col("item"), col("location"), col("quantity"), col("quantitycommitted"), col("quantityshiprecv"), col("type", "item"), col("displayname", "item"), col("quantityuom"), col("unit"), col("stockunit", "item"), col("unitstype", "item")]
      )).forEach((r) => {
        const q = Math.abs(Number(r.getValue("quantity")) || 0);
        const inUnits = Math.abs(Number(r.getValue("quantityuom")) || 0);
        const unit = unitKey(r.getValue("unit"));
        const need = q - (Number(r.getValue("quantitycommitted")) || 0) - (Number(r.getValue("quantityshiprecv")) || 0);
        lines.push({
          so: String(r.getValue("tranid")).toUpperCase(),
          soId: r.getId(),
          item: r.getValue("item"),
          name: r.getText("item"),
          // In this account the item's "display name" field holds the product code (e.g. 11GB0003).
          code: r.getValue("displayname", "item") || "",
          loc: r.getValue("location"),
          kit: r.getValue("type", "item") === "Kit",
          sleeve: isSleeve(r.getValue("type", "item"), r.getText("item")),
          need: Math.max(0, need),
          open: Math.max(0, q - (Number(r.getValue("quantityshiprecv")) || 0)),
          unit,
          rate: (inUnits && q / inUnits) || 1, // single units in one of the order line's units
          stockUnit: unit ? unitKey(r.getText("stockunit", "item")) : "",
          unitType: r.getValue("unitstype", "item") || "",
        });
      });
    }

    // What's available, per item and warehouse.
    const avail = {};
    const rates = stockRates(lines);
    const wos = openWorkOrders(lines);
    const items = [...new Set(lines.filter((l) => l.need > 0 && !l.kit).map((l) => l.item))];
    const locs = [...new Set(lines.filter((l) => l.need > 0 && l.loc).map((l) => l.loc))];
    for (let i = 0; i < items.length && locs.length; i += 300) {
      searchAll(items.slice(i, i + 300), (some) => window.nlapiSearchRecord(
        "item",
        null,
        [["internalid", "anyof", some], "AND", ["inventorylocation", "anyof", locs]],
        [col("inventorylocation"), col("locationquantityavailable")]
      )).forEach((r) => {
        const key = r.getId() + "|" + r.getValue("inventorylocation");
        avail[key] = Math.max(0, tidy((Number(r.getValue("locationquantityavailable")) || 0) * (rates[r.getId()] || 0)) - (taken[key] || 0));
      });
    }

    // Share it out in ship-date order (then list order).
    const order = rows.slice().sort((a, b) => (a.day == null ? 1e9 : a.day) - (b.day == null ? 1e9 : b.day) || a.n - b.n);
    const out = {};
    order.forEach((r) => {
      if (out[r.so]) return;
      const mine = lines.filter((l) => l.so === r.so);
      const res = { state: "ready", lines: [] };
      const pct = SHORT_PCT ? missingPct(mine, avail, rates) : 0; // before this order takes its share
      const notCommitted = [];
      mine.forEach((l) => {
        if (l.need <= 0) return;
        const wo = wos[l.soId + "|" + l.item];
        if (l.sleeve && (!l.loc || (avail[l.item + "|" + l.loc] || 0) < l.need)) return;
        const shown = (n) => tidy(n / l.rate);
        if (l.kit || !l.loc || !rates[l.item]) {
          res.lines.push({ name: l.name, code: l.code, wo, rest: shown(l.need) + " to check (" + (l.kit ? "kit" : !l.loc ? "no warehouse" : "carton size") + ")" });
          if (res.state === "ready") res.state = "check";
          return;
        }
        const key = l.item + "|" + l.loc;
        const left = avail[key] || 0;
        if (left >= l.need) {
          avail[key] = left - l.need;
          taken[key] = (taken[key] || 0) + l.need;
          notCommitted.push({ name: l.name, code: l.code, wo, rest: shown(l.need) + " not committed · " + shown(left) + " available" });
        } else {
          res.state = "short";
          res.lines.push({ name: l.name, code: l.code, wo, rest: "need " + shown(l.need) + " · have " + shown(left) });
        }
      });
      if (res.state === "ready" && notCommitted.length) {
        res.state = "uncommitted";
        res.lines = notCommitted;
      }
      if (res.state === "short" && pct) res.pct = pct;
      // Counted only when a line on show has one, so the count and the badges agree (12/12/2026).
      if (res.lines.some((l) => l.wo)) res.wo = true;
      out[r.so] = res;
    });
    return out;
  }

  // ---------- online orders: what each order still needs (4/12/2026) ----------
  // Commit Confirmed is the auto-commit tick: when sales forget it, the order's stock never
  // gets committed, so it never reaches Wave Criteria. Pending Approval orders can't be worked
  // on yet. The search's own colours flagged a department other than Online Store (orange) and a
  // channel other than KKB (yellow); here they're tags, so an overdue order still reads as overdue.
  // Progress: an item fulfilment = Fulfilled, else its newest wave, else Not started.
  // Which departments and channels are the usual ones (Settings, 4/12/2026): names, compared
  // with the last part of NetSuite's name ("Sales : Online Consol : Online Store" = Online Store),
  // case and spacing aside. An empty list turns that check off.
  const nameList = (v) => String(v == null ? "" : v).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const ONLINE_DEPTS = nameList(setting("onlineDepts", "Online Store"));
  const KKB_CHANS = nameList(setting("kkbChannels", "KKB"));
  const matchesName = (text, list) => {
    const full = String(text || "").trim().toLowerCase();
    return list.some((n) => full === n || full.split(" : ").pop() === n);
  };
  const deptOk = (f) => !f.dept || !ONLINE_DEPTS.length || matchesName(f.deptText, ONLINE_DEPTS);
  // An online order on the other lists (24/12/2026: they were getting printed with the rest): its
  // department says so, or all its stock comes from Warehouses : Online (e.g. Head Office samples),
  // see checkOnline. A badge after the customer's name, "(ONLINE)" in the exports.
  let fromOnline = new Set(); // orders whose stock all comes from the Online warehouse
  // Some of the stock from Online, some from another warehouse: listed like any other order, with
  // its own badge (24/12/2026).
  let mixedOnline = new Set();
  const MIXED = "WH + ONLINE";
  const onlineDept = (dept) => !!dept && (/\bonline\b/i.test(dept) || matchesName(dept, ONLINE_DEPTS));
  const isOnline = (r) => P.style !== "online" && (onlineDept(r.dept) || fromOnline.has(r.so));
  const onlineBadge = (r) => (isOnline(r) ? "ONLINE" : P.style !== "online" && mixedOnline.has(r.so) ? MIXED : "");
  function markOnline(rows) {
    rows.forEach((r) => {
      const says = onlineBadge(r);
      if (!says || r.tr.querySelector(".nsh-online")) return;
      const td = [...r.tr.cells].find((c) => /^name$/i.test(c.dataset.label || "")) || [...r.tr.cells].find((c) => /^document number$/i.test(c.dataset.label || ""));
      if (!td) return;
      const b = document.createElement("span");
      b.className = "nsh-online";
      b.title = says === MIXED ? "Some stock ships from Online, the rest from the warehouse" : "Online order";
      b.textContent = says;
      td.append(" ", b);
    });
  }
  const ONLINE_END = "(ONLINE)";
  const MIXED_END = "(" + MIXED + ")";
  const onlineEnd = (t) => [MIXED_END, ONLINE_END].find((e) => String(t || "").endsWith(e)) || "";
  const cellText = (td) => {
    const t = td.innerText.trim();
    return td.querySelector(".nsh-online") ? t.replace(/\s*(WH \+ ONLINE|ONLINE)$/, " ($1)") : t;
  };
  let facts = null; // { SO: { confirmed, approval, dept, deptText, chan, waves: [{ no, status }], fulfilled } }
  async function loadFacts(rows) {
    const orders = [...new Set(rows.map((r) => r.so).filter((o) => /^SO\d+$/.test(o)))];
    const out = {};
    try {
      const byId = {};
      for (let i = 0; i < orders.length; i += 60) {
        const any = [];
        orders.slice(i, i + 60).forEach((o, j) => {
          if (j) any.push("OR");
          any.push(["tranid", "is", o]);
        });
        // The channel is a custom segment: only a formula column can read it on a transaction search.
        const chan = new window.nlobjSearchColumn("formulatext");
        chan.setFormula("{cseg_dwr_chan_cat}");
        (window.nlapiSearchRecord("salesorder", null, [any, "AND", ["mainline", "is", "T"]], [col("tranid"), col("custbodydwr_comit_confirmed"), col("statusref"), col("department"), chan]) || []).forEach((r) => {
          const so = String(r.getValue("tranid")).toUpperCase();
          byId[r.getId()] = so;
          out[so] = {
            confirmed: r.getValue("custbodydwr_comit_confirmed") === "T",
            approval: r.getValue("statusref") === "pendingApproval",
            dept: String(r.getValue("department") || ""),
            deptText: r.getText("department") || "",
            chan: r.getValue(chan) || "",
            waves: [],
            fulfilled: false,
          };
        });
      }
      const ids = Object.keys(byId);
      // Waves: one result per wave line, so small batches (as Bulk Waves does).
      for (let i = 0; i < ids.length; i += 20) {
        searchAll(ids.slice(i, i + 20), (some) => window.nlapiSearchRecord("transaction", null, [["type", "anyof", "Wave"], "AND", ["appliedtotransaction", "anyof", some]], [col("tranid"), col("statusref"), col("appliedtotransaction")])).forEach((r) => {
          const so = byId[r.getValue("appliedtotransaction")];
          const no = String(r.getValue("tranid") || "");
          if (so && no && !out[so].waves.some((w) => w.no === no)) out[so].waves.push({ no, status: r.getText("statusref") || r.getValue("statusref") || "" });
        });
      }
      for (let i = 0; i < ids.length; i += 200) {
        (window.nlapiSearchRecord("transaction", null, [["type", "anyof", "ItemShip"], "AND", ["mainline", "is", "T"], "AND", ["createdfrom", "anyof", ids.slice(i, i + 200)]], [col("createdfrom")]) || []).forEach((r) => {
          const so = byId[r.getValue("createdfrom")];
          if (so) out[so].fulfilled = true;
        });
      }
    } catch (err) {
      console.warn("[NetSuite Helper] online order checks", err);
    }
    facts = out;
    return out;
  }

  // ---------- Printed, no wave (8/12/2026) ----------
  // Printing the picking ticket takes an order off this search, and Pending Picking needs a wave,
  // so one with neither a wave nor a fulfilment was on no page. A count in the Summary; click it to
  // list them. They're hidden otherwise and not in any other count. The saved search's own rules
  // are used (printed instead of not printed), without the Online customers: Online Orders has those.
  const NOWAVE = P.id === "status" && !onHome;
  const ONLINE_CUSTOMER_DEPT = "215";
  let noWave = null; // Set of order numbers once looked up; false if the look-up failed
  // Has a wave (8/12/2026): NetSuite clears "ticket printed" when an order is picked short, which
  // puts it back on this search, and Home can list orders waved since it was last refreshed.
  // Its count clicks like the others (only these, hide these, normal) but starts on hide.
  const HASWAVE = P.id === "status";
  let waveIn = false; // true = listed and counted with the rest
  let waved = null; // Set of order numbers once looked up; null if the look-up failed
  function rowIds(rows) {
    const byId = {};
    rows.forEach((r) => {
      const a = [...r.tr.querySelectorAll("a[href]")].map((x) => /\/salesord\.nl\?(?:[^#]*&)?id=(\d+)/.exec(x.getAttribute("href") || "")).find(Boolean);
      if (a && r.so) byId[a[1]] = r.so;
    });
    return byId;
  }
  // Where each order's lines ship from; the order's own location only if no line has one.
  const ONLINE_WAREHOUSE = "212";
  function loadFromOnline(rows) {
    const byId = rowIds(rows);
    const ids = Object.keys(byId);
    const at = {};
    const look = (list, filters) => {
      for (let i = 0; i < list.length; i += 200)
        (window.nlapiSearchRecord("salesorder", null, [["internalid", "anyof", list.slice(i, i + 200)], "AND"].concat(filters), [new window.nlobjSearchColumn("internalid", null, "group"), new window.nlobjSearchColumn("location", null, "group")]) || []).forEach((r) => {
          const loc = String(r.getValue("location", null, "group") || "");
          const id = String(r.getValue("internalid", null, "group"));
          if (/^\d+$/.test(loc)) (at[id] = at[id] || new Set()).add(loc);
        });
    };
    look(ids, [["mainline", "is", "F"], "AND", ["taxline", "is", "F"], "AND", ["shipping", "is", "F"]]);
    look(ids.filter((id) => !at[id]), [["mainline", "is", "T"]]);
    const some = ids.filter((id) => at[id] && at[id].has(ONLINE_WAREHOUSE));
    const sos = (list) => new Set(list.map((id) => byId[id]));
    return { all: sos(some.filter((id) => at[id].size === 1)), mixed: sos(some.filter((id) => at[id].size > 1)) };
  }
  function checkOnline(rows) {
    if (P.style === "online") return;
    try {
      const got = loadFromOnline(rows);
      fromOnline = got.all;
      mixedOnline = got.mixed;
    } catch (err) {
      console.warn("[NetSuite Helper] online warehouse", err);
      mixedOnline = new Set();
      fromOnline = new Set(); // the department still says most of them
    }
  }
  function loadWaved(rows) {
    const byId = rowIds(rows);
    const ids = Object.keys(byId);
    const out = new Set();
    for (let i = 0; i < ids.length; i += 200)
      (window.nlapiSearchRecord("transaction", null, [["type", "anyof", "Wave"], "AND", ["appliedtotransaction", "anyof", ids.slice(i, i + 200)]], [new window.nlobjSearchColumn("appliedtotransaction", null, "group")]) || []).forEach((r) => {
        const so = byId[String(r.getValue("appliedtotransaction", null, "group"))];
        if (so) out.add(so);
      });
    return out;
  }
  function checkWaved(rows) {
    if (!HASWAVE) return;
    try {
      waved = loadWaved(rows);
    } catch (err) {
      console.warn("[NetSuite Helper] has a wave", err);
      waved = null;
    }
  }
  const extraKey = (so) => (noWave && noWave.has(so) ? "nowave" : waved && waved.has(so) ? "haswave" : "");
  // Not in the list or the other counts at the moment.
  const waveOff = (r) => extraKey(r.so) === "haswave" && !waveIn; // Printed, No Wave is in the list like any order (12/12/2026)
  // Online orders on Pending Orders start hidden too (24/12/2026), and are only in their own
  // count. It clicks like Has a Wave: with the rest, only these, hidden again.
  const HIDEONLINE = P.id === "status";
  let onlineIn = false; // true = listed and counted with the rest
  const onlineOff = (r) => HIDEONLINE && !onlineIn && isOnline(r);
  const isExtra = (r) => waveOff(r) || onlineOff(r);
  const startsOff = (type, value) => type === "flag" && ((value === "haswave" && !waveIn) || (value === "online" && HIDEONLINE && !onlineIn));
  // These numbers leave out what another one hides.
  const wavedCount = (rows) => rows.filter((r) => waved.has(r.so) && !onlineOff(r)).length;
  const noWaveCount = (rows) => rows.filter((r) => noWave.has(r.so) && !onlineOff(r)).length;
  const onlineCount = (rows) => rows.filter((r) => isOnline(r) && !waveOff(r)).length;
  // Online has its own count there, so no department one as well.
  const ownDept = (dept) => !!dept && !(HIDEONLINE && onlineDept(dept));
  const EXTRA_LABEL = { haswave: "Has a Wave", nowave: "Printed, No Wave", online: "Online" };
  function noWaveFilters(expr) {
    let found = false;
    const out = (expr || []).map((x) => {
      if (!Array.isArray(x)) return x;
      if (x[0] === "printedpickingticket") {
        found = true;
        return ["printedpickingticket", "is", "T"];
      }
      return /custentity_kl_cust_department$/.test(x[0]) ? x.filter((v, i) => i < 2 || String(v) !== ONLINE_CUSTOMER_DEPT) : x;
    });
    return found ? out : null; // the search was changed: don't guess
  }
  async function loadNoWave(listed) {
    const find = (type, filters, cols) => window.nlapiSearchRecord(type, null, filters, cols) || [];
    const by = (n) => new window.nlobjSearchColumn(n, null, "group");
    const filters = noWaveFilters(window.nlapiLoadSearch(null, P.searchIds[0]).getFilterExpression());
    if (!filters) return null;
    await sleep(30); // each look-up holds the page up, so let it breathe in between
    const orders = find("salesorder", filters, ["tranid", "statusref", "shipdate", "entity", "department", "memo", "amount"].map((n) => col(n)));
    const ids = orders.map((r) => String(r.getId()));
    const started = new Set();
    for (let i = 0; i < ids.length; i += 200) {
      const some = ids.slice(i, i + 200);
      await sleep(30);
      find("transaction", [["type", "anyof", "Wave"], "AND", ["appliedtotransaction", "anyof", some]], [by("appliedtotransaction")]).forEach((r) => started.add(String(r.getValue("appliedtotransaction", null, "group"))));
      await sleep(30);
      find("transaction", [["type", "anyof", "ItemShip"], "AND", ["mainline", "is", "T"], "AND", ["createdfrom", "anyof", some]], [by("createdfrom")]).forEach((r) => started.add(String(r.getValue("createdfrom", null, "group"))));
    }
    const have = new Set(listed);
    return orders
      .filter((r) => !started.has(String(r.getId())))
      .map((r) => ({
        id: String(r.getId()), so: String(r.getValue("tranid") || "").toUpperCase(), status: r.getText("statusref") || "", date: r.getValue("shipdate") || "",
        entity: r.getValue("entity") || "", name: r.getText("entity") || "", dept: r.getText("department") || "", memo: r.getValue("memo") || "", amount: r.getValue("amount"),
      }))
      .filter((o) => o.so && !have.has(o.so)); // printed since the page opened: it's still in the list
  }
  // A row like NetSuite's own, following whatever columns the list has.
  function noWaveCell(column, o) {
    const page = "/app/accounting/transactions/salesord.nl?id=" + encodeURIComponent(o.id);
    const link = (href, text) => '<a class="dottedlink" href="' + esc(href) + '">' + esc(text) + "</a>";
    if (/^EDIT/.test(column)) return link(page + "&e=T", "Edit") + "&nbsp;|&nbsp;" + link(page, "View");
    if (column === "STATUS") return esc(o.status);
    if (column === "SHIP DATE") return esc(o.date);
    if (column === "DOCUMENT NUMBER") return link(page, o.so);
    if (column === "NAME") return o.entity ? link("/app/common/entity/entity.nl?id=" + encodeURIComponent(o.entity), o.name) : esc(o.name);
    if (column === "DEPARTMENT") return esc(o.dept);
    if (column === "MEMO") return esc(o.memo);
    if (column === "AMOUNT") return o.amount === "" || o.amount == null ? "" : Number(o.amount).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return "";
  }
  function addNoWaveRows(rows, orders) {
    const head = [...resultsTable().querySelector("tr.uir-list-headerrow").cells].map((h) => h.textContent.replace(/\s+/g, " ").trim().toUpperCase());
    const like = rows[0].tr;
    const parent = like.parentNode;
    const added = orders.map((o, i) => {
      const tr = document.createElement("tr");
      tr.className = "uir-list-row-tr uir-list-row-even";
      tr.style.display = "none";
      tr.innerHTML = head.map((h, c) => '<td class="' + esc(like.cells[c] ? like.cells[c].className : "listtext uir-list-row-cell") + '">' + noWaveCell(h, o) + "</td>").join("");
      parent.appendChild(tr);
      return { tr, n: rows.length + i, so: o.so, date: o.date, day: dayOf(o.date), name: o.name, dept: o.dept, memo: o.memo };
    });
    // The sections again, with the new rows under their ship date.
    parent.querySelectorAll("tr.nsh-group-row").forEach((g) => g.remove());
    const all = rows.concat(added);
    groupRows(all, today());
    return all;
  }

  // ---------- Pending Picking (7/12/2026) ----------
  // { order: { id, isTO, status, date, name, entity, dept, memo, waves: [{ id, no, date }], done, total, started } }
  // Waves still Released or In Progress, on orders with something left to ship. A wave is left
  // out once it's over in practice: never started but the order was fulfilled after it (the
  // Fulfill button), or started and something made after it has already shipped. NetSuite's
  // ids go up in order, so a fulfilment with a higher id than the wave came after it.
  let picks = null;
  let picksCut = false; // NetSuite gives 1000 results at most
  const PICK_STATUSES = ["B", "D", "E"].reduce((a, s) => a.concat("SalesOrd:" + s, "TrnfrOrd:" + s), []);
  function loadPicks() {
    const find = (type, filters, cols) => window.nlapiSearchRecord(type, null, filters, cols) || [];
    const by = (n) => new window.nlobjSearchColumn(n, null, "group");
    const inBatches = (list, n, fn) => {
      for (let i = 0; i < list.length; i += n) fn(list.slice(i, i + n));
    };
    const found = find(
      "transaction",
      [["type", "anyof", "Wave"], "AND", ["status", "anyof", ["Wave:B", "Wave:C"]], "AND", ["appliedtotransaction.status", "anyof", PICK_STATUSES]],
      [by("internalid"), by("tranid"), by("statusref"), by("trandate"), by("appliedtotransaction")]
    );
    picksCut = found.length >= 1000;
    let waves = found.map((r) => ({
      id: r.getValue("internalid", null, "group"),
      no: r.getValue("tranid", null, "group"),
      date: r.getValue("trandate", null, "group"),
      started: /progress/i.test(r.getText("statusref", null, "group") || ""),
      order: r.getValue("appliedtotransaction", null, "group"),
    }));
    const made = {};
    inBatches([...new Set(waves.map((w) => w.order))], 200, (ids) =>
      find("transaction", [["type", "anyof", "ItemShip"], "AND", ["mainline", "is", "T"], "AND", ["createdfrom", "anyof", ids]], [col("createdfrom"), col("statusref")]).forEach((r) => {
        const o = r.getValue("createdfrom");
        (made[o] = made[o] || []).push({ id: Number(r.getId()), shipped: /shipped/i.test(r.getValue("statusref") || "") });
      })
    );
    waves = waves.filter((w) => !(made[w.order] || []).some((f) => f.id > Number(w.id) && (f.shipped || !w.started)));
    const tasks = {};
    inBatches([...new Set(waves.map((w) => w.id))], 200, (ids) =>
      find("picktask", [["wavename", "anyof", ids]], [by("wavename"), by("status"), new window.nlobjSearchColumn("internalid", null, "count")]).forEach((r) => {
        const t = (tasks[r.getValue("wavename", null, "group")] = tasks[r.getValue("wavename", null, "group")] || { done: 0, total: 0 });
        const n = Number(r.getValue("internalid", null, "count")) || 0;
        t.total += n;
        // A picked item's task stays In Progress until the wave finishes, so only Ready is still to pick.
        if (r.getValue("status", null, "group") !== "READY") t.done += n;
      })
    );
    const out = {};
    inBatches([...new Set(waves.map((w) => w.order))], 200, (ids) =>
      find("transaction", [["internalid", "anyof", ids], "AND", ["mainline", "is", "T"]], [col("tranid"), col("type"), col("statusref"), col("shipdate"), col("entity"), col("department"), col("memo"), col("transferlocation")]).forEach((r) => {
        const so = String(r.getValue("tranid") || "").toUpperCase();
        if (!so || out[so]) return;
        const isTO = r.getValue("type") === "TrnfrOrd";
        const mine = waves.filter((w) => w.order === String(r.getId())).sort((a, b) => Number(a.id) - Number(b.id));
        const sum = (k) => mine.reduce((n, w) => n + (tasks[w.id] ? tasks[w.id][k] : 0), 0);
        out[so] = {
          id: r.getId(), isTO, waves: mine, done: sum("done"), total: sum("total"),
          started: mine.some((w) => w.started) || sum("done") > 0,
          status: r.getText("statusref") || "", date: r.getValue("shipdate") || "", dept: r.getText("department") || "", memo: r.getValue("memo") || "",
          // A transfer order's name is the store it's going to.
          name: (isTO ? r.getText("transferlocation") : r.getText("entity")) || "", entity: isTO ? "" : r.getValue("entity") || "",
        };
      })
    );
    return out;
  }
  function pickText(p) {
    const n = p.total + (p.total === 1 ? " pick" : " picks");
    if (!p.started) return "Not started" + (p.total ? ", " + n : "");
    return p.total ? p.done + " of " + p.total + " picked" : "Started";
  }
  const PICK_COLS = ["Edit | View", "Status", "Ship Date", "Document Number", "Name", "Department", "Memo", "Wave", "Wave Date", "Picking"];
  function pickCells(so, p) {
    const page = "/app/accounting/transactions/" + (p.isTO ? "trnfrord" : "salesord") + ".nl?id=" + encodeURIComponent(p.id);
    const link = (href, text) => '<a class="dottedlink" href="' + esc(href) + '">' + esc(text) + "</a>";
    return [
      link(page + "&e=T", "Edit") + " | " + link(page, "View"),
      esc(p.status),
      esc(p.date),
      link(page, so),
      p.entity ? link("/app/common/entity/entity.nl?id=" + encodeURIComponent(p.entity), p.name) : esc(p.name),
      esc(p.dept),
      esc(p.memo),
      p.waves.map((w) => link("/app/accounting/transactions/wave.nl?id=" + encodeURIComponent(w.id), w.no)).join(", "),
      esc([...new Set(p.waves.map((w) => w.date))].join(", ")),
      '<span class="' + (p.started ? "nsh-prog-wave" : "nsh-prog-none") + '">' + esc(pickText(p)) + "</span>",
    ];
  }
  // The search's own table, emptied, so the views, sections and exports all work on it.
  function pickTable() {
    let table = document.getElementById("div__body");
    if (!table) {
      // The search found nothing, so NetSuite drew no list.
      const box = document.createElement("div");
      box.className = "uir-list-body-wrapper";
      box.innerHTML = '<table id="div__body" class="uir-list-body" style="width:100%"></table>';
      (document.getElementById("body_actions") || document.getElementById("body") || document.body).appendChild(box);
      table = box.firstChild;
    }
    table.innerHTML =
      '<thead><tr class="uir-list-headerrow">' +
      PICK_COLS.map((c) => '<td class="listheadertd listheadertextb uir-list-header-td"><div class="listheader">' + esc(c) + "</div></td>").join("") +
      "</tr></thead><tbody></tbody>";
    return table;
  }
  function pickMessage(table, text) {
    table.tBodies[0].innerHTML = '<tr class="nsh-pick-message"><td colspan="' + PICK_COLS.length + '">' + esc(text) + "</td></tr>";
  }
  async function startPicking() {
    const total = (text) => {
      const t = document.getElementById("uir-total-count");
      if (t) t.textContent = text;
    };
    const h1 = document.querySelector("h1.uir-list-name") || document.querySelector(".uir-page-title h1");
    if (h1) h1.textContent = P.title;
    document.title = P.title + " - NetSuite";
    document.body.classList.add("nsh-picking");
    hideCriteriaButtons();
    hookExcelButton();
    const table = pickTable();
    total("");
    pickMessage(table, "Getting the waves from NetSuite...");
    document.documentElement.classList.remove("nsh-picking-wait");
    for (let i = 0; i < 20 && !window.nlapiSearchRecord; i++) await sleep(300);
    await sleep(50);
    try {
      picks = loadPicks();
    } catch (err) {
      console.warn("[NetSuite Helper] pending picking", err);
      return pickMessage(table, "Couldn't get the waves from NetSuite. Refresh the page to try again. (" + ((err && (err.message || (err.getDetails && err.getDetails()))) || err) + ")");
    }
    const orders = Object.keys(picks);
    total("Total: " + orders.length);
    if (!orders.length) return pickMessage(table, "No orders are waiting to be picked.");
    table.tBodies[0].innerHTML = orders
      .map((so) => '<tr class="uir-list-row-tr uir-list-row-even">' + pickCells(so, picks[so]).map((c, i) => '<td class="' + (i ? "listtext" : "listtextctr") + ' uir-list-row-cell">' + c + "</td>").join("") + "</tr>")
      .join("");
    const rows = readRows();
    checkOnline(rows);
    draw(rows, {});
    groupRows(rows, today());
    addViewField();
    applyLayout(layoutNow());
    applyFilter(rows, {}, today());
    if (picksCut) toast("There are over 1000 unfinished waves, so some orders aren't listed");
  }

  const FLAG_WORD = { online: "Online", nowave: "Printed, no wave", haswave: "Has a wave", pickwait: "Picking not started", pickpart: "Picking started", so: "Sales orders", to: "Transfer orders", notconfirmed: "Not confirmed", approval: "Pending approval", dept: "Department to check", nostart: "Not started", waved: "Waved", fulfilled: "Fulfilled", wo: "Work order" };
  const flagWord = (k) => (k.startsWith("chan:") ? k.slice(5).split(" : ").pop() : FLAG_WORD[k] || k);
  const isKkb = (chan) => !chan || !KKB_CHANS.length || matchesName(chan, KKB_CHANS);
  // Work order is a count on the order list pages, from the stock check (12/12/2026).
  function flagsOf(so) {
    const out = baseFlags(so);
    if (!P.picking && lastStock && lastStock[so] && lastStock[so].wo) out.push("wo");
    return out;
  }
  function baseFlags(so) {
    if (P.picking) return picks && picks[so] ? [picks[so].started ? "pickpart" : "pickwait", picks[so].isTO ? "to" : "so"] : [];
    if (extraKey(so)) return [extraKey(so)];
    const f = facts && facts[so];
    if (!f) return [];
    const out = [];
    if (!f.confirmed) out.push("notconfirmed");
    if (f.approval) out.push("approval");
    if (!deptOk(f)) out.push("dept");
    if (!isKkb(f.chan)) out.push("chan:" + f.chan);
    out.push(f.fulfilled ? "fulfilled" : f.waves.length ? "waved" : "nostart");
    return out;
  }
  // Summary groups: [{ key, label, n, bad }]. Department and channel counts only when there are some.
  function flagCounts(rows) {
    if (P.picking) {
      const of = (key, label) => ({ key, label, n: rows.filter((r) => flagsOf(r.so).includes(key)).length });
      return [[of("pickwait", "Not Started"), of("pickpart", "Started")], [of("so", "Sales Orders"), of("to", "Transfer Orders")]];
    }
    if (!facts) return [[{ key: "", label: "Checks", n: 0, wait: true }]];
    const n = {};
    rows.forEach((r) => flagsOf(r.so).forEach((k) => (n[k] = (n[k] || 0) + 1)));
    const item = (key, label, bad) => ({ key, label, n: n[key] || 0, bad });
    const checks = [item("notconfirmed", "Not Confirmed", true), item("approval", "Pending Approval")].concat(n.dept ? [item("dept", "Department to Check")] : []);
    const progress = [item("nostart", "Not Started"), item("waved", "Waved"), item("fulfilled", "Fulfilled")];
    const chans = Object.keys(n).filter((k) => k.startsWith("chan:")).sort((a, b) => n[b] - n[a]).map((k) => item(k, flagWord(k)));
    return [checks, progress].concat(chans.length ? [chans] : []);
  }
  // Checks and Progress columns, straight after Stock.
  function drawFacts(rows, stock) {
    const head = resultsTable().querySelector("tr.uir-list-headerrow");
    const stockHead = head && head.querySelector(".nsh-stock-head");
    if (stockHead && !head.querySelector(".nsh-checks-head")) {
      const mk = (cls, text) => {
        const th = stockHead.cloneNode(false);
        th.className = th.className.replace("nsh-stock-head", cls);
        th.innerHTML = '<div class="listheader">' + text + "</div>";
        return th;
      };
      const progress = mk("nsh-progress-head", "Progress");
      stockHead.after(progress);
      stockHead.after(mk("nsh-checks-head", "Checks"));
    }
    rows.forEach((r) => {
      let checks = r.tr.querySelector(".nsh-checks-cell");
      const stockTd = r.tr.querySelector(".nsh-stock-cell");
      if (!checks && stockTd) {
        const progress = document.createElement("td");
        progress.className = "listtext uir-list-row-cell nsh-progress-cell";
        checks = document.createElement("td");
        checks.className = "listtext uir-list-row-cell nsh-checks-cell";
        stockTd.after(progress);
        stockTd.after(checks);
        const bg = stockTd.style.getPropertyValue("background-color");
        if (bg) [checks, progress].forEach((td) => td.style.setProperty("background-color", bg, "important"));
      }
      if (!checks) return;
      const f = facts && facts[r.so];
      const progress = r.tr.querySelector(".nsh-progress-cell");
      if (!facts) {
        checks.innerHTML = '<span class="nsh-stock-wait">Checking...</span>';
        progress.textContent = "";
        return;
      }
      if (!f) {
        checks.textContent = progress.textContent = "";
        return;
      }
      const tag = (cls, text, title) => '<span class="nsh-tag nsh-tag-' + cls + '"' + (title ? ' title="' + esc(title) + '"' : "") + ">" + esc(text) + "</span>";
      const tags = [];
      if (!f.confirmed) {
        // Stock already committed (e.g. by hand) makes it less urgent.
        const committed = stock && stock[r.so] && stock[r.so].state === "ready";
        tags.push(committed ? tag("soft", "Not confirmed", "Commit Confirmed isn't ticked, but the stock is already committed") : tag("bad", "Not confirmed", "Commit Confirmed isn't ticked, so the stock won't be committed"));
      }
      if (f.approval) tags.push(tag("warn", "Pending approval"));
      if (!deptOk(f)) tags.push(tag("warn", "Department: " + (f.deptText.split(" : ").pop() || "none")));
      if (!isKkb(f.chan)) tags.push(tag("info", f.chan.split(" : ").pop()));
      checks.innerHTML = tags.join(" ");
      if (f.fulfilled) progress.innerHTML = '<span class="nsh-prog-done">Fulfilled</span>';
      else if (f.waves.length) {
        const w = f.waves.slice().sort((a, b) => (Number(b.no.replace(/\D/g, "")) || 0) - (Number(a.no.replace(/\D/g, "")) || 0))[0];
        progress.innerHTML = '<span class="nsh-prog-wave">Wave ' + esc(w.no) + "</span>" + (w.status ? ' <span class="nsh-prog-note">' + esc(w.status) + "</span>" : "");
      } else progress.innerHTML = '<span class="nsh-prog-none">Not started</span>';
    });
  }

  // How stock items are named (27/11/2026): product code, name, or both. The Stock field
  // next to View picks it; remembered per browser, and the Home portlet follows it too.
  // A choice made on this page is also saved in Settings (3/12/2026), so the two never disagree
  // and a later Settings save doesn't put the old one back. content.js does the saving.
  const tellSettings = (key, value) => {
    try {
      window.postMessage({ nshSetting: 1, key, value }, location.origin);
    } catch (e) {}
  };
  const STOCK_LABEL_KEY = "nshStockLabel";
  const STOCK_LABELS = [
    ["both", "Code + name"],
    ["code", "Code"],
    ["name", "Name"],
  ];
  function stockLabelNow() {
    let v = "both";
    try {
      v = localStorage.getItem(STOCK_LABEL_KEY) || "both";
    } catch (e) {}
    return STOCK_LABELS.some((l) => l[0] === v) ? v : "both";
  }
  function itemLabel(l) {
    const mode = stockLabelNow();
    if (mode === "code" && l.code) return l.code;
    if (mode === "both" && l.code && l.code !== l.name) return l.code + " " + l.name;
    return l.name;
  }
  // "(WO)" = a work order for that item isn't built yet. On the page it's a small badge instead.
  const lineText = (l) => itemLabel(l) + ": " + l.rest + (l.wo ? " (WO)" : "");
  const woTip = (l) => l.wo.map((w) => w.no + ": " + w.status).join("\n");

  // Stock lines in the PDF (27/11/2026: all-red text was hard to read): only "Short:" /
  // "Check:" keeps the colour; each item is dark text with its code/name in bold.
  function stockHtml(r) {
    return (
      '<span class="nsh-ps-state">' + esc(markOf(r.stock || "check") + (STOCK_WORD[r.stock] || "Check") + ":") + "</span>" +
      r.stockDetail
        .split("\n")
        .map((l) => {
          const i = l.lastIndexOf(": ");
          return '<div class="nsh-ps-line">' + (i > 0 ? "<b>" + esc(l.slice(0, i)) + "</b>: " + '<span class="nsh-ps-qty">' + esc(l.slice(i + 2)) + "</span>" : esc(l)) + "</div>";
        })
        .join("")
    );
  }

  // ---------- drawing ----------

  const LABELS = { overdue: "Overdue", today: "Ship today", tomorrow: "Tomorrow", soon: "Next " + SOON_DAYS + " days", later: "Later", samples: "Samples", nodate: "No ship date" };
  // The sections in Summary order, without the ones turned off in Settings.
  // Samples (5/12/2026): no section of their own any more, they sit under their ship date like
  // any order; the Samples count still picks them out (inBucket).
  const BUCKETS = ["overdue", "today", "tomorrow", "soon", "later", "samples", "nodate"].filter(
    (b) => (b !== "tomorrow" || TOMORROW_ON) && (b !== "soon" || SOON_DAYS)
  );
  const inBucket = (r, t, b) => (b === "samples" ? isSamples(r) : bucket(r, t) === b);
  // Summary numbers hidden in Settings (4/12/2026), per page: "orders", "bucket:today",
  // "stock:ready", "flag:waved", "dept:*" (every department), "flag:chan:*" (every channel).
  const HIDDEN = new Set(((setting("summaryHide", {}) || {})[P.hideKey || P.id] || []).map(String));
  const showStat = (type, value) =>
    !HIDDEN.has(type + ":" + value) && !(type === "dept" && HIDDEN.has("dept:*")) && !(type === "flag" && String(value).startsWith("chan:") && HIDDEN.has("flag:chan:*"));
  // Several counts can be picked at once (24/11/2026): { bucket: [], stock: [], dept: [], flag: [] }.
  // Within one kind = either (Overdue or Ship today); across kinds = both (Overdue and
  // Stock short). null when nothing is picked.
  let filter = null;
  // Memo words (5/12/2026): a count per word in Settings (default MULTIDROP), click to show only
  // those orders. Spaces and dashes are ignored, so "MULTI-DROP" and "Multi drop" count too.
  // Lists with no Memo column look through the whole row.
  const MEMO_TAGS = String(setting("memoTags", "MULTIDROP") || "").split(",").map((t) => t.trim()).filter(Boolean);
  const squash = (s) => String(s || "").toUpperCase().replace(/[\s\-_]+/g, "");
  const memoHas = (r, tag) => squash(r.memo == null ? r.tr.textContent : r.memo).includes(squash(tag));
  const picked = (type, value) => !!(filter && filter[type] && filter[type].includes(value));
  // Three clicks (5/12/2026): once = only these, twice = hide these (filter.not), three = back to normal.
  const KINDS = ["bucket", "stock", "dept", "flag", "memo"];
  const notPicked = (type, value) => !!(filter && filter.not && (filter.not[type] || []).includes(value));
  const anyNot = (f) => !!(f && f.not && KINDS.some((k) => (f.not[k] || []).length));
  const statClass = (type, value) => (picked(type, value) ? " nsh-stat-on" : notPicked(type, value) || startsOff(type, value) ? " nsh-stat-off" : "");
  const statTip = (type, value) =>
    startsOff(type, value) ? ' title="Hiding these. Click to show them in the list."' :
    picked(type, value) ? ' title="Showing only these. Click to hide them instead."' : notPicked(type, value) ? ' title="Hiding these. Click to show everything again."' : ' title="Click to show only these. Click again to hide them."';
  // Ship date range (3/12/2026): filter.from / filter.to as yyyy-mm-dd, either may be empty.
  const hasDates = (f) => !!(f && (f.from || f.to));
  // Search (3/12/2026): filter.q. Commas (or ; or new lines) mean any of these (7/12/2026);
  // within one, every word must be somewhere in the row. Several order numbers with only
  // spaces between them, or pasted run together, are any of these too.
  const isOrderNo = (w) => /^(?:[a-z]{2,3})?\d{5,}$/.test(w);
  function searchTerms(q) {
    const out = [];
    String(q || "")
      .toLowerCase()
      .replace(/(\d{5,})(?=[st]o\d{5,})/g, "$1,") // SO123456SO123457
      .split(/[;\n\r\t]+|,(?!\d{3}(?!\d))|(?<=\d{4}),/) // not the comma in 1,250.00
      .forEach((part) => {
        const words = part.split(/\s+/).filter(Boolean);
        const orders = words.filter(isOrderNo);
        if (orders.length < 2) return words.length && out.push(words);
        const rest = words.filter((w) => !isOrderNo(w));
        orders.forEach((o) => out.push(rest.concat(o)));
      });
    return out;
  }
  const searchWords = (f) => searchTerms(f && f.q);
  // For headings and file names: long lists are cut to the first few.
  const searchText = (max) => {
    const terms = searchWords(filter);
    return terms.length <= max ? '"' + filter.q + '"' : '"' + terms.slice(0, max).map((t) => t.join(" ").toUpperCase()).join(", ") + '" + ' + (terms.length - max) + " more";
  };
  const keepFilter = (f) => (f.bucket.length || f.stock.length || f.dept.length || f.flag.length || (f.memo || []).length || anyNot(f) || hasDates(f) || searchWords(f).length ? f : null);
  function setSearch(q) {
    const f = filter || { bucket: [], stock: [], dept: [], flag: [] };
    f.q = String(q || "").trim();
    filter = keepFilter(f);
  }
  function togglePick(type, value) {
    const f = filter || { bucket: [], stock: [], dept: [], flag: [] };
    f.not = f.not || {};
    const drop = (list) => (list || []).filter((v) => v !== value);
    if (value === "haswave" && !waveIn) waveIn = true;
    else if (value === "haswave" && picked(type, value)) {
      f[type] = drop(f[type]);
      waveIn = false;
    }
    else if (startsOff(type, value)) onlineIn = true;
    else if (HIDEONLINE && type === "flag" && value === "online" && picked(type, value)) {
      f[type] = drop(f[type]);
      onlineIn = false;
    }
    else if (picked(type, value)) {
      f[type] = drop(f[type]);
      f.not[type] = drop(f.not[type]).concat(value);
    } else if (notPicked(type, value)) f.not[type] = drop(f.not[type]);
    else f[type] = (f[type] || []).concat(value);
    filter = keepFilter(f);
  }
  const isoDay = (iso) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
    return m ? dayOf(Number(m[3]) + "/" + Number(m[2]) + "/" + m[1]) : null;
  };
  const isoText = (iso) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
    return m ? Number(m[3]) + "/" + Number(m[2]) + "/" + m[1] : "";
  };
  function setDates(from, to) {
    const f = filter || { bucket: [], stock: [], dept: [], flag: [] };
    f.from = from || "";
    f.to = to || "";
    filter = keepFilter(f);
  }
  const datesText = (f) =>
    !hasDates(f) ? "" : f.from && f.to ? (f.from === f.to ? "Ship date " + isoText(f.from) : "Ship date from " + isoText(f.from) + " to " + isoText(f.to)) : f.from ? "Ship date from " + isoText(f.from) : "Ship date up to " + isoText(f.to);

  function applyFilter(rows, stock, t) {
    const shown = {};
    const terms = searchWords(filter);
    rows.forEach((r) => {
      let show = !isExtra(r);
      const flags = filter ? flagsOf(r.so).concat(isOnline(r) ? ["online"] : []) : [];
      if (filter) {
        if (filter.bucket.length && !filter.bucket.some((b) => inBucket(r, t, b))) show = false;
        if (filter.dept.length && !filter.dept.includes(r.dept)) show = false;
        if (filter.stock.length && !(stock && stock[r.so] && filter.stock.includes(stock[r.so].state))) show = false;
        if (filter.flag.length && !flags.some((k) => filter.flag.includes(k))) show = false;
        if ((filter.memo || []).length && !filter.memo.some((tag) => memoHas(r, tag))) show = false;
        if (anyNot(filter)) {
          const no = filter.not;
          if ((no.bucket || []).some((b) => inBucket(r, t, b))) show = false;
          if ((no.dept || []).includes(r.dept)) show = false;
          if ((no.stock || []).length && stock && stock[r.so] && no.stock.includes(stock[r.so].state)) show = false;
          if ((no.flag || []).length && flags.some((k) => no.flag.includes(k))) show = false;
          if ((no.memo || []).some((tag) => memoHas(r, tag))) show = false;
        }
        if (filter.from && (r.day == null || r.day < isoDay(filter.from))) show = false;
        if (filter.to && (r.day == null || r.day > isoDay(filter.to))) show = false;
        // Whole row, stock lines included (textContent also has the full stock list).
        if (terms.length) {
          const hay = (r.tr.textContent || "").toLowerCase();
          if (!terms.some((words) => words.every((w) => hay.includes(w)))) show = false;
        }
      }
      r.tr.style.display = show ? "" : "none";
      if (show) shown[bucket(r, t)] = (shown[bucket(r, t)] || 0) + 1;
    });
    // Stripes again over just the rows showing (a filter left the pattern
    // uneven), counted per section in the order on screen.
    const seen = {};
    [...resultsTable().querySelectorAll("tr.uir-list-row-tr")].forEach((tr) => {
      const r = rows.find((x) => x.tr === tr);
      if (!r || tr.style.display === "none") return;
      const b = bucket(r, t);
      const i = (seen[b] = (seen[b] || 0) + 1) - 1;
      tr.classList.remove("uir-list-row-even", "uir-list-row-odd");
      tr.classList.add(i % 2 ? "uir-list-row-odd" : "uir-list-row-even");
      shade(tr, b === "overdue" ? OVERDUE_BG : i % 2 ? STRIPE_BG : "#ffffff", b === "overdue" ? OVERDUE_BG : "#ffffff");
    });
    // Section headings: hide empty ones, show how many are listed.
    resultsTable().querySelectorAll("tr.nsh-group-row").forEach((g) => {
      const n = shown[g.dataset.bucket] || 0;
      g.style.display = n ? "" : "none";
      g.querySelector(".nsh-group-count").textContent = n + (n === 1 ? " order" : " orders");
    });
    const bandsFor = ROOT;
    if (!bandsFor || bandsFor.tagName) requestAnimationFrame(() => drawBands(bandsFor));
  }

  // Easier reading (fine to remodel the page): orders grouped under
  // Overdue / Ship today / Tomorrow / Later headings, by ship date
  // inside each. Rows are moved, not changed, so their links still work.
  const GROUP_ORDER = ["overdue", "today", "tomorrow", "soon", "later", "nodate"];

  // The saved search highlights every row bold yellow, written onto each cell as
  // a forced inline style, so it says nothing and is hard to read (
  // 24/11/2026). Replace it per cell with plain rows: normal text, white / light
  // grey stripes, light red for overdue.
  // Cells point at a variable rather than the colour itself, so the Tiles view can
  // swap the stripes for plain white cards (content.css sets --nsh-cell-bg there).
  const STRIPE_BG = setting("stripeColour", "#e8edf4"); // Settings
  const OVERDUE_BG = setting("overdueColour", "#fbe3e3");
  function shade(tr, colour, tileColour) {
    tr.style.setProperty("--nsh-row-bg", colour);
    tr.style.setProperty("--nsh-cell-bg", colour);
    tr.style.setProperty("--nsh-tile-bg", tileColour || colour);
    [...tr.cells].forEach((td) => {
      td.style.setProperty("background-color", "var(--nsh-cell-bg, " + colour + ")", "important");
      td.style.setProperty("border-color", "#ffffff " + colour + " #ffffff " + colour, "important");
      td.style.removeProperty("font-weight");
    });
  }
  function groupRows(rows, t) {
    if (!rows.length || rows[0].tr.parentNode.querySelector("tr.nsh-group-row")) return;
    const parent = rows[0].tr.parentNode;
    const width = rows[0].tr.cells.length;
    GROUP_ORDER.forEach((b) => {
      const mine = rows.filter((r) => bucket(r, t) === b).sort((x, y) => (x.day == null ? 1e9 : x.day) - (y.day == null ? 1e9 : y.day) || x.n - y.n);
      if (!mine.length) return;
      const head = document.createElement("tr");
      head.className = "nsh-group-row";
      head.dataset.bucket = b;
      head.innerHTML = '<td colspan="' + width + '"><span class="nsh-group-name">' + esc(LABELS[b]) + '</span> <span class="nsh-group-count"></span></td>';
      parent.appendChild(head);
      mine.forEach((r, i) => {
        // Keep NetSuite's alternating row shading within each section.
        r.tr.classList.remove("uir-list-row-even", "uir-list-row-odd");
        r.tr.classList.add(i % 2 ? "uir-list-row-odd" : "uir-list-row-even");
        shade(r.tr, b === "overdue" ? OVERDUE_BG : i % 2 ? STRIPE_BG : "#ffffff", b === "overdue" ? OVERDUE_BG : "#ffffff");
        parent.appendChild(r.tr);
      });
    });
    // The Total row stays last; the search's colour key no longer applies (rows get our colours).
    const total = parent.querySelector(":scope > tr#totalRow");
    if (total) parent.appendChild(total);
    resultsTable().querySelectorAll("tr.uir-list-legend-row").forEach((tr) => (tr.style.display = "none"));
  }

  // STOCK column, straight after AMOUNT (or after the last column if there's no AMOUNT).
  function drawStock(rows, stock) {
    const head = resultsTable().querySelector("tr.uir-list-headerrow");
    const headNames = head ? [...head.cells].map((c) => c.innerText.trim().toUpperCase()) : [];
    let at = -1;
    P.stockAfter.forEach((n) => at < 0 && (at = headNames.indexOf(n)));
    if (at < 0) at = headNames.length - 1;
    if (head && !head.querySelector(".nsh-stock-head")) {
      const th = head.cells[at].cloneNode(false);
      // Not the copied column's id, sort click or right alignment (4/12/2026: copied from an amount
      // column, the heading sat at the right and a click sorted by amount).
      th.className = (head.cells[at].className || "").replace(/\buir-list-header-align-\w+/g, "") + " nsh-stock-head";
      ["id", "onclick", "style"].forEach((a) => th.removeAttribute(a));
      th.innerHTML = '<div class="listheader">Stock</div>';
      head.cells[at].after(th);
    }
    rows.forEach((r) => {
      let td = r.tr.querySelector(".nsh-stock-cell");
      if (!td) {
        td = document.createElement("td");
        td.className = "listtext uir-list-row-cell nsh-stock-cell";
        const before = r.tr.cells[at] || r.tr.lastElementChild;
        before.after(td);
        // Same shade as the rest of its row.
        const bg = before.style.getPropertyValue("background-color");
        if (bg) td.style.setProperty("background-color", bg, "important");
      }
      const s = stock && stock[r.so];
      // The cell's own colour variable, so the stripes (shade) and Tiles keep working around it.
      if (s && STOCK_TINT[s.state]) {
        td.style.setProperty("--nsh-cell-bg", STOCK_TINT[s.state]);
        td.style.setProperty("--nsh-stock-line", STOCK_COLOUR[s.state]); // tiles: a thin line above the strip
      } else ["--nsh-cell-bg", "--nsh-stock-line"].forEach((k) => td.style.removeProperty(k));
      if (!stock) td.innerHTML = '<span class="nsh-stock-wait">Checking...</span>';
      else if (!s) td.textContent = "";
      else if (s.state === "ready") td.innerHTML = '<span class="nsh-stock-ready">Ready</span>';
      else {
        // First item, then "+N more"; the full list (needed vs available) on hover.
        const names = s.lines.map(itemLabel);
        const texts = s.lines.map(lineText);
        td.innerHTML =
          '<span class="nsh-stock-' + s.state + '" data-detail="' + esc(texts.join("\n")) + '">' +
          STOCK_WORD[s.state] +
          // Drawn by content.css, so it isn't text: exports, copies and the search box never see it.
          (s.pct ? '<span class="nsh-stock-pct" data-pct="' + s.pct + '%"></span>' : "") +
          ": " + '<span class="nsh-stock-brief">' + esc(names[0]) + (names.length > 1 ? " +" + (names.length - 1) + " more" : "") + "</span></span>" +
          stockAllOpen(s.lines) +
          s.lines.map((l, i) => '<div class="nsh-stock-line' + (i >= STOCK_SHOW ? " nsh-stock-extra" : "") + '">' + esc(itemLabel(l)) + ': <span class="nsh-ps-qty">' + esc(l.rest) + "</span>" + (l.wo ? '<span class="nsh-wo" title="' + esc(woTip(l)) + '">WO</span>' : "") + "</div>").join("") +
          (s.lines.length > STOCK_SHOW ? '<a href="#" class="nsh-stock-more" data-n="' + (s.lines.length - STOCK_SHOW) + '">+' + (s.lines.length - STOCK_SHOW) + " more</a>" : "") +
          "</div>";
      }
    });

  }

  let lastStock = null;
  const woCount = (rows) => (lastStock ? rows.filter((r) => lastStock[r.so] && lastStock[r.so].wo).length : 0);
  function draw(rows, stock) {
    lastStock = stock;
    const t = today();
    const counts = {};
    const depts = {};
    const listed = rows.filter((r) => !isExtra(r)); // the others are only in their own count
    rows.forEach((r) => {
      const b = bucket(r, t);
      r.tr.classList.toggle("nsh-overdue-row", b === "overdue");
      if (isExtra(r)) return;
      counts[b] = (counts[b] || 0) + 1;
      if (isSamples(r)) counts.samples = (counts.samples || 0) + 1;
      // Pending Picking has no department counts (12/12/2026): a TO's department is its store, one box each.
      if (ownDept(r.dept) && !P.picking) depts[r.dept] = (depts[r.dept] || 0) + 1; // none when the list has no Department column (4/12/2026)
    });

    if (!P.picking) drawStock(rows, stock);
    if (P.facts) drawFacts(rows, stock);

    labelCells(rows);

    // Summary panel.
    let panel = document.getElementById("nsh-stats-panel");
    if (!panel) {
      // NetSuite's own Filters box (same classes; its CSS folds it with "collapsed").
      panel = document.createElement("div");
      panel.id = "nsh-stats-panel";
      panel.className = "uir-filters nsh-stats-box";
      panel.innerHTML =
        '<div class="uir-filters-header"><span><span class="ns-icon ns-filters-onoff-button" role="button" tabindex="0"></span><span>Summary</span></span></div><div class="uir-filters-body"></div>';
      const fold = () => {
        panel.classList.toggle("collapsed");
        window.dispatchEvent(new Event("resize"));
      };
      panel.querySelector(".uir-filters-header").onclick = fold;
      panel.querySelector(".ns-filters-onoff-button").onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          fold();
        }
      };
      const anchor = document.querySelector(".uir-page-title") || document.body.firstChild;
      anchor.parentNode.insertBefore(panel, anchor.nextSibling);
    }
    // Built from NetSuite's own list-table classes (same as the results below),
    // counts as NetSuite's dotted links ("more similar to the style of netsuite").
    const stockCounts = { short: 0, check: 0, ready: 0, uncommitted: 0 };
    if (stock) listed.forEach((r) => stock[r.so] && stockCounts[stock[r.so].state]++);
    const count = (type, value, n, bad) =>
      n
        ? '<a href="#" class="dottedlink nsh-stat' + (bad ? " nsh-stat-bad" : "") + statClass(type, value) + '"' + statTip(type, value) + ' data-type="' + type + '" data-value="' + esc(value) + '">' + n + "</a>"
        : '<span class="nsh-stat-zero">0</span>';
    const table = (cols) =>
      !cols.length ? "" :
      '<table class="uir-list-body nsh-stats-table"><tr class="uir-list-headerrow">' +
      cols.map((c) => '<td class="listheadertd listheadertextb uir-list-header-td"><div class="listheader">' + esc(c[0]) + "</div></td>").join("") +
      '</tr><tr class="uir-list-row-tr uir-list-row-even">' +
      cols.map((c) => '<td class="listtext uir-list-row-cell">' + c[1] + "</td>").join("") +
      "</tr></table>";
    const when = (showStat("orders", "") && !HIDDEN.has("orders") ? [["Orders", String(listed.length)]] : []).concat(
      BUCKETS.filter((b) => (b !== "nodate" || counts[b]) && showStat("bucket", b)).map((b) => [LABELS[b], count("bucket", b, counts[b], b === "overdue")])
    );
    const stockCols = P.picking ? [] : stock
      ? [["Stock Short", count("stock", "short", stockCounts.short, true), "short"], ["Not Committed", count("stock", "uncommitted", stockCounts.uncommitted), "uncommitted"], ["Stock Ready", count("stock", "ready", stockCounts.ready), "ready"]]
          .concat(stockCounts.check ? [["Stock to Check", count("stock", "check", stockCounts.check), "check"]] : [])
          .filter((c) => showStat("stock", c[2]))
          .concat(woCount(listed) && showStat("flag", "wo") ? [["Work Order", count("flag", "wo", woCount(listed))]] : [])
      : [["Stock", '<span class="nsh-stat-zero">Checking...</span>']];
    const deptCols = Object.keys(depts)
      .filter((d) => showStat("dept", d))
      .sort((a, b) => depts[b] - depts[a])
      .map((d) => [d.split(" : ").pop(), count("dept", d, depts[d])]);
    const memoCols = MEMO_TAGS.filter((tag) => showStat("memo", tag)).map((tag) => [tag, count("memo", tag, listed.filter((r) => memoHas(r, tag)).length)]);
    const flagTables = P.facts || P.picking ? flagCounts(rows, stock).map((grp) => table(grp.filter((x) => x.wait || showStat("flag", x.key)).map((x) => [x.label, x.wait ? '<span class="nsh-stat-zero">Checking...</span>' : count("flag", x.key, x.n, x.bad)]))).join("") : "";
    const extraTable = table(
      (waved && showStat("flag", "haswave") ? [[EXTRA_LABEL.haswave, count("flag", "haswave", wavedCount(rows))]] : []).concat(
        HIDEONLINE && showStat("flag", "online") ? [[EXTRA_LABEL.online, count("flag", "online", onlineCount(rows))]] : [],
        NOWAVE && showStat("flag", "nowave") && noWave !== false ? [[EXTRA_LABEL.nowave, noWave ? count("flag", "nowave", noWaveCount(rows)) : '<span class="nsh-stat-zero">Checking...</span>']] : []
      )
    );
    const body = panel.querySelector(".uir-filters-body");
    body.innerHTML =
      '<div class="nsh-stats-tables">' + table(when.concat(stockCols)) + flagTables + extraTable + table(memoCols) + table(deptCols) + "</div>" +
      (filter ? '<p class="nsh-stats-showing">' + esc(showingText()) + '. <a href="#" class="dottedlink" id="nsh-stat-all">Show all</a></p>' : "");
    currentRows = rows;
    body.querySelectorAll(".nsh-stat[data-type]").forEach((b) => {
      b.onclick = (e) => {
        e.preventDefault();
        togglePick(b.dataset.type, b.dataset.value);
        applyFilter(rows, stock, t);
        draw(rows, stock);
      };
    });
    const df = document.getElementById("nsh-dates-field");
    if (df) {
      df.querySelector(".nsh-date-from").value = (filter && filter.from) || "";
      df.querySelector(".nsh-date-to").value = (filter && filter.to) || "";
    }
    const sb = document.querySelector("#nsh-search-field input");
    // No search in the filter (e.g. Show all) = an empty box; otherwise leave the box alone while typing.
    if (sb && (!filter || !filter.q)) sb.value = "";
    else if (sb && document.activeElement !== sb) sb.value = filter.q;
    const all = body.querySelector("#nsh-stat-all");
    if (all)
      all.onclick = (e) => {
        e.preventDefault();
        filter = null;
        applyFilter(rows, stock, t);
        draw(rows, stock);
      };
  }

  // The filter in words for headings (3/12/2026: "overdue or ship today or tomorrow, stock
  // short" was hard to read): "Ship date: Overdue, Ship today, Tomorrow · Stock: Short".
  function filterText() {
    if (!filter) return "";
    const cap = (t) => String(t).charAt(0).toUpperCase() + String(t).slice(1);
    const parts = [];
    if (filter.bucket.length) parts.push("Ship date: " + filter.bucket.map((v) => LABELS[v]).join(", "));
    if (filter.stock.length) parts.push("Stock: " + filter.stock.map((v) => STOCK_WORD[v] || cap(v)).join(", "));
    if (filter.dept.length) parts.push("Department: " + filter.dept.map((v) => v.split(" : ").pop()).join(", "));
    if (filter.flag.length) parts.push(filter.flag.map(flagWord).join(", "));
    if ((filter.memo || []).length) parts.push("Memo: " + filter.memo.join(", "));
    if (hasDates(filter)) parts.push(datesText(filter));
    if (searchWords(filter).length) parts.push("Search: " + searchText(10));
    return parts.join("  \u00b7  ");
  }
  // Hidden counts (the second click), in words: "Samples, Stock Short".
  function notWords(lower) {
    if (!anyNot(filter)) return [];
    const no = filter.not;
    const w = [].concat(
      (no.bucket || []).map((v) => LABELS[v]),
      (no.stock || []).map((v) => "Stock " + (STOCK_WORD[v] || v)),
      (no.dept || []).map((v) => v.split(" : ").pop()),
      (no.flag || []).map(flagWord),
      no.memo || []
    );
    return lower ? w.map((x) => String(x).toLowerCase()) : w;
  }
  // The whole line: "Showing only Ship date: Overdue. Hiding Samples" / "Hiding Samples".
  function showingText() {
    if (!filter) return "";
    const shown = filterText();
    const hid = notWords().join(", ");
    return (shown ? "Showing only " + shown : "") + (shown && hid ? ". " : "") + (hid ? "Hiding " + hid : "");
  }
  function filterLabel() {
    if (!filter) return "";
    const parts = [];
    if (filter.bucket.length) parts.push(filter.bucket.map((v) => LABELS[v].toLowerCase()).join(" or "));
    if (filter.stock.length) parts.push("stock " + filter.stock.map((v) => (STOCK_WORD[v] || v).toLowerCase()).join(" or "));
    if (filter.dept.length) parts.push(filter.dept.map((v) => v.split(" : ").pop()).join(" or "));
    if (filter.flag.length) parts.push(filter.flag.map((v) => flagWord(v).toLowerCase()).join(" or "));
    if ((filter.memo || []).length) parts.push(filter.memo.join(" or ").toLowerCase());
    if (hasDates(filter)) parts.push(datesText(filter).replace(/^Ship date /, "").replace(/\/(\d{4})/g, ""));
    if (searchWords(filter).length) parts.push(searchText(3));
    notWords(true).forEach((w) => parts.push("not " + w));
    return parts.join(", ");
  }

  // ---------- export through NetSuite's own Excel button ----------
  // 24/11/2026: use the page's Excel icon, with a choice of our tracker
  // layout or NetSuite's standard export. The click is caught before NetSuite's
  // handler; "NetSuite standard export" lets the same click through untouched.
  // Exports the rows showing (all, or the current filter), in the order shown.
  let currentRows = [];
  let passThrough = false;
  const listedOrders = () =>
    currentRows
      .filter((r) => r.tr.style.display !== "none" && /^(SO|TO)\d+$/.test(r.so))
      .sort((a, b) => (a.tr.compareDocumentPosition(b.tr) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
      .map((r) => r.so);

  function toast(msg) {
    const t = document.createElement("div");
    t.className = "nsh-toast";
    t.textContent = msg;
    document.body.appendChild(t);
    requestAnimationFrame(() => t.classList.add("nsh-show"));
    setTimeout(() => {
      t.classList.remove("nsh-show");
      setTimeout(() => t.remove(), 400);
    }, 1800);
  }

  // Each listed order's stock as the Tracker layout Excel shows it (2/12/2026):
  // "Ready", or "Short: " / "Check: " and every item, as on the page.
  function stockTexts() {
    const out = {};
    if (!lastStock) return out;
    Object.keys(lastStock).forEach((o) => {
      const s = lastStock[o];
      if (!s) return;
      out[o] = s.state === "ready" ? "Ready" : STOCK_WORD[s.state] + ": " + s.lines.map(lineText).join("; ");
    });
    return out;
  }
  // Copy tracker rows: the same rows as Copy Tracker Row on an order's page (9/12/2026), from the
  // order number on (no picking date), with the courier. Browsers only allow copying shortly after
  // a click, so rows that took too long are kept for the next one.
  let readyRows = null; // { key, ex }
  function copyTrackerRows() {
    const key = listedOrders().join(",");
    const done = (ex) => {
      readyRows = null;
      ex.copy();
      toast("Copied " + ex.count + " tracker row" + (ex.count === 1 ? "" : "s"));
    };
    if (readyRows && readyRows.key === key) return done(readyRows.ex);
    const started = Date.now();
    exportListed((ex) => {
      if (Date.now() - started < 4000) return done(ex);
      // The click no longer counts after a long look-up (10/12/2026): the plugin copies them.
      const late = ex.copyLate ? ex.copyLate() : Promise.resolve(false);
      late.then((ok) => {
        if (ok) return toast("Copied " + ex.count + " tracker row" + (ex.count === 1 ? "" : "s"));
        readyRows = { key, ex };
        alert("The rows are ready. Choose Copy tracker rows again to copy them.");
      });
    }, { fromOrder: true, guessCourier: true });
  }
  function exportListed(fn, opts) {
    const api = window.__nshOrderExport;
    if (!api) return alert("Export: the export tool didn't load. Reload the extension and refresh this page.");
    const orders = listedOrders();
    if (!orders.length) return alert("Export: no orders showing.");
    document.body.style.cursor = "progress";
    setTimeout(async () => {
      try {
        await api.room(orders.length);
        const ex = api.trackerExport(orders, opts);
        fn(ex);
        if (ex.missing.length) alert("Export: not found in NetSuite: " + ex.missing.join(", "));
      } catch (err) {
        alert("Export: couldn't get the orders from NetSuite.\n\n" + (err.message || (err.getDetails && err.getDetails()) || err));
      }
      document.body.style.cursor = "";
    }, 30);
  }

  // Same dropdown look as NetSuite's menus (its dropdown classes; content.css has the box).
  const MENU_CLS = {
    menu: "uif1146 uif1148 uif1151 uif1152 uif1154 uif1155 uif1156",
    group: "uif1157 uif1159 uif1162 uif1164 uif1166 uif1169",
    item: "uif1170 uif1172 uif1175 uif1180 uif1183",
    a: "uif1117 uif1184 uif1187 uif1188 uif1181",
    div: "uif1189 uif1191 uif1194 uif1200",
    span: "uif1092 uif1116 uif1118 uif1198",
    hover: "uif1176",
  };
  // choices = [[value, text]]; onPick(value). Clicking the same anchor again closes it.
  function dropMenu(anchor, choices, onPick) {
    const old = document.getElementById("nsh-export-menu");
    if (old) {
      const same = old.nshAnchor === anchor;
      old.remove();
      if (same) return;
    }
    const cls = MENU_CLS;
    const menu = document.createElement("div");
    menu.id = "nsh-export-menu";
    menu.nshAnchor = anchor;
    menu.className = "nsh-nav-drop";
    menu.innerHTML =
      '<div class="nsh-nav-drop-body"><div role="menu" class="' + cls.menu + '">' +
      choices
        .map(
          (c) =>
            '<div role="group" class="' + cls.group + '"><div role="menuitem" class="nsh-nav-row ' + cls.item + '" data-choice="' + c[0] + '">' +
            '<a class="' + cls.a + '" href="#"><div class="' + cls.div + '"><span class="' + cls.span + '">' + esc(c[1]) + "</span></div></a></div></div>"
        )
        .join("") +
      "</div></div>";
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.top = r.bottom + 4 + "px";
    menu.style.left = Math.min(r.left, window.innerWidth - menu.offsetWidth - 8) + "px";
    menu.style.display = "block";
    const close = (e) => {
      if (!menu.contains(e.target) && !anchor.contains(e.target)) {
        menu.remove();
        document.removeEventListener("mousedown", close, true);
      }
    };
    menu.querySelectorAll(".nsh-nav-row").forEach((row) => {
      row.addEventListener("mouseenter", () => row.classList.add(cls.hover));
      row.addEventListener("mouseleave", () => row.classList.remove(cls.hover));
      row.addEventListener("click", (e) => {
        e.preventDefault();
        menu.remove();
        document.removeEventListener("mousedown", close, true);
        onPick(row.dataset.choice);
      });
    });
    setTimeout(() => document.addEventListener("mousedown", close, true), 0);
  }

  function exportMenu(button) {
    const n = listedOrders().length;
    const what = (filter ? filterLabel() + ", " : "") + n + " order" + (n === 1 ? "" : "s");
    const isPrint = button.classList.contains("uir-list-print");
    const isCsv = button.classList.contains("uir-list-export-csv");
    const isPdf = button.classList.contains("uir-list-export-pdf");
    // Each icon its own job (5/12/2026): the PDF icon saves files (PDF, image), the printer prints.
    const choices = isPdf
      ? [
          ["pdf", "This page as a PDF, " + what],
          ["image", "This page as an image (PNG), " + what],
          ["image-copy", "Copy this page as an image, " + what],
          ["standard", "NetSuite standard PDF export"],
        ]
      : isPrint
      ? [
          ["print", "Print this page, " + what],
          ["standard", "NetSuite standard print"],
        ]
      : isCsv
        ? [
            ["page-csv", "This page's layout (CSV), " + what],
            ["tracker-csv", "Tracker layout (CSV), " + what],
            ["copy", "Copy tracker rows, " + what],
            ["standard", "NetSuite standard export"],
          ]
        : [
            ["page", "This page's layout (Excel), " + what],
            ["tracker", "Tracker layout (Excel), " + what],
            ["copy", "Copy tracker rows, " + what],
            ["standard", "NetSuite standard export"],
          ];
    // NetSuite's own exports would give the search behind this page, not the picking list.
    dropMenu(button, P.picking ? choices.filter((c) => c[0] !== "standard") : choices, (choice) => {
        if (choice === "standard") {
          passThrough = true;
          button.click();
          passThrough = false;
        } else if (choice === "copy") {
          copyTrackerRows();
        } else if (choice === "pdf") {
          pagePdf();
        } else if (choice === "print") {
          printPage();
        } else if (choice === "image" || choice === "image-copy") {
          pageImage(choice === "image-copy");
        } else if (choice === "page") {
          pageExcel();
        } else if (choice === "page-csv") {
          pageCsv();
        } else if (choice === "tracker-csv") {
          exportListed((ex) => saveFile(ex.csv(), "text/csv", pageTitle() + " (tracker) " + todayText().replace(/\//g, "-") + ".csv"));
        } else {
          exportListed((ex) => {
            const d = new Date();
            const when = String(d.getDate()).padStart(2, "0") + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + d.getFullYear();
            ex.download(P.title + (filter ? " - " + filterLabel() : "") + " " + when + ".xlsx");
          }, P.picking ? {} : { stock: stockTexts() });
        }
    });
  }

  // ---------- this page as it looks: PDF and Excel ----------
  // 24/11/2026: the print icon saves the page as a PDF in its current layout
  // (summary, sections, colours, stock), and the Excel icon has a version laid out like
  // the page too. Both use only what's showing (all, or the current filter).

  const todayText = () => {
    const d = new Date();
    return String(d.getDate()).padStart(2, "0") + "/" + String(d.getMonth() + 1).padStart(2, "0") + "/" + d.getFullYear();
  };
  const pageTitle = () => P.title + (filter ? " - " + filterLabel() : "");

  // What's showing, section by section, read from the page itself.
  // Read in the plain table layout whatever the View is (tiles hide the header and
  // move cells), so the PDF/Excel/CSV come out the same; put back straight after.
  // With a filter on, the exports' Summary counts only the orders showing, and leaves out what
  // none of them are (3/12/2026: the PDF/image showed every count from the whole list).
  function filteredSummary() {
    const t = today();
    const rows = currentRows.filter((r) => r.tr.style.display !== "none");
    const counts = {};
    const depts = {};
    const stockCounts = { short: 0, ready: 0, check: 0, uncommitted: 0 };
    rows.forEach((r) => {
      const b = bucket(r, t);
      counts[b] = (counts[b] || 0) + 1;
      if (isSamples(r)) counts.samples = (counts.samples || 0) + 1;
      if (ownDept(r.dept) && !P.picking) depts[r.dept] = (depts[r.dept] || 0) + 1; // none when the list has no Department column (4/12/2026)
      const st = lastStock && lastStock[r.so];
      if (st) stockCounts[st.state]++;
    });
    const when = (HIDDEN.has("orders") ? [] : [["Orders", String(rows.length)]])
      .concat(BUCKETS.filter((b) => counts[b] && showStat("bucket", b)).map((b) => [LABELS[b], String(counts[b])]))
      .concat([["Stock Short", "short"], ["Not Committed", "uncommitted"], ["Stock Ready", "ready"], ["Stock to Check", "check"]].filter((x) => stockCounts[x[1]] && showStat("stock", x[1])).map((x) => [x[0], String(stockCounts[x[1]])]))
      .concat(woCount(rows) && showStat("flag", "wo") ? [["Work Order", String(woCount(rows))]] : []);
    const dept = Object.keys(depts)
      .filter((d) => showStat("dept", d))
      .sort((a, b) => depts[b] - depts[a])
      .map((d) => [d.split(" : ").pop(), String(depts[d])]);
    const flags = P.facts || P.picking ? flagCounts(rows, lastStock).map((grp) => grp.filter((x) => x.n && showStat("flag", x.key)).map((x) => [x.label, String(x.n)])).filter((g) => g.length) : [];
    const extras = Object.keys(EXTRA_LABEL).map((k) => [EXTRA_LABEL[k], String(rows.filter((r) => (k === "online" ? HIDEONLINE && isOnline(r) : extraKey(r.so) === k)).length)]).filter((c) => c[1] !== "0");
    if (extras.length) flags.push(extras);
    // Memo words too (5/12/2026), like the page's Summary.
    const memo = MEMO_TAGS.filter((tag) => showStat("memo", tag)).map((tag) => [tag, String(rows.filter((r) => memoHas(r, tag)).length)]).filter((c) => c[1] !== "0");
    return [when].concat(flags, memo.length ? [memo] : [], [dept]);
  }
  function pageSnapshot() {
    const table = document.getElementById("div__body");
    const view = [...table.classList].filter((c) => /^nsh-view-/.test(c));
    table.classList.remove(...view);
    try {
      const snap = readSnapshot(table);
      if (filter) snap.summary = filteredSummary();
      return snap;
    } finally {
      table.classList.add(...view);
    }
  }
  function readSnapshot(table) {
    const head = table.querySelector("tr.uir-list-headerrow");
    const cols = [...head.cells].map((c, i) => ({ i, name: c.innerText.trim(), px: c.getBoundingClientRect().width })).filter((c) => !/EDIT|VIEW/i.test(c.name) && c.name);
    const groups = [];
    let group = null;
    [...table.querySelectorAll("tr")].forEach((tr) => {
      if (tr.style.display === "none") return;
      if (tr.classList.contains("nsh-group-row")) {
        group = { title: tr.innerText.replace(/\s+/g, " ").trim(), bucket: tr.dataset.bucket, rows: [] };
        groups.push(group);
        return;
      }
      if (!tr.classList.contains("uir-list-row-tr")) return;
      if (!group) groups.push((group = { title: "", bucket: "", rows: [] }));
      const stockCell = tr.querySelector(".nsh-stock-cell span");
      group.rows.push({
        cells: cols.map((c) => (tr.cells[c.i] ? cellText(tr.cells[c.i]) : "")),
        overdue: tr.classList.contains("nsh-overdue-row") || group.bucket === "overdue",
        stock: stockCell ? (["short", "check", "uncommitted"].find((s) => stockCell.classList.contains("nsh-stock-" + s)) || "ready") : "",
        stockDetail: stockCell ? stockCell.getAttribute("data-detail") || "" : "",
      });
    });
    const summary = [...document.querySelectorAll("#nsh-stats-panel .nsh-stats-table")].map((t) => {
      const rows = [...t.rows];
      return rows.length > 1 ? [...rows[0].cells].map((c, i) => [c.innerText.trim(), rows[1].cells[i] ? rows[1].cells[i].innerText.trim() : ""]) : [];
    });
    return { cols, groups, summary };
  }

  // Print: a clean copy of the summary and the list, shown only while printing, landscape.
  // (5/12/2026: "This page as a PDF" now saves a file straight away, see pagePdf.)
  function printPage() {
    const snap = pageSnapshot();
    if (!snap.groups.some((g) => g.rows.length)) return alert("Print: no orders showing.");
    const old = document.getElementById("nsh-print-sheet");
    if (old) old.remove();
    const sheet = document.createElement("div");
    sheet.id = "nsh-print-sheet";
    const summaryHtml = snap.summary
      .map((pairs) => '<table class="nsh-print-summary"><tr>' + pairs.map((p) => "<th>" + esc(p[0]) + "</th>").join("") + "</tr><tr>" + pairs.map((p) => "<td>" + esc(p[1]) + "</td>").join("") + "</tr></table>")
      .join("");
    const onlineHtml = (v) => {
      const e = onlineEnd(v);
      return e ? esc(v.slice(0, -e.length)) + '<span class="nsh-online">' + e.slice(1, -1) + "</span>" : esc(v);
    };
    const width = snap.cols.length;
    const body = snap.groups
      .map(
        (g) =>
          (g.title ? '<tr class="nsh-print-group"><td colspan="' + width + '">' + esc(g.title) + "</td></tr>" : "") +
          g.rows
            .map(
              (r, i) =>
                '<tr class="' + (r.overdue ? "nsh-print-overdue" : i % 2 ? "nsh-print-stripe" : "") + '">' +
                r.cells
                  .map((v, c) => {
                    const isStock = /STOCK/i.test(snap.cols[c].name);
                    // Every short item in full (the PDF must hold all of it).
                    const text =
                      isStock && r.stockDetail && r.stock !== "ready"
                        ? stockHtml(r)
                        : (isStock && v ? esc(markOf(r.stock)) : "") + onlineHtml(v);
                    return '<td class="' + (isStock ? "nsh-print-stock-" + r.stock : "") + '">' + text + "</td>";
                  })
                  .join("") +
                "</tr>"
            )
            .join("")
      )
      .join("");
    // Tiles view prints as cards (24/11/2026: the PDF follows the chosen view).
    // Every view prints the full stock list.
    const stockText = (r, v) => (r.stockDetail && r.stock !== "ready" ? stockHtml(r) : (v ? esc(markOf(r.stock)) : "") + esc(v));
    const cards = () => {
      const at = (name) => snap.cols.findIndex((c) => c.name.toUpperCase() === name);
      const top = [at("DOCUMENT NUMBER"), at("SHIP DATE")].filter((i) => i >= 0);
      return snap.groups
        .map(
          (g) =>
            (g.title ? '<div class="nsh-print-group nsh-print-cardgroup">' + esc(g.title) + "</div>" : "") +
            '<div class="nsh-print-cards">' +
            g.rows
              .map((r, ri) => {
                const field = (i) => {
                  const c = snap.cols[i];
                  const isStock = /STOCK/i.test(c.name);
                  const v = isStock ? stockText(r, r.cells[i]) : onlineHtml(r.cells[i]);
                  if (!String(r.cells[i] || "").trim()) return "";
                  return '<div class="nsh-print-field' + (isStock ? " nsh-print-stock-" + r.stock : "") + '"><span>' + esc(c.name) + "</span>" + v + "</div>";
                };
                return (
                  (ri && ri % 3 === 0 ? '</div><div class="nsh-print-cards">' : "") + // a new grey band every 3 cards
                  '<div class="nsh-print-card' + (r.overdue ? " nsh-print-overdue" : "") + '"><div class="nsh-print-cardtop">' + top.map(field).join("") + "</div>" +
                  snap.cols.map((c, i) => (top.includes(i) ? "" : field(i))).join("") + "</div>"
                );
              })
              .join("") +
            "</div>"
        )
        .join("");
    };
    sheet.innerHTML =
      '<div class="nsh-print-head"><h1>' + esc(P.title) + "</h1><span>" + esc(todayText()) + "</span></div>" +
      (filter ? '<p class="nsh-print-filter">' + esc(showingText()) + "</p>" : "") + summaryHtml +
      (layoutNow() === "tiles"
        ? cards()
        : '<table class="nsh-print-list"><thead><tr>' + snap.cols.map((c) => "<th>" + esc(c.name) + "</th>").join("") + "</tr></thead><tbody>" + body + "</tbody></table>");
    document.body.appendChild(sheet);
    document.body.classList.add("nsh-printing");
    // 24/11/2026: the PDF ran to the edges (the print window's Margins setting
    // can be None). So the page margin is 0 and the sheet carries its own 12 mm border,
    // repeated on every page (box-decoration-break: clone): same result either way.
    const pageCss = document.createElement("style");
    pageCss.id = "nsh-print-page";
    pageCss.textContent = "@page { size: A4 landscape; margin: 0 !important; } @media print { html, body.nsh-printing { margin: 0 !important; padding: 0 !important; } body.nsh-printing #nsh-print-sheet { padding: 12mm !important; -webkit-box-decoration-break: clone; box-decoration-break: clone; } }";
    document.head.appendChild(pageCss);
    // The PDF's file name comes from the page title while printing: Sales-Order-Status-26-11-2026
    // (26/11/2026). Put back after.
    const oldTitle = document.title;
    document.title = P.file + "-" + todayText().replace(/\//g, "-");
    const done = () => {
      document.body.classList.remove("nsh-printing");
      pageCss.remove();
      sheet.remove();
      document.title = oldTitle;
      window.removeEventListener("afterprint", done);
    };
    window.addEventListener("afterprint", done);
    setTimeout(() => window.print(), 50);
  }

  // ---------- this page as an image (3/12/2026) ----------
  // Same content and colours as the PDF (title, summary, sections, stripes, overdue rows,
  // every stock line), drawn on a canvas from pageSnapshot(), so it's what's showing (all or
  // the current filter). Saved as a PNG, or copied for pasting into Teams or an email.
  // Always the table layout, whatever the View, so it reads like the PDF's list.
  function drawPageImage(snap, cards) {
    const FONT = '"Open Sans", Helvetica, Arial, sans-serif';
    const f = (size, weight) => (weight || 400) + " " + size + "px " + FONT;
    const PAD = 20, CELL = 7, LINE = 16;
    const probe = document.createElement("canvas").getContext("2d");
    const width = (txt, font) => ((probe.font = font), probe.measureText(String(txt)).width);
    const wrap = (txt, font, maxW) => {
      const out = [];
      String(txt == null ? "" : txt).split("\n").forEach((para) => {
        let line = "";
        para.split(/(\(WH \+ ONLINE\)|\s+)/).forEach((w) => {
          if (!w) return;
          const next = line + w;
          if (line && width(next.trimEnd(), font) > maxW) {
            out.push(line.trimEnd());
            line = w.trimStart();
          } else line = next;
        });
        out.push(line.trimEnd());
      });
      return out.length ? out : [""];
    };
    const isStock = (c) => /STOCK/i.test(c.name);
    const isMoney = (v) => /^-?[\d,]+\.\d{2}$/.test(String(v).trim());
    const CELL_FONT = f(12), HEAD_FONT = f(10), BOLD = f(12, 700);
    // Stock cell lines: [{ parts: [[text, font, colour]...] }]
    const stockLines = (r, maxW, v) => {
      if (!r.stockDetail || r.stock === "ready") return [{ parts: [[(v ? markOf(r.stock) : "") + String(v || ""), CELL_FONT, r.stock === "ready" ? "#1b7f3b" : "#333"]] }];
      const lines = [{ parts: [[markOf(r.stock || "check") + (STOCK_WORD[r.stock] || "Check") + ":", f(12, 700), STOCK_COLOUR[r.stock] || STOCK_COLOUR.check]] }];
      r.stockDetail.split("\n").forEach((l) => {
        const i = l.lastIndexOf(": ");
        const label = i > 0 ? l.slice(0, i) : l;
        const rest = i > 0 ? ": " + l.slice(i + 2) : "";
        if (width(label, BOLD) + width(rest, CELL_FONT) <= maxW) lines.push({ parts: [[label, BOLD, "#222"], [rest, CELL_FONT, "#222"]] });
        else {
          wrap(label, BOLD, maxW).forEach((t) => lines.push({ parts: [[t, BOLD, "#222"]] }));
          if (rest) lines.push({ parts: [["  " + rest.slice(2), CELL_FONT, "#222"]] });
        }
      });
      return lines;
    };
    // Column widths: what the text needs, within limits (long ones wrap).
    const cols = snap.cols.map((c) => {
      const max = isStock(c) ? 330 : /MEMO/i.test(c.name) ? 240 : /NAME|CUSTOMER/i.test(c.name) ? 280 : 200;
      let need = width(c.name.toUpperCase(), HEAD_FONT);
      snap.groups.forEach((g) =>
        g.rows.forEach((r) => {
          const v = r.cells[snap.cols.indexOf(c)];
          if (isStock(c) && r.stockDetail && r.stock !== "ready") r.stockDetail.split("\n").forEach((l) => (need = Math.max(need, width(l, BOLD))));
          else need = Math.max(need, width(v, CELL_FONT));
        })
      );
      return { name: c.name, w: Math.ceil(Math.min(max, Math.max(40, need))) + CELL * 2, stock: isStock(c) };
    });
    // Tiles view (3/12/2026): cards like the page's tiles, 4 across. Card grid:
    // doc date / name / status dept amount / memo / stock, other columns full width.
    const CARD_W = 330, CARD_GAP = 10, PER_ROW = 4, CP = 12;
    const at = (n) => snap.cols.findIndex((c) => c.name.toUpperCase() === n);
    const iDoc = at("DOCUMENT NUMBER"), iDate = at("SHIP DATE"), iName = at("NAME"), iStatus = at("STATUS"), iDept = at("DEPARTMENT"), iAmount = at(P.picking ? "WAVE" : "AMOUNT"), iMemo = at("MEMO");
    const iStock = snap.cols.findIndex(isStock);
    const known = [iDoc, iDate, iName, iStatus, iDept, iAmount, iMemo, iStock];
    const LABEL_FONT = f(10), DOC_FONT = f(14, 700);
    // A card's blocks: [{ kind, y, h, ... }] measured inside the card (x from the card's left).
    const cardBlocks = (r) => {
      const inner = CARD_W - CP * 2;
      const blocks = [];
      let y = CP;
      const v = (i) => (i >= 0 ? String(r.cells[i] || "").trim() : "");
      // doc | date
      blocks.push({ kind: "pair", y, items: [[0, "DOCUMENT NUMBER", v(iDoc), DOC_FONT], [150, "SHIP DATE", v(iDate), CELL_FONT]] });
      y += 36;
      if (v(iName)) {
        const lines = wrap(v(iName), CELL_FONT, inner);
        blocks.push({ kind: "field", y, label: "NAME", lines });
        y += 14 + lines.length * LINE + 6;
      }
      // Department wraps before it reaches the amount on the right.
      const deptLines = wrap(v(iDept), CELL_FONT, Math.max(60, inner - 150 - width(v(iAmount), CELL_FONT) - 12));
      blocks.push({ kind: "trio", y, status: v(iStatus), dept: deptLines, amount: v(iAmount) });
      y += 14 + Math.max(1, deptLines.length) * LINE + 6;
      if (v(iMemo)) {
        const lines = wrap(v(iMemo), CELL_FONT, inner);
        blocks.push({ kind: "field", y, label: "MEMO", lines });
        y += 14 + lines.length * LINE + 6;
      }
      snap.cols.forEach((c, i) => {
        if (known.includes(i) || /EDIT|VIEW/i.test(c.name) || !v(i)) return;
        const lines = wrap(v(i), CELL_FONT, inner);
        blocks.push({ kind: "field", y, label: c.name.toUpperCase(), lines });
        y += 14 + lines.length * LINE + 6;
      });
      if (iStock >= 0) {
        y += 4; // a little more room above the stock line
        let st = stockLines(r, inner, r.cells[iStock]);
        // Code style, long list: two columns when the longest line fits twice (like the page).
        // The card is narrower than on screen, so a list that only fits at a size smaller gets it
        // (5/12/2026: long lists stayed one column and made whole rows a page tall).
        const lineW = (ln) => ln.parts.reduce((a, p) => a + width(p[0], p[1]), 0);
        const widest = (lines) => (lines.length > 1 ? Math.max(...lines.slice(1).map(lineW)) : 0);
        const GAP = 17; // between the columns, the divider in the middle
        const longCode = stockLabelNow() === "code" && st.length - 1 > 6;
        let colW = widest(st);
        // The largest size from 12px down to 10px at which two columns fit.
        for (const size of [11.5, 11, 10.5, 10]) {
          if (!longCode || colW * 2 + GAP <= inner) break;
          const small = st.map((ln, j) => (j ? { parts: ln.parts.map(([t, font, c]) => [t, font.replace(" 12px", " " + size + "px"), c]) } : ln));
          if (widest(small) * 2 + GAP <= inner) {
            st = small;
            colW = widest(small);
          }
        }
        const items = st.slice(1);
        const cols = longCode && colW * 2 + GAP <= inner ? 2 : 1;
        const rowsN = cols === 2 ? 1 + Math.ceil(items.length / 2) : st.length;
        blocks.push({ kind: "stock", y, lines: st, cols, colX: colW + GAP, rows: rowsN });
        y += 17 + rowsN * LINE + 6; // a little room under the STOCK heading (5/12/2026)
      }
      return { blocks, h: y + CP - 6 };
    };
    const tableW = cards ? PER_ROW * CARD_W + (PER_ROW - 1) * CARD_GAP : cols.reduce((a, c) => a + c.w, 0);
    // Summary tables: [label, value] pairs side by side.
    // Summary as one strip, like the page (5/12/2026: each group sat apart with a gap), wrapping
    // onto another line when it's wider than the list.
    const cellW = (p) => Math.max(width(p[0].toUpperCase(), HEAD_FONT), width(p[1], f(13, 600))) + 20;
    const W = Math.max(tableW, 700) + PAD * 2;
    const sumCells = [];
    let sumLines = 0;
    {
      let cx = PAD;
      snap.summary.flat().forEach((p) => {
        const w = cellW(p);
        if (!sumLines || cx + w > W - PAD) {
          sumLines++;
          cx = PAD;
        }
        sumCells.push({ p, x: cx, line: sumLines - 1, w });
        cx += w;
      });
    }
    // Measure rows first, then draw.
    const layout = [];
    const FILTER = showingText();
    const FL = FILTER ? 24 : 0; // the "Showing only ..." line under the title
    let y = PAD + 34 + FL; // title
    y += sumLines * 48;
    y += 6;
    const headY = y;
    if (!cards) y += 24;
    snap.groups.forEach((g) => {
      if (g.title) {
        layout.push({ kind: "group", y, title: g.title });
        y += 30;
      }
      if (cards) {
        // Cards row by row; a row is as tall as its tallest card (like the page's grid).
        y += 8;
        for (let k = 0; k < g.rows.length; k += PER_ROW) {
          const row = g.rows.slice(k, k + PER_ROW).map((r) => Object.assign({ r }, cardBlocks(r)));
          const h = Math.max(...row.map((c) => c.h));
          layout.push({ kind: "band", y: y - 8, h: h + 16 });
          row.forEach((c, j) => layout.push({ kind: "card", x: PAD + j * (CARD_W + CARD_GAP), y, h, own: c.h, r: c.r, blocks: c.blocks }));
          y += h + 24; // band (h + 16) and an 8px gap to the next one (5/12/2026: was 12, more rows per page)
        }
        return;
      }
      g.rows.forEach((r, i) => {
        const cells = cols.map((c, k) => (c.stock ? { stock: stockLines(r, c.w - CELL * 2, r.cells[k]) } : { lines: wrap(r.cells[k], CELL_FONT, c.w - CELL * 2), money: isMoney(r.cells[k]) }));
        const n = Math.max(...cells.map((c) => (c.stock ? c.stock.length : c.lines.length)));
        const h = n * LINE + CELL * 2 - 2;
        layout.push({ kind: "row", y, h, r, i, cells });
        y += h;
      });
    });
    const H = y + PAD;
    // Where a PDF page may end (pagePdf): before a section heading, row or row of cards, never
    // straight after a heading. A row of cards is cut above its grey band, never at the cards
    // (5/12/2026: that left a sliver of the next band at the foot of the page, and a heading
    // alone at the bottom with its cards on the next page).
    const cuts = [];
    layout.forEach((l, k) => {
      if (l.kind === "card") return;
      if (k && layout[k - 1].kind === "group") return;
      if (!cuts.length || cuts[cuts.length - 1] !== l.y) cuts.push(l.y);
    });
    // Big pictures are drawn at 1x (Chrome's canvas limit is about 32,000 px tall).
    let S = 2;
    if (H * S > 30000 || W * S > 30000) S = 1;
    if (H > 30000) throw new Error("too many rows for one picture (" + layout.filter((l) => l.kind === "row").length + "). Filter the list first");
    const cv = document.createElement("canvas");
    cv.nshPage = { W, H, S, cuts };
    cv.width = Math.ceil(W * S);
    cv.height = Math.ceil(H * S);
    const ctx = cv.getContext("2d");
    ctx.scale(S, S);
    ctx.textBaseline = "top";
    // Every word drawn is also noted (place, size, width), so the PDF can lay selectable text over the picture.
    cv.nshPage.text = [];
    const text = (t, x, yy, font, colour, align) => {
      ctx.font = font;
      ctx.fillStyle = colour;
      ctx.textAlign = align || "left";
      ctx.fillText(String(t), x, yy);
      const str = String(t);
      if (!str.trim()) return;
      const w = ctx.measureText(str).width;
      const size = Number((/(\d+(?:\.\d+)?)px/.exec(font) || [])[1]) || 12;
      cv.nshPage.text.push({ t: str, x: align === "right" ? x - w : align === "center" ? x - w / 2 : x, y: yy, size, w, bold: /^(6|7|8|9)00 /.test(font) });
    };
    // A line of a cell, with "(ONLINE)" or "(WH + ONLINE)" in bold blue.
    const lineOut = (t, x, yy) => {
      const e = onlineEnd(t);
      if (!e) return text(t, x, yy, CELL_FONT, "#333");
      const before = t.slice(0, -e.length);
      if (before) text(before, x, yy, CELL_FONT, "#333");
      text(e, x + width(before, CELL_FONT), yy, BOLD, "#1f5fa8");
    };
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, W, H);
    // Title and date, with the line under them.
    text(P.title, PAD, PAD, f(20, 700), "#333"); // the page's own name (5/12/2026: Online said Pending Orders)
    text(todayText(), W - PAD, PAD + 6, f(13), "#666", "right");
    ctx.fillStyle = "#607799";
    ctx.fillRect(PAD, PAD + 30, W - PAD * 2, 2);
    if (FILTER) text(FILTER, PAD, PAD + 38, f(13), "#555");
    // Summary.
    sumCells.forEach(({ p, x: sx, line, w }) => {
      const sy = PAD + 40 + FL + line * 48;
      ctx.fillStyle = "#e5e5e5";
      ctx.fillRect(sx, sy, w, 18);
      text(p[0].toUpperCase(), sx + w / 2, sy + 4, HEAD_FONT, "#666", "center");
      text(p[1], sx + w / 2, sy + 22, f(13, 600), "#255599", "center");
    });
    // Column headings (the table only).
    let x = PAD;
    if (!cards) {
      ctx.fillStyle = "#e5e5e5";
      ctx.fillRect(PAD, headY, tableW, 24);
      cols.forEach((c) => {
        text(c.name.toUpperCase(), x + CELL, headY + 7, HEAD_FONT, "#666");
        x += c.w;
      });
    }
    const roundRect = (x0, y0, w, h, rad) => {
      ctx.beginPath();
      ctx.moveTo(x0 + rad, y0);
      ctx.arcTo(x0 + w, y0, x0 + w, y0 + h, rad);
      ctx.arcTo(x0 + w, y0 + h, x0, y0 + h, rad);
      ctx.arcTo(x0, y0 + h, x0, y0, rad);
      ctx.arcTo(x0, y0, x0 + w, y0, rad);
      ctx.closePath();
    };
    // Sections and rows (or cards).
    layout.forEach((l) => {
      if (l.kind === "band") {
        roundRect(PAD - 6, l.y, tableW + 12, l.h, 6);
        ctx.fillStyle = "#d3dae4";
        ctx.fill();
        return;
      }
      if (l.kind === "card") {
        // Each card its own height (5/12/2026, like the page's tiles).
        const ch = l.own || l.h;
        roundRect(l.x + 0.5, l.y + 0.5, CARD_W - 1, ch - 1, 4);
        ctx.fillStyle = l.r.overdue ? OVERDUE_BG : "#fff";
        ctx.fill();
        // Stock straight under the details; the card ends where its content ends (5/12/2026).
        const sb = l.blocks.find((b) => b.kind === "stock");
        if (sb && STOCK_TINT[l.r.stock]) {
          ctx.save();
          ctx.clip();
          ctx.fillStyle = STOCK_TINT[l.r.stock];
          ctx.fillRect(l.x, l.y + sb.y - 8, CARD_W, ch - sb.y + 8);
          ctx.fillStyle = STOCK_COLOUR[l.r.stock];
          ctx.fillRect(l.x, l.y + sb.y - 8, CARD_W, 2);
          ctx.restore();
        }
        ctx.strokeStyle = "#4f5b6b";
        ctx.lineWidth = 1;
        ctx.stroke();
        const cx = l.x + CP;
        l.blocks.forEach((b) => {
          const yy = l.y + b.y;
          if (b.kind === "pair")
            b.items.forEach(([dx, label, val, font]) => {
              text(label, cx + dx, yy, LABEL_FONT, "#6f6f6f");
              text(val, cx + dx, yy + 14, font, "#333");
            });
          else if (b.kind === "field") {
            text(b.label, cx, yy, LABEL_FONT, "#6f6f6f");
            b.lines.forEach((t, j) => lineOut(t, cx, yy + 14 + j * LINE));
          } else if (b.kind === "trio") {
            text("STATUS", cx, yy, LABEL_FONT, "#6f6f6f");
            text(b.status, cx, yy + 14, CELL_FONT, "#333");
            text("DEPARTMENT", cx + 150, yy, LABEL_FONT, "#6f6f6f");
            b.dept.forEach((t, j) => text(t, cx + 150, yy + 14 + j * LINE, CELL_FONT, "#333"));
            text(P.picking ? "WAVE" : "AMOUNT", l.x + CARD_W - CP, yy, LABEL_FONT, "#6f6f6f", "right");
            text(b.amount, l.x + CARD_W - CP, yy + 14, CELL_FONT, "#333", "right");
          } else if (b.kind === "stock") {
            text("STOCK", cx, yy, f(10, 700), "#333");
            const half = Math.ceil((b.lines.length - 1) / 2);
            if (b.cols === 2) {
              // Divider between the columns, like the page.
              ctx.fillStyle = "rgba(60, 70, 85, 0.28)";
              ctx.fillRect(cx + b.colX - 9, yy + 17 + LINE, 1, (b.rows - 1) * LINE);
            }
            b.lines.forEach((ln, j) => {
              // Two columns: the heading line, then items top to bottom down the left, then the right.
              const two = b.cols === 2 && j > 0;
              const col = two && j - 1 >= half ? 1 : 0;
              const row = two ? 1 + ((j - 1) % half) : j;
              let px = cx + col * (b.colX || 0);
              ln.parts.forEach(([t, font, colour]) => {
                text(t, px, yy + 17 + row * LINE, font, colour);
                px += width(t, font);
              });
            });
          }
        });
        return;
      }
      if (l.kind === "group") {
        ctx.fillStyle = GROUP_BG;
        ctx.fillRect(PAD, l.y + 6, tableW, 24);
        text(l.title, PAD + CELL, l.y + 11, f(13, 700), "#fff");
        return;
      }
      ctx.fillStyle = l.r.overdue ? OVERDUE_BG : l.i % 2 ? STRIPE_BG : "#fff";
      ctx.fillRect(PAD, l.y, tableW, l.h);
      ctx.fillStyle = "#e3e3e3";
      ctx.fillRect(PAD, l.y + l.h - 1, tableW, 1);
      let cx = PAD;
      cols.forEach((c, k) => {
        const cell = l.cells[k];
        if (cell.stock && STOCK_TINT[l.r.stock]) {
          ctx.fillStyle = STOCK_TINT[l.r.stock];
          ctx.fillRect(cx, l.y, c.w, l.h - 1);
        }
        if (cell.stock) {
          cell.stock.forEach((ln, j) => {
            let px = cx + CELL;
            ln.parts.forEach(([t, font, colour]) => {
              text(t, px, l.y + CELL + j * LINE, font, colour);
              px += width(t, font);
            });
          });
        } else
          cell.lines.forEach((t, j) => (cell.money ? text(t, cx + c.w - CELL, l.y + CELL + j * LINE, CELL_FONT, "#333", "right") : lineOut(t, cx + CELL, l.y + CELL + j * LINE)));
        cx += c.w;
      });
    });
    return cv;
  }
  function pageImage(copy) {
    const snap = pageSnapshot();
    if (!snap.groups.some((g) => g.rows.length)) return alert("Image: no orders showing.");
    let cv;
    try {
      cv = drawPageImage(snap, layoutNow() === "tiles");
    } catch (err) {
      return alert("Image: couldn't make the picture: " + err.message + ".");
    }
    const name = P.file + "-" + todayText().replace(/\//g, "-") + ".png";
    const blob = new Promise((ok, bad) => cv.toBlob((b) => (b ? ok(b) : bad(new Error("no image"))), "image/png"));
    const save = () =>
      blob.then((b) => {
        const url = URL.createObjectURL(b);
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      });
    if (!copy) return save();
    // Copy: handed to the clipboard straight away (the picture is still being made), so the
    // click still counts; if the browser says no, it's saved as a file instead.
    try {
      navigator.clipboard
        .write([new window.ClipboardItem({ "image/png": blob })])
        .then(() => toast("Copied the page as an image"))
        .catch(() => {
          save();
          toast("Couldn't copy it, so it was saved as a file");
        });
    } catch (e) {
      save();
    }
  }

  // ---------- this page as a PDF file (5/12/2026) ----------
  // "This page as a PDF" only opened the print dialog. Now the page picture (same as the image
  // export) is cut into A4 landscape pages at row/card edges and saved as a PDF, written here by
  // hand: one JPEG per page with the words laid over it as invisible text, so it can still be
  // selected, copied and searched. No library needed on the page.
  // The lowest y between from and to that no word crosses (to itself if there's none).
  function textGap(words, from, to) {
    const busy = words.filter((w) => w.y + w.size * 1.15 > from && w.y < to).map((w) => [w.y - 0.5, w.y + w.size * 1.15]);
    for (let y = Math.floor(to); y > from; y--) if (!busy.some(([a, b]) => y > a && y < b)) return y;
    return to;
  }
  function pdfFromCanvas(cv) {
    const { W, H, S, cuts } = cv.nshPage;
    const PW = 842, PH = 595, M = 24; // A4 landscape in points, margin
    const k = (PW - M * 2) / W; // points per picture px
    const maxH = (PH - M * 2) / k;
    const slices = [];
    for (let top = 0; top < H - 1; ) {
      let end = top + maxH;
      if (end < H) {
        const c = cuts.filter((y) => y > top + 40 && y <= end).pop();
        if (c) end = c;
        // A row taller than a whole page (a very long stock list): no row edge fits, so cut in a
        // gap between lines of text instead of through the words (5/12/2026).
        else end = textGap(cv.nshPage.text || [], top + maxH / 2, end);
      } else end = H;
      slices.push([top, end]);
      top = end;
    }
    // Helvetica (built into every PDF reader) with WinAnsi: anything outside it becomes a space.
    const measure = document.createElement("canvas").getContext("2d");
    const pdfStr = (t) =>
      "(" + String(t).replace(/\u2715/g, "x").replace(/\u2713/g, "v").replace(/\u25cf/g, "-").replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, "-")
        .split("").map((ch) => {
          const c = ch.charCodeAt(0);
          if (ch === "(" || ch === ")" || ch === "\\") return "\\" + ch;
          if (c >= 32 && c < 127) return ch;
          if (c >= 160 && c < 256) return "\\" + c.toString(8).padStart(3, "0");
          return " ";
        }).join("") + ")";
    const textLayer = (a, b) => {
      const out = ["BT 3 Tr"];
      (cv.nshPage.text || []).forEach((w) => {
        if (w.y < a || w.y >= b) return;
        measure.font = (w.bold ? "700 " : "400 ") + w.size + "px Arial"; // Arial = Helvetica's widths
        const hw = measure.measureText(w.t).width || 1;
        const X = M + w.x * k;
        const Y = PH - M - (w.y - a + w.size * 0.8) * k;
        out.push("/" + (w.bold ? "F2" : "F1") + " " + (w.size * k).toFixed(2) + " Tf " + ((100 * w.w) / hw).toFixed(1) + " Tz 1 0 0 1 " + X.toFixed(2) + " " + Y.toFixed(2) + " Tm " + pdfStr(w.t) + " Tj");
      });
      out.push("ET");
      return out.join("\n");
    };
    const pages = slices.map(([a, b]) => {
      const pc = document.createElement("canvas");
      pc.width = cv.width;
      pc.height = Math.ceil((b - a) * S);
      const x = pc.getContext("2d");
      x.fillStyle = "#fff";
      x.fillRect(0, 0, pc.width, pc.height);
      x.drawImage(cv, 0, Math.floor(a * S), cv.width, pc.height, 0, 0, pc.width, pc.height);
      const bin = atob(pc.toDataURL("image/jpeg", 0.92).split(",")[1]);
      const jpg = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) jpg[i] = bin.charCodeAt(i);
      return { jpg, w: pc.width, h: pc.height, ph: (b - a) * k, words: textLayer(a, b) };
    });
    const enc = new TextEncoder();
    const parts = [];
    let len = 0;
    const offs = [];
    const put = (x) => {
      const b = typeof x === "string" ? enc.encode(x) : x;
      parts.push(b);
      len += b.length;
    };
    const obj = (n, body) => {
      offs[n] = len;
      put(n + " 0 obj\n");
      body();
      put("\nendobj\n");
    };
    put("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n");
    const n = pages.length;
    const pageId = (i) => 5 + i * 3; // 3 and 4 = the two fonts
    obj(1, () => put("<< /Type /Catalog /Pages 2 0 R >>"));
    obj(2, () => put("<< /Type /Pages /Count " + n + " /Kids [" + pages.map((p, i) => pageId(i) + " 0 R").join(" ") + "] >>"));
    obj(3, () => put("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"));
    obj(4, () => put("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"));
    pages.forEach((p, i) => {
      const id = pageId(i);
      const draw = "q " + (PW - M * 2).toFixed(2) + " 0 0 " + p.ph.toFixed(2) + " " + M + " " + (PH - M - p.ph).toFixed(2) + " cm /Im0 Do Q\n" + p.words;
      obj(id, () => put("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 " + PW + " " + PH + "] /Resources << /XObject << /Im0 " + (id + 2) + " 0 R >> /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents " + (id + 1) + " 0 R >>"));
      obj(id + 1, () => put("<< /Length " + draw.length + " >>\nstream\n" + draw + "\nendstream"));
      obj(id + 2, () => {
        put("<< /Type /XObject /Subtype /Image /Width " + p.w + " /Height " + p.h + " /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length " + p.jpg.length + " >>\nstream\n");
        put(p.jpg);
        put("\nendstream");
      });
    });
    const total = 5 + n * 3;
    const xref = len;
    put("xref\n0 " + total + "\n0000000000 65535 f \n");
    for (let i = 1; i < total; i++) put(String(offs[i]).padStart(10, "0") + " 00000 n \n");
    put("trailer\n<< /Size " + total + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n");
    return { blob: new Blob(parts, { type: "application/pdf" }), pages: n };
  }
  function pagePdf() {
    const snap = pageSnapshot();
    if (!snap.groups.some((g) => g.rows.length)) return alert("PDF: no orders showing.");
    let out;
    try {
      out = pdfFromCanvas(drawPageImage(snap, layoutNow() === "tiles"));
    } catch (err) {
      return alert("PDF: couldn't make it: " + err.message + ".");
    }
    const url = URL.createObjectURL(out.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = P.file + "-" + todayText().replace(/\//g, "-") + ".pdf";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast("Saved the page as a PDF (" + out.pages + " page" + (out.pages === 1 ? "" : "s") + ")");
  }

  // Excel laid out like the page (title, summary, sections, colours, stock).
  function pageExcel() {
    const api = window.__nshOrderExport;
    if (!api || !api.pageWorkbook) return alert("Export: the export tool didn't load. Reload the extension and refresh this page.");
    const snap = pageSnapshot();
    if (!snap.groups.some((g) => g.rows.length)) return alert("Export: no orders showing.");
    const blob = api.pageWorkbook({
      title: P.title,
      subtitle: (filter ? showingText() + ".  " : "") + "Exported " + todayText() + " from NetSuite",
      summary: snap.summary,
      header: snap.cols.map((c) => c.name),
      widths: snap.cols.map((c) => Math.max(8, Math.min(60, Math.round(c.px / 7)))),
      groups: snap.groups,
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = pageTitle() + " " + todayText().replace(/\//g, "-") + ".xlsx";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // CSV versions (the CSV icon, 24/11/2026): same data, plain text. A CSV can't
  // hold colours or merged bars, so the page layout gets a Section column instead.
  const csvCell = (v) => {
    const s = String(v == null ? "" : v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const toCsv = (rows) => rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
  function saveFile(text, type, name) {
    // A byte-order mark so Excel opens accents (e.g. Café) correctly.
    const url = URL.createObjectURL(new Blob(["﻿" + text], { type: type + ";charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  function pageCsv() {
    const snap = pageSnapshot();
    if (!snap.groups.some((g) => g.rows.length)) return alert("Export: no orders showing.");
    const stockCol = snap.cols.findIndex((c) => /STOCK/i.test(c.name));
    const rows = [["Section"].concat(snap.cols.map((c) => c.name))];
    snap.groups.forEach((g) => {
      const section = g.title.replace(/\s*\d+\s+orders?$/i, "");
      g.rows.forEach((r) =>
        rows.push([section].concat(r.cells.map((v, c) => (c === stockCol && r.stockDetail && r.stock !== "ready" ? r.stockDetail.replace(/\n/g, "; ") : v))))
      );
    });
    saveFile(toCsv(rows), "text/csv", pageTitle() + " " + todayText().replace(/\//g, "-") + ".csv");
  }

  function hookExcelButton() {
    const catchIt = (e) => {
      const button = e.target.closest && e.target.closest(".uir-list-export-xls, .uir-list-export-csv, .uir-list-export-pdf, .uir-list-print");
      if (!button || passThrough) return;
      if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      exportMenu(button);
    };
    window.addEventListener("click", catchIt, true);
    window.addEventListener("keydown", catchIt, true);
  }

  // Stock details box (24/11/2026: a hover tooltip vanishes when you take a
  // screenshot). Hover shows it, a click keeps it open until you click elsewhere or
  // press Escape. Only where the list is cut short (Normal view).
  function hookStockDetails() {
    if (window.__nshStockPopHooked) return;
    window.__nshStockPopHooked = true;
    let pop = null;
    let pinned = false;
    const close = () => {
      if (pop) pop.remove();
      pop = null;
      pinned = false;
    };
    const open = (span) => {
      if (pop && pop.nshFor === span) return;
      close();
      const brief = span.querySelector(".nsh-stock-brief");
      if (brief && getComputedStyle(brief).display === "none") return;
      const td = span.closest("td");
      pop = document.createElement("div");
      pop.className = "nsh-stock-pop";
      pop.nshFor = span;
      pop.innerHTML =
        '<div class="nsh-stock-pop-head" style="color:' + (STOCK_COLOUR[["short", "check", "uncommitted"].find((s) => span.classList.contains("nsh-stock-" + s))] || STOCK_COLOUR.check) + '">' +
        (STOCK_WORD[["short", "check", "uncommitted"].find((s) => span.classList.contains("nsh-stock-" + s))] || "Check") + "</div>" +
        span.getAttribute("data-detail").split("\n").map((l) => "<div>" + esc(l) + "</div>").join("");
      td.classList.add("nsh-stock-pop-cell");
      td.appendChild(pop);
    };
    const spanOf = (e) => e.target.closest && e.target.closest(".nsh-stock-cell [data-detail]");
    document.addEventListener("mouseover", (e) => {
      const span = spanOf(e);
      if (span && !pinned) open(span);
    });
    document.addEventListener("mouseout", (e) => {
      const span = spanOf(e);
      if (!span || pinned || !pop) return;
      if (e.relatedTarget && (span.contains(e.relatedTarget) || pop.contains(e.relatedTarget))) return;
      close();
    });
    document.addEventListener("click", (e) => {
      const span = spanOf(e);
      if (span) {
        e.preventDefault();
        if (pinned && pop && pop.nshFor === span) return close();
        open(span);
        if (pop) {
          pinned = true;
          pop.classList.add("nsh-stock-pop-pinned");
        }
        return;
      }
      if (pinned && pop && !pop.contains(e.target)) close();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && pop) close();
    });
  }

  // ---------- View: Normal / Large rows / Tiles (24/11/2026) ----------
  // Only a class on the results table plus content.css, so the rows, links, filters,
  // sections and exports are the same in every view. Remembered per browser.
  const LAYOUT_KEY = P.keys.layout;
  const LAYOUTS = [
    ["normal", "Normal"],
    ["large", "Large rows"],
    ["tiles", "Tiles"],
  ];
  function layoutNow() {
    let v = "normal";
    try {
      // Pending Picking starts in the view picked on Pending Orders.
      v = localStorage.getItem(LAYOUT_KEY) || (P.picking && localStorage.getItem("nshPendingLayout")) || "normal";
    } catch (e) {}
    return LAYOUTS.some((l) => l[0] === v) ? v : "normal";
  }
  // Dark page behind the list (a dark theme or a dark-mode add-on, 5/12/2026): tile edges go
  // light instead of dark. Reads the first solid background from the table outwards.
  function darkBehind(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/.exec(getComputedStyle(n).backgroundColor || "");
      if (!m || (m[4] !== undefined && Number(m[4]) < 0.5)) continue;
      return 0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3] < 110;
    }
    return false;
  }
  function applyLayout(v) {
    const table = document.getElementById("div__body");
    if (!table) return;
    LAYOUTS.forEach((l) => table.classList.toggle("nsh-view-" + l[0], l[0] === v && v !== "normal"));
    table.classList.toggle("nsh-dark-page", darkBehind(table));
    table.classList.add("nsh-helper"); // row lines and hover box (content.css)
    window.dispatchEvent(new Event("resize"));
    requestAnimationFrame(drawBands);
  }
  // Tiles show each value under its column name, and place the main ones by name.
  const TILE_AREAS = { "DOCUMENT NUMBER": "doc", "SHIP DATE": "date", "EDIT | VIEW": "edit", NAME: "name", STATUS: "status", DEPARTMENT: "dept", AMOUNT: "amount", MEMO: "memo", STOCK: "stock" };
  // The online orders search (4/12/2026): its amount and PO columns take those spots; the
  // smaller columns sit side by side instead of a full line each.
  if (P.style === "online")
    Object.assign(TILE_AREAS, {
      "AMT INCL. GST": "amount", "PO/CHECK NUMBER": "memo", PROGRESS: "mini",
      CUSTOMER: "mini", "AMT EX GST": "mini", "CREATED BY": "mini", "SALES REP": "mini", "WO REQUIRED": "mini", "COMMIT CONFIRMED (KKB)": "mini", DATE: "mini", "CHANNEL CATEGORY.": "mini",
    });
  if (P.picking) Object.assign(TILE_AREAS, { WAVE: "amount", "WAVE DATE": "mini", PICKING: "mini" });
  function labelCells(rows) {
    const head = resultsTable().querySelector("tr.uir-list-headerrow");
    if (!head) return;
    const names = [...head.cells].map((c) => c.textContent.replace(/\s+/g, " ").trim());
    rows.forEach((r) =>
      [...r.tr.cells].forEach((td, i) => {
        const name = names[i] || "";
        td.dataset.label = /EDIT/i.test(name) ? "" : name;
        td.dataset.area = TILE_AREAS[name.toUpperCase()] || "";
        td.toggleAttribute("data-blank", !td.textContent.replace(/\u00a0/g, " ").trim());
      })
    );
    rows.forEach(addCopyLink);
    markOnline(rows);
  }
  // Edit | View | Copy (11/12/2026): Copy puts that order's tracker row on the clipboard, the same
  // row as Copy Tracker Row on the order. Only where the export tool is loaded (not Home).
  function addCopyLink(r) {
    if (!window.__nshOrderExport || !/^(SO|TO)\d+$/.test(r.so || "") || r.tr.querySelector(".nsh-copy-row")) return;
    const view = [...r.tr.querySelectorAll("td a")].find((a) => a.textContent.trim() === "View");
    if (!view) return;
    const a = document.createElement("a");
    a.href = "#";
    a.className = (view.className.replace(/\bviewitem\b/, "").trim() + " nsh-copy-row").trim();
    a.dataset.order = r.so;
    a.title = "Copy this order's tracker row";
    a.textContent = "Copy";
    view.after(document.createTextNode(view.previousSibling && /\u00a0/.test(view.previousSibling.textContent) ? "\u00a0|\u00a0" : " | "), a);
  }
  let readyRow = null;
  let copyTurn = 0;
  async function copyOneRow(link) {
    const order = link.dataset.order;
    const api = window.__nshOrderExport;
    if (!api) return alert("Copy: the export tool didn't load. Refresh this page.");
    const say = (n) => toast(n ? "Copied the tracker row for " + order : "Copy: " + order + " wasn't found in NetSuite.");
    if (readyRow && readyRow.order === order) {
      const ex = readyRow.ex;
      readyRow = null;
      ex.copy();
      return say(ex.count);
    }
    const started = Date.now();
    const turn = ++copyTurn;
    document.body.style.cursor = "progress";
    await api.room(1);
    if (turn !== copyTurn) return; // another order's Copy was clicked while this one waited
    setTimeout(() => {
      let ex;
      try {
        ex = api.trackerExport([order], { fromOrder: true, guessCourier: true });
      } catch (err) {
        document.body.style.cursor = "";
        return alert("Copy: couldn't get " + order + " from NetSuite.\n\n" + (err.message || (err.getDetails && err.getDetails()) || err));
      }
      document.body.style.cursor = "";
      api.room(1, true); // gets the next hidden page ready early, so the next Copy needn't wait
      if (!ex.count) return say(0);
      if (Date.now() - started < 4000) {
        ex.copy();
        return say(ex.count);
      }
      (ex.copyLate ? ex.copyLate() : Promise.resolve(false)).then((ok) => {
        if (ok) return say(ex.count);
        readyRow = { order, ex };
        alert("The row is ready. Click Copy again to copy it.");
      });
    }, 30);
  }
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a.nsh-copy-row");
    if (!a) return;
    e.preventDefault();
    e.stopPropagation();
    copyOneRow(a);
  }, true);
  // A "View" field next to NetSuite's Style field: a copy of that field's look
  // (attributes and ids stripped so NetSuite's own scripts leave it alone).
  function addViewField() {
    if (document.getElementById("nsh-view-field")) return;
    // NetSuite's Style field, found by its label (5/12/2026: the Online page has Name, Date,
    // Status... before it, and View landed after Name).
    const wrappers = [...document.querySelectorAll(".uir-filters:not(#nsh-stats-panel) .uir-field-wrapper")];
    const labelOf = (w) => ((w.querySelector(".uir-label") || {}).textContent || "").trim();
    const style = wrappers.find((w) => /^style$/i.test(labelOf(w))) || wrappers[0];
    let field;
    if (style) {
      field = style.cloneNode(true);
      field.querySelectorAll(".ns-dropdown, input[type=hidden], script").forEach((e) => e.remove());
      [field, ...field.querySelectorAll("*")].forEach((e) =>
        [...e.attributes].forEach((a) => {
          // Keep what NetSuite styles by (classes, inline sizes, data-* types); drop ids,
          // names, handlers and anything that points at the real Style field.
          if (/^(id|name|for|aria-labelledby|title|placeholder|data-nsps-id|data-field-name|data-input-id|data-walkthrough|data-options)$|^on/.test(a.name)) e.removeAttribute(a.name);
        })
      );
      const label = field.querySelector(".uir-label a, .uir-label-span, .uir-label");
      const realLabel = style.querySelector(".uir-label a, .uir-label-span, .uir-label");
      if (label) {
        label.textContent = "View";
        // Same lettering as NetSuite's "STYLE" (some of its look hangs on the stripped ids).
        if (realLabel) {
          const ls = getComputedStyle(realLabel);
          ["textTransform", "fontSize", "fontWeight", "color", "letterSpacing", "fontFamily"].forEach((k) => (label.style[k] = ls[k]));
        }
      }
    } else {
      field = document.createElement("div");
      field.className = "uir-field-wrapper";
      field.innerHTML = '<span class="smalltextnolink uir-label">View</span><span class="uir-field"><input class="dropdownInput textbox" type="text"></span>';
    }
    field.id = "nsh-view-field";
    const input = field.querySelector("input");
    input.readOnly = true;
    input.setAttribute("aria-label", "View");
    // The copied Style input is sized for its own short words; "Large rows" and "Code + name" got cut off (27/11/2026).
    input.style.setProperty("width", "115px", "important");
    setTimeout(() => input.style.setProperty("width", "115px", "important"), 1500);
    const show = () => (input.value = (LAYOUTS.find((l) => l[0] === layoutNow()) || LAYOUTS[0])[1]);
    show();
    const box = field.querySelector(".uir-select-input-container") || input;
    field.querySelector(".uir-field").addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropMenu(box, LAYOUTS, (v) => {
        try {
          localStorage.setItem(LAYOUT_KEY, v);
        } catch (err) {}
        // Kept in step with Settings (5/12/2026: the Online page too, as "onlineView").
        if (P.syncSettings) tellSettings(P.syncSettings, v);
        show();
        applyLayout(v);
      });
    });
    if (style) {
      // The helper's own fields get a row of their own at the top of the Filters box, NetSuite's
      // fields stay below (5/12/2026: mixed in with Name / Date / Status they looked messy).
      const row = document.createElement("div");
      row.id = "nsh-filter-row";
      style.parentNode.insertBefore(row, style.parentNode.firstChild);
      row.appendChild(field);
      // 24/11/2026: with View there, NetSuite's Style field isn't needed
      // (Grid looks like Normal here). Hidden while it says Normal; if someone has
      // Grid or Report on, it stays so they can switch back.
      const styleInput = style.querySelector("input.dropdownInput");
      if (!styleInput || /^normal$/i.test(styleInput.value.trim())) {
        style.style.display = "none";
        field.style.marginLeft = "0";
      }
      // Nothing of NetSuite's left to show under the row: no dividing line.
      if (!wrappers.some((w) => w !== style && w.offsetWidth)) row.classList.add("nsh-filter-row-only");
    } else {
      const panel = document.getElementById("nsh-stats-panel");
      if (panel) panel.querySelector(".uir-filters-body").appendChild(field);
    }
    if (P.picking) addDatesField(field);
    else addStockLabelField(field);
  }
  // "Stock" field (Code + name / Code / Name): a copy of the View field just made.
  function addStockLabelField(viewField) {
    if (document.getElementById("nsh-stocklabel-field")) return;
    const field = viewField.cloneNode(true);
    field.id = "nsh-stocklabel-field";
    field.style.marginLeft = "";
    const label = field.querySelector(".uir-label a, .uir-label-span, .uir-label");
    if (label) label.textContent = "Stock";
    const input = field.querySelector("input");
    input.setAttribute("aria-label", "Stock");
    const show = () => (input.value = (STOCK_LABELS.find((l) => l[0] === stockLabelNow()) || STOCK_LABELS[0])[1]);
    show();
    const box = field.querySelector(".uir-select-input-container") || input;
    field.querySelector(".uir-field").addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      dropMenu(box, STOCK_LABELS, (v) => {
        try {
          localStorage.setItem(STOCK_LABEL_KEY, v);
        } catch (err) {}
        tellSettings("stockLabel", v);
        show();
        if (currentRows) {
          draw(currentRows, lastStock);
          applyFilter(currentRows, lastStock, today());
        }
      });
    });
    viewField.after(field);
    addDatesField(field);
  }

  // Ship date range in the Filters box (3/12/2026): two date boxes after Stock, and Clear.
  // Works with the Summary counts (all must match); Show all clears it too.
  function addDatesField(after) {
    if (document.getElementById("nsh-dates-field")) return;
    const field = document.createElement("div");
    field.id = "nsh-dates-field";
    field.className = "uir-field-wrapper";
    field.style.cssText = "display:inline-block;vertical-align:top";
    const box = 'type="date" style="height:22px;font-size:12px;border:1px solid #ccc;border-radius:2px;padding:0 4px;color:#333"';
    field.innerHTML =
      '<span class="smalltextnolink uir-label" style="display:block">Ship date</span>' +
      '<span class="uir-field" style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:#666">' +
      '<input class="nsh-date-from" aria-label="Ship date from" ' + box + "> to " +
      '<input class="nsh-date-to" aria-label="Ship date to" ' + box + "> " +
      '<a href="#" class="dottedlink nsh-date-clear">Clear</a></span>';
    // Same lettering as the Stock label beside it.
    const lab = after.querySelector(".uir-label");
    if (lab) field.querySelector(".uir-label").className = lab.className;
    after.after(field);
    addSearchField(field);
    const from = field.querySelector(".nsh-date-from");
    const to = field.querySelector(".nsh-date-to");
    const apply = () => {
      setDates(from.value, to.value);
      if (currentRows && currentRows.length) {
        applyFilter(currentRows, lastStock, today());
        draw(currentRows, lastStock);
      }
    };
    from.onchange = apply;
    to.onchange = apply;
    field.querySelector(".nsh-date-clear").onclick = (e) => {
      e.preventDefault();
      from.value = to.value = "";
      apply();
    };
  }

  // Search box in the Filters box (3/12/2026): narrows the list as you type; every word must
  // be somewhere in the order's row (customer, number, memo, department, stock items...).
  // Escape or Clear empties it.
  function addSearchField(after) {
    if (document.getElementById("nsh-search-field")) return;
    const field = document.createElement("div");
    field.id = "nsh-search-field";
    field.className = "uir-field-wrapper";
    field.style.cssText = "display:inline-block;vertical-align:top";
    field.innerHTML =
      '<span class="smalltextnolink uir-label" style="display:block">Search</span>' +
      '<span class="uir-field" style="display:inline-flex;align-items:center;gap:6px;font-size:12px">' +
      '<input type="search" aria-label="Search the list" placeholder="' + (P.picking ? "Customer, order, wave, memo..." : "Customer, order, memo, item...") + '" style="height:22px;width:220px;font-size:12px;border:1px solid #ccc;border-radius:2px;padding:0 6px;color:#333">' +
      ' <a href="#" class="dottedlink nsh-search-clear">Clear</a></span>';
    const lab = after.querySelector(".uir-label");
    if (lab) field.querySelector(".uir-label").className = lab.className;
    after.after(field);
    const box = field.querySelector("input");
    let timer = null;
    const apply = () => {
      setSearch(box.value);
      if (currentRows && currentRows.length) {
        applyFilter(currentRows, lastStock, today());
        draw(currentRows, lastStock);
      }
    };
    box.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(apply, 250);
    });
    // A pasted column (one order per line): the box would run the lines together.
    box.addEventListener("paste", (e) => {
      const text = (e.clipboardData && e.clipboardData.getData("text/plain")) || "";
      const lines = text.split(/[\r\n\t]+/).map((x) => x.trim()).filter(Boolean);
      if (lines.length < 2) return;
      e.preventDefault();
      box.setRangeText(lines.join(", "), box.selectionStart, box.selectionEnd, "end");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // NetSuite's form would take Enter as a submit (and rerun the search): keep it here.
    box.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        apply();
      } else if (e.key === "Escape") {
        box.value = "";
        apply();
      }
    }, true);
    ["keypress", "keyup"].forEach((t) =>
      box.addEventListener(t, (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
        }
      }, true));
    field.querySelector(".nsh-search-clear").onclick = (e) => {
      e.preventDefault();
      box.value = "";
      apply();
    };
  }

  // Settings changed (here or in another tab): show the new View and Stock choice now (3/12/2026).
  window.addEventListener("nsh-own-settings", () => {
    const vi = document.querySelector("#nsh-view-field input");
    if (vi) vi.value = (LAYOUTS.find((l) => l[0] === layoutNow()) || LAYOUTS[0])[1];
    const si = document.querySelector("#nsh-stocklabel-field input");
    if (si) si.value = (STOCK_LABELS.find((l) => l[0] === stockLabelNow()) || STOCK_LABELS[0])[1];
    applyLayout(layoutNow());
    if (currentRows) {
      draw(currentRows, lastStock);
      applyFilter(currentRows, lastStock, today());
    }
  });

  // Helper view on/off (24/11/2026: switch between the old and new page).
  // A NetSuite switch next to EDIT in the list's icon bar (a copy of that one; its
  // look only applies inside the bar). Remembered per browser; flipping reloads.
  const VIEW_KEY = P.keys.view;
  function helperOn() {
    try {
      return localStorage.getItem(VIEW_KEY) !== "off";
    } catch (e) {
      return true;
    }
  }
  // Return To Criteria and Edit this Search aren't needed with Helper view on (4/12/2026).
  // Only their own bar is hidden; turning Helper view off brings them back.
  function hideCriteriaButtons() {
    const b = document.getElementById("tbl_search") || document.getElementById("tbl_savesearch");
    const bar = b && b.closest(".uir-control-bar");
    if (bar && !bar.querySelector("[id^='nsh-']")) bar.style.display = "none";
  }
  async function addViewSwitch() {
    let edit = null;
    for (let i = 0; i < 20 && !(edit = document.querySelector(".uir-extreme-list-edit-field")); i++) await sleep(300);
    const near = edit || document.querySelector(".uir-list-print");
    const anchorTd = near && near.closest("td");
    if (!anchorTd || document.getElementById("nsh-view-switch")) return;
    const on = helperOn();
    const td = document.createElement("td");
    td.innerHTML =
      '<div class="uir-extreme-list-edit-field" id="nsh-view-switch"><span class="label">Helper view</span><div class="' +
      (on ? "toggled-on" : "toggled-off") + '" role="button" tabindex="0"></div></div>';
    const sep = document.querySelector(".uir-control-bar-separator");
    const sepTd = sep && sep.closest("td") ? sep.closest("td").cloneNode(true) : null;
    anchorTd.after(td);
    if (sepTd) anchorTd.after(sepTd);
    const flip = () => {
      try {
        localStorage.setItem(VIEW_KEY, on ? "off" : "on");
      } catch (e) {}
      location.reload();
    };
    const button = td.querySelector("[role=button]");
    // NetSuite draws its switch by id (#extreme-list-edit-button), so copy the look
    // from that button: flip its class for a moment just to read the styles (no click).
    const real = document.getElementById("extreme-list-edit-button");
    if (real) {
      const was = real.className;
      real.className = on ? "toggled-on" : "toggled-off";
      const cs = getComputedStyle(real);
      ["backgroundImage", "backgroundPosition", "backgroundSize", "backgroundRepeat", "backgroundColor", "width", "height", "display", "verticalAlign", "margin", "border", "borderRadius"].forEach(
        (k) => (button.style[k] = cs[k])
      );
      real.className = was;
    }
    td.querySelector("#nsh-view-switch").onclick = flip;
    button.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        flip();
      }
    };
  }

  // ---------- the Home dashboard portlet (25/11/2026) ----------
  // The same saved search added to the Home page as a portlet gets the same look: sections
  // by ship date, plain stripes, overdue in light red, the Stock column. A "Helper view"
  // switch in the portlet's title bar turns it off and on (remembered per browser). No
  // Summary or exports there: the portlet only shows one page of the search.
  const HOME_KEY = P.keys.home;
  function homeOn() {
    try {
      return localStorage.getItem(HOME_KEY) !== "off";
    } catch (e) {
      return true;
    }
  }
  const homePortlets = () =>
    [...document.querySelectorAll(".ns-portlet-wrapper")].filter(
      (w) =>
        // Not followed by another digit (portlet links can end in "')").
        P.searchIds.some((id) => [...w.querySelectorAll("a[href*='searchid=" + id + "']")].some((a) => new RegExp("searchid=" + id + "(?![0-9])").test(a.getAttribute("href")))) &&
        w.querySelector("tr.uir-list-headerrow") &&
        !w.querySelector(".nsh-home-header")
    );
  function addHomeSwitch(wrap) {
    // In the filter row (next to TOTAL), which is always showing; the title bar's icons
    // only appear on hover.
    const bar = wrap.querySelector(".portletFilterBar") || wrap.querySelector(".ns-portlet-controls");
    if (!bar || wrap.querySelector(".nsh-home-switch")) return;
    const on = homeOn();
    const sw = document.createElement("span");
    sw.className = "nsh-home-switch" + (on ? " nsh-on" : "");
    sw.setAttribute("role", "switch");
    sw.setAttribute("aria-checked", String(on));
    sw.tabIndex = 0;
    sw.innerHTML = '<span class="nsh-home-switch-label">Helper view</span><span class="nsh-home-switch-pill"></span>';
    const flip = (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        localStorage.setItem(HOME_KEY, on ? "off" : "on");
      } catch (err) {}
      location.reload();
    };
    sw.addEventListener("click", flip);
    sw.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && flip(e));
    // The title bar is the portlet's drag handle: a click on the switch mustn't start a drag.
    sw.addEventListener("mousedown", (e) => e.stopPropagation());
    const right = document.createElement("span");
    right.className = "nsh-home-right";
    right.appendChild(sw);
    bar.insertBefore(right, bar.firstChild);
  }
  // The Summary, squeezed into the portlet's filter row (between TOTAL and the switch):
  // counts for the orders on this page, click to filter (several at once), Show all.
  function drawHomeSummary(wrap, table, rows, stock) {
    let cell = wrap.querySelector(".nsh-home-summary");
    if (!cell) {
      const total = [...wrap.querySelectorAll(".portletFilterBar td")].find((td) => /TOTAL:/i.test(td.textContent) && !td.querySelector("td"));
      if (!total) return;
      cell = document.createElement("td");
      cell.className = "nsh-home-summary";
      total.after(cell);
      cell.addEventListener("click", (e) => {
        const a = e.target.closest && e.target.closest("a[data-type], a.nsh-home-all");
        if (!a) return;
        e.preventDefault();
        e.stopPropagation();
        if (a.classList.contains("nsh-home-all")) filter = null;
        else togglePick(a.dataset.type, a.dataset.value);
        // The list showing now: this bar stays when the portlet changes page, its table doesn't (24/12/2026).
        const now = cell.nshTable;
        ROOT = now;
        applyFilter(now.__nshRows, now.__nshStock, today());
        ROOT = null;
        drawHomeSummary(wrap, now, now.__nshRows, now.__nshStock);
      });
    }
    cell.nshTable = table;
    table.__nshRows = rows;
    table.__nshStock = stock;
    const t = today();
    const counts = {};
    const depts = {};
    const listed = rows.filter((r) => !isExtra(r));
    listed.forEach((r) => {
      const b = bucket(r, t);
      counts[b] = (counts[b] || 0) + 1;
      if (isSamples(r)) counts.samples = (counts.samples || 0) + 1;
      if (ownDept(r.dept)) depts[r.dept] = (depts[r.dept] || 0) + 1;
    });
    const sc = { short: 0, check: 0, ready: 0, uncommitted: 0 };
    if (stock) listed.forEach((r) => stock[r.so] && sc[stock[r.so].state]++);
    const stat = (type, value, label, n, bad) =>
      n && showStat(type, value)
        ? '<span class="nsh-home-stat"><span class="nsh-home-stat-label">' + esc(label) + '</span><a href="#" class="nsh-stat' + (bad ? " nsh-stat-bad" : "") + statClass(type, value) +
          '"' + statTip(type, value) + ' data-type="' + type + '" data-value="' + esc(value) + '">' + n + "</a></span>"
        : "";
    const group = (html) => (html ? '<span class="nsh-home-group">' + html + "</span>" : "");
    cell.innerHTML =
      group(BUCKETS.map((b) => stat("bucket", b, LABELS[b], counts[b], b === "overdue")).join("")) +
      group(stock ? stat("stock", "short", "Stock short", sc.short, true) + stat("stock", "uncommitted", "Not committed", sc.uncommitted) + stat("stock", "ready", "Stock ready", sc.ready) + stat("stock", "check", "Stock to check", sc.check) + (stock && stat("flag", "wo", "Work order", listed.filter((r) => stock[r.so] && stock[r.so].wo).length)) : '<span class="nsh-home-stat"><span class="nsh-home-stat-label">Stock</span><span class="nsh-stat-zero">Checking...</span></span>') +
      (P.facts ? flagCounts(rows, stock).map((grp) => group(grp.map((x) => (x.wait ? "" : stat("flag", x.key, x.label, x.n, x.bad))).join(""))).join("") : "") +
      group(waved ? stat("flag", "haswave", "Has a wave", wavedCount(rows)) : "") +
      group(HIDEONLINE ? stat("flag", "online", "Online", onlineCount(rows)) : "") +
      group(MEMO_TAGS.map((tag) => stat("memo", tag, tag, listed.filter((r) => memoHas(r, tag)).length)).join("")) +
      group(Object.keys(depts).sort((a, b) => depts[b] - depts[a]).map((d) => stat("dept", d, d.split(" : ").pop(), depts[d])).join("")) +
      (filter ? '<a href="#" class="dottedlink nsh-home-all">Show all</a>' : "");
  }

  // View (Normal / Large rows / Tiles) for the portlet, remembered apart from the Pending
  // Orders page's (the portlet is narrower). Looks like the portlet's own page dropdown
  // (a copy with its ids and handlers removed). Only with Helper view on.
  const HOME_LAYOUT_KEY = P.keys.homeLayout;
  function homeLayout() {
    let v = "normal";
    try {
      v = localStorage.getItem(HOME_LAYOUT_KEY) || "normal";
    } catch (e) {}
    return LAYOUTS.some((l) => l[0] === v) ? v : "normal";
  }
  function applyHomeLayout(table) {
    const v = homeLayout();
    LAYOUTS.forEach((l) => table.classList.toggle("nsh-view-" + l[0], l[0] === v && v !== "normal"));
    table.classList.toggle("nsh-dark-page", darkBehind(table));
    table.classList.add("nsh-helper"); // row lines and hover box (content.css)
    requestAnimationFrame(() => drawBands(table));
  }
  function addHomeViewField(wrap, table) {
    const right = wrap.querySelector(".nsh-home-right");
    if (!right) return;
    let field = right.querySelector(".nsh-home-view");
    const name = () => (LAYOUTS.find((l) => l[0] === homeLayout()) || LAYOUTS[0])[1];
    if (!field) {
      field = document.createElement("span");
      field.className = "nsh-home-view";
      const look = wrap.querySelector(".portletFilterBar .uir-pagination-select");
      let box;
      if (look) {
        box = look.cloneNode(true);
        [box, ...box.querySelectorAll("*")].forEach((e) =>
          [...e.attributes].forEach((a) => {
            if (/^(id|name|for|title|aria-\w+|data-[\w-]+)$|^on/.test(a.name)) e.removeAttribute(a.name);
          })
        );
      } else {
        box = document.createElement("span");
        box.className = "uir-pagination-select";
        box.innerHTML = '<span class="uir-pagination-label"></span>';
      }
      box.classList.add("nsh-home-view-box");
      // NetSuite draws the box and its arrow from where the original sits, so copy the
      // look from the real one (computed styles, theme included).
      if (look) {
        const cs = getComputedStyle(look);
        ["border", "padding", "backgroundColor", "display"].forEach((k) => (box.style[k] = cs[k]));
        const realLabel = look.querySelector(".uir-pagination-label");
        const myLabel = box.querySelector(".uir-pagination-label");
        if (realLabel && myLabel) {
          const ls = getComputedStyle(realLabel);
          ["padding", "font", "color", "display"].forEach((k) => (myLabel.style[k] = ls[k]));
          myLabel.style.position = "relative";
          const a = getComputedStyle(realLabel, "::after");
          if (a.content !== "none" && !document.getElementById("nsh-home-caret")) {
            const st = document.createElement("style");
            st.id = "nsh-home-caret";
            st.textContent =
              ".nsh-home-view-box .uir-pagination-label::after{content:'';position:absolute;right:" + a.right + ";top:" + a.top + ";width:" + a.width + ";height:" + a.height +
              ";background-image:" + a.backgroundImage + ";background-position:" + a.backgroundPosition + ";background-size:" + a.backgroundSize + ";background-repeat:no-repeat}";
            document.head.appendChild(st);
          }
        }
        box.querySelectorAll("ul").forEach((u) => u.remove()); // NetSuite's own option list
      }
      box.setAttribute("role", "button");
      box.tabIndex = 0;
      field.innerHTML = '<span class="nsh-home-switch-label">View</span>';
      field.appendChild(box);
      right.insertBefore(field, right.firstChild);
      const open = (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropMenu(box, LAYOUTS, (v) => {
          try {
            localStorage.setItem(HOME_LAYOUT_KEY, v);
          } catch (err) {}
          const label = box.querySelector(".uir-pagination-label") || box;
          label.textContent = name();
          const t = [...wrap.querySelectorAll("table")].find((x) => x.querySelector("tr.nsh-group-row"));
          if (t) applyHomeLayout(t);
        });
      };
      box.addEventListener("click", open);
      box.addEventListener("mousedown", (e) => e.stopPropagation());
      box.addEventListener("keydown", (e) => (e.key === "Enter" || e.key === " ") && open(e));
    }
    const label = field.querySelector(".uir-pagination-label") || field.querySelector(".nsh-home-view-box");
    label.textContent = name();
  }

  async function dressPortlet(wrap) {
    addHomeSwitch(wrap);
    if (!homeOn()) return;
    const table = [...wrap.querySelectorAll("table")].find((t) => t.querySelector(":scope > thead > tr.uir-list-headerrow, :scope > tbody > tr.uir-list-headerrow, :scope > tr.uir-list-headerrow"));
    if (!table || table.querySelector("tr.nsh-group-row") || table.dataset.nshBusy) return;
    table.dataset.nshBusy = "1";
    try {
      ROOT = table;
      filter = null; // a fresh page starts unfiltered
      waveIn = false;
      onlineIn = false;
      const rows = readRows();
      if (!rows || !rows.length) return;
      drawStock(rows, null);
      checkWaved(rows);
      checkOnline(rows);
      if (P.facts) {
        await loadFacts(rows);
        drawFacts(rows, null);
      }
      groupRows(rows, today());
      labelCells(rows);
      applyFilter(rows, null, today());
      ROOT = null;
      drawHomeSummary(wrap, table, rows, null);
      addHomeViewField(wrap, table);
      applyHomeLayout(table);
      await sleep(50);
      let stock = {};
      try {
        stock = stockFor(rows);
      } catch (err) {
        console.warn("[NetSuite Helper] stock check", err);
      }
      ROOT = table;
      drawStock(rows, stock);
      if (P.facts) drawFacts(rows, stock);
      applyFilter(rows, stock, today()); // section counts ("4 orders") and even stripes
      ROOT = null;
      drawHomeSummary(wrap, table, rows, stock);
    } finally {
      ROOT = null;
      delete table.dataset.nshBusy;
    }
  }
  function startHome() {
    hookStockDetails();
    const run = () => homePortlets().forEach((w) => dressPortlet(w));
    let tries = 0;
    const first = setInterval(() => {
      run();
      if (homePortlets().length || ++tries > 20) clearInterval(first);
    }, 500);
    // The portlet redraws its list when it's refreshed, filtered or paged: dress it again.
    let timer = null;
    new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(run, 400);
    }).observe(document.body, { childList: true, subtree: true });
  }

  async function start() {
    addViewSwitch();
    if (!helperOn()) return;
    hideCriteriaButtons();
    hookExcelButton();
    let rows = null;
    for (let i = 0; i < 20 && !(rows = readRows()); i++) await sleep(300);
    if (!rows || !rows.length) return;
    if (P.facts) await loadFacts(rows);
    checkWaved(rows);
    checkOnline(rows);
    draw(rows, null);
    groupRows(rows, today());
    addViewField();
    applyLayout(layoutNow());
    hookStockDetails();
    applyFilter(rows, null, today());
    await sleep(50);
    let stock = null;
    try {
      stock = stockFor(rows);
    } catch (err) {
      console.warn("[NetSuite Helper] stock check", err);
      stock = {};
    }
    draw(rows, stock);
    applyFilter(rows, stock, today());
    if (NOWAVE && showStat("flag", "nowave")) await showNoWave(rows, stock);
  }
  // Last, so the normal list and its stock never wait for it.
  async function showNoWave(rows, stock) {
    let all = rows;
    try {
      await sleep(50);
      const orders = await loadNoWave(rows.map((r) => r.so));
      if (!orders) noWave = false;
      else if (!orders.length) noWave = new Set();
      else {
        let extra = {};
        try {
          extra = stockFor(orders.map((o, i) => ({ so: o.so, day: dayOf(o.date), n: i })), true);
        } catch (err) {
          console.warn("[NetSuite Helper] stock check", err);
        }
        noWave = new Set(orders.map((o) => o.so));
        all = addNoWaveRows(rows, orders);
        checkOnline(all);
        stock = Object.assign({}, stock, extra);
      }
    } catch (err) {
      console.warn("[NetSuite Helper] printed, no wave", err);
      noWave = false;
      all = rows;
    }
    draw(all, stock);
    applyFilter(all, stock, today());
  }

  if (window.__nshStatsTest) {
    Object.assign(window.__nshStatsTest, { drawHomeSummary, isExtra, wavedCount, noWaveCount, onlineCount, loadFromOnline, setMixedOnline: (list) => (mixedOnline = new Set(list || [])), setFromOnline: (list) => (fromOnline = new Set(list || [])), isOnline, markOnline, cellText, dayOf, bucket, isSamples, togglePick, picked, notPicked, statClass, showingText, filterLabel, keepFilter,
      loadPicks: () => (picks = loadPicks()), pickText, pickCells, flagCounts, setSearch, searchTerms, getFilter: () => filter, setFilter: (f) => (filter = f), noWaveFilters, loadNoWave, noWaveCell, stockFor, setNoWave: (list) => (noWave = list && new Set(list)), loadWaved, setWaved: (list) => ((waveIn = false), (waved = list && new Set(list))), passes: (r, stock, t) => {
        // applyFilter without the page: does this row show?
        const tr = { style: {}, textContent: r.text || "" };
        const row = Object.assign({ tr }, r);
        ROOT = { querySelectorAll: () => [] };
        try { applyFilter([row], stock, t); } finally { ROOT = null; }
        return tr.style.display !== "none";
      } });
    return;
  }
  if (onHome) startHome();
  else if (P.picking) startPicking();
  else start();
  }
})();
