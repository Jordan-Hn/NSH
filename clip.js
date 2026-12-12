// NetSuite Helper: copies text (and its HTML look) to the clipboard for background.js (10/12/2026).
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg || msg.type !== "nsh-clip-doc") return;
  let done = false;
  const on = (e) => {
    e.clipboardData.setData("text/plain", msg.text || "");
    if (msg.html) e.clipboardData.setData("text/html", msg.html);
    e.preventDefault();
    done = true;
  };
  document.addEventListener("copy", on, true);
  try {
    document.execCommand("copy");
  } catch (e) {}
  document.removeEventListener("copy", on, true);
  if (!done) {
    // Plain text the older way.
    const ta = document.createElement("textarea");
    ta.value = msg.text || "";
    document.body.appendChild(ta);
    ta.select();
    try {
      done = document.execCommand("copy");
    } catch (e) {}
    ta.remove();
  }
  reply({ ok: done });
});
