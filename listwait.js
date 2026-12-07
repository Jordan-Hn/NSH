// NetSuite Helper: the Pending Picking page (7/12/2026) is drawn on a saved search's results
// page. This keeps that search's own list out of sight until stats.js has put the picking
// list in its place. Any other page is left alone.
(function () {
  "use strict";
  try {
    if (localStorage.getItem("nshOff") === "1" || !/[?&]nshpage=picking(&|$)/.test(location.search)) return;
    const set = JSON.parse(localStorage.getItem("nshSettings") || "{}") || {};
    if (set.tools && set.tools.picking === false) return;
    const root = document.documentElement;
    root.classList.add("nsh-picking-wait");
    setTimeout(() => root.classList.remove("nsh-picking-wait"), 30000);
  } catch (e) {}
})();
