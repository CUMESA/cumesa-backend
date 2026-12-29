// "2:45 pm" today, "Yesterday, 2:45 pm", then "12 Nov, 2:45 pm"
window.when = (value) => {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) return "";
  const time = date.toLocaleTimeString("en-NG", { hour: "numeric", minute: "2-digit", hour12: true });
  const day = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const ago = Math.round((day(new Date()) - day(date)) / 86400000);
  if (ago === 0) return time;
  if (ago === 1) return `Yesterday, ${time}`;
  const year = date.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
  return `${date.toLocaleDateString("en-NG", { day: "numeric", month: "short", year })}, ${time}`;
};

// The bell: one place for notifications. What's been seen or cleared is remembered on this device.
(() => {
  document.head.insertAdjacentHTML("beforeend", `<style>
  #notes{position:fixed;inset:auto;margin:0;width:min(380px,calc(100vw - 24px));max-height:min(520px,75dvh);overflow:auto;padding:0;background:var(--card);color:var(--text);border:1px solid var(--line);border-radius:10px;box-shadow:0 24px 60px -20px #0007}
  #notes header{display:flex;align-items:center;gap:8px;padding:14px 16px;border-bottom:1px solid var(--line);position:sticky;top:0;background:var(--card)}
  #notes h2{margin-right:auto;font-size:18px}#notes header button{border:0;background:none;color:var(--blue);padding:4px 6px;font-size:12px}
  .note{display:block;width:100%;text-align:left;border:0;border-bottom:1px solid var(--line);border-radius:0;padding:12px 16px 12px 30px;position:relative;font-weight:400}
  .note strong{display:block}.note span{color:var(--muted);font-size:13px}.note time{display:block;color:var(--muted);font-size:11px;margin-top:3px}
  .note.new{background:var(--tint)}.note.new::before{content:"";position:absolute;left:14px;top:19px;width:7px;height:7px;border-radius:50%;background:var(--blue)}</style>`);
  const bell = document.getElementById("bell");
  const panel = document.createElement("div");
  panel.id = "notes";
  panel.popover = "auto";
  document.body.append(panel);
  let key = "notes", items = [], known = null;

  const read = () => {
    try { return { seen: [], read: [], cleared: [], ...JSON.parse(localStorage.getItem(key)) }; } catch { return { seen: [], read: [], cleared: [] }; }
  };
  const mark = (field, ids) => {
    const state = read();
    state[field] = [...new Set([...state[field], ...ids])].slice(-500);
    try { localStorage.setItem(key, JSON.stringify(state)); } catch {}
  };
  const live = () => items.filter((i) => !read().cleared.includes(i.id)).sort((a, b) => new Date(b.time || 0) - new Date(a.time || 0));
  const safe = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function draw() {
    const state = read(), list = live();
    bell.dataset.n = list.filter((i) => !state.seen.includes(i.id)).length;
    bell.setAttribute("aria-label", `Notifications, ${bell.dataset.n} new`);
    panel.innerHTML = `<header><h2>Notifications</h2>${list.length ? '<button data-all="read">Mark all as read</button><button data-all="cleared">Clear all</button>' : ""}</header>` +
      (list.map((i) => `<button class="note ${state.read.includes(i.id) ? "" : "new"}" data-id="${safe(i.id)}"><strong>${safe(i.title)}</strong><span>${safe(i.text)}</span><time>${safe(when(i.time))}</time></button>`).join("") || '<p class="empty">You’re all caught up.</p>');
  }

  bell.onclick = () => {
    const r = bell.getBoundingClientRect();
    panel.style.top = `${r.bottom + 8}px`;
    panel.style.left = `${Math.max(12, Math.min(r.right - 380, innerWidth - 392))}px`;
    mark("seen", live().map((i) => i.id));
    draw();
    panel.togglePopover();
  };
  panel.addEventListener("click", (e) => {
    e.stopPropagation();
    const button = e.target.closest("button");
    if (!button) return;
    if (button.dataset.all) mark(button.dataset.all, live().map((i) => i.id));
    else {
      mark("read", [button.dataset.id]);
      panel.hidePopover();
      items.find((i) => String(i.id) === button.dataset.id)?.open();
    }
    draw();
  });
  window.Notify = {
    set(owner, list) {
      const same = key === `notes:${owner}`;
      key = `notes:${owner}`;
      items = list;
      draw();
      const fresh = same && known ? list.filter((i) => !known.has(i.id) && !read().seen.includes(i.id)) : [];
      known = new Set([...(same && known ? known : []), ...list.map((i) => i.id)]);
      const toast = document.getElementById("toast");
      if (fresh.length && toast) {
        toast.textContent = fresh.length === 1 ? fresh[0].title : `${fresh.length} new notifications`;
        toast.hidden = false;
        setTimeout(() => (toast.hidden = true), 4000);
      }
    },
  };
})();
