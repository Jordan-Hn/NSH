// NetSuite Helper: bulk create waves.
//
// Runs in the page's own world (needs NetSuite's getDropdown / nlapiSearchRecord)
// on the Wave Criteria page and the Wave page.
//
// Per order (from the SOPs): Location KBH Warehouse, type Sales Order or
// Transfer Order, Search, Picking Type Multiple Orders, tick only that order,
// Save. One wave per order.
//
// Several tabs can work on one run. The run is shared in localStorage and
// every change to it goes through a cross-tab lock (navigator.locks), so two
// tabs can never take the same order. Tabs search side by side, but each one
// waits its turn to click Save, strictly in list order, so wave numbers count
// up in the same order as the pasted list.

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
  if (toolOff("bulkWaves")) return;

  const JOB_KEY = "nshBulkWavesJob"; // shared run (localStorage, all tabs)
  const TAB_KEY = "nshBulkWavesTab"; // this tab's part in it (sessionStorage)
  const LOCK = "nshBulkWaves";
  const CRITERIA_PATH = "/app/accounting/wms/orderrelease/searchform/searchorders.nl";
  const WAVE_PATH = "/app/accounting/transactions/wave.nl";
  const KBH_WAREHOUSE = "377";
  const TYPES = { TO: "TrnfrOrd", SO: "SalesOrd" };
  const CLAIM_STALE_MS = 60000; // searching with no progress this long = stuck
  const READY_STALE_MS = 30000; // waiting tab silent this long = frozen or closed
  const SAVE_STALE_MS = 180000; // saving tab silent this long = check NetSuite
  const STALE_MS = CLAIM_STALE_MS;
  const NOT_LISTED = "Not on Wave Criteria at its warehouse. Usually no stock committed yet, or it's closed.";
  // Orders whose stock is held by Commitment Confirmed say so instead (10/12/2026).
  const notListed = (order) => (((readJob() || {}).firm || {})[order] ? FIRM_NOTE : NOT_LISTED);
  const ACTIVE = ["claimed", "ready", "saving"];
  const FINAL = ["done", "skipped"];
  // Since 26/11/2026 the work runs in hidden frames on the Wave Criteria page (like Ship
  // Orders), so the page with the panel never moves. Each frame is one worker; the steps,
  // the shared run, the lock and the save order are the same as when they were tabs.
  const IN_FRAME = window.top !== window;
  // Dry run tick box (5/12/2026, same as Ship Orders): hidden unless this browser has it on;
  // Alt+Shift+D on the Wave Criteria page shows / hides it (the same remembered switch as Ship
  // Orders'). A dry run commits nothing and ticks each order without saving (job.dry), like the
  // nshWavesDryRun testing switch.
  const DRY_SHOW_KEY = "nshShowDryRun";
  const dryShown = () => {
    try {
      return localStorage.getItem(DRY_SHOW_KEY) === "1";
    } catch (e) {
      return false;
    }
  };
  let runDry = false; // this page's run is a dry run (commit step, before the job exists)
  if (!IN_FRAME && document.addEventListener)
    document.addEventListener("keydown", (e) => {
      if (!(e.altKey && e.shiftKey && !e.ctrlKey && (e.key === "D" || e.key === "d" || e.code === "KeyD"))) return;
      e.preventDefault();
      const on = !dryShown();
      try {
        if (on) localStorage.setItem(DRY_SHOW_KEY, "1");
        else localStorage.removeItem(DRY_SHOW_KEY);
      } catch (err) {}
      const row = document.getElementById("nsh-wave-dry-row");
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
  const FRAME_TAG = "nshwave:";

  // ---------- storage ----------

  function readJob() {
    try {
      return JSON.parse(localStorage.getItem(JOB_KEY)) || null;
    } catch (e) {
      return null;
    }
  }
  function writeJob(job) {
    if (job) localStorage.setItem(JOB_KEY, JSON.stringify(job));
    else localStorage.removeItem(JOB_KEY);
  }
  // A frame keeps its part in its own window.name (it survives the frame's page loads);
  // sessionStorage is shared by every frame in the tab, so it can't be used there.
  function readSess() {
    try {
      if (IN_FRAME) return window.name.startsWith(FRAME_TAG) ? JSON.parse(window.name.slice(FRAME_TAG.length)) : null;
      return JSON.parse(sessionStorage.getItem(TAB_KEY)) || null;
    } catch (e) {
      return null;
    }
  }
  function writeSess(s) {
    if (IN_FRAME) {
      window.name = s ? FRAME_TAG + JSON.stringify(s) : "";
      return;
    }
    if (s) sessionStorage.setItem(TAB_KEY, JSON.stringify(s));
    else sessionStorage.removeItem(TAB_KEY);
  }

  function withLock(fn) {
    if (navigator.locks && navigator.locks.request) return navigator.locks.request(LOCK, () => fn());
    return Promise.resolve(fn());
  }
  // Read, change and save the shared run as one step no other tab can interrupt.
  function updateJob(fn) {
    return withLock(() => {
      const job = readJob();
      const result = fn(job);
      if (job) writeJob(job);
      return result;
    });
  }

  // Save a new run in place of the last one, unless one is still going. Not through updateJob:
  // that saves the run it read again afterwards, so the last run (kept for Restore it since
  // 5/12/2026) overwrote the new one and nothing was waved (7/12/2026).
  function startJob(make) {
    return withLock(() => {
      const cur = readJob();
      if (cur && !cur.stopped && !isFinished(cur)) return false;
      writeJob(make());
      return true;
    });
  }

  // ---------- run logic (no page access) ----------

  const itemOf = (job, order) => job.items.find((x) => x.order === order);
  const isFinished = (job) => !job.items.some((x) => x.state === "pending" || ACTIVE.includes(x.state));
  const doneCount = (job) => job.items.filter((x) => x.state === "done").length;

  // An order may only be saved once every order before it in the list is finished.
  function canSave(job, it) {
    return job.items.every((x) => x.i >= it.i || FINAL.includes(x.state));
  }
  function earlierPending(job, it) {
    return job.items.some((x) => x.i < it.i && x.state === "pending");
  }

  // Tabs that stopped making progress (frozen, stuck, closed, logged out) get
  // their order taken back so another tab can do it:
  //   claimed: no new search for CLAIM_STALE_MS (a search takes ~10s)
  //   ready:   its waiting loop went quiet for READY_STALE_MS
  //   saving:  quiet for SAVE_STALE_MS. A wave may exist, so ask NetSuite
  //            (checkWave) instead of guessing: wave found = done, none = retry.
  //            Only if NetSuite can't be asked does the run stop.
  // Returns an error message if the run had to stop.
  function cleanupStale(job, myTab, now, checkWave) {
    let problem = "";
    job.items.forEach((it) => {
      if (!ACTIVE.includes(it.state) || it.tab === myTab) return;
      const quiet = now - (it.ts || 0);
      const noProgress = now - (typeof it.progress === "number" ? it.progress : it.ts || 0);
      if (it.state === "claimed" && noProgress < CLAIM_STALE_MS) return;
      if (it.state === "ready" && quiet < READY_STALE_MS) return;
      if (it.state === "saving" && quiet < SAVE_STALE_MS) return;
      if (it.state === "saving") {
        const wave = checkWave ? checkWave(it.order) : null;
        if (wave) {
          it.state = "done";
          it.wave = wave.split(", ")[0];
          it.note = wave.includes(",") ? "Has more than one wave: " + wave + "." : "Saved by a tab that stopped responding.";
          it.tab = null;
        } else if (wave === "") {
          it.state = "pending"; // NetSuite has no wave for it, safe to retry
          it.tab = null;
        } else {
          it.state = "error";
          it.note = "A tab stopped while saving this one and NetSuite couldn't be checked. Look at the order's Related Records for a wave before you resume.";
          it.tab = null;
          job.stopped = true;
          job.stopReason = it.order + ": a tab stopped while saving.";
          problem = job.stopReason;
        }
      } else {
        it.state = "pending"; // nothing was saved yet, safe to hand to another tab
        it.tab = null;
      }
    });
    return problem;
  }

  function claimNext(job, myTab, now) {
    if (job.stopped) return null;
    const it = job.items
      .filter((x) => x.state === "pending")
      .sort((a, b) => a.i - b.i)[0];
    if (!it) return null;
    it.state = "claimed";
    it.tab = myTab;
    it.ts = now;
    it.progress = now;
    return it.order;
  }

  // Things that look wrong once a run is over.
  function finalIssues(job) {
    const issues = [];
    job.items.forEach((it) => {
      if (it.state === "skipped" || it.state === "error") issues.push(it.order + ": " + it.note);
      else if (it.state === "done" && it.note && it.note !== "Out of order") issues.push(it.order + " (wave " + it.wave + "): " + it.note);
    });
    const done = job.items.filter((x) => x.state === "done" && x.wave).sort((a, b) => a.i - b.i);
    for (let k = 1; k < done.length; k++) {
      if (Number(done[k].wave) <= Number(done[k - 1].wave)) {
        issues.push(done[k].order + ": wave " + done[k].wave + " is out of order (after " + done[k - 1].wave + ").");
      }
    }
    const seen = {};
    done.forEach((it) => {
      if (seen[it.wave]) issues.push("Wave " + it.wave + " was recorded for both " + seen[it.wave] + " and " + it.order + ".");
      seen[it.wave] = it.order;
    });
    return issues;
  }

  // good = unique orders. all = every valid line as pasted (duplicates kept),
  // so copied wave numbers line up with the tracker rows.
  // codes (2/12/2026) = { SO: "VIC" }: from whole tracker rows (cells split by tabs, one
  // order number per row), the code for the corporate ticket, read the same way as Bulk Print.
  function parseOrders(text) {
    const seen = new Set();
    const good = [];
    const bad = [];
    const all = [];
    const dupes = [];
    const codes = {};
    const add = (t) => {
      all.push(t);
      if (seen.has(t)) {
        if (!dupes.includes(t)) dupes.push(t);
        return;
      }
      seen.add(t);
      good.push(t);
    };
    // Tracker rows pasted without a line break between them: split before every order number
    // after the first, so each keeps its own courier and state (same as Bulk Print).
    const splitJoined = (line) => {
      if (!/\t/.test(line)) return [line];
      const starts = [];
      const re = /(?:^|[\s,;])((?:SO|TO)\d{5,})(?=\s|$)/g;
      let m;
      while ((m = re.exec(line))) starts.push(m.index + m[0].length - m[1].length);
      if (starts.length < 2) return [line];
      return starts.map((st, i) => line.slice(i ? st : 0, starts[i + 1] === undefined ? line.length : starts[i + 1]).replace(/[\s,;]+$/, ""));
    };
    String(text).toUpperCase().split(/\r?\n/).flatMap(splitJoined).forEach((line) => {
      const orders = line.match(/\b(TO|SO)\d+\b/g) || [];
      if (orders.length === 1 && /\t/.test(line)) {
        // A tracker row: the other cells (names, dates, counts) aren't typos.
        add(orders[0]);
        const code = rowCode(line.split("\t").map((c) => c.trim()));
        if (code && orders[0].startsWith("SO") && !codes[orders[0]]) codes[orders[0]] = code;
        return;
      }
      const tokens = line.split(/[\s,;]+/).filter(Boolean);
      // One order with its code typed after it ("SO123456 VIC", "SO123456 ST"): keep the code.
      const isCode = (t) => ROW_STATES.includes(t) || ROW_COURIERS[t] || ["ST", "MULTIDROP", "MULTI-DROP"].includes(t);
      if (orders.length === 1 && orders[0].startsWith("SO")) {
        const words = tokens.filter(isCode);
        const code = rowCode(words) || (words.includes("ST") ? "ST" : "") || (words.find((w) => ROW_STATES.includes(w)) === "ACT" ? "NSW" : words.find((w) => ROW_STATES.includes(w)) || "");
        if (code && !codes[orders[0]]) codes[orders[0]] = code;
      }
      tokens.forEach((t) => {
        if (/^(TO|SO)\d+$/.test(t)) add(t);
        else if (!(orders.length === 1 && isCode(t))) bad.push(t);
      });
    });
    return { good, bad, all, dupes, codes };
  }
  // The SOP's code for a corporate ticket from a tracker row's cells (as print.js courierCode).
  const ROW_STATES = ["VIC", "NSW", "QLD", "WA", "SA", "TAS", "ACT", "NT"];
  const ROW_COURIERS = { CHILL: "CHILL", STE: "STE", STP: "STP", FW: "FW", FREEWAY: "FW", PICKUP: "PICKUP", "PICK UP": "PICKUP", PU: "PICKUP" };
  function rowCode(cells) {
    const state = cells.find((c) => ROW_STATES.includes(c)) || "";
    const courier = ROW_COURIERS[cells.find((c) => ROW_COURIERS[c])] || "";
    // MULTIDROP keeps its courier (4/12/2026): "MULTIDROP ST", "MULTIDROP CHILL"...
    if (cells.some((c) => /^MULTI[\s-]?DROP$/.test(c))) {
      const short = { CHILL: "CHILL", STE: "ST", STP: "ST", FW: "FW", PICKUP: "PU" }[courier];
      return short ? "MULTIDROP " + short : "MULTIDROP";
    }
    if (courier === "CHILL") return state === "ACT" ? "NSW" : state;
    if (courier === "STE" || courier === "STP") return "ST";
    if (courier === "FW") return "FW";
    if (courier === "PICKUP") return "PU";
    return "";
  }

  // Store POs (26/11/2026): a Givex PO number (9 digits starting 7 or 8) is swapped for
  // its TO, the transfer order whose memo starts "Givex Purchase Order <n>" (some have a
  // word after), so the list keeps its order and wave numbers still line up with the rows.
  // Returns { text, found: { po: to }, missing: [po] }, or null if NetSuite can't be asked.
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

  // known = { order: ["50009"] }: waves each order already had at Check List.
  // skip = the same shape, for orders the user chose not to wave again.
  // leftOut = orders unticked under Wave on the check list (2/12/2026, like Ship Orders).
  function buildJob(parsed, tn, ids, skip, known, leftOut) {
    const already = skip || {};
    const out = leftOut || new Set();
    return {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      created: Date.now(),
      all: parsed.all,
      tn,
      ids: ids || {},
      known: known || {},
      pasteCodes: parsed.codes || {},
      stopped: false,
      stopReason: "",
      alerted: false,
      items: parsed.good.map((order, i) => {
        const base = { order, i, state: "skipped", tab: null, ts: 0, progress: 0, wave: "", note: "" };
        if (!tn[order]) return Object.assign(base, { note: "Not found in NetSuite. Typo?" });
        if (already[order] && already[order].length) {
          return Object.assign(base, { note: "Already has wave " + already[order].join(", ") + ". Not waved again." });
        }
        if (out.has(order)) return Object.assign(base, { note: "Left out." });
        return Object.assign(base, { state: "pending" });
      }),
    };
  }

  // ---------- page helpers ----------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitFor(fn, timeout) {
    const end = Date.now() + (timeout || 20000);
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(200);
    }
    return null;
  }

  function setDropdown(name, value) {
    const el = document.querySelector('[name="inpt_' + name + '"]');
    if (!el || typeof window.getDropdown !== "function") return false;
    window.getDropdown(el).setValue(value);
    const hidden = document.querySelector('[name="' + name + '"]');
    return !!hidden && hidden.value === value;
  }

  // Warehouses Wave Criteria can search (10/12/2026: an order stocked only at Warehouses: Samples
  // stopped a whole run, as Samples isn't in the list). null when the list can't be read.
  function wavePlaces() {
    try {
      const el = document.querySelector('[name="inpt_Transaction_LOCATION"]');
      const list = el && typeof window.getDropdown === "function" && window.getDropdown(el).valueArray;
      return list && list.length ? new Set(list.map(String)) : null;
    } catch (e) {
      return null;
    }
  }
  const offList = (name) => "Its stock is at " + shortPlace(name || "a warehouse") + ", which Wave Criteria doesn't have, so no wave.";

  function setText(name, value) {
    const el = document.querySelector('[name="' + name + '"]');
    if (!el) return false;
    el.focus();
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.blur();
    return el.value === value;
  }

  function buttonByValue(value) {
    return document.querySelector(
      'input[type="button"][value="' + value + '"], input[type="submit"][value="' + value + '"]'
    );
  }

  function fieldNumber(name) {
    const w = document.querySelector('.uir-field-wrapper[data-field-name="' + name + '"]');
    const m = w && w.textContent.match(/(\d+(?:\.\d+)?)\s*$/);
    return m ? Number(m[1]) : NaN;
  }

  function allowLeave() {
    try {
      if (typeof window.setWindowChanged === "function") window.setWindowChanged(window, false);
    } catch (e) {}
    window.onbeforeunload = null;
  }

  function goToCriteria() {
    allowLeave();
    location.href = CRITERIA_PATH;
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  }

  async function copy(text, btn) {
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

  // How many extra tabs to open for a run of this size. Saves happen one at a
  // time in list order, so more than 3 tabs in total wouldn't help.
  function helpersFor(count) {
    const fixed = setting("waveHelpers", "auto"); // Settings: "auto" or 0 / 1 / 2
    if (fixed !== "auto" && !isNaN(Number(fixed))) return Math.min(2, Math.max(0, Number(fixed)));
    return count >= 10 ? 2 : count >= 3 ? 1 : 0;
  }

  // Workers are hidden frames on this page (no pop-ups, the page never moves). Each loads
  // Wave Criteria with #nshframe, joins the run and works through it like a tab did.
  function openHelpers(n) {
    for (let k = 0; k < n; k++) {
      const f = document.createElement("iframe");
      f.className = "nsh-wave-frame";
      f.style.cssText = "position:fixed;left:0;top:0;width:1280px;height:900px;border:0;opacity:0;pointer-events:none;z-index:-1";
      f.src = CRITERIA_PATH + "#nshframe";
      document.body.appendChild(f);
    }
    watchFrames();
    return { wanted: n, opened: n };
  }
  // While frames work: warn before leaving the page, and take them away once nothing is
  // being worked on (never in the middle of a save).
  let frameWatch = null;
  function watchFrames() {
    window.onbeforeunload = () => "Waves are still being created.";
    clearInterval(frameWatch);
    frameWatch = setInterval(() => {
      const job = readJob();
      const busy = job && job.items.some((x) => ACTIVE.includes(x.state));
      if (busy || (job && !job.stopped && !isFinished(job))) return;
      clearInterval(frameWatch);
      document.querySelectorAll("iframe.nsh-wave-frame").forEach((f) => f.remove());
      window.onbeforeunload = null;
      renderPanel();
    }, 2000);
  }
  const workingHere = () => !!document.querySelector("iframe.nsh-wave-frame");

  // Helpers close themselves when there's nothing left. The browser can refuse
  // for a moment (e.g. while another tab shows a pop-up), so try a few times.
  // The end-of-run pop-up is left to the main tab.
  function closeHelperTab() {
    allowLeave();
    if (IN_FRAME) {
      writeSess(null);
      location.replace("about:blank");
      return;
    }
    [0, 1000, 3000, 6000].forEach((ms) =>
      setTimeout(() => {
        allowLeave();
        window.close();
      }, ms)
    );
    setTimeout(() => {
      const bar = document.getElementById("nsh-wave-bar");
      if (bar) bar.remove();
      if (location.pathname === CRITERIA_PATH) renderPanel(true);
    }, 7000);
  }

  // Each worker holds a lock named after its id for as long as the page is open.
  // A second page with the same id (a duplicated tab) can't get it, so it knows
  // to start fresh. Holding a lock also stops the browser freezing the tab in
  // the background, which is what made a tab stall mid-run.
  const heldLocks = {};
  function holdTabLock(tabId) {
    if (!navigator.locks || !navigator.locks.request) return Promise.resolve(true);
    if (heldLocks[tabId]) return Promise.resolve(true);
    return new Promise((resolve) => {
      navigator.locks.request("nshTab-" + tabId, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(false);
          return null;
        }
        heldLocks[tabId] = true;
        resolve(true);
        return new Promise(() => {}); // hold until the page closes
      });
    });
  }

  function newTabId() {
    return (crypto.randomUUID && crypto.randomUUID()) || Date.now() + "-" + Math.random();
  }

  // Look up NetSuite's internal transaction number (e.g. TO12345 = TRNFRORD67890).
  // The Wave Criteria "Transaction #" filter matches its digits, so the search
  // returns just that order instead of every open order.
  function lookupOrders(orders) {
    const map = {};
    const ids = {};
    const store = {}; // TO -> its store (To Location), for the 1/N ticket blocks
    const state = {}; // SO -> its ship-to state as the ticket code (VIC, NSW...), 2/12/2026
    const names = {}; // order -> customer (SO) or store (TO), shown like Ship Orders (2/12/2026)
    const codeFor = []; // what ticketcode.js needs to pick each SO's code (7/12/2026)
    if (typeof window.nlapiSearchRecord !== "function") return null;
    for (let i = 0; i < orders.length; i += 50) {
      const any = [];
      orders.slice(i, i + 50).forEach((o, j) => {
        if (j) any.push("OR");
        any.push(["tranid", "is", o]);
      });
      const res =
        lk().nlapiSearchRecord(
          "transaction",
          null,
          [any, "AND", ["mainline", "is", "T"], "AND", ["type", "anyof", ["TrnfrOrd", "SalesOrd"]]],
          [new (lk().nlobjSearchColumn)("tranid"), new (lk().nlobjSearchColumn)("transactionnumber"), new (lk().nlobjSearchColumn)("transferlocation"), new (lk().nlobjSearchColumn)("shipstate"), new (lk().nlobjSearchColumn)("entity"), new (lk().nlobjSearchColumn)("shipzip"), new (lk().nlobjSearchColumn)("shipcity"), new (lk().nlobjSearchColumn)("shipaddress"), new (lk().nlobjSearchColumn)("shipmethod")]
        ) || [];
      res.forEach((r) => {
        const tranid = (r.getValue("tranid") || "").toUpperCase();
        const digits = (r.getValue("transactionnumber") || "").replace(/\D/g, "");
        if (orders.includes(tranid) && digits) {
          map[tranid] = digits;
          ids[tranid] = r.getId();
          if (tranid.startsWith("TO")) store[tranid] = r.getText("transferlocation") || "";
          else {
            state[tranid] = stateCode(r.getValue("shipstate"));
            codeFor.push({ order: tranid, entity: r.getValue("entity") || "", state: state[tranid], city: r.getValue("shipcity") || "", zip: r.getValue("shipzip") || "", address: r.getValue("shipaddress") || "", via: r.getValue("shipmethod") || "", viaName: r.getText("shipmethod") || "" });
          }
          names[tranid] = tranid.startsWith("TO") ? String(store[tranid] || "").replace(/^Stores\s*:\s*/i, "") : r.getText("entity") || "";
        }
      });
    }
    return { tn: map, ids, loc: lookupLocations(ids), store, state, names, codeFor };
  }

  // Which warehouse each order is waved at. Sales orders: where their stock lines
  // are (the header can say KBH while the lines are at Warehouses : Online,
  // 23/11/2026). Transfer orders: their from-location. KBH if unclear.
  // 7/12/2026: a sleeve on its own at another warehouse doesn't count (they're made while picking),
  // nor do closed lines, nor lines already picked or fulfilled (the Online part often has its own
  // item fulfilment and no wave). With no KBH lines, it's the warehouse with the most lines.
  // Returns { order: { id, name, mixed, other: ["item (warehouse)"] } }; other = what the wave leaves out.
  const isSleeve = (type, name) => type === "InvtPart" && /\bsleeves?\b/i.test(name || "");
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
  const shortPlace = (name) => String(name || "").split(" : ").pop();
  function lookupLocations(ids) {
    const loc = {};
    const byId = {};
    Object.keys(ids).forEach((o) => (byId[ids[o]] = o));
    const all = Object.keys(byId);
    for (let i = 0; i < all.length; i += 40) {
      const chunk = all.slice(i, i + 40);
      const seen = {};
      searchAll(chunk, (some) => lk().nlapiSearchRecord(
        "transaction",
        null,
        [["internalid", "anyof", some], "AND", ["mainline", "is", "F"], "AND", ["item.type", "anyof", ["InvtPart", "Assembly", "Kit"]], "AND", ["quantity", "notequalto", "0"], "AND", ["closed", "is", "F"]],
        [new (lk().nlobjSearchColumn)("location"), new (lk().nlobjSearchColumn)("type"), new (lk().nlobjSearchColumn)("item"), new (lk().nlobjSearchColumn)("type", "item"), new (lk().nlobjSearchColumn)("quantity"), new (lk().nlobjSearchColumn)("quantitypicked"), new (lk().nlobjSearchColumn)("quantityshiprecv")]
      )).forEach((r) => {
        const o = byId[r.getId()];
        const id = r.getValue("location");
        if (!o || !id) return;
        // Transfer orders list each line twice (from and to); keep their own warehouse lines only.
        if (r.getValue("type") === "TrnfrOrd" && !/^Warehouses/i.test(r.getText("location"))) return;
        const item = r.getText("item") || "";
        const num = (k) => Math.abs(Number(r.getValue(k)) || 0);
        const picked = r.getValue("type") === "SalesOrd" && num("quantity") > 0 && Math.max(num("quantitypicked"), num("quantityshiprecv")) >= num("quantity");
        (seen[o] = seen[o] || []).push({ id, name: r.getText("location"), item, skip: picked || isSleeve(r.getValue("type", "item"), item) });
      });
      Object.keys(seen).forEach((o) => {
        const real = seen[o].filter((l) => !l.skip);
        const lines = real.length ? real : seen[o];
        const n = {};
        lines.forEach((l) => (n[l.id] = (n[l.id] || 0) + 1));
        const id = n[KBH_WAREHOUSE] ? KBH_WAREHOUSE : Object.keys(n).sort((x, y) => n[y] - n[x])[0];
        const out = lines.filter((l) => l.id !== id);
        loc[o] = { id, name: lines.find((l) => l.id === id).name || "Warehouses : KBH Warehouse", mixed: out.length > 0, other: [...new Set(out.map((l) => l.item + " (" + shortPlace(l.name) + ")"))] };
      });
    }
    return loc;
  }

  // Waves that already hold these orders, from NetSuite itself.
  // orderIds = { TO12345: "12345678", ... }  ->  { TO12345: ["501", "502"] }
  // Throws if NetSuite can't be asked, so callers never mistake "couldn't check" for "none".
  // ---------- committing stock before waving (4/12/2026) ----------
  // An order only shows on Wave Criteria once its stock is committed. The check list shows how
  // many stock lines aren't committed yet, and a Commit tick commits them first, the same way
  // as Transactions > Commit Orders: Order No. filter, tick the order's lines, Submit.
  // 7/12/2026: several orders go in one Submit (commitBatch). The page opens with an empty list
  // (an order number that doesn't exist): unfiltered, it lists every open order and takes 10+ seconds.
  const COMMIT_PATH = "/app/accounting/transactions/orderreallocation.nl?si_orderrefnum=NSH0";
  // It lists one warehouse at a time and opens on KBH, so orders at Online were never found
  // (9/12/2026): place = the warehouse the order is waved at.
  const commitPath = (place) => COMMIT_PATH + (place ? "&si_location=" + encodeURIComponent(place) : "");

  // { order: { lines, qty } } for orders with stock not committed yet (left out when it's all committed).
  // Sales orders: every stock line. Transfer orders: their SHIPPING lines (where NetSuite keeps the commitment).
  // noSleeves leaves out sleeves: they're made while the order is picked, so they often can't be committed.
  let firmColumn = true; // Commitment Confirmed column; dropped if NetSuite ever refuses it
  function commitNeeds(ids, noSleeves) {
    const out = {};
    const list = Object.keys(ids);
    if (!list.length || typeof window.nlapiSearchRecord !== "function") return out;
    const byId = {};
    list.forEach((o) => (byId[ids[o]] = o));
    const idList = list.map((o) => ids[o]);
    for (let i = 0; i < idList.length; i += 200) {
      const C = (n, j) => new (lk().nlobjSearchColumn)(n, j);
      const find = (some) => lk().nlapiSearchRecord(
        "transaction",
        null,
        [["internalid", "anyof", some], "AND", ["mainline", "is", "F"], "AND", ["item.type", "anyof", ["InvtPart", "Assembly"]], "AND", ["closed", "is", "F"]],
        [C("tranid"), C("quantity"), C("quantitycommitted"), C("quantityshiprecv"), C("transactionlinetype"), C("item"), C("type", "item")].concat(firmColumn ? [C("commitmentfirm")] : [])
      );
      searchAll(idList.slice(i, i + 200), (some) => {
        try {
          return find(some);
        } catch (e) {
          if (!firmColumn) throw e;
          firmColumn = false;
          return find(some);
        }
      }).forEach((r) => {
        const o = byId[r.getId()];
        if (!o) return;
        if (o.startsWith("TO") && r.getValue("transactionlinetype") !== "SHIPPING") return;
        const need = Math.abs(Number(r.getValue("quantity")) || 0) - (Number(r.getValue("quantitycommitted")) || 0) - (Number(r.getValue("quantityshiprecv")) || 0);
        if (need <= 0) return;
        if (noSleeves && isSleeve(r.getValue("type", "item"), r.getText("item"))) return;
        const n = out[o] || (out[o] = { lines: 0, qty: 0 });
        n.lines++;
        n.qty += need;
        if (firmColumn && r.getValue("commitmentfirm") === "T") n.firm = (n.firm || 0) + 1;
      });
    }
    return out;
  }

  // Next load of a frame (resolves false on time-out).
  function frameLoaded(fr, ms) {
    return new Promise((res) => {
      const t = setTimeout(() => res(false), ms);
      fr.addEventListener("load", () => {
        clearTimeout(t);
        res(true);
      }, { once: true });
    });
  }

  // Hidden frame for Commit Orders, and its pop-ups kept quiet.
  function commitFrame() {
    const fr = document.createElement("iframe");
    fr.className = "nsh-commit-frame";
    fr.style.cssText = "position:fixed;left:0;top:0;width:1280px;height:900px;border:0;opacity:0;pointer-events:none;z-index:-1";
    return fr;
  }
  function quiet(w) {
    try {
      w.__nshMsgs = w.__nshMsgs || [];
      w.alert = (m) => w.__nshMsgs.push(String(m));
      w.confirm = (m) => (w.__nshMsgs.push(String(m)), true);
    } catch (e) {}
  }

  // First and last order date, as NetSuite writes them. null if any can't be read.
  function commitDates(orders, ids) {
    const all = [];
    const idList = orders.map((o) => ids[o]);
    for (let i = 0; i < idList.length; i += 200) {
      (lk().nlapiSearchRecord("transaction", null, [["internalid", "anyof", idList.slice(i, i + 200)], "AND", ["mainline", "is", "T"]], [new (lk().nlobjSearchColumn)("trandate")]) || []).forEach((r) => {
        const text = r.getValue("trandate");
        const time = text ? +window.nlapiStringToDate(text) : NaN;
        if (time) all.push({ text, time });
      });
    }
    if (all.length < orders.length) return null;
    all.sort((x, y) => x.time - y.time);
    return { from: all[0].text, to: all[all.length - 1].text };
  }

  // Commits several orders together: Commit Orders filtered to their dates, only their lines
  // ticked, one Submit per page of 200 lines. Pages go last to first, so lines that leave the
  // list after a Submit don't move the pages still to do.
  // -> { tried: { order: lines ticked }, notes, whole }. Orders not in tried are left for commitOrder,
  // and so is every order when it stopped before the last page (whole false).
  async function commitBatch(orders, ids, dry, say, place) {
    const tried = {};
    const notes = {};
    const byId = {};
    let whole = false; // every page was gone through
    orders.forEach((o) => (byId[String(ids[o])] = o));
    let fr = null;
    try {
      const dates = commitDates(orders, ids);
      if (!dates) return { tried, notes, whole };
      let w;
      const count = () => w.nlapiGetLineItemCount("order");
      const lineId = (i) => String(w.nlapiGetLineItemValue("order", "orderrefnum", i));
      // "201 to 325 of 325" -> { a, b, total }. The text changes before the lines do.
      const range = () => {
        const el = w.document.querySelector("[name=inpt_orderrange]");
        const m = /([\d,]+)\D+([\d,]+)\D+([\d,]+)/.exec((el && el.value) || "");
        const num = (t) => Number(t.replace(/,/g, ""));
        return m ? { a: num(m[1]), b: num(m[2]), total: num(m[3]) } : null;
      };
      const listed = (from) => {
        const r = range();
        return !!r && w.NS.form.isInited() && (!from || r.a === from) && count() === r.b - r.a + 1 && r;
      };
      const open = async () => {
        if (fr) fr.remove();
        fr = commitFrame();
        const loaded = frameLoaded(fr, 40000);
        fr.src = commitPath(place);
        document.body.appendChild(fr);
        if (!(await loaded)) return null;
        w = fr.contentWindow;
        const ready = await waitFor(() => w.document.readyState === "complete" && typeof w.nlapiGetLineItemCount === "function" && w.document.getElementById("transactiondatefrom") && w.NS.form.isInited(), 20000);
        // It must start empty, or the old list could be taken for the filtered one.
        if (!ready || count() > 0) return null;
        quiet(w);
        w.document.getElementById("transactiondateto").value = dates.to;
        const box = w.document.getElementById("transactiondatefrom");
        box.value = dates.from;
        box.dispatchEvent(new w.Event("change", { bubbles: true }));
        return (await waitFor(() => listed(1), 30000)) ? range() : null;
      };
      let now = await open();
      if (!now) return { tried, notes, whole };
      const size = now.b;
      const pages = Math.ceil(now.total / size);
      let p = pages - 1;
      for (; p >= 0; p--) {
        if (!now && !(now = await open())) break;
        const from = p * size + 1;
        if (from > now.total) continue;
        if (now.a !== from) {
          w.setSelectValue(w.document.forms.order_main_form.elements.orderrange, String(p));
          const row = w.document.getElementById("orderrow0");
          w.Syncorderrange(true);
          if (!(await waitFor(() => w.document.getElementById("orderrow0") !== row && listed(from), 30000))) break;
          now = range();
        }
        const n = count();
        const mine = {};
        for (let i = 1; i <= n; i++) {
          const o = byId[lineId(i)];
          if (!o) continue;
          const tick = w.document.getElementById("ordercommit" + i);
          if (tick && !tick.checked && !tick.disabled) tick.click();
          if (w.nlapiGetLineItemValue("order", "ordercommit", i) === "T") mine[o] = (mine[o] || 0) + 1;
        }
        const here = Object.keys(mine);
        if (!here.length) continue;
        // Never touch another order's lines.
        for (let i = 1; i <= n; i++) {
          if (w.nlapiGetLineItemValue("order", "ordercommit", i) === "T" && !byId[lineId(i)]) return { tried, notes, whole };
        }
        say("Committing stock: " + here.length + " order" + (here.length === 1 ? "" : "s") + " together...");
        if (!dry) {
          const submit = w.document.getElementById("submitter");
          if (!submit) break;
          const loaded = frameLoaded(fr, 120000);
          here.forEach((o) => (tried[o] = (tried[o] || 0) + mine[o]));
          submit.click();
          if (!(await loaded)) {
            const msgs = w.__nshMsgs || [];
            here.forEach((o) => (notes[o] = "Commit Orders didn't answer after Submit." + (msgs.length ? " " + msgs.join(" ") : "")));
            break;
          }
        } else here.forEach((o) => (tried[o] = (tried[o] || 0) + mine[o]));
        now = null; // a fresh list for the next page
      }
      whole = p < 0;
    } catch (e) {
      // Whatever wasn't submitted goes one at a time.
    } finally {
      const old = fr;
      if (old) setTimeout(() => old.remove(), 500);
    }
    return { tried, notes, whole };
  }

  // Commits one order's lines on Commit Orders in a hidden frame.
  // -> { ok, note }. dry (nshWavesDryRun = "1") ticks the lines but doesn't Submit.
  async function commitOrder(order, id, dry, place) {
    const fr = commitFrame();
    try {
      let loaded = frameLoaded(fr, 40000);
      fr.src = commitPath(place);
      document.body.appendChild(fr);
      if (!(await loaded)) return { ok: false, note: "Commit Orders didn't load." };
      let w = fr.contentWindow;
      const ready = await waitFor(() => w.document.readyState === "complete" && typeof w.nlapiGetLineItemCount === "function" && w.document.getElementById("orderrefnum"), 20000);
      if (!ready) return { ok: false, note: "Commit Orders didn't load." };
      quiet(w);
      // The Order No. filter redraws the list in place (checked 4/12/2026: no page load).
      // Wait until every line listed is this order's (the unfiltered list can start with it).
      const box = w.document.getElementById("orderrefnum");
      box.value = order;
      box.dispatchEvent(new w.Event("change", { bubbles: true }));
      // The list is being redrawn: once that's done and it's empty, there's nothing to wait for.
      const redraw = !w.NS.form.isInited();
      const empty = () => redraw && fr.contentWindow.NS.form.isInited() && fr.contentWindow.nlapiGetLineItemCount("order") === 0;
      const onlyMine = () => {
        const c = fr.contentWindow;
        if (c.document.readyState !== "complete" || typeof c.nlapiGetLineItemCount !== "function") return false;
        const k = c.nlapiGetLineItemCount("order");
        if (!(k > 0)) return false;
        for (let i = 1; i <= k; i++) if (String(c.nlapiGetLineItemValue("order", "orderrefnum", i)) !== String(id)) return false;
        return true;
      };
      await waitFor(() => onlyMine() || empty(), 20000);
      const filtered = onlyMine();
      w = fr.contentWindow;
      quiet(w);
      if (!filtered) {
        const k = w.nlapiGetLineItemCount("order");
        return { ok: false, note: k > 0 ? "Commit Orders didn't filter to the order, so nothing was committed." : "Nothing to commit on Commit Orders." };
      }
      if (String(w.document.getElementById("orderrefnum").value).toUpperCase() !== order) return { ok: false, note: "Commit Orders didn't filter to the order." };
      const n = w.nlapiGetLineItemCount("order");
      // Never touch another order's lines.
      for (let i = 1; i <= n; i++) {
        if (String(w.nlapiGetLineItemValue("order", "orderrefnum", i)) !== String(id)) return { ok: false, note: "Commit Orders listed other orders too, so nothing was committed." };
      }
      const mark = w.document.getElementById("markall");
      if (mark) mark.click();
      for (let i = 1; i <= n; i++) {
        if (w.nlapiGetLineItemValue("order", "ordercommit", i) !== "T") w.nlapiSetLineItemValue("order", "ordercommit", i, "T");
      }
      for (let i = 1; i <= n; i++) {
        if (w.nlapiGetLineItemValue("order", "ordercommit", i) !== "T") return { ok: false, note: "Couldn't tick the lines on Commit Orders." };
      }
      if (dry) return { ok: true, dry: true, note: "Dry run: " + n + " line" + (n === 1 ? "" : "s") + " ticked on Commit Orders, not submitted." };
      const submit = w.document.getElementById("submitter");
      if (!submit) return { ok: false, note: "No Submit button on Commit Orders." };
      loaded = frameLoaded(fr, 60000);
      submit.click();
      const done = await loaded;
      let msgs = [];
      try {
        msgs = fr.contentWindow.__nshMsgs || w.__nshMsgs || [];
      } catch (e) {}
      if (!done) return { ok: false, note: "Commit Orders didn't answer after Submit." + (msgs.length ? " " + msgs.join(" ") : "") };
      return { ok: true, note: "" };
    } catch (e) {
      return { ok: false, note: "Commit Orders: " + (e && (e.message || (e.getDetails && e.getDetails()))) };
    } finally {
      setTimeout(() => fr.remove(), 500);
    }
  }

  const FIRM_NOTE = "Commitment Confirmed is ticked on the order, so it can't be committed. Ask sales to untick it.";

  // Commits the orders together, any left over one at a time, then checks NetSuite again (the commit can take a moment).
  // loc = { order: { id } }, the warehouse each one is waved at: one warehouse after the other.
  // -> { order: note } for anything still not fully committed.
  async function commitOrders(orders, ids, say, loc) {
    const dry = runDry || localStorage.getItem("nshWavesDryRun") === "1";
    const notes = {};
    // Commitment Confirmed (10/12/2026): a line with it ticked never shows on Commit
    // Orders, and the warehouse can't edit sales orders, so those lines are named, not tried.
    const all = {};
    orders.forEach((o) => (all[o] = ids[o]));
    let before = {};
    try {
      before = commitNeeds(all, true);
    } catch (e) {}
    orders.forEach((o) => (before[o] || {}).firm && (notes[o] = FIRM_NOTE));
    orders = orders.filter((o) => !notes[o] || (before[o] || {}).firm < (before[o] || {}).lines);
    const placeOf = (o) => ((loc || {})[o] || {}).id || "";
    for (const place of [...new Set(orders.map(placeOf))]) {
      const here = orders.filter((o) => placeOf(o) === place);
      let tried = {};
      let whole = true;
      if (here.length > 1) {
        say("Committing stock: finding the " + here.length + " orders...");
        const all = await commitBatch(here, ids, dry, say, place);
        tried = all.tried;
        whole = all.whole;
        Object.assign(notes, all.notes);
        if (dry) Object.keys(tried).forEach((o) => (notes[o] = "Dry run: " + tried[o] + " line" + (tried[o] === 1 ? "" : "s") + " ticked on Commit Orders, not submitted."));
      }
      const rest = here.filter((o) => !tried[o] || (!whole && !notes[o]));
      for (let k = 0; k < rest.length; k++) {
        const o = rest[k];
        say("Committing stock: " + o + " (" + (k + 1) + " of " + rest.length + ")...");
        const r = await commitOrder(o, ids[o], dry, place);
        // Partly done already: the check below says what's left, not an empty Commit Orders list.
        if (((!r.ok && !tried[o]) || r.dry) && notes[o] !== FIRM_NOTE) notes[o] = r.note;
      }
    }
    if (dry) return notes;
    const want = {};
    orders.filter((o) => !notes[o]).forEach((o) => (want[o] = ids[o]));
    let left = {};
    let last = -1;
    // Up to 10 checks with no change; a big batch that's still going down gets longer.
    for (let t = 0, all = 0; t < 10 && all < 60 && Object.keys(want).length; t++, all++) {
      say("Checking the stock is committed...");
      left = commitNeeds(want, true);
      if (!Object.keys(left).length) break;
      const qty = Object.keys(left).reduce((sum, o) => sum + left[o].qty, 0);
      if (last >= 0 && qty < last) t = 0;
      last = qty;
      await sleep(2000);
    }
    Object.keys(left).forEach((o) => (notes[o] = left[o].lines + " line" + (left[o].lines === 1 ? "" : "s") + " still not committed (not enough stock?)."));
    return notes;
  }

  // Wave Criteria's own form (Search / New / Edit, Template, the filter groups) folds away
  // under a grey bar like our panel (4/12/2026). Folded by default; remembered in this browser.
  function foldCriteriaForm(panel) {
    if (IN_FRAME || document.getElementById("nsh-wc-fold")) return;
    const header = panel.parentNode;
    const form = header && header.parentNode;
    if (!form) return;
    const parts = [];
    let el = panel.nextElementSibling;
    for (; el; el = el.nextElementSibling) parts.push(el);
    let after = header.nextElementSibling;
    for (; after; after = after.nextElementSibling) {
      if (after.tagName === "INPUT" || after.tagName === "SCRIPT" || after.tagName === "STYLE") continue;
      if (getComputedStyle(after).display === "none") continue;
      parts.push(after);
    }
    // The bottom Search / New / Edit bar can sit outside those (checked 4/12/2026).
    const low = document.getElementById("tbl_secondarysubmitter");
    if (low && !parts.some((p) => p.contains(low))) {
      let top = low;
      while (top.parentElement && !top.parentElement.contains(panel)) top = top.parentElement;
      if (!top.contains(panel)) parts.push(top);
    }
    if (!parts.length) return;
    const bar = document.createElement("div");
    bar.id = "nsh-wc-fold";
    bar.className = "nsh-wave-panel nsh-wc-fold";
    bar.innerHTML = '<div class="nsh-fg-title" role="button"><span class="nsh-chevron"></span><span class="nsh-fg-text">Wave Criteria</span></div>';
    panel.after(bar);
    const set = (folded) => {
      bar.classList.toggle("nsh-collapsed", folded);
      bar.querySelector(".nsh-fg-title").setAttribute("aria-expanded", String(!folded));
      parts.forEach((p) => p.classList.toggle("nsh-wc-folded", folded));
    };
    let folded = true;
    try {
      folded = localStorage.getItem("nshWavesFormFolded") !== "0";
    } catch (e) {}
    set(folded);
    bar.querySelector(".nsh-fg-title").onclick = () => {
      folded = !folded;
      set(folded);
      try {
        localStorage.setItem("nshWavesFormFolded", folded ? "1" : "0");
      } catch (e) {}
    };
  }

  function findWaves(orderIds) {
    if (typeof window.nlapiSearchRecord !== "function") throw new Error("NetSuite search isn't available on this page.");
    const byId = {};
    Object.keys(orderIds).forEach((o) => {
      if (orderIds[o]) byId[orderIds[o]] = o;
    });
    const ids = Object.keys(byId);
    const out = {};
    // Small batches: results are one row per wave line, capped at 1000.
    for (let i = 0; i < ids.length; i += 20) {
      const res = searchAll(ids.slice(i, i + 20), (some) =>
        lk().nlapiSearchRecord(
          "transaction",
          null,
          [["type", "anyof", "Wave"], "AND", ["appliedtotransaction", "anyof", some]],
          [new (lk().nlobjSearchColumn)("tranid"), new (lk().nlobjSearchColumn)("appliedtotransaction")]
        ));
      res.forEach((r) => {
        const order = byId[r.getValue("appliedtotransaction")];
        const wave = r.getValue("tranid");
        if (!order || !wave) return;
        out[order] = out[order] || [];
        if (!out[order].includes(wave)) out[order].push(wave);
      });
    }
    return out;
  }

  // For the stale check: "" = no wave, "50708" = has one, null = couldn't check.
  function waveForOrder(order) {
    try {
      const job = readJob();
      const id = job && job.ids && job.ids[order];
      if (!id) return null;
      const known = (job.known || {})[order] || [];
      return (findWaves({ [order]: id })[order] || []).filter((w) => !known.includes(w)).join(", ");
    } catch (e) {
      return null;
    }
  }

  // ---------- this tab's work ----------

  let heartbeat = null;
  function startHeartbeat(s) {
    clearInterval(heartbeat);
    heartbeat = setInterval(() => {
      updateJob((job) => {
        const it = job && s.order && itemOf(job, s.order);
        if (it && it.tab === s.tab && ACTIVE.includes(it.state)) it.ts = Date.now();
      });
    }, 5000);
  }

  function clearOrder(s) {
    s.order = null;
    s.mode = null;
    s.stage = null;
    s.retry = 0;
    writeSess(s);
  }

  let leaving = false;
  window.addEventListener("pagehide", () => (leaving = true));

  // Give this tab's order back so another tab (or a resume) can take it.
  function releaseMine(s) {
    if (!s.order) return Promise.resolve();
    return updateJob((job) => {
      const it = job && itemOf(job, s.order);
      if (it && it.tab === s.tab && (it.state === "claimed" || it.state === "ready")) {
        it.state = "pending";
        it.tab = null;
      }
    });
  }

  // Only the tab that owns an order may finish it. Returns false if it doesn't.
  function record(s, state, wave, note) {
    const order = s.order;
    return updateJob((job) => {
      const it = job && itemOf(job, order);
      if (!it || it.tab !== s.tab || !ACTIVE.includes(it.state)) return false;
      it.state = state;
      it.wave = wave || it.wave || "";
      it.note = note || "";
      it.tab = null;
      it.ts = Date.now();
      return true;
    });
  }

  // Something unexpected: stop every tab and tell the user.
  async function fail(s, why, wave) {
    const order = s.order;
    clearInterval(heartbeat);
    await updateJob((job) => {
      if (!job) return;
      const it = order && itemOf(job, order);
      if (it) {
        it.state = "error";
        it.note = why;
        it.wave = wave || it.wave || "";
        it.tab = null;
      }
      job.stopped = true;
      job.stopReason = (order ? order + ": " : "") + why;
    });
    clearOrder(s);
    allowLeave();
    alert("Wave Creation stopped" + (order ? " at " + order : "") + ".\n\n" + why + "\n\nAll tabs in this run will stop.");
    if (location.pathname === CRITERIA_PATH) renderPanel();
    else goToCriteria();
  }

  // ---------- floating bar ----------

  function progressBar(s, status) {
    if (IN_FRAME) return; // the panel on the page shows progress
    let bar = document.getElementById("nsh-wave-bar");
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "nsh-wave-bar";
      bar.className = "nsh-wave-bar";
      bar.innerHTML =
        '<span id="nsh-wave-bar-text"></span>' +
        '<button type="button" id="nsh-wave-helper" title="Open another tab to work on this run">+ Helper Tab</button>' +
        '<button type="button" id="nsh-wave-stop">Stop</button>';
      document.body.appendChild(bar);
      bar.querySelector("#nsh-wave-helper").onclick = () => openHelpers(1);
      bar.querySelector("#nsh-wave-stop").onclick = async () => {
        await updateJob((job) => {
          if (job) {
            job.stopped = true;
            job.stopReason = "Stopped by you.";
          }
        });
        const cur = readSess();
        if (cur && cur.stage === "saving") {
          setBarText("Stopping after this save...");
          return; // let the save finish and be recorded
        }
        if (cur) {
          await releaseMine(cur);
          clearOrder(cur);
          if (cur.helper) return closeHelperTab();
        }
        setBarText("Stopped");
        goToCriteria();
      };
    }
    const job = readJob();
    const total = job ? job.items.length : 0;
    setBarText(
      "Wave Creation: " + (job ? doneCount(job) : 0) + " of " + total + " done" +
        (s.order ? " | " + (s.helper ? "helper" : "this tab") + ": " + s.order + (status ? " (" + status + ")" : "") : "") +
        (sessionStorage.getItem("nshWavesPopupNote") ? " | Pop-ups blocked, fewer tabs in use" : "")
    );
    const helperBtn = document.getElementById("nsh-wave-helper");
    if (helperBtn) helperBtn.style.display = s.helper ? "none" : "";
  }
  function setBarText(t) {
    const el = document.getElementById("nsh-wave-bar-text");
    if (el) el.textContent = t;
  }

  // ---------- steps ----------

  // On Wave Criteria: take the next order (if this tab has none) and search for it.
  // Search modes, in order: f1 and f2 filter on the internal number (a fresh page
  // ignores the filter, the reloaded page after it applies it), then "any" (all
  // open orders) before giving up.
  async function stepCriteria(s) {
    if (!s.order) {
      // Take the next order. If none are free but other tabs are still going,
      // stay ready in case one is handed back (a tab closed, or a tab yielded).
      let order = null;
      for (;;) {
        order = await updateJob((job) => {
          if (!job) return null;
          const problem = cleanupStale(job, s.tab, Date.now(), waveForOrder);
          if (problem) setTimeout(() => alert("Wave Creation stopped.\n\n" + problem), 0);
          return claimNext(job, s.tab, Date.now());
        });
        if (order) break;
        const job = readJob();
        if (!job || job.stopped || isFinished(job)) break;
        progressBar(s, "");
        setBarText("Wave Creation: " + doneCount(job) + " of " + job.items.length + " done | this tab: waiting for other tabs");
        await sleep(1500);
      }
      if (!order) {
        clearInterval(heartbeat);
        const helper = s.helper;
        writeSess(null);
        const bar = document.getElementById("nsh-wave-bar");
        if (bar) bar.remove();
        if (helper) return closeHelperTab();
        return renderPanel();
      }
      s.order = order;
      s.mode = null;
      s.stage = null;
      writeSess(s);
    }
    startHeartbeat(s);
    progressBar(s, "searching");

    const job = readJob();
    const order = s.order;
    const digits = job && job.tn && job.tn[order];

    // The first search from a freshly loaded Wave Criteria page comes back empty
    // (seen with and without the number filter); the same search on the page it
    // returns to works. So every kind of search gets two tries: f1, f2 (number
    // filter), then a1, a2 (all open orders) before an order is skipped.
    const ORDER = digits ? ["f1", "f2", "a1", "a2"] : ["a1", "a2"];
    const at = s.mode ? ORDER.indexOf(s.mode) : -1;
    const next = ORDER[at + 1];
    if (!next) {
      await record(s, "skipped", "", notListed(order));
      clearOrder(s);
      return stepCriteria(s);
    }

    const ready = await waitFor(() => document.querySelector('[name="inpt_Transaction_LOCATION"]'));
    if (!ready) return fail(s, "The Wave Criteria page didn't load. NetSuite may have logged you out.");

    const filtered = next === "f1" || next === "f2";
    // A warehouse Wave Criteria doesn't list: skip this order, carry on with the rest.
    const place = (job && job.loc && job.loc[order]) || {};
    const places = wavePlaces();
    if (place.id && place.id !== KBH_WAREHOUSE && places && !places.has(String(place.id))) {
      await record(s, "skipped", "", offList(place.name));
      clearOrder(s);
      return stepCriteria(s);
    }
    const ok =
      setDropdown("Transaction_LOCATION", place.id || KBH_WAREHOUSE) &&
      setDropdown("Transaction_TYPE", TYPES[order.slice(0, 2)]) &&
      setDropdown("Transaction_TRANSACTIONNUMBERTEXTtype", filtered ? "CONTAINS" : "ANY");
    setText("Transaction_TRANSACTIONNUMBERTEXT", filtered ? digits : "");
    if (!ok) return fail(s, "Couldn't set the search filters on Wave Criteria.");

    // Still ours? (Another tab may have taken it over if this tab stalled.)
    const check = await updateJob((j) => {
      if (!j || j.stopped) return "stopped";
      const it = itemOf(j, order);
      if (!it || it.tab !== s.tab || it.state !== "claimed") return "lost";
      it.progress = Date.now();
      it.ts = Date.now();
      return "ok";
    });
    if (check === "stopped") {
      await releaseMine(s);
      clearOrder(s);
      if (s.helper) return closeHelperTab();
      return renderPanel();
    }
    if (check === "lost") {
      clearOrder(s);
      return stepCriteria(s);
    }

    s.mode = next;
    s.stage = "search";
    writeSess(s);
    await sleep(200);
    allowLeave();
    (document.querySelector('input[name="submitter"]') || buttonByValue("Search")).click();

    // Watchdog: if the search hasn't moved the page on in 25 seconds, try again
    // from a fresh page. After 2 retries, hand the order back for another go.
    setTimeout(async () => {
      if (leaving) return;
      const cur = readSess();
      if (!cur || cur.order !== order || cur.stage !== "search") return;
      cur.retry = (cur.retry || 0) + 1;
      if (cur.retry > 2) {
        await releaseMine(cur);
        clearOrder(cur);
        return stepCriteria(cur);
      }
      cur.mode = null;
      writeSess(cur);
      goToCriteria();
    }, 25000);
  }

  // On the wave draft: tick only this order, wait for our turn, Save.
  async function stepDraft(s) {
    startHeartbeat(s);
    progressBar(s, "preparing");
    const order = s.order;
    const table = await waitFor(() => document.getElementById("Order__tab"), 30000);
    if (!table) {
      // Page stalled. Retry from Wave Criteria a couple of times before giving up.
      s.retry = (s.retry || 0) + 1;
      if (s.retry <= 2) {
        s.mode = null;
        writeSess(s);
        return goToCriteria();
      }
      return fail(s, "The wave page didn't load its order list after 3 tries.");
    }
    const rows = [...table.rows].filter((r) => r.querySelector('input[type="checkbox"][name^="Order_cb"]'));
    const row = rows.find((r) => r.cells[1] && r.cells[1].textContent.trim().toUpperCase() === order);

    if (!row) {
      if (s.mode === "f1" || s.mode === "f2") {
        // The number filter found other orders but not this one. Do the full
        // search next (two tries, as it starts from a fresh page).
        s.mode = "f2";
        writeSess(s);
        return goToCriteria();
      }
      // The full list loaded and this order isn't in it.
      await record(s, "skipped", "", notListed(order));
      clearOrder(s);
      return goToCriteria();
    }

    if (!setDropdown("picktype", "MULTI")) return fail(s, "Couldn't set Picking Type to Multiple Orders.");
    await sleep(400);
    rows.forEach((r) => {
      const cb = r.querySelector('input[type="checkbox"][name^="Order_cb"]');
      if (cb.checked !== (r === row)) cb.click();
    });
    await sleep(600);
    const cb = row.querySelector('input[type="checkbox"][name^="Order_cb"]');
    if (!cb.checked) return fail(s, "Couldn't tick the order on the wave page.");
    const selected = fieldNumber("totalorders");
    if (selected !== 1) return fail(s, "The wave page shows " + selected + " orders selected instead of 1.");
    if (document.querySelector('[name="picktype"]').value !== "MULTI") return fail(s, "Picking Type didn't stay on Multiple Orders.");

    // Wait until every earlier order in the list is saved, so numbers stay in order.
    const mine = await updateJob((job) => {
      const it = job && itemOf(job, order);
      if (!it || it.tab !== s.tab || it.state !== "claimed") return false;
      it.state = "ready";
      it.ts = Date.now();
      it.progress = Date.now();
      return true;
    });
    if (!mine) {
      // Another tab took this order over while this one stalled. Leave it to them.
      clearInterval(heartbeat);
      clearOrder(s);
      return goToCriteria();
    }
    for (;;) {
      const verdict = await updateJob((job) => {
        if (!job) return "gone";
        const it = itemOf(job, order);
        if (!it || it.tab !== s.tab) return "lost";
        if (job.stopped) {
          it.state = "pending";
          it.tab = null;
          return "stopped";
        }
        const problem = cleanupStale(job, s.tab, Date.now(), waveForOrder);
        if (problem) {
          it.state = "pending";
          it.tab = null;
          return "stale:" + problem;
        }
        it.ts = Date.now();
        if (earlierPending(job, it)) {
          it.state = "pending"; // an earlier order has no tab; go take it instead
          it.tab = null;
          return "yield";
        }
        if (canSave(job, it)) {
          it.state = "saving";
          return "go";
        }
        return "wait";
      });
      if (verdict === "go") break;
      if (verdict === "wait") {
        progressBar(s, "waiting for earlier orders to save");
        await sleep(700);
        continue;
      }
      clearInterval(heartbeat);
      if (verdict === "yield" || verdict === "stopped") {
        clearOrder(s);
        return goToCriteria();
      }
      if (verdict.startsWith("stale:")) {
        clearOrder(s);
        alert("Wave Creation stopped.\n\n" + verdict.slice(6));
        return goToCriteria();
      }
      writeSess(null);
      alert("Wave Creation: this tab lost track of " + order + " (the run was cleared or taken over). Nothing was saved from this tab.");
      return goToCriteria();
    }

    if (!cb.checked || fieldNumber("totalorders") !== 1) return fail(s, "The selection changed while waiting. Nothing was saved.");

    // Last safety net: ask NetSuite itself whether a wave for this order has
    // appeared since Check List (made by another tab, or a save that was slow to
    // report back). If one has, never save another. Waves the order already had
    // at Check List don't count; you chose to wave those again.
    let fresh;
    try {
      const job = readJob();
      const id = (job.ids || {})[order];
      if (!id) throw new Error("No NetSuite id stored for " + order + ".");
      const known = (job.known || {})[order] || [];
      fresh = (findWaves({ [order]: id })[order] || []).filter((w) => !known.includes(w));
    } catch (err) {
      return fail(s, "Couldn't check NetSuite for an existing wave, so nothing was saved. " + err.message);
    }
    if (fresh.length) {
      clearInterval(heartbeat);
      await record(s, "done", fresh[0], "Wave " + fresh.join(", ") + " was already made during this run. Not saved again.");
      clearOrder(s);
      return goToCriteria();
    }

    // Dry run (the tick box, job.dry) or the testing switch nshWavesDryRun = "1": stop here
    // without saving.
    if ((readJob() || {}).dry || localStorage.getItem("nshWavesDryRun") === "1") {
      clearInterval(heartbeat);
      await record(s, "skipped", "", "Dry run: ticked and ready, not saved");
      clearOrder(s);
      return goToCriteria();
    }

    progressBar(s, "saving");
    s.stage = "saving";
    writeSess(s);
    const save = buttonByValue("Save");
    if (!save) return fail(s, "Couldn't find the Save button.");
    allowLeave();
    save.click();
    setTimeout(() => {
      const cur = readSess();
      if (cur && cur.stage === "saving" && /CREATE_DRAFT/.test(location.search)) {
        fail(cur, "Save didn't go through after 30 seconds. Check the page for a NetSuite message.");
      }
    }, 30000);
  }

  // Back on the draft page after clicking Save means NetSuite refused it.
  function saveRefused(s) {
    const msg = [...document.querySelectorAll(".uir-message-text, .uir-alert-box, [class*='error']")]
      .map((e) => e.textContent.trim())
      .filter(Boolean)[0];
    return fail(s, "NetSuite didn't save the wave." + (msg ? ' It said: "' + msg.slice(0, 200) + '"' : ""));
  }

  // On the saved wave: check it, record its number, move on.
  async function stepSaved(s) {
    progressBar(s, "checking");
    const order = s.order;
    const wave = await waitFor(() => {
      const els = [
        document.querySelector(".uir-record-id"),
        document.querySelector('.uir-field-wrapper[data-field-name="name"] .uir-field'),
        document.querySelector('.uir-field-wrapper[data-field-name="tranid"] .uir-field'),
      ];
      for (const el of els) {
        const t = el && el.textContent.trim();
        if (t && /^\d+$/.test(t)) return t;
      }
      return null;
    }, 15000);
    if (!wave) return fail(s, "A wave was saved but its number couldn't be read. Check the Waves list.");

    const table = await waitFor(() => document.getElementById("waveorders_splits"), 10000);
    if (table) {
      const inWave = [...table.rows]
        .slice(1)
        .map((r) => ((r.cells[0] && r.cells[0].textContent.match(/\b(TO|SO)\d+\b/)) || [""])[0])
        .filter(Boolean);
      if (inWave.length !== 1 || inWave[0] !== order) {
        return fail(s, "Wave " + wave + " should hold only " + order + " but holds: " + (inWave.join(", ") || "nothing") + ". Check it in NetSuite.", wave);
      }
    }

    const problem = await updateJob((job) => {
      if (!job) return "The run was cleared while this wave was saving. Wave " + wave + " is for " + order + ".";
      const it = itemOf(job, order);
      const earlier = job.items.filter((x) => x.i < it.i && x.state === "done" && x.wave);
      const maxEarlier = Math.max(0, ...earlier.map((x) => Number(x.wave)));
      const dupe = job.items.find((x) => x !== it && x.wave === wave);
      if (it.state === "done" && it.wave && it.wave !== wave) {
        const first = it.wave;
        it.note = "Has two waves: " + first + " and " + wave + ". Delete one.";
        return order + " now has two waves (" + first + " and " + wave + "). Delete " + wave + " in NetSuite, or delete " + first + " and fix the tracker.";
      }
      it.state = "done";
      it.wave = wave;
      it.tab = null;
      it.ts = Date.now();
      it.note = table ? "" : "Couldn't check which order the wave holds.";
      if (dupe) return "Wave " + wave + " was also recorded for " + dupe.order + ".";
      if (Number(wave) <= maxEarlier) {
        it.note = "Out of order";
        return "Wave " + wave + " for " + order + " came out lower than an earlier order's wave (" + maxEarlier + ").";
      }
      return "";
    });
    if (problem) {
      clearInterval(heartbeat);
      await updateJob((job) => {
        if (job) {
          job.stopped = true;
          job.stopReason = problem;
        }
      });
      clearOrder(s);
      alert("Wave Creation stopped.\n\n" + problem + "\n\nAll tabs in this run will stop.");
      return goToCriteria();
    }
    clearOrder(s);
    goToCriteria();
  }

  // ---------- panel on the Wave Criteria page ----------

  let panelMode = "";

  // Built like a NetSuite field group ("Primary Information"): grey title bar
  // with a chevron that collapses it, body underneath.
  function getPanel() {
    let panel = document.getElementById("nsh-wave-panel");
    if (!panel) {
      panel = document.createElement("div");
      panel.id = "nsh-wave-panel";
      panel.className = "nsh-wave-panel";
      panel.innerHTML =
        '<div class="nsh-fg-title" role="button" aria-expanded="true"><span class="nsh-chevron"></span><span class="nsh-fg-text"></span></div>' +
        '<div class="nsh-fg-body"></div>';
      panel.querySelector(".nsh-fg-title").onclick = () => {
        const collapsed = panel.classList.toggle("nsh-collapsed");
        panel.querySelector(".nsh-fg-title").setAttribute("aria-expanded", String(!collapsed));
      };
      const anchor = document.querySelector(".uir-page-title") || document.body.firstChild;
      anchor.parentNode.insertBefore(panel, anchor.nextSibling);
      try {
        foldCriteriaForm(panel);
      } catch (e) {}
    }
    return panel;
  }
  function fill(panel, title, html) {
    panel.querySelector(".nsh-fg-text").textContent = title;
    panel.querySelector(".nsh-fg-body").innerHTML = html;
  }

  // quiet = don't show the end-of-run pop-up (helper tabs).
  // Same as Ship Orders (5/12/2026): opening the page shows the last batch only while it has
  // something left to do (stopped with orders left, or errors with no wave); a running batch
  // always shows. A batch that's all done, or put away with New List, opens on a blank list
  // with "Last job... Restore it". Once open, a batch that finishes still shows its results.
  let firstDraw = true;
  let showLast = false;
  const waveLeft = (job) => job.items.some((x) => x.state === "pending" || ACTIVE.includes(x.state) || (x.state === "error" && !x.wave));
  async function renderPanel(quiet) {
    if (IN_FRAME) return;
    const panel = getPanel();
    const opening = firstDraw;
    firstDraw = false;
    let job = readJob();
    if (job && !job.stopped && !isFinished(job)) {
      const problem = await updateJob((j) => (j ? cleanupStale(j, "", Date.now(), waveForOrder) : ""));
      if (problem) alert("Wave Creation stopped.\n\n" + problem);
      job = readJob();
    }
    if (!job) return renderInput(panel);
    if (!job.stopped && !isFinished(job)) return renderRunning(panel, job);
    if (!showLast && (job.dismissed || (opening && !waveLeft(job)))) return renderInput(panel);
    showLast = false;
    renderResults(panel, job);
    if (!job.alerted && !quiet) {
      const issues = await updateJob((j) => {
        if (!j || j.alerted) return null;
        j.alerted = true;
        return finalIssues(j);
      });
      if (issues && issues.length) {
        alert(
          "Wave Creation " + (job.stopped ? "stopped" : "finished") + " with " + issues.length +
            " thing" + (issues.length > 1 ? "s" : "") + " to check:\n\n" + issues.slice(0, 15).join("\n") +
            (issues.length > 15 ? "\n...and " + (issues.length - 15) + " more (see the list)." : "")
        );
      }
    }
  }

  function renderInput(panel) {
    panelMode = "input";
    fill(
      panel,
      "Wave Creation",
      '<label class="nsh-label" for="nsh-wave-input">TO or SO numbers</label>' +
        '<textarea id="nsh-wave-input" rows="6" placeholder="TO12345&#10;SO123456&#10;800012345"></textarea>' +
        '<div class="nsh-wave-actions"><button type="button" id="nsh-wave-check">Check List</button></div>' +
        '<div id="nsh-wave-confirm"></div>' +
        lastJobOffer()
    );
    const ta = panel.querySelector("#nsh-wave-input");
    const restore = panel.querySelector("#nsh-wave-restore");
    if (restore)
      restore.onclick = (e) => {
        e.preventDefault();
        showLast = true;
        updateJob((j) => j && delete j.dismissed).then(() => renderPanel(true));
      };
    panel.querySelector("#nsh-wave-check").onclick = async (e) => {
      e.target.disabled = true;
      e.target.textContent = "Checking...";
      await room(ta.value.split("\n").length);
      e.target.disabled = false;
      e.target.textContent = "Check List";
      if (restore) (restore.closest("p") || restore).remove(); // a new list replaces the old job
      const box = panel.querySelector("#nsh-wave-confirm");
      let conv = null;
      try {
        conv = posToTOs(ta.value);
      } catch (err) {}
      if (!conv) {
        alert("Wave Creation: couldn't look the store POs up in NetSuite. Refresh the page and try again.");
        return;
      }
      const parsed = parseOrders(conv.text);
      const poOf = {}; // TO -> the store PO it was found from
      Object.keys(conv.found).forEach((po) => (poOf[conv.found[po]] = po));
      // POs with no TO are listed as such, not as "not a TO or SO number".
      parsed.bad = parsed.bad.filter((t) => !conv.missing.includes(t));
      if (!parsed.good.length) {
        box.innerHTML = '<p class="nsh-wave-warn">No TO or SO numbers found' + (conv.missing.length ? " (no TO found for " + conv.missing.map(esc).join(", ") + ")" : "") + ".</p>";
        return;
      }
      e.target.disabled = true;
      e.target.textContent = "Checking...";
      setTimeout(() => {
        let found = null;
        let already = null;
        let needs = {};
        let printed = {}; // order -> { when, who }, its picking ticket was printed before (30/12/2026)
        let printedOk = true;
        try {
          found = lookupOrders(parsed.good);
          if (found) {
            try {
              found.guess = window.nshTicketCode ? window.nshTicketCode.codes(found.codeFor.filter((x) => !(parsed.codes || {})[x.order])) : {};
            } catch (e) {
              console.warn("Wave Creation: code guess skipped", e);
              found.guess = {};
            }
          }
          already = found ? findWaves(found.ids) : null;
        } catch (err) {
          found = null;
        }
        try {
          needs = found ? commitNeeds(found.ids) : {};
        } catch (err) {
          needs = {};
        }
        try {
          printed = found ? window.nshTicketCode.printedTickets(found.ids) : {};
        } catch (err) {
          printedOk = false;
        }
        e.target.disabled = false;
        e.target.textContent = "Check List";
        if (!found || !already) {
          box.innerHTML = '<p class="nsh-wave-warn">Couldn\'t look the orders up in NetSuite. Refresh the page and try again.</p>';
          alert("Wave Creation: couldn't look the orders up in NetSuite. Refresh the page and try again.");
          return;
        }
        const tn = found.tn;
        const missing = parsed.good.filter((o) => !tn[o]);
        let waved = parsed.good.filter((o) => tn[o] && already[o]);
        const toWave = parsed.good.filter((o) => tn[o] && !already[o]);
        const warnings = [];
        const wavedList = (list) => list.map((o) => "  " + o + ": wave " + already[o].join(", ")).join("\n");
        if (waved.length) warnings.push("Already have a wave (unticked):\n" + wavedList(waved));
        const had = parsed.good.filter((o) => tn[o] && printed[o]);
        const when = (o) => window.nshTicketCode.printedText(printed[o]);
        if (had.length) warnings.push("Picking ticket already printed (Print is unticked):\n" + had.map((o) => "  " + o + ": " + when(o)).join("\n"));
        if (!printedOk) warnings.push("Couldn't check which picking tickets are already printed. Click Check List again, or look at System Information on the order.");
        if (parsed.dupes.length) {
          warnings.push(
            "Duplicates (each gets one wave):\n" +
              parsed.dupes.map((d) => "  " + d + " (listed " + parsed.all.filter((o) => o === d).length + " times)").join("\n")
          );
        }
        if (missing.length) warnings.push("Not found in NetSuite (will be skipped):\n  " + missing.join("\n  "));
        if (parsed.bad.length) warnings.push("Not a TO or SO number (ignored):\n  " + parsed.bad.join("\n  "));
        if (conv.missing.length) warnings.push("Store PO with no TO in NetSuite (skipped):\n  " + conv.missing.join("\n  "));
        const says = parsed.good.filter((o) => ((found.guess || {})[o] || {}).say); // the order's memo (23/12/2026)
        if (says.length) warnings.push("Check the code:\n" + says.map((o) => "  " + o + ": " + found.guess[o].say).join("\n"));
        // Stock split between two warehouses (e.g. KBH and Online): a wave covers one warehouse, so
        // these get no wave, only their picking ticket (8/12/2026). Ticking Wave still works.
        const loc = found.loc || {};
        const mixed = toWave.filter((o) => loc[o] && loc[o].mixed);
        // Stock only at a warehouse Wave Criteria doesn't have (e.g. Samples): ticket only.
        const places = wavePlaces();
        const off = toWave.filter((o) => loc[o] && loc[o].id && places && !places.has(String(loc[o].id)));
        if (off.length) warnings.push("At a warehouse Wave Criteria doesn't have, so no wave. Only their picking ticket, if it isn't printed yet:\n" + off.map((o) => "  " + o + ": " + shortPlace(loc[o].name)).join("\n"));
        if (mixed.length) warnings.push("Items at two warehouses, so no wave. Only their picking ticket, if it isn't printed yet:\n" + mixed.map((o) => "  " + o + ": " + shortPlace(loc[o].name) + ", and " + loc[o].other.join(", ")).join("\n"));
        const elsewhere = toWave.filter((o) => loc[o] && loc[o].id !== KBH_WAREHOUSE);
        // 2/12/2026 (work like Ship Orders): the check list is a table with a Wave tick
        // box per order (orders that already have a wave start unticked; tick to wave again,
        // e.g. stock came back in), Customer, current wave, Code and a Print tick box. Problems
        // show on their row. Unticked = left out. Ticks, codes and dates carry into the run.
        if (warnings.length) alert("Check your list before you carry on.\n\n" + warnings.join("\n\n"));
        const found_ = parsed.good.filter((o) => tn[o]);
        const waveTick = new Set(toWave.filter((o) => !mixed.includes(o) && !off.includes(o)));
        const printTick = {};
        mixed.concat(off).forEach((o) => !printed[o] && (printTick[o] = true));
        const offSet = new Set(off);
        // Commit tick (4/12/2026): orders with stock not committed start ticked while they're
        // being waved; unticked = waved as they are (stock that isn't committed isn't waved).
        const commitTick = {};
        // Lines held by Commitment Confirmed can't be committed: no Commit tick when that's all of them.
        const canCommit = (o) => !!needs[o] && !(needs[o].firm >= needs[o].lines);
        const commitOn = (o) => canCommit(o) && (commitTick[o] !== undefined ? commitTick[o] : waveTick.has(o));
        const codePick = {};
        let dels = {};
        const codeJob = { codes: codePick, pasteCodes: parsed.codes || {}, state: found.state || {}, guess: found.guess || {} };
        const mixedSet = new Set(mixed);
        const noteOf = (o) => {
          if (!tn[o]) return "Not found in NetSuite. Typo?";
          const bits = [];
          if (already[o]) bits.push("Already has wave " + already[o].join(", ") + (waveTick.has(o) ? ". Waving again." : printOn(o) ? ". Printing its ticket." : ". Unticked."));
          else if (!waveTick.has(o) && !mixedSet.has(o) && !offSet.has(o)) bits.push("Left out.");
          if (printed[o]) bits.push(printOn(o) ? "Printing its ticket again." : "Ticket already printed.");
          if (needs[o] && needs[o].firm) bits.push(FIRM_NOTE);
          else if (needs[o]) bits.push(needs[o].lines + " stock line" + (needs[o].lines === 1 ? "" : "s") + " not committed" + (!waveTick.has(o) ? "." : commitOn(o) ? ": committed first." : ": tick Commit to commit first."));
          if (offSet.has(o) && !waveTick.has(o)) bits.push(offList(loc[o].name));
          else if (mixedSet.has(o) && !waveTick.has(o)) {
            if (!already[o]) bits.push("Two warehouses, so no wave" + (printOn(o) ? ": ticket only." : "."), "Not at " + shortPlace(loc[o].name) + ": " + loc[o].other.join(", ") + ".");
          } else if (mixedSet.has(o)) bits.push("Waved at " + shortPlace(loc[o].name) + ". Left out: " + loc[o].other.join(", ") + ".");
          else if (loc[o] && loc[o].id !== KBH_WAREHOUSE) bits.push("Waved at " + loc[o].name + ".");
          if (parsed.dupes.includes(o)) bits.push("Listed " + parsed.all.filter((x) => x === o).length + " times: one wave, copied to every row.");
          return bits.join(" ");
        };
        const printOn = (o) => (printTick[o] !== undefined ? printTick[o] : waveTick.has(o) && !printed[o]);
        const draw = () => {
          const waving = found_.filter((o) => waveTick.has(o));
          const printing = found_.filter(printOn);
          // The boxes in the headings leave already waved orders alone (8/12/2026): those are only
          // ticked one by one.
          const fresh = found_.filter((o) => !already[o]);
          const canWave = fresh.filter((o) => !mixedSet.has(o) && !offSet.has(o)); // nor two-warehouse ones, for Wave
          const hasSO = found_.some((o) => o.startsWith("SO"));
          const needList = found_.filter(canCommit);
          const committing = needList.filter(commitOn);
          box.innerHTML =
            (waved.length ? '<p class="nsh-wave-had">' + waved.length + (waved.length === 1 ? " order already has a wave, so it's" : " orders already have a wave, so they're") + " unticked. Tick Print to print the ticket, or Wave to make another wave.</p>" : "") +
            (had.length ? '<p class="nsh-wave-had">' + had.length + (had.length === 1 ? " picking ticket is" : " picking tickets are") + " already printed, so Print is unticked. Tick it to print again.</p>" : "") +
            (parsed.good.length
              ? '<table class="nsh-wave-table"><tr>' + thAll("nsh-wc-wave-all", "Wave", canWave.filter((o) => waveTick.has(o)).length, canWave.length) + "<th>Order</th><th>Customer</th><th>Has wave</th>" + (had.length ? "<th>Ticket printed</th>" : "") + (needList.length ? thAll("nsh-wc-commit-all", "Commit", committing.length, needList.length) : "") + (hasSO ? "<th>Code</th>" : "") + thAll("nsh-wc-print-all", "Print", fresh.filter(printOn).length, fresh.length) + "<th></th></tr>" +
                parsed.good
                  .map((o) => {
                    const ok = !!tn[o];
                    const cls = !ok ? "nsh-wave-bad" : already[o] || printed[o] ? "nsh-wave-again" : mixedSet.has(o) ? "nsh-wave-dupe" : !waveTick.has(o) ? "nsh-wave-wait" : "";
                    const box_ = (c, on) => (ok ? '<input type="checkbox" class="' + c + '" data-order="' + esc(o) + '"' + (on ? " checked" : "") + ">" : "");
                    return (
                      '<tr class="' + cls + '"><td>' + box_("nsh-wc-wave", waveTick.has(o)) + "</td>" +
                      "<td>" + esc(o) + (poOf[o] ? ' <span class="nsh-wave-hint">(PO ' + esc(poOf[o]) + ")</span>" : "") + "</td>" +
                      "<td>" + esc((found.names || {})[o] || "") + "</td>" +
                      "<td>" + esc(already[o] ? already[o].join(", ") : "") + "</td>" +
                      (had.length ? '<td class="nsh-ticket-had">' + esc(when(o)) + "</td>" : "") +
                      (needList.length ? "<td>" + (ok && canCommit(o) ? box_("nsh-wc-commit", commitOn(o)) : "") + "</td>" : "") +
                      (hasSO ? "<td>" + (ok && o.startsWith("SO") ? codeHtml(codeJob, o) : "") + "</td>" : "") +
                      "<td>" + box_("nsh-wc-print", printOn(o)) + "</td>" +
                      "<td>" + esc(noteOf(o)) + "</td></tr>"
                    );
                  })
                  .join("") +
                "</table>"
              : "") +
            (conv.missing.length ? '<p class="nsh-wave-warn">No TO in NetSuite for PO ' + conv.missing.map(esc).join(", ") + "</p>" : "") +
            (parsed.bad.length ? '<p class="nsh-wave-warn">Ignored: ' + parsed.bad.map(esc).join(", ") + "</p>" : "") +
            (found_.length
              ? delBoxes(printing, dels, found.store) +
                '<label class="nsh-print-stamp"><input type="checkbox" id="nsh-wave-autoprint"' + (localStorage.getItem("nshWavesAutoPrint") === "1" ? " checked" : "") + "> Send the ticked picking tickets to AutoPrint when the waves are done</label>" +
                '<label class="nsh-print-stamp" id="nsh-wave-dry-row"' + (dryShown() ? "" : ' style="display:none"') + '><input type="checkbox" id="nsh-wave-dry"> Dry run (tick each order in, no commit or save)</label>' +
                '<div class="nsh-wave-actions"><button type="button" class="nsh-primary" id="nsh-wave-go"' + (waving.length || printing.length ? "" : " disabled") + ">" + (!waving.length && printing.length ? "Get " + printing.length + " Ticket" + (printing.length === 1 ? "" : "s") : (committing.filter((o) => waveTick.has(o)).length ? "Commit and " : "") + "Create " +
                waving.length + " Wave" + (waving.length === 1 ? "" : "s")) + "</button></div>" +
                '<p id="nsh-wave-commit-status" class="nsh-wave-hint"></p>' 
              : '<p class="nsh-wave-warn">None of these can be waved.</p>');
          const readDels = wireDelBoxes(box, (d) => (dels = d));
          wireCodeBoxes(box, (c) => {
            Object.keys(codePick).forEach((k) => delete codePick[k]);
            Object.assign(codePick, c);
          });
          wireAll(box, "nsh-wc-wave-all", (on) => {
            dels = readDels();
            canWave.forEach((o) => (on ? waveTick.add(o) : waveTick.delete(o)));
            draw();
          });
          wireAll(box, "nsh-wc-print-all", (on) => {
            dels = readDels();
            fresh.forEach((o) => (printTick[o] = on));
            draw();
          });
          box.querySelectorAll(".nsh-wc-wave").forEach((cb) =>
            (cb.onchange = () => {
              dels = readDels();
              if (cb.checked) waveTick.add(cb.dataset.order);
              else waveTick.delete(cb.dataset.order);
              draw();
            }));
          wireAll(box, "nsh-wc-commit-all", (on) => {
            dels = readDels();
            needList.forEach((o) => (commitTick[o] = on));
            draw();
          });
          box.querySelectorAll(".nsh-wc-commit").forEach((cb) =>
            (cb.onchange = () => {
              dels = readDels();
              commitTick[cb.dataset.order] = cb.checked;
              draw();
            }));
          box.querySelectorAll(".nsh-wc-print").forEach((cb) =>
            (cb.onchange = () => {
              dels = readDels();
              printTick[cb.dataset.order] = cb.checked;
              draw();
            }));
          // The AutoPrint tick is remembered in this browser (26/11/2026).
          const apBox = box.querySelector("#nsh-wave-autoprint");
          if (apBox)
            apBox.onchange = () => {
              try {
                localStorage.setItem("nshWavesAutoPrint", apBox.checked ? "1" : "0");
                tellSettings("wavesAutoPrint", apBox.checked);
              } catch (e) {}
            };
          const go = box.querySelector("#nsh-wave-go");
          if (go) {
            go.onclick = async () => {
              const cur = readJob();
              if (cur && !cur.stopped && !isFinished(cur)) {
                alert("Another bulk wave run is still going. Stop it or wait for it to finish first.");
                return renderPanel();
              }
              go.disabled = true;
              await room(found_.length);
              // Waved since Check List (8/12/2026, the list was left open or someone else did it):
              // untick those too and stop here, before anything is committed or created.
              let now = {};
              try {
                now = findWaves(found.ids);
              } catch (err) {} // every order is checked again right before its wave is saved
              const late = found_.filter((o) => (now[o] || []).some((w) => !(already[o] || []).includes(w)));
              if (late.length) {
                dels = readDels();
                late.forEach((o) => {
                  already[o] = now[o];
                  waveTick.delete(o);
                  delete printTick[o];
                });
                waved = found_.filter((o) => already[o]);
                draw();
                alert("Waved since you checked the list, so they're unticked now:\n\n" + wavedList(late) + "\n\nNothing has been created. Check the list and carry on from there.");
                return;
              }
              const dryBox = box.querySelector("#nsh-wave-dry");
              runDry = !!(dryShown() && dryBox && dryBox.checked);
              // Commit first (4/12/2026), then wave as usual.
              const toCommit = found_.filter((o) => waveTick.has(o) && commitOn(o));
              if (toCommit.length) {
                const status = box.querySelector("#nsh-wave-commit-status");
                const say = (t) => status && (status.textContent = t);
                window.onbeforeunload = () => "Stock is being committed.";
                let notes = {};
                try {
                  notes = await commitOrders(toCommit, found.ids, say, found.loc);
                } finally {
                  window.onbeforeunload = null;
                }
                say("");
                const bad = Object.keys(notes);
                if (bad.length) alert("Committing stock:\n\n" + bad.map((o) => o + ": " + notes[o]).join("\n") + "\n\nThe waves are created with whatever is committed.");
              }
              // Already-waved orders that are ticked get waved again; the rest of them are skipped.
              const skip = {};
              Object.keys(already).forEach((o) => !waveTick.has(o) && (skip[o] = already[o]));
              const leftOut = new Set(found_.filter((o) => !waveTick.has(o) && !already[o]));
              const print = {};
              found_.forEach((o) => (print[o] = printOn(o)));
              const started = await startJob(() => {
                const autoPrint = !!(box.querySelector("#nsh-wave-autoprint") || {}).checked;
                const made = buildJob(parsed, tn, found.ids, skip, already, leftOut);
                made.items.forEach((it) => leftOut.has(it.order) && (mixedSet.has(it.order) ? (it.note = "Two warehouses, so no wave.") : offSet.has(it.order) && (it.note = offList(loc[it.order].name))));
                return Object.assign(made, {
                  loc: found.loc || {}, autoPrint, printState: "", del: readDels(), store: found.store || {}, state: found.state || {}, names: found.names || {}, guess: found.guess || {}, firm: Object.fromEntries(found_.filter((o) => needs[o] && needs[o].firm).map((o) => [o, true])),
                  print, codes: Object.assign({}, codePick), dry: runDry,
                });
              });
              if (!started) {
                alert("Another bulk wave run is still going. Stop it or wait for it to finish first.");
                return renderPanel();
              }
              // The frames join the run that was just saved; this page only shows progress.
              // Only tickets ticked: nothing to wave, straight to the results and their Print buttons.
              if (waving.length) openHelpers(1 + helpersFor(waving.length));
              renderPanel(!waving.length);
            };
          }
        };
        draw();
      }, 30);
    };
  }

  async function joinRun(helper) {
    if (!helper && !IN_FRAME) {
      // From the panel (Help With This Run / Resume): one more frame does the work.
      openHelpers(1);
      return renderPanel();
    }
    const job = readJob();
    if (!job || job.stopped || isFinished(job)) return helper ? closeHelperTab() : renderPanel();
    const s = { job: job.id, tab: newTabId(), order: null, mode: null, stage: null, helper: !!helper };
    await holdTabLock(s.tab);
    writeSess(s);
    stepCriteria(s);
  }

  function renderRunning(panel, job) {
    panelMode = "running";
    fill(
      panel,
      "Wave Creation: Running",
      "<p>" + doneCount(job) + " of " + job.items.length + " done." + (workingHere() ? "" : " Another tab is working on it.") + "</p>" +
        '<div class="nsh-wave-actions">' +
        (workingHere() ? "" : '<button type="button" class="nsh-primary" id="nsh-wave-join">Help With This Run</button>') +
        '<button type="button" id="nsh-wave-stopall">' + (workingHere() ? "Stop" : "Stop All") + "</button></div>" +
        resultsTable(job)
    );
    const join = panel.querySelector("#nsh-wave-join");
    if (join) join.onclick = () => joinRun(false);
    panel.querySelector("#nsh-wave-stopall").onclick = () =>
      updateJob((j) => {
        if (j) {
          j.stopped = true;
          j.stopReason = "Stopped by you.";
        }
      }).then(renderPanel);
    wireWaveClicks(panel);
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
  // A choice made on this page is also saved in Settings (3/12/2026), so the two never disagree
  // and a later Settings save doesn't put the old one back. content.js does the saving.
  const tellSettings = (key, value) => {
    try {
      window.postMessage({ nshSetting: 1, key, value }, location.origin);
    } catch (e) {}
  };
  // A change made in Settings shows in an open panel at once (5/12/2026).
  window.addEventListener("nsh-own-settings", () => {
    const el = document.getElementById("nsh-wave-autoprint");
    if (el) el.checked = localStorage.getItem("nshWavesAutoPrint") === "1";
  });
  // Print column (2/12/2026, like Ship Orders' Ship box): every order NetSuite found can get a
  // ticket once it's not being worked on. Waved ones start ticked; the rest start unticked and,
  // ticked, print with NO WAVE (or the wave they already had). job.print = { order: true|false }.
  function canPrint(job, o) {
    const it = job.items.find((x) => x.order === o);
    return !!(job.tn && job.tn[o]) && !!it && it.state !== "pending" && !ACTIVE.includes(it.state);
  }
  function printTicked(job, o) {
    if (!canPrint(job, o)) return false;
    const v = (job.print || {})[o];
    if (v !== undefined) return v;
    const it = job.items.find((x) => x.order === o);
    return it.state === "done";
  }
  // Already had a wave and wasn't waved again: its ticket is only ticked on its own (8/12/2026).
  const hadWave = (job, o) => /Already has wave/.test((job.items.find((x) => x.order === o) || {}).note || "");
  function ticketList(job) {
    const seen = new Set();
    return job.all.filter((o) => !seen.has(o) && seen.add(o) && printTicked(job, o));
  }
  // A row that prints with no wave shows NO WAVE, and copies as 0 (2/12/2026).
  function showsNoWave(job, it, o) {
    return !!it && !it.wave && printTicked(job, o) && it.state !== "done" && !/Already has wave/.test(it.note || "");
  }
  // What the copy buttons give for each order: its wave, 0 for NO WAVE, else blank.
  function copyWaves(job) {
    const waveOf = {};
    job.items.forEach((it) => (waveOf[it.order] = it.state === "done" ? it.wave : showsNoWave(job, it, it.order) ? "0" : ""));
    return waveOf;
  }
  function resultsTable(job) {
    const itemByOrder = {};
    job.items.forEach((it) => (itemByOrder[it.order] = it));
    const lines = job.all;
    const count = {};
    lines.forEach((o) => (count[o] = (count[o] || 0) + 1));
    const nthSeen = {};
    // Code column (2/12/2026): corporate tickets only, on each order's first row.
    const hasCode = lines.some((o) => o.startsWith("SO") && canPrint(job, o));
    const codeCell = (o, it, nth) =>
      !hasCode ? "" : "<td>" + (o.startsWith("SO") && canPrint(job, o) && nth === 1 ? codeHtml(job, o) : "") + "</td>";
    const hasPrint = lines.some((o) => canPrint(job, o));
    const printCell = (o, nth) =>
      !hasPrint ? "" : "<td>" + (canPrint(job, o) && nth === 1 ? '<input type="checkbox" class="nsh-wave-print" data-order="' + esc(o) + '"' + (printTicked(job, o) ? " checked" : "") + ' title="Print this ticket">' : "") + "</td>";
    return (
      '<table class="nsh-wave-table"><tr>' + (hasPrint ? thAll("nsh-wave-print-all", "Print", ticketList(job).filter((o) => !hadWave(job, o)).length, [...new Set(lines.filter((o) => canPrint(job, o) && !hadWave(job, o)))].length) : "") + "<th>Order</th><th>Customer</th><th>Wave</th>" + (hasCode ? "<th>Code</th>" : "") + "<th></th></tr>" +
      lines
        .map((o) => {
          const it = itemByOrder[o] || { state: "skipped", note: "" };
          const nth = (nthSeen[o] = (nthSeen[o] || 0) + 1);
          let cls = "";
          let note = it.note || "";
          if (it.state === "pending") {
            note = "Not started";
            cls = "nsh-wave-wait";
          } else if (ACTIVE.includes(it.state)) {
            note = it.state === "saving" ? "Saving..." : "In progress";
            cls = "nsh-wave-wait";
          } else if (it.state === "skipped" || it.state === "error" || note === "Out of order") {
            cls = "nsh-wave-bad";
          }
          if (count[o] > 1) {
            note = (nth === 1 ? "Duplicate: listed " + count[o] + " times" : "Duplicate: same wave as above") + (note ? ". " + note : "");
            if (!cls) cls = "nsh-wave-dupe";
          }
          // Order number opens the record. Runs from before ids were stored look it up on click.
          const id = job.ids && job.ids[o];
          const orderCell = id
            ? '<a class="nsh-order-link" href="/app/accounting/transactions/transaction.nl?id=' + encodeURIComponent(id) + '">' + esc(o) + "</a>"
            : '<a class="nsh-order-link nsh-order-lookup" href="#" data-order="' + esc(o) + '">' + esc(o) + "</a>";
          return (
            '<tr class="' + cls + '">' + printCell(o, nth) + "<td>" + orderCell + "</td><td>" + esc((job.names || {})[o] || "") + "</td><td>" +
            (it.wave ? '<span class="nsh-copyable nsh-wave-num" title="Click to copy">' + esc(it.wave) + "</span>" : showsNoWave(job, it, o) ? "NO WAVE" : "-") +
            "</td>" + codeCell(o, it, nth) + "<td>" + esc(note) + "</td></tr>"
          );
        })
        .join("") +
      "</table>"
    );
  }

  function wireWaveClicks(panel) {
    panel.querySelectorAll(".nsh-order-lookup").forEach((a) => {
      a.onclick = (e) => {
        e.preventDefault();
        const order = a.dataset.order;
        try {
          const found = lookupOrders([order]);
          const id = found && found.ids[order];
          if (!id) return alert("Couldn't find " + order + " in NetSuite.");
          const url = "/app/accounting/transactions/transaction.nl?id=" + encodeURIComponent(id);
          if (e.ctrlKey || e.metaKey) window.open(url, "_blank");
          else location.href = url;
        } catch (err) {
          alert("Couldn't open " + order + ": " + err.message);
        }
      };
    });
    panel.querySelectorAll(".nsh-wave-num").forEach((el) => {
      el.onclick = () => {
        const wave = el.textContent;
        copy(wave);
        el.textContent = "Copied";
        setTimeout(() => (el.textContent = wave), 1000);
      };
    });
  }

  // ---------- picking tickets for the waved orders ----------

  // Delivery date boxes for store tickets (26/11/2026): "DEL: 2/12" stamped next to the
  // wave, as the SOP has it written. Optional: a blank box = no DEL stamp. One box sets
  // them all; each ticket can then be changed. dels = { TO: "2026-12-02" }.
  // stores = { TO: store name }: the TOs are shown in their store blocks (1/6, 2/6...) like
  // Bulk Print, and only the first ticket of each block gets a box (the date goes on that one).
  function delBoxes(orders, dels, stores) {
    const tos = orders.filter((o) => o.startsWith("TO"));
    if (!tos.length) return "";
    const st = stores || {};
    const count = {};
    tos.forEach((o) => (count[st[o]] = (count[st[o]] || 0) + 1));
    const seen = {};
    return (
      '<label class="nsh-label">Delivery date (all store tickets)</label><input type="date" class="nsh-del-all">' +
      '<table class="nsh-wave-table"><tr><th>Order</th><th>Store</th><th>Ticket</th><th>Delivery</th></tr>' +
      tos
        .map((o) => {
          const n = (seen[st[o]] = (seen[st[o]] || 0) + 1);
          return (
            "<tr><td>" + esc(o) + "</td><td>" + esc(String(st[o] || "").replace(/^Stores : /, "")) + "</td><td>" + n + "/" + count[st[o]] + "</td><td>" +
            (n === 1 ? '<input type="date" class="nsh-del" data-order="' + esc(o) + '" value="' + esc((dels || {})[o] || "") + '">' : "") +
            "</td></tr>"
          );
        })
        .join("") +
      "</table>"
    );
  }
  // Wires the boxes; returns a function that reads them. onChange(dels) after any change.
  function wireDelBoxes(root, onChange) {
    const all = root.querySelector(".nsh-del-all");
    const boxes = [...root.querySelectorAll(".nsh-del")];
    const read = () => {
      const d = {};
      boxes.forEach((b) => b.value && (d[b.dataset.order] = b.value));
      return d;
    };
    if (all)
      all.onchange = () => {
        boxes.forEach((b) => (b.value = all.value));
        if (onChange) onChange(read());
      };
    boxes.forEach((b) => (b.onchange = () => onChange && onChange(read())));
    return read;
  }

  // Codes for corporate tickets (2/12/2026): each SO shows the code from the pasted tracker
  // row, else its ship-to state from NetSuite (as the tickets always had), and can be changed
  // to ST, FW, PU, MULTIDROP, another state or (none). The ticket gets what's picked.
  // job.codes = { SO: "ST" | "-" }. Batches from before the state was saved show "State
  // from NetSuite" (value "") and let print.js look it up.
  const STATE_NAMES = {
    VIC: "VIC", VICTORIA: "VIC", NSW: "NSW", "NEW SOUTH WALES": "NSW", QLD: "QLD", QUEENSLAND: "QLD",
    WA: "WA", "WESTERN AUSTRALIA": "WA", SA: "SA", "SOUTH AUSTRALIA": "SA", TAS: "TAS", TASMANIA: "TAS",
    ACT: "NSW", "AUSTRALIAN CAPITAL TERRITORY": "NSW", NT: "NT", "NORTHERN TERRITORY": "NT",
  };
  function stateCode(x) {
    return STATE_NAMES[String(x || "").trim().toUpperCase()] || "";
  }
  const CODE_CHOICES = [["-", "(none)"], ["ST", "ST"], ["FW", "FW"], ["PU", "PU"], ["MULTIDROP", "MULTIDROP"], ["VIC", "VIC"], ["NSW", "NSW"], ["QLD", "QLD"], ["SA", "SA"], ["WA", "WA"], ["TAS", "TAS"], ["NT", "NT"]];
  function pickedCode(job, o) {
    const c = (job.codes || {})[o];
    if (c !== undefined && c !== "") return c;
    const pasted = (job.pasteCodes || {})[o];
    if (pasted) return pasted;
    const guess = (job.guess || {})[o];
    if (guess && guess.code) return guess.code;
    if (!job.state) return ""; // older batch: print.js uses the NetSuite state
    return job.state[o] || "-";
  }
  // The code box. A guessed code is just pre-picked, with no note (4/12/2026: the guess
  // isn't displayed).
  function codeHtml(job, o) {
    return codeSelect(o, pickedCode(job, o));
  }
  function codeSelect(order, v) {
    const list = (v === "" ? [["", "State from NetSuite"]] : []).concat(CODE_CHOICES);
    if (v && !list.some((c) => c[0] === v)) list.splice(1, 0, [v, v]); // e.g. MULTIDROP ST from the paste
    return '<select class="nsh-code" data-order="' + esc(order) + '">' + list.map(([k, t]) => '<option value="' + k + '"' + (k === v ? " selected" : "") + ">" + t + "</option>").join("") + "</select>";
  }
  function wireCodeBoxes(root, onChange) {
    const boxes = [...root.querySelectorAll(".nsh-code")];
    const read = () => {
      const c = {};
      boxes.forEach((b) => b.value && (c[b.dataset.order] = b.value));
      return c;
    };
    boxes.forEach((b) => (b.onchange = () => onChange(read())));
  }

  let ticketCache = null; // { key, bytes, url, done, failed }
  async function buildTickets(orders, status, btn) {
    const job0 = readJob() || {};
    const dels = job0.del || {};
    const codes = {};
    orders.forEach((o) => { if (o.startsWith("SO") && pickedCode(job0, o)) codes[o] = pickedCode(job0, o); });
    const key = orders.join(",") + "|" + JSON.stringify(dels) + "|" + JSON.stringify(codes);
    if (ticketCache && ticketCache.key === key) return ticketCache;
    if (!window.__nshTickets) {
      alert("Wave Creation: the ticket printer didn't load. Reload the extension and refresh this page.");
      return null;
    }
    if (btn) btn.disabled = true;
    try {
      const res = await window.__nshTickets.ticketsPdf(orders, (i, n) => {
        if (status) status.textContent = i < n ? "Getting picking tickets... " + i + " of " + n : "Joining " + n + " tickets...";
      }, dels, codes);
      if (!res.bytes) throw new Error(res.failed.map((f) => f.order + ": " + f.error).join("; ") || "no tickets");
      const url = URL.createObjectURL(new Blob([res.bytes], { type: "application/pdf" }));
      ticketCache = { key, bytes: res.bytes, url, done: res.done, failed: res.failed };
      if (res.failed.length) alert("Wave Creation: these tickets couldn't be fetched (the rest are in the PDF):\n\n" + res.failed.map((f) => f.order + ": " + f.error).join("\n"));
      return ticketCache;
    } catch (err) {
      if (status) status.textContent = "Couldn't get the picking tickets: " + err.message;
      alert("Wave Creation: couldn't get the picking tickets.\n\n" + err.message);
      return null;
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  async function ticketsUrl(orders, status, btn) {
    const t = await buildTickets(orders, status, btn);
    if (t && status) status.textContent = t.done.length + " picking tickets ready, in list order.";
    return t && t.url;
  }
  // Duplicate tickets (5/12/2026, after the 4/12 fix): every send, automatic or the button, is
  // claimed in the shared run first, so a second press, frame or tab can't start another while
  // one is going; the button stays off until AutoPrint answers (it came back on once the PDF was
  // built); a failed send is marked "failed" instead of "", which had started the automatic send
  // again on the next redraw; the button's own sends are recorded too, so pressing it again asks.
  async function sendTickets(orders, status, btn, auto) {
    const key = orders.join(",");
    if (!auto) {
      const mine = await updateJob((j) => {
        if (!j) return true;
        if (autoSending(j)) return false;
        j.printState = "printing";
        j.printAt = Date.now();
        return true;
      });
      if (!mine) {
        if (status) status.textContent = "The picking tickets are already being sent to AutoPrint.";
        return;
      }
    }
    const finish = async (state) => {
      await updateJob((j) => {
        if (!j) return;
        j.printState = state;
        if (state === "done") {
          j.printKey = key;
          j.printedAt = Date.now();
        }
      });
      renderPanel(true); // the button and message follow (the panel may have been redrawn meanwhile)
    };
    if (btn) btn.disabled = true;
    try {
      const t = await buildTickets(orders, status, null);
      if (!t) return await finish("failed");
      await updateJob((j) => j && j.printState === "printing" && (j.printAt = Date.now())); // a long build isn't "given up"
      if (status) status.textContent = "Sending " + t.done.length + " tickets to AutoPrint...";
      const res = await window.__nshTickets.sendToAutoPrint(t.bytes, "PickingTickets_Waves_" + t.done.length + ".pdf");
      if (res.ok) {
        if (status) status.textContent = t.done.length + " picking tickets sent to AutoPrint (page printer). If nothing prints, check the AutoPrint helper is running.";
        await finish("done");
      } else {
        if (status) status.textContent = "Couldn't send to AutoPrint: " + res.error;
        alert("Wave Creation: couldn't send the tickets to AutoPrint.\n\n" + res.error + "\n\nCheck the printer before sending again: some may have printed. Or use Print Tickets.");
        await finish("failed");
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // The automatic ticket send is under way (given up on after 3 minutes, e.g. the tab closed).
  const autoSending = (job) => job.printState === "printing" && Date.now() - (job.printAt || 0) < 180000;
  // When the tickets went (7/12/2026: a run from two days before said only "were sent", which read
  // as just now, with nothing coming out of the printer). Runs from before 5/12 have only printAt.
  const stamp = (t) => {
    const d = new Date(t);
    const time = d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" });
    return d.toDateString() === new Date().toDateString() ? "today at " + time : "on " + d.toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" }) + " at " + time;
  };
  const sentWhen = (job) => (job.printedAt || job.printAt ? " " + stamp(job.printedAt || job.printAt) : "");
  // "Last job (5 Dec 1:20 pm): 12 orders, 11 done. Restore it", worded as Ship Orders'.
  function lastJobOffer() {
    const job = readJob();
    if (!job || !job.items || !job.items.length || (!job.stopped && !isFinished(job))) return "";
    const d = new Date(job.created || Date.now());
    const when = d.toLocaleDateString("en-AU", { day: "numeric", month: "short" }) + " " + d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" });
    const n = job.items.length;
    return '<p class="nsh-ship-restore">Last job (' + esc(when) + "): " + n + " order" + (n > 1 ? "s" : "") + ", " + doneCount(job) + ' done. <a href="#" class="dottedlink" id="nsh-wave-restore">Restore it</a></p>';
  }
  function renderResults(panel, job) {
    panelMode = "results";
    const waveOf = copyWaves(job);
    const ticketOrders = ticketList(job);
    const remaining = job.items.filter((x) => x.state === "pending" || ACTIVE.includes(x.state) || (x.state === "error" && !x.wave)).length;
    const dupeLines = job.all.length - new Set(job.all).size;
    const problems = job.items.filter((x) => x.state === "skipped" || x.state === "error" || x.note === "Out of order").length;
    fill(
      panel,
      "Wave Creation: " + (job.dry ? "Dry Run " : "") + (job.stopped ? "Stopped" : "Done"),
      (job.stopped && job.stopReason ? '<p class="nsh-wave-warn">' + esc(job.stopReason) + "</p>" : "") +
      "<p>" + doneCount(job) + " of " + job.items.length + " waves created" + (job.created ? " " + stamp(job.created) : "") + "." +
      (problems ? ' <span class="nsh-wave-warn">' + problems + " to check (red).</span>" : "") +
      (dupeLines ? ' <span class="nsh-wave-warn">' + dupeLines + " duplicate row" + (dupeLines > 1 ? "s" : "") + " (yellow).</span>" : "") +
      "</p>" +
      resultsTable(job) +
      '<div class="nsh-wave-actions">' +
      (job.stopped && remaining ? '<button type="button" class="nsh-primary" id="nsh-wave-resume">Resume (' + remaining + " Left)</button>" : "") +
      '<button type="button"' + (job.stopped && remaining ? "" : ' class="nsh-primary"') + ' id="nsh-wave-copy">Copy Wave Numbers</button>' +
      '<button type="button" id="nsh-wave-copy-both">Copy Orders + Waves</button>' +
      '<button type="button" id="nsh-wave-new">New List</button></div>' +
      (job.all.some((o) => canPrint(job, o))
        ? '<div class="nsh-wave-actions">' +
          (autoSending(job)
            ? '<button type="button" id="nsh-wave-tickets-auto" disabled>Sending to AutoPrint...</button>'
            : '<button type="button" id="nsh-wave-tickets-auto">Send Tickets to AutoPrint</button>') +
          '<button type="button" id="nsh-wave-tickets-print">Print Tickets</button>' +
          '<button type="button" id="nsh-wave-tickets-open">Open Tickets PDF</button></div>' +
          '<div id="nsh-wave-dels">' + delBoxes(ticketOrders, job.del, job.store) + "</div>" +
          '<p class="nsh-wave-hint" id="nsh-wave-print-status">' +
          (job.printState === "done" ? "Picking tickets were sent to AutoPrint" + sentWhen(job) + "." : autoSending(job) ? "Sending the picking tickets to AutoPrint..." : job.printState === "failed" ? "The picking tickets didn't reach AutoPrint. Check the printer, then send them again if needed." : "") +
          "</p>"
        : "")
    );

    const delsBox = panel.querySelector("#nsh-wave-dels");
    if (delsBox) wireDelBoxes(delsBox, (d) => updateJob((j) => j && (j.del = d)));
    wireCodeBoxes(panel, (c) => updateJob((j) => j && (j.codes = c)));
    wireAll(panel, "nsh-wave-print-all", (on) =>
      updateJob((j) => {
        if (!j) return;
        j.print = Object.assign({}, j.print);
        j.all.forEach((o) => canPrint(j, o) && !hadWave(j, o) && (j.print[o] = on));
      }).then(() => {
        const j = readJob();
        if (j) renderResults(panel, j);
      }));
    // Ticking or unticking a ticket redraws the panel, so the date boxes and buttons follow.
    panel.querySelectorAll(".nsh-wave-print").forEach((b) =>
      (b.onchange = () =>
        updateJob((j) => {
          if (!j) return;
          j.print = Object.assign({}, j.print, { [b.dataset.order]: b.checked });
        }).then(() => {
          const j = readJob();
          if (j) renderResults(panel, j);
        })));
    panel.querySelector("#nsh-wave-copy").onclick = (e) => copy(job.all.map((o) => waveOf[o] || "").join("\n"), e.target);
    panel.querySelector("#nsh-wave-copy-both").onclick = (e) =>
      copy(job.all.map((o) => o + "\t" + (waveOf[o] || "")).join("\n"), e.target);
    // Picking tickets for the waved orders, built here by Bulk Print's own code
    // (print.js lends it as window.__nshTickets): send to AutoPrint, print, or open.
    const status = panel.querySelector("#nsh-wave-print-status");
    const ticketBtn = (id, fn) => {
      const b = panel.querySelector(id);
      if (b) b.onclick = () => (ticketOrders.length ? fn(b) : alert("Wave Creation: tick at least one ticket under Print."));
    };
    // Tickets sent automatically already (4/12/2026: they printed twice when the button was
    // pressed while the automatic send was still building): ask before sending them again.
    ticketBtn("#nsh-wave-tickets-auto", (b) => {
      const j = readJob() || job;
      if (autoSending(j)) return;
      // Same tickets as last time (an older run has no printKey: treat it as the same).
      if (j.printState === "done" && (!j.printKey || j.printKey === ticketOrders.join(",")) && !confirm("These picking tickets were already sent to AutoPrint" + sentWhen(j) + ". Send them again?")) return;
      sendTickets(ticketOrders, status, b);
    });
    ticketBtn("#nsh-wave-tickets-print", async (b) => {
      const url = await ticketsUrl(ticketOrders, status, b);
      if (url) window.__nshTickets.printPdf(url);
    });
    ticketBtn("#nsh-wave-tickets-open", async (b) => {
      const url = await ticketsUrl(ticketOrders, status, b);
      if (url) window.open(url, "_blank");
    });
    // Ticked "send to AutoPrint when done": one tab only (claimed in the shared run).
    if (job.autoPrint && !job.printState && !job.stopped && isFinished(job) && ticketOrders.length) {
      updateJob((j) => {
        if (!j || j.id !== job.id || j.printState) return false;
        j.printState = "printing";
        j.printAt = Date.now();
        return true;
      }).then((mine) => {
        if (mine) sendTickets(ticketOrders, status, null, true);
      });
    }
    // New List puts the batch away (kept for Restore it) instead of deleting it (5/12/2026).
    panel.querySelector("#nsh-wave-new").onclick = async () => {
      await updateJob((j) => j && (j.dismissed = true));
      writeSess(null);
      renderInput(panel);
    };
    wireWaveClicks(panel);
    const resume = panel.querySelector("#nsh-wave-resume");
    if (resume) {
      resume.onclick = async () => {
        await updateJob((j) => {
          if (!j) return;
          j.stopped = false;
          j.stopReason = "";
          j.alerted = false;
          j.items.forEach((it) => {
            // Retry errors that never produced a wave. A wave that exists stays as it is.
            if ((it.state === "error" && !it.wave) || ACTIVE.includes(it.state)) {
              it.state = "pending";
              it.tab = null;
              it.note = "";
            }
          });
        });
        openHelpers(1 + helpersFor(remaining));
        renderPanel();
      };
    }
  }

  // Keep idle tabs' panels up to date as other tabs work.
  let refreshTimer = null;
  window.addEventListener("storage", (e) => {
    if (e.key !== JOB_KEY || location.pathname !== CRITERIA_PATH) return;
    const s = readSess();
    if (s && s.order) return; // this tab is busy working
    if (panelMode === "input" && e.newValue === null) return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => renderPanel(!!(s && s.helper)), 300);
  });

  // ---------- start ----------

  async function main() {
    const onCriteria = location.pathname === CRITERIA_PATH;
    const onWave = location.pathname === WAVE_PATH;
    const onDraft = onWave && /CREATE_DRAFT/.test(location.search);
    const onSavedWave = onWave && !onDraft && /[?&]id=\d+/.test(location.search);
    const job = readJob();
    let s = readSess();

    // A helper tab is opened from a working tab, and the browser copies that
    // tab's sessionStorage into it. Throw the copy away: a helper must never
    // carry on as the tab that opened it (that caused a doubled wave).
    const isHelperLoad = onCriteria && (location.hash === "#nshhelp" || (IN_FRAME && location.hash === "#nshframe"));
    if (isHelperLoad) {
      writeSess(null);
      sessionStorage.removeItem("nshWavesPopupNote");
      s = null;
    }

    if (s && (!job || job.id !== s.job)) {
      writeSess(null);
      s = null;
    }

    // Same protection for a duplicated browser tab: only one page may act as a
    // given worker. If another page holds this worker's lock, start fresh.
    if (s && !(await holdTabLock(s.tab))) {
      writeSess(null);
      s = null;
    }

    // A helper tab (opened automatically or with "+ Helper Tab") joins the run.
    // It can load a moment before the run is saved, so give it a few seconds.
    if (isHelperLoad) {
      history.replaceState(null, "", location.pathname);
      const running = await waitFor(() => {
        const j = readJob();
        return j && !j.stopped && !isFinished(j) ? j : null;
      }, 10000);
      if (running) return joinRun(true);
      if (IN_FRAME) return closeHelperTab();
    }
    if (IN_FRAME && !s) return; // a frame that isn't one of ours, or has finished

    if (s && s.order) {
      if (s.stage === "saving") {
        if (onSavedWave) return stepSaved(s);
        if (onDraft) return saveRefused(s);
        return onCriteria ? renderPanel() : undefined; // the stale check will catch it
      }
      if (job.stopped) {
        await releaseMine(s);
        clearOrder(s);
        if (s.helper) return closeHelperTab();
        if (onCriteria) return renderPanel();
        return goToCriteria();
      }
      if (onCriteria) return stepCriteria(s);
      if (onDraft && s.stage === "search") return stepDraft(s);
      return;
    }
    if (s && !s.order && onCriteria && job && !job.stopped && !isFinished(job)) return stepCriteria(s);
    if (onCriteria) renderPanel();
  }

  // Test hook (only when a test sets it up before this script runs).
  if (window.__nshWavesTest) {
    Object.assign(window.__nshWavesTest, {
      findWaves, parseOrders, buildJob, startJob, updateJob, claimNext, canSave, earlierPending, cleanupStale, finalIssues, isFinished, helpersFor, resultsTable, waveLeft, lastJobOffer, sentWhen, codeSelect, codeHtml, pickedCode, stateCode, canPrint, printTicked, ticketList, copyWaves,
      STALE_MS, CLAIM_STALE_MS, READY_STALE_MS, SAVE_STALE_MS,
    });
    return;
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", main);
  else main();
})();
