// Signature loader shared by both portals: coins stack, then the entry is ticked off
(() => {
  document.head.insertAdjacentHTML("beforeend", `<style>
  .loader{position:fixed;inset:0;z-index:20;display:grid;place-content:center;justify-items:center;gap:14px;background:var(--bg);color:var(--text);font-weight:600}
  .loader svg{width:88px;height:88px;overflow:visible}
  .coin{fill:var(--brass);stroke:var(--bg);stroke-width:2;animation:coin 1.8s ease-in-out infinite}
  .coin:nth-of-type(2){animation-delay:.15s}.coin:nth-of-type(3){animation-delay:.3s}
  .tick{fill:none;stroke:var(--blue);stroke-width:5;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:40;animation:tick 1.8s ease-in-out infinite}
  @keyframes coin{0%{opacity:0;transform:translateY(-18px)}25%,85%{opacity:1;transform:none}100%{opacity:0}}
  @keyframes tick{0%,40%{stroke-dashoffset:40;opacity:0}45%{opacity:1}70%,85%{stroke-dashoffset:0;opacity:1}100%{stroke-dashoffset:0;opacity:0}}
  @media(prefers-reduced-motion:reduce){.coin,.tick{animation:none}}
  </style>`);
  const coin = (y) => `<path class="coin" d="M20 ${y}v7c0 4 11 7 24 7s24-3 24-7v-7c0-4-11-7-24-7s-24 3-24 7z"/>`;
  // Runs a task behind the loader and returns its result (or throws its error)
  window.withLoader = async (label, task) => {
    const el = document.createElement("div");
    el.className = "loader";
    el.setAttribute("role", "status");
    el.innerHTML = `<svg viewBox="0 0 88 88" aria-hidden="true">${coin(66)}${coin(53)}${coin(40)}<path class="tick" d="M32 18l9 9 17-18"/></svg><span></span>`;
    el.querySelector("span").textContent = label;
    document.body.append(el);
    // A short minimum stops the loader flashing on fast connections
    const minimum = new Promise((done) => setTimeout(done, 600));
    try {
      return await task;
    } finally {
      await minimum;
      el.remove();
    }
  };
})();