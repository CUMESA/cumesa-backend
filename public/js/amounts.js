(() => {
  async function load() {
    try {
      const { rows } = await api("/api/finance/amounts");
      $("amountRows").innerHTML = [...new Set(rows.map((r) => r.entry_level))].map((entry) => `<fieldset class="class-row"><legend>Students now in ${entry} Level</legend>${rows.filter((r) => r.entry_level === entry).map((r) => `<label>${r.due_level} Level due (₦)<input type="number" min="1" step="1" value="${r.amount_ngn}" data-old="${r.amount_ngn}" data-entry="${entry}" data-due="${r.due_level}"></label>`).join("")}</fieldset>`).join("");
    } catch (err) {
      $("amountResult").textContent = err.message;
    }
  }
  document.querySelector('[data-panel="amounts"]').addEventListener("click", load);
  $("amountForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const changes = [...document.querySelectorAll("#amountRows input")].filter((i) => i.value !== i.dataset.old).map((i) => ({ entry: i.dataset.entry, due: i.dataset.due, amount: i.value }));
    if (!changes.length) return ($("amountResult").textContent = "Nothing has been changed.");
    try {
      await api("/api/finance/amounts", { method: "POST", body: JSON.stringify({ changes, passcode: $("amountPasscode").value }) });
      $("amountPasscode").value = "";
      $("amountResult").textContent = `${changes.length} amount(s) saved.`;
      load();
    } catch (err) {
      $("amountResult").textContent = err.message;
    }
  });
})();
