// Guided tour shared by both portals. A step: [chapter, page, selector, title, text, extra]
(() => {
  document.head.insertAdjacentHTML("beforeend", `<style>
  .tour{position:fixed;inset:0;width:100vw;height:100dvh;max-width:none;max-height:none;border:0;padding:0;margin:0;background:none;box-shadow:none;overflow:hidden}.tour::backdrop{background:none}
  .spot{position:fixed;border-radius:8px;box-shadow:0 0 0 3px var(--blue),0 0 0 200vmax #14071fb8;transition:all .35s ease}
  .tip{position:fixed;width:min(400px,calc(100vw - 24px));max-height:70dvh;overflow:auto;background:var(--card);color:var(--text);border-radius:10px;padding:22px;box-shadow:0 24px 60px -20px #000a;animation:rise .3s ease}
  .tip h2{margin:4px 0 8px}.tip small{color:var(--blue);font-weight:600}.bar{height:3px;background:var(--line);margin:16px 0 12px}.bar i{display:block;height:100%;background:var(--blue);transition:width .3s}
  .flow{list-style:none;padding:0;margin:14px 0 0}.flow li{display:flex;gap:10px;padding:6px 0;opacity:0;animation:rise .4s ease forwards}.flow li::before{content:attr(data-n);flex:none;width:22px;height:22px;border-radius:50%;background:var(--blue);color:var(--on);display:grid;place-items:center;font-size:11px}
  .try{display:flex;flex-wrap:wrap;gap:8px;margin-top:14px}.try button.on{background:var(--tint);border-color:var(--blue)}.said{margin-top:10px;padding:10px 12px;background:var(--tint);border-radius:6px}
  .tip nav{display:flex;gap:8px}.tip nav button:first-child{margin-right:auto}
  @keyframes rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
  @media(prefers-reduced-motion:reduce){.tip,.flow li{animation:none;opacity:1}}</style>`);
  let box, steps, at, done;
  const visible = (sel) => sel && [...document.querySelectorAll(sel)].find((el) => el.offsetParent || el.getClientRects().length);

  function place(target, tip) {
    const spot = box.querySelector(".spot");
    const r = target?.getBoundingClientRect();
    const s = r ? { top: Math.max(r.top - 6, 4), left: Math.max(r.left - 6, 4), width: Math.min(r.width + 12, innerWidth - 8), height: Math.min(r.height + 12, innerHeight * 0.45) } : { top: innerHeight / 2, left: innerWidth / 2, width: 0, height: 0 };
    for (const k in s) spot.style[k] = s[k] + "px";
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let top = (innerHeight - h) / 2, left = (innerWidth - w) / 2;
    if (r) {
      left = Math.min(Math.max(s.left, 12), innerWidth - w - 12);
      if (s.top + s.height + h + 14 < innerHeight) top = s.top + s.height + 14;
      else if (s.top - h - 14 > 0) top = s.top - h - 14;
      else {
        top = innerHeight - h - 12;
        if (s.left + s.width + w + 14 < innerWidth) left = s.left + s.width + 14;
      }
    }
    tip.style.top = top + "px";
    tip.style.left = left + "px";
  }

  function show(n) {
    at = n;
    const [chapter, page, sel, title, text, extra = {}] = steps[n];
    if (page) window.go(page);
    if (extra.click) document.querySelector(extra.click)?.click();
    box.querySelector(".tip")?.remove();
    const tip = document.createElement("div");
    tip.className = "tip";
    tip.innerHTML = `<small>${chapter} · ${n + 1} of ${steps.length}</small><h2>${title}</h2><p>${text}</p>
      ${extra.flow ? `<ol class="flow">${extra.flow.map((f, i) => `<li data-n="${i + 1}" style="animation-delay:${i * 0.35}s">${f}</li>`).join("")}</ol>` : ""}
      ${extra.tryIt ? `<div class="try">${extra.tryIt.map((t, i) => `<button type="button" data-try="${i}">${t[0]}</button>`).join("")}</div><p class="said" hidden></p>` : ""}
      <div class="bar"><i style="width:${((n + 1) / steps.length) * 100}%"></i></div>
      <nav><button type="button" data-t="end">Skip</button>${n ? '<button type="button" data-t="back">Back</button>' : ""}<button type="button" class="primary" data-t="next">${n === steps.length - 1 ? "Finish" : "Next"}</button></nav>`;
    box.append(tip);
    const target = visible(sel);
    target?.scrollIntoView({ block: "center" });
    place(target, tip);
    tip.querySelector("[data-t=next]").focus({ preventScroll: true });
  }

  function start(list, onEnd) {
    if (box) return;
    steps = list;
    done = onEnd;
    box = document.createElement("dialog");
    box.className = "tour";
    box.innerHTML = '<div class="spot"></div>';
    document.body.append(box);
    box.showModal();
    box.addEventListener("close", () => { box.remove(); box = null; done?.(); });
    box.addEventListener("click", (e) => {
      e.stopPropagation();
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.try) {
        box.querySelectorAll("[data-try]").forEach((x) => x.classList.toggle("on", x === b));
        const said = box.querySelector(".said");
        said.textContent = steps[at][5].tryIt[b.dataset.try][1];
        said.hidden = false;
        place(visible(steps[at][2]), box.querySelector(".tip"));
      } else if (b.dataset.t === "back") show(at - 1);
      else if (b.dataset.t === "next" && at < steps.length - 1) show(at + 1);
      else box.close();
    });
    show(0);
  }

  // Runs once per person on this device
  window.Tour = {
    start,
    first(key, list, onEnd) {
      try {
        if (localStorage.getItem(key)) return;
        localStorage.setItem(key, "seen");
      } catch { return; }
      start(list, onEnd);
    },
  };
})();
