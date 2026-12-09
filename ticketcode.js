// NetSuite Helper: the code stamped on a corporate picking ticket (VIC, ST, FW, PU...),
// shared by Bulk Waves and Bulk Print (7/12/2026), and the COURIER in copied tracker rows
// (8/12/2026), so they never disagree. Lends window.nshTicketCode only.
//
// For an SO with no courier pasted, in this order:
//   0. delivered to our own warehouse = a pickup, whatever else the order says (9/12/2026).
//   1. the order's Ship Via, when it names a courier. Most orders only have a price there
//      ("$32 Freight", "No charge"), which says nothing about the courier.
//   2. what the customer's past shipments mostly went on. Samples accounts send to all sorts of
//      people, so only their shipments to the same postcode count (9/12/2026).
//   3. Chill, so the ship-to state.
// Whenever that comes out as Chill but Chill doesn't deliver to the address, it's the
// customer's usual other courier (e.g. PU), else ST.

(function () {
  "use strict";
  try {
    if (localStorage.getItem("nshOff") === "1") return;
  } catch (e) {}
  const SET = (() => {
    try {
      return JSON.parse(localStorage.getItem("nshSettings") || "{}") || {};
    } catch (e) {
      return {};
    }
  })();
  const setting = (k, d) => (SET[k] === undefined ? d : SET[k]);
  // The page the look-ups run on: Ship Orders lends its own, as each page only allows so many.
  let nw = window;
  const col = (n, s) => new nw.nlobjSearchColumn(n, null, s || null);
  const anyIs = (field, values) => values.reduce((a, v) => a.concat(a.length ? ["OR"] : [], [[field, "is", v]]), []);

  // ---------- Ship Via ----------
  // "CHILL", "ST", "FW", "PU", an own courier's code from Settings, or "" (a price, Custom...).
  function viaCode(id, name) {
    const n = String(name || "").trim();
    if (/chill/i.test(n)) return "CHILL";
    if (/star\s*track/i.test(n)) return "ST";
    if (/freeway/i.test(n)) return "FW";
    if (/click|pick\s*up/i.test(n)) return "PU";
    if (!n || /^(\$|no charge|custom$)/i.test(n)) return "";
    return methodCodes()[String(id || "")] || "";
  }

  // ---------- past shipments (4/12/2026) ----------
  const GUESS_DEFAULT_COURIERS = [
    { codes: "CHILL", method: "58051" },
    { codes: "STE", method: "66829" },
    { codes: "STP", method: "66831" },
    { codes: "FW", method: "74678", steps: [{ method: "74679" }], pallet: "74679" },
    { codes: "PICKUP", method: "28953" },
  ];
  const TICKET_CODE = { CHILL: "CHILL", STE: "ST", STP: "ST", ST: "ST", FW: "FW", FREEWAY: "FW", PICKUP: "PU", PU: "PU", "PICK UP": "PU" };
  function methodCodes() {
    const out = {};
    const list = setting("couriers", null) || GUESS_DEFAULT_COURIERS;
    list.forEach((c) => {
      if (!c || !c.method) return;
      const first = String(c.codes || "").split(",")[0].trim().toUpperCase();
      if (!first) return;
      const code = TICKET_CODE[first] || first;
      [c.method, c.pallet, c.big].concat((c.steps || []).map((s) => s && s.method)).forEach((m) => {
        if (m && !out[String(m)]) out[String(m)] = code;
      });
    });
    return out;
  }
  // Recent shipments count more (5/12/2026: older ones may be an old delivery method):
  // each one's weight halves every waveGuessRecent days (0 = all count the same). And the
  // customer's shipments to this order's postcode come first when there are enough of them
  // (some customers have several addresses; postcode, not the street, as street lines get
  // fixed by hand when they break the couriers).
  function pickGuess(list, opts) {
    const o = opts || {};
    const minN = o.minN || 1;
    const half = o.half || 0;
    const now = o.now || Date.now();
    const zip = String(o.zip || "").trim();
    const here = zip ? list.filter((x) => String(x.zip || "").trim() === zip) : [];
    const pool = o.samePlace !== false && here.length >= minN ? here : list;
    const score = {};
    const count = {};
    pool.forEach((x) => {
      if (!x.code) return;
      const age = Math.max(0, (now - (x.day || now)) / 86400000);
      const w = half ? Math.pow(0.5, age / half) : 1;
      score[x.code] = (score[x.code] || 0) + w;
      count[x.code] = (count[x.code] || 0) + 1;
    });
    const best = Object.keys(score).sort((a, b) => score[b] - score[a] || count[b] - count[a])[0];
    if (!best || count[best] < minN) return null;
    return { code: best, n: count[best], of: pool.length, place: pool === here };
  }
  // StarTrack's two tracker codes, "" for anything else.
  const stType = (name) => (!/star\s*track/i.test(String(name || "")) ? "" : /road express/i.test(name) ? "STE" : "STP");
  // { customer: [{ code (CHILL kept as is), day, zip, st }] }
  // Shipped as Custom with no consignment = a pickup, the same as Click & Collect (8/12/2026).
  function history(ents) {
    const hist = {};
    const months = Math.min(36, Math.max(1, Number(setting("waveGuessMonths", 12)) || 12));
    const byMethod = methodCodes();
    for (let i = 0; i < ents.length; i += 10) {
      (nw.nlapiSearchRecord(
        "itemfulfillment",
        null,
        [["entity", "anyof", ents.slice(i, i + 10)], "AND", ["mainline", "is", "T"], "AND", ["trandate", "onorafter", "daysago" + Math.round(months * 30.4)], "AND", ["shipmethod", "noneof", "@NONE@"]],
        [col("entity"), col("shipmethod"), col("trandate").setSort(true), col("shipzip"), col("statusref"), col("custbodyrsc_freight_carrier_consid")]
      ) || []).forEach((r) => {
        const e = r.getValue("entity");
        if (!e) return;
        const d = nw.nlapiStringToDate ? nw.nlapiStringToDate(r.getValue("trandate")) : null;
        const name = String(r.getText("shipmethod") || "").trim();
        const pickup = /^custom$/i.test(name) && r.getValue("statusref") === "shipped" && !r.getValue("custbodyrsc_freight_carrier_consid");
        (hist[e] = hist[e] || []).push({ code: byMethod[r.getValue("shipmethod")] || (pickup ? "PU" : ""), day: d ? d.getTime() : 0, zip: r.getValue("shipzip") || "", st: stType(name), samples: /^samples\b/i.test(r.getText("entity") || "") });
      });
    }
    return hist;
  }

  // ---------- where Chill delivers ----------
  // Ready Freight's Chill list, as Ship Orders checks it: the postcode is on the list, or the
  // suburb is in the same state (Ship Orders then uses that suburb's postcode, e.g. 3001 -> 3000).
  const CHILL_TYPE = "customrecordrsc_freight_sortcode_chill";
  const CHILL_SUBURB = "custrecordrsc_freight_sort_chi_suburb";
  const CHILL_STATE = "custrecordrsc_freight_sort_chi_state";
  const CHILL_POSTCODE = "custrecordrsc_freight_sort_chi_postcode";
  const WORD_FIX = { SAINT: "ST", MT: "MOUNT", PT: "POINT", STH: "SOUTH", NTH: "NORTH", HTS: "HEIGHTS", PK: "PARK" }; // as ship.js
  const suburbKey = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter(Boolean).map((x) => WORD_FIX[x] || x).join(" ");
  const sameState = (a, b) => !a || !b || (a === "ACT" ? "NSW" : a) === (b === "ACT" ? "NSW" : b);
  // The orders Chill can't deliver: { order: true }. No suburb or no postcode = can't tell, left out.
  function noChill(list) {
    const out = {};
    const known = list.filter((x) => suburbKey(x.city) && String(x.zip || "").trim());
    const zips = [...new Set(known.map((x) => String(x.zip).trim()))];
    const onList = new Set();
    for (let i = 0; i < zips.length; i += 40)
      (nw.nlapiSearchRecord(CHILL_TYPE, null, [anyIs(CHILL_POSTCODE, zips.slice(i, i + 40))], [col(CHILL_POSTCODE, "group")]) || []).forEach((r) => onList.add(String(r.getValue(CHILL_POSTCODE, null, "group")).trim()));
    const left = known.filter((x) => !onList.has(String(x.zip).trim()));
    const names = [...new Set(left.reduce((a, x) => a.concat(String(x.city).trim().toUpperCase(), suburbKey(x.city)), []))];
    const places = [];
    for (let i = 0; i < names.length; i += 40)
      (nw.nlapiSearchRecord(CHILL_TYPE, null, [anyIs(CHILL_SUBURB, names.slice(i, i + 40))], [col(CHILL_SUBURB, "group"), col(CHILL_STATE, "group")]) || []).forEach((r) =>
        places.push({ key: suburbKey(r.getValue(CHILL_SUBURB, null, "group")), state: String(r.getValue(CHILL_STATE, null, "group") || "").toUpperCase() })
      );
    left.forEach((x) => {
      if (!places.some((p) => p.key === suburbKey(x.city) && sameState(p.state, x.state))) out[x.order] = true;
    });
    return out;
  }

  // ---------- our own warehouse (9/12/2026) ----------
  // Its address is read from NetSuite's location records (KBH Warehouse and Online), once per page.
  // An order matches on the street, a number in the warehouse's range (e.g. 20, 26, 20-26, 20/26)
  // and the postcode or the suburb, as either one can be typed wrong.
  const OWN_PLACES = ["377", "212"];
  const STREET = /(\d+)(?:\s*[-\/\u2013]\s*(\d+))?\s*,?\s+([a-z']+)\s+(?:road|rd|street|st|avenue|ave|drive|dr|lane|way|court|ct|place|pl|parade|pde|highway|hwy|crescent|cres)\b/i;
  let places = null;
  function ownPlaces() {
    if (places) return places;
    const found = [];
    (nw.nlapiSearchRecord("location", null, [["internalid", "anyof", OWN_PLACES]], [col("address1"), col("address2"), col("city"), col("zip")]) || []).forEach((r) => {
      const m = STREET.exec((r.getValue("address1") || "") + "\n" + (r.getValue("address2") || ""));
      if (m) found.push({ from: Number(m[1]), to: Number(m[2] || m[1]), street: new RegExp("(\\d+)\\s*,?\\s+" + m[3] + "\\b", "i"), city: suburbKey(r.getValue("city")), zip: String(r.getValue("zip") || "").trim() });
    });
    return (places = found);
  }
  // x = { address (the whole ship-to), city, zip }. Can't look it up = false, so nothing changes.
  function atWarehouse(x) {
    if (!x || !x.address) return false;
    try {
      return ownPlaces().some((p) => {
        const m = p.street.exec(x.address);
        if (!m || Number(m[1]) < p.from || Number(m[1]) > p.to) return false;
        return (!!p.zip && String(x.zip || "").trim() === p.zip) || (!!p.city && suburbKey(x.city) === p.city);
      });
    } catch (e) {
      places = [];
      console.warn("[NetSuite Helper] ticket code: warehouse address skipped", e);
      return false;
    }
  }

  // list = [{ order, entity, state (VIC...), city, zip, address, via (id), viaName }]
  // -> { order: { code (CHILL, ST, FW, PU...), from, st } }
  // A look-up that fails is skipped, so it falls back to the next best thing.
  function decide(all) {
    const out = {};
    if (!all.length || typeof nw.nlapiSearchRecord !== "function") return out;
    const list = all.filter((x) => !atWarehouse(x));
    all.forEach((x) => !list.includes(x) && (out[x.order] = { code: "PU", from: "warehouse" }));
    if (!list.length) return out;
    const attempt = (what, fn) => {
      try {
        return fn();
      } catch (e) {
        console.warn("[NetSuite Helper] ticket code: " + what + " skipped", e);
        return {};
      }
    };
    const via = {};
    list.forEach((x) => (via[x.order] = viaCode(x.via, x.viaName)));
    const opts = {
      minN: Math.max(1, Number(setting("waveGuessMin", 2)) || 2),
      half: Math.max(0, Number(setting("waveGuessRecent", 90)) || 0),
      samePlace: setting("waveGuessPlace", true) !== false,
    };
    // Ship Via settles it, unless it's Chill: the address might need the usual other courier.
    const ask = list.filter((x) => x.entity && (!via[x.order] || via[x.order] === "CHILL"));
    const hist = setting("waveGuess", true) && ask.length ? attempt("past shipments", () => history([...new Set(ask.map((x) => x.entity))])) : {};
    const pastOf = (x) => {
      const zip = String(x.zip || "").trim();
      return (hist[x.entity] || []).filter((h) => !h.samples || (zip && String(h.zip).trim() === zip));
    };
    const pick = {};
    list.forEach((x) => {
      const g = via[x.order] ? null : pickGuess(pastOf(x), Object.assign({ zip: x.zip }, opts));
      pick[x.order] = via[x.order] ? { code: via[x.order], from: "via" } : g ? { code: g.code, from: "past" } : { code: "CHILL", from: "state" };
    });
    const chilled = list.filter((x) => pick[x.order].code === "CHILL");
    const cant = chilled.length ? attempt("Chill's list", () => noChill(chilled)) : {};
    list.forEach((x) => {
      let p = pick[x.order];
      if (cant[x.order]) {
        const other = pickGuess(pastOf(x).filter((h) => h.code !== "CHILL"), Object.assign({ zip: x.zip }, opts));
        p = { code: other ? other.code : "ST", from: "nochill" };
      }
      out[x.order] = p;
      if (p.code !== "ST") return;
      // Which StarTrack: Ship Via's, else the customer's usual one, else Road Express.
      const past = (hist[x.entity] || []).filter((h) => h.st).map((h) => ({ code: h.st, day: h.day, zip: h.zip }));
      p.st = stType(x.viaName) || (pickGuess(past, { half: opts.half }) || {}).code || "STE";
    });
    return out;
  }
  // The code stamped on a ticket: Chill is the state. { order: { code, from } }
  function codes(list) {
    const got = decide(list);
    const out = {};
    list.forEach((x) => {
      const p = got[x.order];
      const code = p && (p.code === "CHILL" ? x.state || "" : p.code);
      if (code) out[x.order] = { code, from: p.from };
    });
    return out;
  }
  // The tracker's COURIER for the same pick: { order: "CHILL" | "STE" | "STP" | "FW" | "PICKUP" | own code }
  function couriers(list, page) {
    let got;
    try {
      nw = page || window;
      got = decide(list);
    } finally {
      nw = window;
    }
    const out = {};
    Object.keys(got).forEach((o) => (out[o] = got[o].code === "PU" ? "PICKUP" : got[o].code === "ST" ? got[o].st : got[o].code));
    return out;
  }

  window.nshTicketCode = { codes, couriers, pickGuess, methodCodes, viaCode, atWarehouse };
})();
