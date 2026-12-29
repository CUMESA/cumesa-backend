// Student help and contact, the history page, and Clear buttons. Loaded by both portals.
(() => {
  const el = (id) => document.getElementById(id);
  const safe = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // Contact details, on the student sign-in page and in Settings
  const spots = document.querySelectorAll("[data-contact]");
  if (spots.length) fetch("/api/contact").then((r) => r.json()).then(({ contact }) => {
    const link = contact?.startsWith("@") ? `<a href="https://t.me/${safe(contact.slice(1))}" target="_blank" rel="noopener noreferrer">${safe(contact)}</a> on Telegram` : safe(contact);
    spots.forEach((s) => (s.innerHTML = `Email <a href="mailto:cumesa@cu.edu.ng">cumesa@cu.edu.ng</a>${contact ? `<br>Financial Secretary: ${link}` : ""}`));
  }).catch(() => {});

  if (el("contactForm")) {
    el("contactForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await api("/api/finance/contact", { method: "POST", body: JSON.stringify({ contact: el("contactValue").value }) });
        toast("Contact saved.");
      } catch (err) {
        toast(err.message);
      }
    });
    let entries = [];
    const draw = () => {
      const q = el("historySearch").value.trim().toLowerCase();
      const group = el("historyGroup").value;
      const list = entries.filter((x) => (!group || x.group === group) && `${x.who} ${x.what}`.toLowerCase().includes(q));
      el("historyList").innerHTML = list.slice(0, 200).map((x) => `<div class="event"><p><strong>${safe(x.who)}</strong> ${safe(x.what)}</p><time>${safe(when(x.at))}</time></div>`).join("") || '<p class="empty">Nothing to show.</p>';
    };
    window.loadHistory = async () => {
      el("historyList").innerHTML = '<p class="empty loading">Loading history…</p>';
      try {
        entries = (await api("/api/finance/history")).entries;
        draw();
      } catch (err) {
        el("historyList").innerHTML = `<p class="err">${safe(err.message)}</p>`;
      }
    };
    el("historySearch").addEventListener("input", draw);
    el("historyGroup").addEventListener("change", draw);
    document.addEventListener("click", (e) => {
      if (e.target.closest('[data-page="history"]')) window.loadHistory();
      if (e.target.closest('[data-page="settings"]')) fetch("/api/contact").then((r) => r.json()).then((d) => (el("contactValue").value = d.contact)).catch(() => {});
    });
  }

  // Clearing only empties the screen. Saved records are never touched.
  const clear = (box) => {
    box.querySelectorAll('input:not([type=checkbox]):not([id^="amount"]), textarea').forEach((i) => (i.value = ""));
    box.querySelectorAll('[role="status"]').forEach((r) => (r.textContent = ""));
    box.querySelectorAll("#rosterAdd, #apply").forEach((b) => (b.disabled = true));
    box.querySelectorAll("#compareApply").forEach((b) => (b.hidden = true));
    if (box.querySelector("#csv")) el("results").innerHTML = "";
    box.dispatchEvent(new Event("input", { bubbles: true }));
  };
  window.clearTool = (inside) => clear(el(inside).closest(".box"));
  ["rosterFile", "compareFile", "moveReg", "resetReg", "sessionName", "csv"].forEach((id) => {
    const box = el(id)?.closest(".box");
    if (!box) return;
    const button = Object.assign(document.createElement("button"), { type: "button", textContent: "Clear", className: "clear" });
    button.onclick = () => clear(box);
    box.append(button);
  });
})();
