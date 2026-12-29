// New session wizard and the two rules about paying again
(() => {
  const levels = [100, 200, 300, 400, 500];
  $("amounts").innerHTML = levels.map((l) => `<label>${l} Level (₦)<input id="amount${l}" type="number" min="1" step="1" required></label>`).join("");
  let previewed = false;
  const reset = () => { previewed = false; $("sessionButton").textContent = "Preview"; $("confirmBox").hidden = true; };

  async function load() {
    try {
      const { current, last, settings } = await api("/api/finance/session");
      current.forEach((c) => ($(`amount${c.level}`).value = c.amount));
      $("sessionNow").textContent = `Current session: ${current.map((c) => c.session).sort().pop() || "not set"}`;
      $("undoBox").hidden = !last?.can_undo;
      $("undoText").textContent = last ? `${last.label} started ${when(last.started_at)}. It can be undone until the first new claim.` : "";
      document.querySelectorAll("[data-rule]").forEach((b) => (b.checked = settings[b.dataset.rule]));
    } catch (err) {
      $("sessionResult").textContent = err.message;
    }
  }
  document.querySelector('[data-panel="session"]').addEventListener("click", load);
  $("sessionForm").addEventListener("input", (e) => e.target.id !== "sessionPasscode" && reset());
  $("sessionForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = { label: $("sessionName").value, held: $("heldList").value, amounts: Object.fromEntries(levels.map((l) => [l, $(`amount${l}`).value])), apply: previewed, passcode: $("sessionPasscode").value };
    try {
      const r = await api("/api/finance/session/start", { method: "POST", body: JSON.stringify(body) });
      const lines = [...Object.entries(r.moving).map(([l, n]) => `${n} move from ${l} to ${Number(l) + 100} Level`), `${r.graduating} graduate`, `${r.held} stay at their level`];
      $("sessionResult").innerHTML = `${r.applied ? `<strong>${esc(r.label)} has started.</strong>` : "Nothing has changed yet:"}<br>${lines.join("<br>")}`;
      if (r.applied) { ["sessionName", "heldList"].forEach((id) => ($(id).value = "")); reset(); $("sessionPasscode").value = ""; load(); window.loadOverview?.(); }
      else { previewed = true; $("confirmBox").hidden = false; $("sessionButton").textContent = "Start session"; }
    } catch (err) {
      $("sessionResult").textContent = err.message;
    }
  });
  $("undoButton").onclick = async () => {
    try {
      await api("/api/finance/session/undo", { method: "POST", body: JSON.stringify({ passcode: $("undoPasscode").value }) });
      $("undoPasscode").value = "";
      $("sessionResult").textContent = "The new session was undone.";
      load();
      window.loadOverview?.();
    } catch (err) {
      $("sessionResult").textContent = err.message;
    }
  };
  document.querySelectorAll("[data-rule]").forEach((box) => (box.onchange = async () => {
    try {
      await api("/api/finance/session/settings", { method: "POST", body: JSON.stringify({ name: box.dataset.rule, value: box.checked }) });
      toast("Saved.");
    } catch (err) {
      box.checked = !box.checked;
      toast(err.message);
    }
  }));
})();
