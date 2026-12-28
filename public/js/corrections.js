(() => {
  const TITLES = { add: "Not in the portal: add them", level: "Different level: move them", details: "Different name or matric: update", return: "Back on the list: make active", left: "In the portal but not on your list: mark as left" };
  let rows = [];
  const send = (apply) => api("/api/finance/roster/compare", { method: "POST", body: JSON.stringify({ rows, apply, keep: $("compareKeep").checked }) });
  function show(data) {
    const groups = Object.entries(TITLES).map(([type, title]) => {
      const list = data.changes.filter((c) => c.type === type);
      return list.length ? `<h3>${title} (${list.length})</h3>${list.map((c) => `<label class="peek"><input type="checkbox" data-change-key="${esc(`${c.type}:${c.reg}`)}">${esc(c.reg)} · ${esc(c.text)}</label>`).join("")}` : "";
    }).join("");
    $("compareResult").innerHTML = (data.applied ? `<p><strong>${data.applied} change(s) made.</strong></p>` : "") +
      (data.problems.length ? `<p class="err">Not compared:<br>${data.problems.slice(0, 15).map(esc).join("<br>")}</p>` : "") + (groups || "<p>Everything on the list matches.</p>");
    $("compareApply").hidden = !groups;
  }
  const run = async (apply) => {
    try {
      const data = await send(apply);
      show(apply.length ? { ...(await send([])), applied: data.applied } : data);
      if (apply.length) { $("compareFile").value = ""; rows = data.changes.length === data.applied ? [] : rows; window.loadOverview?.(); }
    } catch (err) {
      $("compareResult").textContent = err.message;
      $("compareApply").hidden = true;
    }
  };
  $("compareCheck").onclick = async () => {
    try {
      const file = $("compareFile").files[0];
      if (!file) throw new Error("Choose the class list first.");
      rows = window.parseStudents(await file.text());
      await run([]);
    } catch (err) {
      $("compareResult").textContent = err.message;
    }
  };
  $("compareApply").onclick = () => {
    const ticked = [...document.querySelectorAll("[data-change-key]:checked")].map((b) => b.dataset.changeKey);
    if (!ticked.length) return toast("Tick the changes you want first.");
    run(ticked);
  };
})();
