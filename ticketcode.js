// NetSuite Helper: the code stamped on a corporate picking ticket (VIC, ST, FW, PU...),
// shared by Bulk Waves and Bulk Print (7/12/2026), and the COURIER in copied tracker rows
// (8/12/2026), so they never disagree. Lends window.nshTicketCode only.
//
// For an SO with no courier pasted, in this order:
//   0. delivered to our own warehouse = a pickup, whatever else the order says (9/12/2026),
//      and so is a ship-to that says so, e.g. "Pick-up" or "Click & Collect" (11/12/2026).
//   1. the order's Ship Via, when it names a courier. Most orders only have a price there
//      ("$32 Freight", "No charge"), which says nothing about the courier.
//   1b. the order's memo, when it asks for a pickup or StarTrack (23/12/2026); see readMemo.
//   2. what the customer's past shipments mostly went on. Samples accounts send to all sorts of
//      people, so only their shipments to the same postcode count (9/12/2026).
//   3. Chill, so the ship-to state. A state that disagrees with the suburb and postcode is
//      put right first (10/12/2026), as Ship Orders does.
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

  // NetSuite lets each page do only about 100 lookups until it's refreshed (1000 units, 10 each).
  // Wave Creation and Ticket Printing did them all on their own page and ran out ("Script Execution
  // Usage Limit Exceeded" when sending tickets, 30/12/2026). As in Ship Orders and orders.js, a
  // hidden NetSuite page takes over when it runs low: await room(units) before a batch of lookups,
  // and page() is the one to use (columns have to be made in the same page).
  let spare = null; // { frame, w }
  let spareComing = null;
  const unitsLeft = (w) => {
    try {
      return Number(w.nlapiGetContext().getRemainingUsage());
    } catch (e) {
      return w === window ? 1000 : 0; // can't tell: use this page, as before
    }
  };
  const page = () => (spare && unitsLeft(spare.w) > unitsLeft(window) ? spare.w : window);
  function room(units) {
    if (unitsLeft(page()) >= Math.min(900, units)) return Promise.resolve();
    if (!spareComing)
      spareComing = loadSpare().catch(() => {}).then(() => {
        spareComing = null;
      });
    return spareComing;
  }
  async function loadSpare() {
    const frame = document.createElement("iframe");
    const stamp = "nshlookups=" + Date.now();
    frame.style.display = "none";
    frame.src = "/app/common/search/search.nl?searchtype=Transaction&" + stamp;
    document.body.appendChild(frame);
    for (let i = 0; i < 240; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const w = frame.contentWindow;
        if (!w.location.search.includes(stamp) || w.document.readyState !== "complete" || !w.nlapiSearchRecord || !(unitsLeft(w) > 0)) continue;
        const old = spare;
        spare = { frame, w };
        if (old) old.frame.remove();
        return;
      } catch (e) {}
    }
    frame.remove();
  }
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
    const all = Object.values(score).reduce((a, b) => a + b, 0);
    return { code: best, n: count[best], of: pool.length, place: pool === here, share: all ? score[best] / all : 1 };
  }
  // StarTrack's two tracker codes, "" for anything else.
  const stType = (name) => (!/star\s*track/i.test(String(name || "")) ? "" : /road express/i.test(name) ? "STE" : "STP");
  // { customer: [{ code (CHILL kept as is), day, zip, st }] }
  // Shipped as Custom says nothing (24/12/2026): it can be a joined order, one booked by hand, an
  // Online fulfilment or a pickup, so it never counts. It counted as a pickup from 8/12/2026; on
  // real orders that made 35 wrong pickups in 616, and 5 without it.
  function history(ents) {
    const hist = {};
    const months = Math.min(36, Math.max(1, Number(setting("waveGuessMonths", 12)) || 12));
    const byMethod = methodCodes();
    for (let i = 0; i < ents.length; i += 10) {
      (nw.nlapiSearchRecord(
        "itemfulfillment",
        null,
        [["entity", "anyof", ents.slice(i, i + 10)], "AND", ["mainline", "is", "T"], "AND", ["trandate", "onorafter", "daysago" + Math.round(months * 30.4)], "AND", ["shipmethod", "noneof", "@NONE@"]],
        [col("entity"), col("shipmethod"), col("trandate").setSort(true), col("shipzip"), col("statusref")]
      ) || []).forEach((r) => {
        const e = r.getValue("entity");
        if (!e) return;
        const d = nw.nlapiStringToDate ? nw.nlapiStringToDate(r.getValue("trandate")) : null;
        const name = String(r.getText("shipmethod") || "").trim();
        (hist[e] = hist[e] || []).push({ code: /^custom$/i.test(name) ? "" : byMethod[r.getValue("shipmethod")] || "", day: d ? d.getTime() : 0, zip: r.getValue("shipzip") || "", st: stType(name), custom: /^custom$/i.test(name) && r.getValue("statusref") === "shipped", samples: /^samples\b/i.test(r.getText("entity") || "") });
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

  // ---------- a state typed wrong (10/12/2026) ----------
  // As Ship Orders does it: the state and the postcode disagree, and the suburb goes with that
  // postcode on Chill's list, so the state is the mistake (e.g. North Sydney VIC 2060 is NSW).
  // list = [{ order, state, city, zip }] -> { order: right state }. Anything unclear is left out.
  const STATE_NAMES = {
    VICTORIA: "VIC", "NEW SOUTH WALES": "NSW", QUEENSLAND: "QLD", "WESTERN AUSTRALIA": "WA", "SOUTH AUSTRALIA": "SA",
    TASMANIA: "TAS", "AUSTRALIAN CAPITAL TERRITORY": "ACT", "NORTHERN TERRITORY": "NT",
  };
  const STATE_LIST = ["VIC", "NSW", "QLD", "WA", "SA", "TAS", "ACT", "NT"];
  const codeOf = (s) => {
    const up = String(s || "").trim().toUpperCase();
    return STATE_LIST.includes(up) ? up : STATE_NAMES[up] || "";
  };
  function zipState(zip) {
    const z = String(zip || "").trim();
    if (!/^\d{3,4}$/.test(z)) return "";
    const n = Number(z);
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
  function rightStates(list, page) {
    const out = {};
    const was = nw;
    if (page) nw = page;
    try {
      const odd = (list || []).filter((x) => {
        const s = codeOf(x.state);
        const z = zipState(x.zip);
        return s && z && !sameState(s, z) && suburbKey(x.city);
      });
      if (!odd.length || typeof nw.nlapiSearchRecord !== "function") return out;
      const zips = [...new Set(odd.map((x) => String(x.zip).trim()))];
      const rows = [];
      for (let i = 0; i < zips.length; i += 40)
        (nw.nlapiSearchRecord(CHILL_TYPE, null, [anyIs(CHILL_POSTCODE, zips.slice(i, i + 40))], [col(CHILL_SUBURB, "group"), col(CHILL_STATE, "group"), col(CHILL_POSTCODE, "group")]) || []).forEach((r) =>
          rows.push({ key: suburbKey(r.getValue(CHILL_SUBURB, null, "group")), state: codeOf(r.getValue(CHILL_STATE, null, "group")), zip: String(r.getValue(CHILL_POSTCODE, null, "group")).trim() })
        );
      odd.forEach((x) => {
        const z = zipState(x.zip);
        const pair = rows.filter((r) => r.zip === String(x.zip).trim() && r.key === suburbKey(x.city));
        if (pair.length && pair.every((r) => r.state === z)) out[x.order] = z;
      });
    } catch (e) {
      console.warn("[NetSuite Helper] state check skipped", e);
    } finally {
      nw = was;
    }
    return out;
  }
  // The same list with the right states in (new objects; the caller's are left alone).
  function withRightStates(list) {
    const fix = rightStates(list);
    return list.map((x) => (fix[x.order] ? Object.assign({}, x, { state: fix[x.order], stateWas: x.state }) : x));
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

  // The ship-to says it's a pickup (11/12/2026): "Shop name - Pick-up", "Click & Collect",
  // "Self collection", "Collect from warehouse", "DHL for collection". Pick up only counts at
  // the start of a line or after a dash, bracket or colon, so a surname like Pickup doesn't.
  // Aus Post's "Parcel Collect" isn't one of these.
  const PICKUP_WORDS = [
    /(?:^|[-\u2013(\/:,|]\s*)pick[\s-]?up\b/im,
    /\bclick\s*(?:&(?:amp;)?|and|n)\s*collect\b/i,
    /\bself[\s-]?collect/i,
    /\bcustomer\s+collect/i,
    /\bcollect(?:ed)?\s+from\s+(?:the\s+)?(?:warehouse|kkb|koko)\b/i,
    /\bfor\s+collection\b/i,
    /\bto\s+be\s+collected\b/i,
  ];
  function saysPickup(x) {
    const a = String((x && x.address) || "");
    return !!a && PICKUP_WORDS.some((re) => re.test(a));
  }

  // ---------- the order's memo (23/12/2026) ----------
  // Checked against how two years of orders really shipped, where Ship Via didn't say. Pickup:
  // right 48 of 48 and, on the year the rules weren't written from, 41 of 42 (14 without it).
  // StarTrack: 11 of 13, but only 8 of 20 on the other year, so it's picked and always said on
  // the Check List. Chill and Freeway had too few to go on, so they only warn (act = false).
  // Customer notes were tried and left out: many are out of date (85 of 98 right without, 65 with).
  // A bare "ST" has to be asked for ("via ST", "ST express"), as it's also Street and Saint.
  const MEMO_ST = /star\s*track|\bstp\b|\bste\b|\b(?:via|with|w\/|ship|send|sent|shipped)\s+st\b(?!\s*(?:kilda|james|john|leonards|marys|peters|lucia|helena|ives|georges|albans)\b)|\bst\s+(?:over\s*night|express|road\s+express|premium|shipping|only|please|pls)\b|\b(?:express|over\s*night)\s*-?\s*st\b|^st$/i;
  const MEMO_PU = /\bpick(?:ed)?[\s-]*up\b|\bclick\s*(?:&|and|n)?\s*collect\b|\bto\s+(?:be\s+)?collect(?:ed)?\b|\bself[\s-]?collect/i;
  const MEMO_NIGHT = /\bover\s*night\b|\bnext\s*day\b/i;
  const MEMO_NO_CHILL = /\b(?:no|not|never|don'?t|cannot|can'?t)\s+(?:be\s+)?(?:send|sent|ship|shipped|use|go)?\s*(?:via|with|by|on)?\s*chill\b|\bchill\b[^.]{0,20}?\b(?:does\s*n[o']?t|doesn'?t|do\s+not|cannot|can'?t|won'?t|will\s+not)\s+(?:service|deliver|go)/i;
  // -> { code, st, multi, noChill, act, words } or null
  function readMemo(text) {
    const s = String(text || "").replace(/&amp;/gi, "&").replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim();
    if (!s || /\btest\s+order\b/i.test(s)) return null;
    // Multidrops go out on other orders: the courier in their memo isn't this order's.
    if (/\bmulti[\s-]*drop/i.test(s)) return { multi: true, act: true, words: "MULTIDROP" };
    if (/\bdhl\b|\baus(?:tralia)?\s*post\b/i.test(s)) return null;
    const st = MEMO_ST.test(s);
    if (!st && MEMO_PU.test(s)) return { code: "PU", act: true, words: "a pickup" };
    if (st || MEMO_NIGHT.test(s)) {
      const night = MEMO_NIGHT.test(s) && !/\bnot\s+(?:over\s*night|next\s*day)\b/i.test(s);
      const type = night ? "STP" : /\broad\s*express\b|\bste\b/i.test(s) ? "STE" : /\bpremium\b|\bstp\b/i.test(s) ? "STP" : /\bexpress\b/i.test(s) ? "STE" : "";
      return { code: "ST", st: type, night, act: true, words: night ? "StarTrack overnight" : "StarTrack" };
    }
    if (/\bfreeway\b/i.test(s)) return { code: "FW", act: false, words: "Freeway" };
    if (MEMO_NO_CHILL.test(s)) return { noChill: true, act: false, words: "no Chill" };
    if (/\bchill\b/i.test(s) && !/\bnot\s+require\s+chill|\brequires?\s+no\s+chill/i.test(s)) return { code: "CHILL", act: false, words: "Chill" };
    return null;
  }
  // { order: what its memo asks for }
  function memos(list) {
    const out = {};
    const sos = [...new Set(list.map((x) => String(x.order || "").toUpperCase()).filter((o) => /^SO\d+$/.test(o)))];
    for (let i = 0; i < sos.length; i += 100)
      (nw.nlapiSearchRecord("salesorder", null, [anyIs("tranid", sos.slice(i, i + 100)), "AND", ["mainline", "is", "T"], "AND", ["memo", "isnotempty", ""]], [col("tranid"), col("memo")]) || []).forEach((r) => {
        const m = readMemo(r.getValue("memo"));
        if (m) out[String(r.getValue("tranid")).toUpperCase()] = m;
      });
    return out;
  }
  // Said on the Check List: StarTrack came from the memo, or the memo asks for something else
  // than what was picked. "" = fine.
  function memoSay(m, p) {
    if (!m || m.multi) return "";
    if (p.from === "memo" && p.code === "ST") return m.words + " picked from the memo";
    const off = m.noChill ? p.code === "CHILL" : m.code !== p.code || (m.night && p.st === "STE");
    return off ? "Memo asks for " + m.words : "";
  }

  // list = [{ order, entity, state (VIC...), city, zip, address, via (id), viaName }]
  // -> { order: { code (CHILL, ST, FW, PU...), from, st, multi, say } }
  // A look-up that fails is skipped, so it falls back to the next best thing.
  function decide(all) {
    const out = {};
    if (!all.length || typeof nw.nlapiSearchRecord !== "function") return out;
    const list = all.filter((x) => {
      const why = atWarehouse(x) ? "warehouse" : saysPickup(x) ? "words" : "";
      if (why) out[x.order] = { code: "PU", from: why };
      return !why;
    });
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
    const memo = setting("waveGuess", true) ? attempt("memos", () => memos(list)) : {};
    // Ship Via settles it, unless it's Chill: the address might need the usual other courier.
    const ask = list.filter((x) => x.entity && (!via[x.order] || via[x.order] === "CHILL"));
    const hist = setting("waveGuess", true) && ask.length ? attempt("past shipments", () => history([...new Set(ask.map((x) => x.entity))])) : {};
    const pastOf = (x) => {
      const zip = String(x.zip || "").trim();
      return (hist[x.entity] || []).filter((h) => !h.samples || (zip && String(h.zip).trim() === zip));
    };
    // How sure a pick from past shipments is (24/12/2026). On real orders it was right about 95% of
    // the time when 80% or more went one way, and about half to 80% below that.
    const unsure = (x, g) => {
      if (g) return g.share < 0.8 ? "Check the courier, past orders vary" : "";
      return pastOf(x).filter((h) => h.custom).length >= opts.minN ? "Check the courier, past orders were Custom" : "";
    };
    const pick = {};
    list.forEach((x) => {
      const m = memo[x.order];
      const asked = !via[x.order] && m && m.act && m.code;
      const g = via[x.order] || asked ? null : pickGuess(pastOf(x), Object.assign({ zip: x.zip }, opts));
      pick[x.order] = via[x.order] ? { code: via[x.order], from: "via" } : asked ? { code: m.code, from: "memo" } : g ? { code: g.code, from: "past" } : { code: "CHILL", from: "state" };
      if (!via[x.order] && !asked) pick[x.order].unsure = unsure(x, g);
    });
    const chilled = list.filter((x) => pick[x.order].code === "CHILL");
    const cant = chilled.length ? attempt("Chill's list", () => noChill(chilled)) : {};
    list.forEach((x) => {
      let p = pick[x.order];
      if (cant[x.order]) {
        const other = pickGuess(pastOf(x).filter((h) => h.code !== "CHILL"), Object.assign({ zip: x.zip }, opts));
        p = { code: other ? other.code : "ST", from: "nochill", unsure: unsure(x, other) };
      }
      out[x.order] = p;
      const m = memo[x.order];
      if (m && m.multi) p.multi = true;
      if (p.code === "ST") {
        // Which StarTrack: Ship Via's, else the memo's, else the customer's usual one, else Road Express.
        const past = (hist[x.entity] || []).filter((h) => h.st).map((h) => ({ code: h.st, day: h.day, zip: h.zip }));
        p.st = stType(x.viaName) || (m && m.st) || (pickGuess(past, { half: opts.half }) || {}).code || "STE";
      }
      p.say = [memoSay(m, p), m && m.multi ? "" : p.unsure].filter(Boolean).join("; ");
    });
    return out;
  }
  // The code stamped on a ticket: Chill is the state. { order: { code, from } }
  function codes(list) {
    let got;
    try {
      nw = page();
      list = withRightStates(list);
      got = decide(list);
    } finally {
      nw = window;
    }
    const out = {};
    list.forEach((x) => {
      const p = got[x.order];
      // A corrected state goes on the ticket the way the tools write states (ACT as NSW).
      const state = x.stateWas ? (x.state === "ACT" ? "NSW" : x.state) : x.state;
      const code = p && (p.multi ? "MULTIDROP" : p.code === "CHILL" ? state || "" : p.code);
      if (code) out[x.order] = { code, from: p.multi ? "memo" : p.from, say: p.say || "" };
    });
    return out;
  }
  // The tracker's COURIER for the same pick: { order: "CHILL" | "STE" | "STP" | "FW" | "PICKUP" | own code }
  // says (optional) is filled with { order: note } where the memo disagrees or the pick is unsure.
  function couriers(list, page, says) {
    let got;
    try {
      nw = page || window;
      got = decide(withRightStates(list));
    } finally {
      nw = window;
    }
    const out = {};
    if (says) Object.keys(got).forEach((o) => got[o].say && (says[o] = got[o].say));
    Object.keys(got).forEach((o) => (out[o] = got[o].code === "PU" ? "PICKUP" : got[o].code === "ST" ? got[o].st : got[o].code));
    return out;
  }

  // Which orders have had their picking ticket printed, when and by whom (30/12/2026).
  // ids = { order: internal id }. Returns { order: { when, who } } for the printed ones only.
  // The mark only works as a filter; when and who come from the order's System Notes. Those are
  // read whole and picked over here: filtering them by old or new value hangs NetSuite.
  function printedTickets(ids) {
    const out = {};
    const byId = {};
    Object.keys(ids).forEach((o) => (byId[ids[o]] = o));
    const col = (n, j) => new (page().nlobjSearchColumn)(n, j || null);
    const all = Object.keys(byId);
    for (let i = 0; i < all.length; i += 50)
      (page().nlapiSearchRecord("transaction", null, [["internalid", "anyof", all.slice(i, i + 50)], "AND", ["mainline", "is", "T"], "AND", ["printedpickingticket", "is", "T"]], [col("tranid")]) || []).forEach((r) => {
        if (byId[r.getId()]) out[byId[r.getId()]] = { when: "", who: "" };
      });
    // 1000 rows a search at most: a full answer = ask again in halves.
    const notes = (some) => {
      const res = page().nlapiSearchRecord("transaction", null, [["internalid", "anyof", some], "AND", ["mainline", "is", "T"], "AND", ["systemnotes.type", "is", "F"]], [col("field", "systemnotes"), col("date", "systemnotes"), col("name", "systemnotes"), col("newvalue", "systemnotes")]) || [];
      if (res.length < 1000 || some.length < 2) return res;
      const half = some.length >> 1;
      return notes(some.slice(0, half)).concat(notes(some.slice(half)));
    };
    const done = Object.keys(out).map((o) => String(ids[o]));
    try {
      for (let i = 0; i < done.length; i += 25)
        notes(done.slice(i, i + 25)).forEach((r) => {
          const o = byId[r.getId()];
          if (!out[o] || r.getValue("field", "systemnotes") !== "printedpickingticket" || r.getValue("newvalue", "systemnotes") !== "T") return;
          out[o] = { when: r.getValue("date", "systemnotes") || "", who: String(r.getText("name", "systemnotes") || "").replace(/ [A-Z] /, " ") };
        });
    } catch (e) {
      console.warn("[NetSuite Helper] when the tickets were printed: not read", e);
    }
    return out;
  }
  // "24/12/2026 8:40 AM, First Last", or just "Yes" when only the mark is known.
  const printedText = (p) => (p ? [p.when, p.who].filter(Boolean).join(", ") || "Yes" : "");

  window.nshTicketCode = { page, room, printedTickets, printedText, codes, couriers, pickGuess, methodCodes, viaCode, atWarehouse, saysPickup, rightStates, readMemo };
})();
