// Signature loader shared by both portals: coins stack, then the entry is ticked off
(() => {
  document.head.insertAdjacentHTML("beforeend", `<style>
  .loader{position:fixed;inset:0;z-index:20;display:grid;place-content:center;justify-items:center;gap:14px;background:var(--bg);color:var(--text);font-weight:600}
  .loader svg{width:88px;height:88px;overflow:visible}
  .coin{fill:var(--brass);stroke:var(--bg);stroke-width:2;animation:coin 1.8s ease-in-out infinite}
  .coin:nth-of-type(2){animation-delay:.15s}.coin:nth-of-type(3){animation-delay:.3s}
  .tick{fill:none;stroke:var(--text);stroke-width:5;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:40;animation:tick 1.8s ease-in-out infinite}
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

// Any button that sends something shows a spinner and can't be pressed twice
(() => {
  let pressed = null;
  document.addEventListener("click", (e) => (pressed = e.target.closest("button")), true);
  document.addEventListener("submit", (e) => (pressed = e.submitter || pressed), true);
  document.head.insertAdjacentHTML("beforeend", `<style>.busy{position:relative;color:transparent!important;pointer-events:none}
  .busy::after{content:"";position:absolute;top:50%;left:50%;width:16px;height:16px;margin:-8px;border-radius:50%;border:2px solid var(--muted);border-top-color:transparent;animation:spin .7s linear infinite}
  .primary.busy::after{border-color:var(--on);border-top-color:transparent}@keyframes spin{to{transform:rotate(360deg)}}</style>`);
  const send = window.fetch;
  window.fetch = async (url, options) => {
    const button = options?.method && options.method !== "GET" ? pressed : null;
    if (!button) return send(url, options);
    const was = button.disabled;
    button.classList.add("busy");
    button.disabled = true;
    try {
      return await send(url, options);
    } finally {
      button.classList.remove("busy");
      button.disabled = was;
    }
  };
})();

// A bar along the top whenever a tap is waiting on the server, so nothing looks ignored
(() => {
  document.head.insertAdjacentHTML("beforeend", `<style>#progress{position:fixed;left:0;top:0;height:3px;width:100%;z-index:30;background:var(--blue);transform-origin:left;animation:progress 8s cubic-bezier(.1,.7,.2,1) forwards;pointer-events:none}
  @keyframes progress{from{transform:scaleX(.05)}to{transform:scaleX(.95)}}body.waiting,body.waiting button{cursor:progress}</style>`);
  let tapped = 0, open = 0;
  document.addEventListener("click", () => (tapped = Date.now()), true);
  const send = window.fetch;
  window.fetch = async (url, options) => {
    if (Date.now() - tapped > 800 || String(url).includes("/api/changes")) return send(url, options);
    if (!open++) {
      document.body.insertAdjacentHTML("beforeend", '<div id="progress"></div>');
      document.body.classList.add("waiting");
    }
    try {
      return await send(url, options);
    } finally {
      if (!--open) {
        document.getElementById("progress")?.remove();
        document.body.classList.remove("waiting");
      }
    }
  };
})();
