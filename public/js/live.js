// Live updates. The server is only asked "has anything changed?", which doesn't touch the database.
(() => {
  let seen = null, waiting = false, refresh, busy, leftAt = 0;
  async function check() {
    if (!refresh || document.hidden) return;
    try {
      const { at } = await (await fetch("/api/changes", { cache: "no-store" })).json();
      if (seen !== null && at !== seen) waiting = true;
      seen = at;
    } catch { return; }
    // Hold the update while someone is in the middle of typing or reading
    if (waiting && !busy?.()) {
      waiting = false;
      refresh();
    }
  }
  setInterval(check, 10000);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return (leftAt = Date.now());
    if (Date.now() - leftAt > 60000) waiting = true;
    check();
  });
  window.Live = { start(onChange, isBusy) { refresh = onChange; busy = isBusy; check(); } };
})();
