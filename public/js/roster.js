// Student upload, level correction and the CSV templates
(() => {
  const download = (name, header) => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob(["\ufeff" + header + "\r\n"], { type: "text/csv" }));
    link.download = name;
    link.click();
    URL.revokeObjectURL(link.href);
  };
  document.querySelectorAll("[data-template]").forEach((b) => (b.onclick = () =>
    b.dataset.template === "students" ? download("new-students-template.csv", "full_name,reg_no,matric_no,level") : download("bank-statement-template.csv", "reference,amount,date")));

  function parse(text) {
    const lines = text.replace(/^\ufeff/, "").split(/\r?\n/).filter((l) => l.replace(/[,;\s]/g, ""));
    const split = (line) => (line.match(/("([^"]|"")*"|[^,]*)(,|$)/g) || []).map((c) => c.replace(/,$/, "").replace(/^"|"$/g, "").replace(/""/g, '"').trim());
    const head = split(lines[0] || "").map((h) => h.toLowerCase().replace(/\s+/g, "_"));
    if (!["full_name", "reg_no", "matric_no", "level"].every((h) => head.includes(h))) throw new Error("The first row must be exactly as in the template: full_name, reg_no, matric_no, level.");
    return lines.slice(1).map((l) => {
      const cells = split(l);
      const get = (h) => cells[head.indexOf(h)] || "";
      return { name: get("full_name"), reg_no: get("reg_no"), matric_no: get("matric_no"), level: get("level") };
    });
  }

  window.parseStudents = parse;
  let rows = [];
  const send = (apply) => api("/api/finance/roster/import", { method: "POST", body: JSON.stringify({ rows, apply }) });
  $("rosterFile").onchange = () => { $("rosterAdd").disabled = true; $("rosterResult").textContent = ""; };
  $("rosterCheck").onclick = async () => {
    try {
      const file = $("rosterFile").files[0];
      if (!file) throw new Error("Choose your CSV file first.");
      rows = parse(await file.text());
      const data = await send(false);
      $("rosterAdd").disabled = data.problems.length > 0;
      $("rosterResult").innerHTML = data.problems.length
        ? `<span class="err">Fix these, then check again:<br>${data.problems.slice(0, 15).map(esc).join("<br>")}${data.problems.length > 15 ? `<br>…and ${data.problems.length - 15} more` : ""}</span>`
        : `${data.count} student(s) ready to add.`;
    } catch (err) {
      $("rosterAdd").disabled = true;
      $("rosterResult").textContent = err.message;
    }
  };
  $("rosterAdd").onclick = async () => {
    try {
      const data = await send(true);
      $("rosterAdd").disabled = true;
      if (data.added) $("rosterFile").value = "";
      $("rosterResult").textContent = data.added ? `${data.added} student(s) added.` : "Check the file again.";
      window.loadOverview?.();
    } catch (err) {
      $("rosterResult").textContent = err.message;
    }
  };

  let pending = null;
  $("moveForm").addEventListener("input", () => { pending = null; $("moveButton").textContent = "Check student"; });
  $("moveForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = { reg_no: $("moveReg").value, level: $("moveLevel").value, reason: $("moveReason").value };
    try {
      const data = await api("/api/finance/roster/level", { method: "POST", body: JSON.stringify({ ...body, apply: Boolean(pending) }) });
      $("moveResult").textContent = `${data.name}: ${data.from} Level → ${data.to} Level${pending ? " — saved." : ". Press Confirm if this is right."}`;
      if (pending) ["moveReg", "moveReason"].forEach((id) => ($(id).value = ""));
      pending = pending ? null : body;
      $("moveButton").textContent = pending ? "Confirm change" : "Check student";
      window.loadOverview?.();
    } catch (err) {
      $("moveResult").textContent = err.message;
    }
  });
})();
