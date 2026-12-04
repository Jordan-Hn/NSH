// NetSuite Helper settings page (27/11/2026). Settings are kept in this browser only
// (chrome.storage.local "nshSettings"); content.js copies them into NetSuite pages so the
// tools can read them. Printers and copies are AutoPrint's own settings on this PC
// (autoprint\settings.ini), read and saved through the AutoPrint host.
(function () {
  "use strict";

  // Defaults = how the tools worked before there were settings. Keep in step with the
  // defaults each tool uses when a setting is missing.
  const DEFAULTS = {
    paperwork: [{ name: "Interflora", paper: "slip" }],
    toMethod: "59672",
    toSlips: true,
    workers: 3,
    autoRetry: true,
    shipAutoPrint: true,
    // Tracker COURIER codes (several with commas) -> method; steps = [{ from: N cartons, method }]
    // (1/12/2026, the highest one reached wins); pallet = the method for any pallets ("" = the
    // carton rules decide). Keep in step with ship.js DEFAULT_COURIERS.
    couriers: [
      { codes: "CHILL", method: "58051", name: "Chill Refrigerated Transport - General", steps: [], pallet: "", palletName: "" },
      { codes: "STE", method: "66829", name: "StarTrack Road Express", steps: [], pallet: "", palletName: "" },
      { codes: "STP", method: "66831", name: "StarTrack Premium", steps: [], pallet: "", palletName: "" },
      { codes: "FW, FREEWAY", method: "74678", name: "Freeway Courier <25kg Standard",
        steps: [{ from: 4, method: "74679", name: "Freeway 1/2 Tonne <500kg Standard" }], pallet: "74679", palletName: "Freeway 1/2 Tonne <500kg Standard" },
      { codes: "PICKUP, PU, PICK UP", method: "28953", name: "Click & Collect", steps: [], pallet: "", palletName: "" },
    ],
    waveHelpers: "auto",
    wavesAutoPrint: false,
    stamps: null, // filled in from DEFAULT_STAMPS (or the old on/off switches) when the page opens
    delFormat: "d/m",
    pendingView: "normal",
    stockLabel: "both",
    overdueGrace: 0,
    samplesSection: true,
    stripeColour: "#e8edf4",
    overdueColour: "#fbe3e3",
    connote: true,
    tidy: true,
    tools: { pending: true, online: true, shipOrders: true, bulkOpen: true, bulkWaves: true, bulkPrint: true, copyRow: true, homeBox: true, helperMenu: true, clickCopy: true },
  };
  const METHODS = [
    ["58051", "Chill Refrigerated Transport - General"],
    ["59672", "Chill Refrigerated Transport - Express"],
    ["66829", "StarTrack Road Express"],
    ["66831", "StarTrack Premium"],
    ["74678", "Freeway Courier <25kg Standard"],
    ["74679", "Freeway 1/2 Tonne <500kg Standard"],
    ["28953", "Click & Collect"],
    ["6410", "Custom"],
  ];
  const TOOLS = [
    ["pending", "Pending Orders page"],
    ["online", "Online Orders page"],
    ["shipOrders", "Ship Orders"],
    ["bulkOpen", "Bulk Open"],
    ["bulkWaves", "Bulk Waves"],
    ["bulkPrint", "Bulk Print"],
    ["copyRow", "Copy Tracker Row"],
    ["homeBox", "Home page box"],
    ["helperMenu", "Helper menu"],
    ["clickCopy", "Click to copy (record number, connote)"],
  ];
  const PAPER = [
    ["slip", "Packing slip"],
    ["invoice", "Invoice"],
    ["both", "Both"],
  ];

  let S = JSON.parse(JSON.stringify(DEFAULTS));
  const $ = (sel) => document.querySelector(sel);
  const opt = (v, t) => `<option value="${v}">${t.replace(/</g, "&lt;")}</option>`;

  function save() {
    S.rev = Date.now();
    chrome.storage.local.set({ nshSettings: S }, () => {
      const el = $("#saved");
      el.style.display = "block";
      clearTimeout(save.t);
      save.t = setTimeout(() => (el.style.display = "none"), 1200);
    });
  }

  function drawPaperwork() {
    const t = $("#paperwork tbody");
    t.innerHTML = S.paperwork
      .map(
        (r, i) =>
          `<tr><td><input type="text" data-i="${i}" class="pw-name" value="${String(r.name).replace(/"/g, "&quot;")}" placeholder="e.g. Interflora"></td>` +
          `<td><select data-i="${i}" class="pw-paper">${PAPER.map((p) => opt(p[0], p[1])).join("")}</select></td>` +
          `<td class="act"><button type="button" data-i="${i}" class="pw-del icon" title="Remove this customer">&#x2715;</button></td></tr>`
      )
      .join("");
    t.querySelectorAll(".pw-paper").forEach((s) => (s.value = S.paperwork[s.dataset.i].paper));
    t.querySelectorAll(".pw-name").forEach((inp) => (inp.onchange = () => ((S.paperwork[inp.dataset.i].name = inp.value.trim()), save())));
    t.querySelectorAll(".pw-paper").forEach((s) => (s.onchange = () => ((S.paperwork[s.dataset.i].paper = s.value), save())));
    t.querySelectorAll(".pw-del").forEach((b) => (b.onclick = () => (S.paperwork.splice(b.dataset.i, 1), drawPaperwork(), save())));
  }

  // Every active NetSuite shipping method, as Ship Orders last read it (content.js keeps a
  // copy in chrome.storage "nshMethodList"); the short list above until then.
  let ALL_METHODS = METHODS;
  const methodOpts = () => ALL_METHODS.map((m) => opt(m[0], m[1])).join("");
  const methodName = (id) => (ALL_METHODS.find((m) => m[0] === String(id)) || [, ""])[1];

  // One list of couriers (27/11/2026): tracker code(s) and method. Carton rules (1/12/2026):
  // any number of "from N cartons, use this method" lines, plus a method for pallets.
  // The usual ones start in the list and can be changed.
  function fillMethod(s, id, name, blank) {
    s.innerHTML = (blank ? opt("", blank) : "") + methodOpts();
    if (id && !ALL_METHODS.some((m) => m[0] === String(id))) s.insertAdjacentHTML(blank ? "beforeend" : "afterbegin", opt(id, name || "Method " + id));
    s.value = id || (blank ? "" : s.value);
  }
  // Older lists had "big" (more than 3 cartons or any pallets): a from-4 rule plus the pallet method.
  function upgradeCourier(r) {
    if (!Array.isArray(r.steps)) {
      r.steps = r.big ? [{ from: 4, method: String(r.big), name: r.bigName || methodName(r.big) }] : [];
      if (r.pallet === undefined) Object.assign(r, { pallet: r.big ? String(r.big) : "", palletName: r.big ? r.bigName || methodName(r.big) : "" });
    }
    delete r.big;
    delete r.bigName;
    return r;
  }
  function drawCouriers() {
    const t = $("#couriers tbody");
    S.couriers.forEach(upgradeCourier);
    t.innerHTML = S.couriers
      .map(
        (r, i) =>
          `<tr><td><input type="text" data-i="${i}" class="cr-codes" value="${String(r.codes || "").replace(/"/g, "&quot;")}" placeholder="e.g. UBER"></td>` +
          `<td><select data-i="${i}" class="cr-method"></select></td>` +
          `<td>` +
          r.steps
            .map(
              (s, j) =>
                `<div class="cr-step">From <input type="number" min="2" max="99" data-i="${i}" data-j="${j}" class="cr-from" value="${Number(s.from) || 4}"> cartons ` +
                `<select data-i="${i}" data-j="${j}" class="cr-step-method"></select>` +
                `<button type="button" data-i="${i}" data-j="${j}" class="cr-step-del icon" title="Remove this rule">&#x2715;</button></div>`
            )
            .join("") +
          `<button type="button" data-i="${i}" class="cr-step-add link">+ Add carton rule</button></td>` +
          `<td><select data-i="${i}" class="cr-pallet"></select></td>` +
          `<td class="act"><button type="button" data-i="${i}" class="cr-del icon" title="Remove this courier">&#x2715;</button></td></tr>`
      )
      .join("");
    t.querySelectorAll(".cr-method").forEach((s) => {
      const r = S.couriers[s.dataset.i];
      fillMethod(s, r.method, r.name, false);
      if (!r.method) ((r.method = s.value), (r.name = methodName(s.value)));
      s.onchange = () => ((r.method = s.value), (r.name = s.options[s.selectedIndex].text), save());
    });
    t.querySelectorAll(".cr-step-method").forEach((s) => {
      const st = S.couriers[s.dataset.i].steps[s.dataset.j];
      fillMethod(s, st.method, st.name, false);
      if (!st.method) ((st.method = s.value), (st.name = methodName(s.value)));
      s.onchange = () => ((st.method = s.value), (st.name = s.options[s.selectedIndex].text), save());
    });
    // Rules stay in carton order, so the list reads the way it works.
    t.querySelectorAll(".cr-from").forEach((inp) => {
      inp.onchange = () => {
        const r = S.couriers[inp.dataset.i];
        r.steps[inp.dataset.j].from = Math.min(99, Math.max(2, parseInt(inp.value, 10) || 2));
        r.steps.sort((a, b) => a.from - b.from);
        drawCouriers();
        save();
      };
    });
    t.querySelectorAll(".cr-step-del").forEach((b) => (b.onclick = () => (S.couriers[b.dataset.i].steps.splice(b.dataset.j, 1), drawCouriers(), save())));
    t.querySelectorAll(".cr-step-add").forEach((b) => {
      b.onclick = () => {
        const r = S.couriers[b.dataset.i];
        const last = r.steps.length ? r.steps[r.steps.length - 1] : null;
        r.steps.push({ from: Math.min(99, last ? last.from + 1 : 4), method: last ? last.method : r.method, name: last ? last.name : r.name });
        drawCouriers();
        save();
      };
    });
    t.querySelectorAll(".cr-pallet").forEach((s) => {
      const r = S.couriers[s.dataset.i];
      fillMethod(s, r.pallet, r.palletName, "Same as cartons");
      s.onchange = () => ((r.pallet = s.value), (r.palletName = s.value ? s.options[s.selectedIndex].text : ""), save());
    });
    const tidy = (v) => v.split(",").map((c) => c.trim().toUpperCase()).filter(Boolean).join(", ");
    t.querySelectorAll(".cr-codes").forEach((inp) => (inp.onchange = () => ((S.couriers[inp.dataset.i].codes = tidy(inp.value)), drawCouriers(), save())));
    t.querySelectorAll(".cr-del").forEach((b) => (b.onclick = () => (S.couriers.splice(b.dataset.i, 1), drawCouriers(), save())));
  }

  // ---------- Stamps on the tickets (2/12/2026) ----------
  // A list of stamps; each says what, where (one of five spots on the ticket), how big and on
  // which tickets. Keep DEFAULT_STAMPS in step with print.js: it's what the fixed stamps did.
  const DEFAULT_STAMPS = [
    { what: "code", label: "", tile: "TR", size: "big", when: "all" },
    { what: "del", label: "DEL:", tile: "B", size: "big", when: "storeFirst" },
    { what: "wave", label: "WAVE:", tile: "D", size: "big", when: "all" },
  ];
  const ST_WHAT = [
    ["wave", "Wave number"],
    ["code", "Code (VIC, ST, 1/5)"],
    ["del", "Delivery date"],
    ["order", "Order number"],
    ["name", "Store or customer"],
    ["today", "Date printed"],
    ["text", "My own text"],
  ];
  const ST_LABEL = { wave: "WAVE:", del: "DEL:" };
  const ST_TILE = [
    ["TL", "Top left"],
    ["TR", "Top right"],
    ["B", "Beside the logo"],
    ["C", "Beside Ship To"],
    ["D", "Under Ship To"],
  ];
  const ST_SIZE = [["big", "Big"], ["medium", "Medium"], ["small", "Small"]];
  const ST_SHORT = { TL: "Top left", TR: "Top right", B: "By logo", C: "By Ship To", D: "Under Ship To" };
  const ST_SAMPLE = { wave: "50879", code: "1/3", del: "2/12", order: "SO100001", name: "Example Cafe", today: "2/12" };
  const esc = (x) => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const ST_WHEN = [
    ["all", "All tickets"],
    ["store", "Store orders (TOs)"],
    ["corporate", "Corporate (SOs)"],
    ["storeFirst", "First of each store"],
    ["hasWave", "Has a wave"],
    ["noWave", "No wave yet"],
  ];
  const nameOf = (list, k) => (list.find((x) => x[0] === k) || [, k])[1];
  // Can two "which tickets" choices ever pick the same ticket?
  function stampsMeet(a, b) {
    const groups = { store: "kind", corporate: "kind", storeFirst: "kind", hasWave: "wave", noWave: "wave" };
    if (a === "all" || b === "all" || a === b) return true;
    if (groups[a] !== groups[b]) return true; // e.g. store orders and tickets with a wave
    if (groups[a] === "wave") return false; // with a wave / without one
    return (a === "storeFirst" && b === "store") || (a === "store" && b === "storeFirst"); // first of a store is a store order
  }
  // { index: "text" } for stamps that may lose their spot to one above them on some tickets.
  function stampClashes() {
    const out = {};
    S.stamps.forEach((r, i) => {
      const above = S.stamps.slice(0, i).map((x, j) => [x, j]).filter(([x]) => x.tile === r.tile && stampsMeet(x.when, r.when));
      if (r.tile === "C" ? above.length >= 3 : above.length) {
        const nums = above.map(([, j]) => j + 1).join(", ");
        out[i] = r.tile === "C" ? "Beside Ship To holds 3 lines; stamps " + nums + " come first, so this one is left off when all of them apply." : "Shares this spot with stamp " + nums + " on some tickets. The one higher in the list is printed.";
      }
    });
    return out;
  }
  let selTile = null;
  function drawStampTiles(clash) {
    const tk = $("#stamp-ticket");
    tk.querySelectorAll(".tile").forEach((x) => x.remove());
    ST_TILE.forEach(([k, label]) => {
      const here = S.stamps.map((r, i) => [r, i]).filter(([r]) => r.tile === k);
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tile tile-" + k + (selTile === k ? " sel" : "") + (here.some(([, i]) => clash[i]) ? " warn" : "");
      // Each stamp shows a made-up example of what it prints, label included (2/12/2026).
      const sample = (r) => ((r.label || "") + " " + (r.what === "text" ? r.text || "Text" : ST_SAMPLE[r.what] || r.what)).trim();
      // Hover lists every stamp in the spot with the tickets it's for, even ones that don't fit.
      b.title = here.length
        ? label + ":\n" + here.map(([r, i]) => i + 1 + ".  " + sample(r) + "  (" + nameOf(ST_WHEN, r.when) + ")").join("\n") + "\n\nClick to show these in the list."
        : label + " (empty). Click to pick this spot.";
      b.innerHTML = '<span class="tn">' + ST_SHORT[k] + "</span>" + here.map(([r, i]) => '<span class="ln"><i class="no">' + (i + 1) + "</i>" + esc(sample(r)) + "</span>").join("");
      b.onclick = () => {
        selTile = selTile === k ? null : k;
        drawStampList();
      };
      tk.appendChild(b);
      // Show as many stamps as fit; the rest are counted in a "+N" badge in the corner.
      const lines = [...b.querySelectorAll(".ln")];
      let hidden = 0;
      while (lines.length - hidden > 0 && b.scrollHeight > b.clientHeight + 1) {
        hidden++;
        lines[lines.length - hidden].style.display = "none";
      }
      if (hidden) {
        const more = document.createElement("span");
        more.className = "more";
        more.textContent = "+" + hidden;
        b.appendChild(more);
        b.title = b.title.replace("\n\nClick", "\n\n" + hidden + " more not shown in the picture.\nClick");
      }
    });
  }
  function drawStampList() {
    const t = $("#stamps tbody");
    const clash = stampClashes();
    const sel = (cls, list, v, i) => `<select class="${cls}" data-i="${i}">` + list.map((x) => `<option value="${x[0]}"${x[0] === v ? " selected" : ""}>${x[1]}</option>`).join("") + "</select>";
    t.innerHTML = S.stamps
      .map(
        (r, i) =>
          `<tr class="${selTile && r.tile === selTile ? "hl" : ""}">` +
          `<td><div class="order"><button type="button" class="st-up" data-i="${i}" title="Move up (wins a shared spot)" ${i ? "" : "disabled"}>&#9650;</button>` +
          `<button type="button" class="st-down" data-i="${i}" title="Move down" ${i < S.stamps.length - 1 ? "" : "disabled"}>&#9660;</button></div></td>` +
          `<td>${sel("st-what", ST_WHAT, r.what, i)}` +
          (r.what === "text" ? `<div class="st-text"><input type="text" class="st-text-in" data-i="${i}" value="${String(r.text || "").replace(/"/g, "&quot;")}" placeholder="e.g. CHECKED"></div>` : "") +
          (clash[i] ? `<div class="clash">${clash[i]}</div>` : "") +
          `</td><td><input type="text" class="st-label" data-i="${i}" value="${String(r.label || "").replace(/"/g, "&quot;")}" placeholder="none"></td>` +
          `<td>${sel("st-tile", ST_TILE, r.tile, i)}</td><td>${sel("st-size", ST_SIZE, r.size || "big", i)}</td><td>${sel("st-when", ST_WHEN, r.when || "all", i)}</td>` +
          `<td class="act"><button type="button" class="icon st-del" data-i="${i}" title="Remove this stamp">&#x2715;</button></td></tr>`
      )
      .join("");
    const upd = (i) => (drawStampList(), save(), i);
    t.querySelectorAll(".st-what").forEach((s) => (s.onchange = () => {
      const r = S.stamps[s.dataset.i];
      const oldDefault = ST_LABEL[r.what] || "";
      r.what = s.value;
      if (!r.label || r.label === oldDefault) r.label = ST_LABEL[r.what] || ""; // the usual label, unless one was typed
      upd();
    }));
    t.querySelectorAll(".st-label").forEach((x) => (x.onchange = () => ((S.stamps[x.dataset.i].label = x.value.trim()), upd())));
    t.querySelectorAll(".st-text-in").forEach((x) => (x.onchange = () => ((S.stamps[x.dataset.i].text = x.value.trim()), upd())));
    t.querySelectorAll(".st-tile").forEach((s) => (s.onchange = () => ((S.stamps[s.dataset.i].tile = s.value), (selTile = s.value), upd())));
    t.querySelectorAll(".st-size").forEach((s) => (s.onchange = () => ((S.stamps[s.dataset.i].size = s.value), upd())));
    t.querySelectorAll(".st-when").forEach((s) => (s.onchange = () => ((S.stamps[s.dataset.i].when = s.value), upd())));
    t.querySelectorAll(".st-del").forEach((b) => (b.onclick = () => (S.stamps.splice(b.dataset.i, 1), upd())));
    const move = (i, d) => { const a = S.stamps; [a[i], a[i + d]] = [a[i + d], a[i]]; upd(); };
    t.querySelectorAll(".st-up").forEach((b) => (b.onclick = () => move(+b.dataset.i, -1)));
    t.querySelectorAll(".st-down").forEach((b) => (b.onclick = () => move(+b.dataset.i, 1)));
    drawStampTiles(clash);
  }

  function draw() {
    document.querySelectorAll("select.method").forEach((s) => (s.innerHTML = methodOpts()));
    $("#tools").innerHTML = TOOLS.map((t) => `<label><input type="checkbox" data-tool="${t[0]}"> ${t[1]}</label>`).join("");

    document.querySelectorAll("[data-key]").forEach((el) => {
      const v = S[el.dataset.key];
      if (el.type === "checkbox") el.checked = !!v;
      else el.value = String(v);
      el.onchange = () => {
        S[el.dataset.key] = el.type === "checkbox" ? el.checked : el.dataset.num ? Number(el.value) : el.value;
        save();
      };
    });
    document.querySelectorAll("[data-tool]").forEach((el) => {
      el.checked = S.tools[el.dataset.tool] !== false;
      el.onchange = () => ((S.tools[el.dataset.tool] = el.checked), save());
    });
    drawPaperwork();
    drawCouriers();
    drawStampList();
    $("#stamp-add").onclick = () => {
      const tile = selTile || ["C", "TL", "B", "D", "TR"].find((k) => !S.stamps.some((r) => r.tile === k)) || "C";
      S.stamps.push({ what: "text", label: "", text: "", tile, size: "big", when: "all" });
      selTile = tile;
      drawStampList();
      save();
    };
    $("#stamp-reset").onclick = () => {
      if (!confirm("Put the stamps back to how they started (code top right, DEL beside the logo, wave under Ship To)?")) return;
      S.stamps = DEFAULT_STAMPS.map((r) => Object.assign({}, r));
      selTile = null;
      drawStampList();
      save();
    };
    $("#courier-add").onclick = () => {
      S.couriers.push({ codes: "", method: "", name: "", steps: [], pallet: "", palletName: "" });
      drawCouriers();
    };
    $("#paperwork-add").onclick = () => {
      S.paperwork.push({ name: "", paper: "slip" });
      drawPaperwork();
    };
  }

  // ---------- Auto Print (this PC's AutoPrint settings, through the host) ----------
  function apStatus(t) {
    $("#ap-status").textContent = t;
  }
  // Not set up / not answering: say what to double-click, with a Try again button (1/12/2026).
  function apProblem(res, what) {
    const missing = res && res.missing;
    $("#ap-status").innerHTML = "";
    $("#ap-status").append(
      (what ? what + " " : "") +
        (missing
          ? "AutoPrint isn't set up on this PC yet. In the NetSuite Helper folder, open autoprint and double-click Setup.cmd (it asks nothing). Then "
          : "AutoPrint isn't answering. In the NetSuite Helper folder, open autoprint and double-click Restart AutoPrint.cmd. Then ")
    );
    const again = document.createElement("button");
    again.type = "button";
    again.textContent = "Try again";
    again.onclick = loadPrinters;
    $("#ap-status").append(again);
  }
  function loadPrinters() {
    apStatus("Asking AutoPrint...");
    chrome.runtime.sendMessage({ type: "nsh-printers-get" }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        apProblem(res);
        return;
      }
      const list = res.printers || [];
      ["labelPrinter", "pagePrinter"].forEach((id) => {
        const cur = id === "labelPrinter" ? res.label : res.page;
        const names = list.includes(cur) || !cur ? list : [cur].concat(list);
        $("#" + id).innerHTML = names.map((n) => opt(n.replace(/"/g, "&quot;"), n)).join("");
        $("#" + id).value = cur || "";
      });
      $("#labelCopies").value = res.labelCopies || 1;
      $("#palletCopies").value = res.palletCopies || 2;
      $("#invoiceCopies").value = res.invoiceCopies || 1;
      $("#pageCopies").value = res.pageCopies || 1;
      apStatus("");
    });
  }
  $("#ap-save").onclick = () => {
    const n = (id) => Math.min(9, Math.max(1, parseInt($("#" + id).value, 10) || 1));
    apStatus("Saving...");
    chrome.runtime.sendMessage(
      { type: "nsh-printers-save", label: $("#labelPrinter").value, page: $("#pagePrinter").value, labelCopies: n("labelCopies"), palletCopies: n("palletCopies"), invoiceCopies: n("invoiceCopies"), pageCopies: n("pageCopies") },
      (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          if (!res || res.missing || /answer|connected/i.test(res.error || "")) apProblem(res, "Couldn't save.");
          else apStatus("Couldn't save: " + res.error);
        } else apStatus("Saved. AutoPrint has restarted with these printers.");
      }
    );
  };

  // Export and import (2/12/2026): the settings as a JSON file. Printers live in AutoPrint's
  // settings.ini on each computer, so they're not in it. Import saves, then reloads the page
  // so older files get the same upgrades as older saved settings.
  $("#export").onclick = () => {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const file = { app: "NetSuite Helper settings", version: chrome.runtime.getManifest ? chrome.runtime.getManifest().version : "", exported: d.toISOString(), settings: S };
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" }));
    a.download = "NetSuite Helper settings " + d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + ".json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  $("#import").onclick = () => $("#import-file").click();
  $("#import-file").onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = "";
    if (!f) return;
    const status = $("#import-status");
    let data;
    try {
      data = JSON.parse(await f.text());
    } catch (err) {
      status.textContent = "That file isn't a settings file (it couldn't be read).";
      return;
    }
    const set = data && data.app === "NetSuite Helper settings" && data.settings;
    if (!set || typeof set !== "object" || Array.isArray(set)) {
      status.textContent = "That file isn't a NetSuite Helper settings file.";
      return;
    }
    if (!confirm("Replace the settings on this computer with the ones in " + f.name + "?\n\nPrinters stay as they are.")) return;
    set.rev = Date.now();
    chrome.storage.local.set({ nshSettings: set }, () => location.reload());
  };

  // A choice changed on a tool's page while this page is open (3/12/2026): show it, and keep it,
  // so a save here doesn't put the old value back.
  const PAGE_KEYS = ["shipAutoPrint", "wavesAutoPrint", "toSlips", "pendingView", "stockLabel"];
  chrome.storage.onChanged.addListener((c, area) => {
    const n = area === "local" && c.nshSettings && c.nshSettings.newValue;
    if (!n || String(n.rev || "") === String(S.rev || "")) return;
    PAGE_KEYS.forEach((k) => {
      if (n[k] === undefined) return;
      S[k] = n[k];
      const el = document.querySelector('[data-key="' + k + '"]');
      if (el) el.type === "checkbox" ? (el.checked = !!n[k]) : (el.value = String(n[k]));
    });
    S.rev = n.rev;
  });

  chrome.storage.local.get(["nshSettings", "nshMethodList"], (v) => {
    const saved = v.nshSettings || {};
    if (Array.isArray(v.nshMethodList) && v.nshMethodList.length) ALL_METHODS = v.nshMethodList.map((m) => [String(m.id), String(m.name)]);
    S = Object.assign(JSON.parse(JSON.stringify(DEFAULTS)), saved);
    // Settings saved before the one list (0.30.0-0.30.2): carry their courier choices over.
    if (!saved.couriers && (saved.courierMethods || saved.customCouriers)) {
      const cm = saved.courierMethods || {};
      const pick = (r, id, big) =>
        Object.assign(r, id ? { method: String(id), name: methodName(id) || r.name } : {},
          big ? { steps: [{ from: 4, method: String(big), name: methodName(big) }], pallet: String(big), palletName: methodName(big) } : {});
      const [chill, ste, stp, fw, pu] = S.couriers;
      pick(chill, cm.CHILL); pick(ste, cm.STE); pick(stp, cm.STP); pick(fw, cm.FW_SMALL, cm.FW_BIG); pick(pu, cm.PICKUP);
      (saved.customCouriers || []).forEach((c) => c && c.code && c.method && S.couriers.push({ codes: String(c.code).toUpperCase(), method: String(c.method), name: c.name || "", steps: [], pallet: "", palletName: "" }));
    }
    delete S.courierMethods;
    delete S.customCouriers;
    S.tools = Object.assign({}, DEFAULTS.tools, saved.tools || {});
    // Stamps before the list (27/11/2026): three on/off switches. Start the list from them.
    if (!Array.isArray(saved.stamps)) {
      const on = { wave: saved.stampWave !== false, code: saved.stampCode !== false, del: saved.stampDel !== false };
      S.stamps = DEFAULT_STAMPS.filter((r) => on[r.what]).map((r) => Object.assign({}, r));
    }
    delete S.stampWave;
    delete S.stampCode;
    delete S.stampDel;
    draw();
    loadPrinters();
  });
})();
