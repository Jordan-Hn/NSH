// NetSuite Helper: Crown Supplier Portal labels (31/12/2026).
// Adds an Auto Print button next to the portal's own Print Labels, which is left alone. It gets
// the same Zebra label code (ZPL) the portal's button gets and sends it to the label printer
// (background.js, then autoprint/host.ps1). Every time the code is asked for, the portal numbers
// a new set (37 of 42...), so Print Again resends the same labels instead.
(function () {
  "use strict";
  const KEEP = "nshCrownLabels";
  const ask = (msg) =>
    new Promise((done) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => done(chrome.runtime.lastError ? null : r));
      } catch (e) {
        done(null); // the extension was reloaded: refresh the page
      }
    });

  // { po, labels, first, last, of, text } from the label code.
  function about(zpl) {
    const packs = [...zpl.matchAll(/\^FD\s*(\d+) of (\d+)\s*\^FS/g)].map((m) => [Number(m[1]), Number(m[2])]);
    const po = (/\^FDPO#:\s*\^FS\s*\^FT\d+,\d+\s*\^A[^^]*\^FD([^^]*)\^FS/.exec(zpl) || [])[1] || "";
    const n = packs.map((p) => p[0]);
    const x = { po: po.trim(), labels: packs.length, first: Math.min(...n), last: Math.max(...n), of: packs.length ? packs[0][1] : 0 };
    x.text = x.labels + (x.labels === 1 ? " label" : " labels") + (x.po ? " for order " + x.po : "") + (x.labels ? " (package " + (x.first === x.last ? x.first : x.first + " to " + x.last) + " of " + x.of + ")" : "");
    return x;
  }

  let box = null;
  let zpl = "";
  let busy = false;
  function show(text, bad, button) {
    if (!box) {
      box = document.createElement("div");
      box.id = "nsh-crown";
      box.style.cssText = "position:fixed;right:20px;bottom:20px;z-index:99999;max-width:360px;padding:14px 16px;background:#fff;color:#222;border:1px solid #999;border-left:5px solid #2e7d32;box-shadow:0 2px 10px rgba(0,0,0,.25);font:14px/1.45 Arial,sans-serif";
      document.body.appendChild(box);
    }
    box.style.borderLeftColor = bad ? "#b00020" : "#2e7d32";
    box.textContent = "";
    const p = document.createElement("div");
    p.style.whiteSpace = "pre-line";
    p.textContent = text;
    box.appendChild(p);
    if (!button) return;
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = button;
    b.style.cssText = "margin-top:10px;padding:5px 12px;cursor:pointer";
    b.onclick = () => send();
    box.appendChild(b);
  }
  async function send() {
    if (busy || !zpl) return;
    busy = true;
    const x = about(zpl);
    show("Sending " + x.text + "...");
    const r = await ask({ type: "nsh-print-zpl", zpl });
    busy = false;
    if (r && r.ok)
      show("Sent " + x.text + " to " + r.printer + "." + (x.first > 1 ? "\nThe portal started these at " + x.first + ". It counts on each time you get the labels, so use Print Again for another copy." : ""), false, "Print Again");
    else show("The labels didn't print: " + ((r && r.error) || "refresh this page, then click Try Again.") + "\nThey're kept here, so don't click Auto Print again.", true, "Try Again");
  }

  // All of it: starts and ends as label code, and every label that opens also closes.
  const whole = (t) => /^\^XA/.test(t) && /\^XZ$/.test(t) && t.split("^XA").length === t.split("^XZ").length;

  // The portal's reply as plain label code: it's written for a web page, so it can have <br> line
  // breaks and the like in it (31/12/2026: those got a good reply turned down).
  const CHARS = { lt: "<", gt: ">", amp: "&", quot: '"', nbsp: " ", apos: "'" };
  function plain(text) {
    let t = String(text || "").trim();
    if (/^"/.test(t)) {
      try {
        t = String(JSON.parse(t));
      } catch (e) {}
    }
    t = t
      .replace(/<br\s*\/?>|<\/(p|div|li|tr|pre)\s*>/gi, "\n")
      .replace(/<\/?[a-z!][^<>]*>/gi, "")
      .replace(/&(#\d+|[a-z]+);/gi, (m, c) => (c[0] === "#" ? String.fromCharCode(+c.slice(1)) : CHARS[c.toLowerCase()] || m))
      .replace(/\u00a0/g, " ");
    const a = t.indexOf("^XA");
    const z = t.lastIndexOf("^XZ");
    // Anything after the last ^XZ means it was cut off part way: leave it on, so it's turned down.
    return a >= 0 && z > a && !t.slice(z + 3).trim() ? t.slice(a, z + 3) : t.trim();
  }

  // Asks the portal for the label code, the way its own button does.
  async function getCode() {
    const id = new URLSearchParams(location.search).get("orderId");
    if (!id) throw new Error("this page has no order. Open it from Orders again");
    const res = await fetch("/SupplierPortal/PrintLabels/GetZPL?orderId=" + encodeURIComponent(id) + "&_=" + Date.now(), { credentials: "same-origin", cache: "no-store", headers: { "X-Requested-With": "XMLHttpRequest" } });
    const raw = await res.text();
    try {
      localStorage.setItem("nshCrownReply", JSON.stringify({ at: Date.now(), status: res.status, order: id, raw: raw.slice(0, 400000) })); // to look at if it's turned down
    } catch (e) {}
    const t = plain(raw);
    if (!res.ok || !whole(t)) throw new Error(/^Error/.test(t) ? "the portal says: " + t.slice(0, 200) : "the portal didn't send label code. Check you're still logged in");
    return t;
  }
  async function start(btn) {
    if (busy) return;
    busy = true;
    btn.disabled = true;
    show("Getting the labels...");
    let got = "";
    try {
      got = await getCode();
    } catch (e) {
      show("No labels were sent: " + e.message + ".", true, zpl ? "Print Again" : "");
    }
    busy = false;
    if (got) {
      zpl = got;
      try {
        sessionStorage.setItem(KEEP, JSON.stringify({ at: location.href, zpl }));
      } catch (e) {}
      await send();
    }
    btn.disabled = false;
  }

  if (typeof window.__nshCrownTest === "function") window.__nshCrownTest({ about, whole, plain });
  ask({ type: "nsh-switch-check" }).then((r) => {
    const theirs = document.querySelector("#printLabelButton");
    if (!r || r.off || !theirs || document.querySelector("#nsh-crown-print")) return;
    const btn = document.createElement("button");
    btn.id = "nsh-crown-print";
    btn.type = "button";
    btn.className = "k-button";
    btn.textContent = "Auto Print";
    btn.title = "Send the labels straight to the label printer";
    btn.style.marginLeft = "8px";
    btn.onclick = () => start(btn);
    theirs.insertAdjacentElement("afterend", btn);
    try {
      const k = JSON.parse(sessionStorage.getItem(KEEP) || "null");
      if (!k || k.at !== location.href) return;
      zpl = k.zpl;
      show("Last labels here: " + about(zpl).text + ".", false, "Print Again");
    } catch (e) {}
  });
})();
