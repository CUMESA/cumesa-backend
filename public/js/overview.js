// Payment Overview page. Uses the helpers from finance.js.
(() => {
  const NAMES = { paid: "Paid", awaiting: "Awaiting confirmation", unpaid: "Unpaid", nodue: "No due set" };
  const COLOURS = { paid: "verified", awaiting: "", unpaid: "rejected", nodue: "" };
  const chip = (s) => `<span class="badge ${COLOURS[s]}">${NAMES[s]}</span>`;
  let students = [], level = 0, filter = "", page = 0, wanted = null;
  const count = (list, s) => list.filter((x) => x.status === s).length;
  const share = (list) => {
    const eligible = list.length - count(list, "nodue");
    return eligible ? (count(list, "paid") / eligible) * 100 : 0;
  };
  const bar = (list) => `<div class="split">${["paid", "awaiting"].map((s) => `<i class="${s}" style="width:${(count(list, s) / (list.length || 1)) * 100}%"></i>`).join("")}</div>`;

  function drawList() {
    const q = $("ovSearch").value.trim().toLowerCase();
    const list = students.filter((s) => (!level || s.level === level) && (!filter || s.status === filter) && `${s.name} ${s.reg_no}`.toLowerCase().includes(q));
    const pages = Math.max(1, Math.ceil(list.length / 20));
    page = Math.min(page, pages - 1);
    $("ovList").innerHTML = list.slice(page * 20, page * 20 + 20).map((s) => `
      <button class="person-row" data-student="${esc(s.id)}"><span><strong>${esc(s.name)}</strong><small class="muted">${esc(s.reg_no)} · ${s.level} Level${s.earlier ? " · from earlier records" : ""}</small></span>${chip(s.status)}</button>`).join("") || '<p class="empty">No students match.</p>';
    $("ovCount").textContent = `${list.length} student(s) · page ${page + 1} of ${pages}`;
    $("ovPrev").disabled = page === 0;
    $("ovNext").disabled = page >= pages - 1;
  }

  function draw() {
    const eligible = students.filter((s) => s.status !== "nodue");
    const session = eligible.map((x) => x.session).sort().pop() || "";
    const levels = [...new Set(students.map((s) => s.level))].sort((a, b) => a - b);
    $("ovTop").innerHTML = `<p class="muted">${esc(session)} session · current-level dues</p><p class="big">${share(students).toFixed(1)}% <span>paid</span></p>${bar(eligible)}
      <p class="figures">${[["Eligible", eligible.length], ["Paid", count(eligible, "paid")], ["Awaiting confirmation", count(eligible, "awaiting")], ["Unpaid", count(eligible, "unpaid")], ...(count(students, "nodue") ? [["No due set", count(students, "nodue")]] : [])].map(([k, v]) => `<span><strong>${v}</strong> ${k}</span>`).join("")}</p>`;
    $("ovLevels").innerHTML = [0, ...levels].map((l) => {
      const list = l ? students.filter((s) => s.level === l) : students;
      return `<button class="level-row ${l === level ? "on" : ""}" data-level="${l}"><strong>${l ? `${l} Level` : "All levels"}</strong>${bar(list)}<span class="muted">${count(list, "paid")} of ${list.length} · ${share(list).toFixed(0)}%</span></button>`;
    }).join("");
    drawList();
  }

  async function openStudent(id) {
    // Open the panel at once so the tap visibly did something
    wanted = id;
    $("detail").innerHTML = '<form method="dialog" class="row" style="margin:0"><h2>Student record</h2><button>Close</button></form><p class="loading muted" style="margin-top:24px">Loading record…</p>';
    if (!$("detail").open) $("detail").showModal();
    try {
      const { student, dues, claims, events } = await api(`/api/finance/students/${encodeURIComponent(id)}`);
      if (wanted !== id || !$("detail").open) return;
      $("detail").innerHTML = `<form method="dialog" class="row" style="margin:0"><h2>${esc(student.full_name)}</h2><button>Close</button></form>
        <p class="muted">${esc(student.reg_no)} · ${esc(student.matric_no || "no matric")} · ${student.current_level} Level</p>
        <h3>Dues</h3>${dues.map((d) => `<div class="due"><strong>${d.level} Level · ${naira(d.amount)}</strong>${chip(d.status)}<small>${esc(d.session)}${d.earlier ? " · from earlier records" : ""}</small>${d.earlier ? `<button type="button" data-mark="${d.level}">Remove paid mark</button>` : d.removed && d.status === "unpaid" ? `<button type="button" data-mark="${d.level}" data-restore="1">Restore paid mark</button>` : "<span></span>"}</div>`).join("")}
        <div id="markBox" class="box" hidden style="margin-top:14px"><input id="markReason" placeholder="Reason" aria-label="Reason"><input id="markPasscode" type="password" placeholder="Your passcode" aria-label="Your passcode"><button type="button" id="markSave" class="primary">Confirm</button><p id="markError" class="err"></p></div>
        <h3>Claims</h3>${claims.map((c) => `<button class="person-row" data-claim="${esc(c.id)}"><span><strong>${naira(c.amount)} · ${esc(c.payment_ref)}</strong><small class="muted">${c.level || "?"} Level · ${when(c.submitted_at)}${c.rejection_reason ? ` · ${esc(c.rejection_reason)}` : ""}</small></span><span class="badge ${esc(c.status)}">${esc(c.status)}</span></button>`).join("") || '<p class="muted">No claims submitted.</p>'}
        <h3>History</h3>${events.map((h) => `<div class="event"><p><strong>${esc(h.who)}</strong> ${esc(h.what)}</p><time>${when(h.at)}</time></div>`).join("") || '<p class="muted">Nothing recorded yet.</p>'}`;
    } catch (err) {
      $("detail").close();
      toast(err.message);
    }
  }

  window.loadOverview = async () => {
    if (!students.length) $("ovTop").innerHTML = '<p class="loading muted">Loading students…</p>';
    try {
      students = (await api("/api/finance/overview")).students;
      draw();
    } catch (err) {
      $("ovTop").innerHTML = `<p class="err">${esc(err.message)}</p>`;
    }
  };

  $("overview").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.level !== undefined) { level = Number(b.dataset.level); page = 0; draw(); }
    if (b.dataset.filter !== undefined) {
      filter = b.dataset.filter;
      page = 0;
      document.querySelectorAll("[data-filter]").forEach((x) => x.classList.toggle("on", x === b));
      drawList();
    }
    if (b.dataset.student) openStudent(b.dataset.student);
  });
  let mark = null;
  $("detail").addEventListener("click", async (e) => {
    const pick = e.target.closest("[data-mark]");
    if (pick) {
      mark = { level: Number(pick.dataset.mark), restore: Boolean(pick.dataset.restore) };
      $("markBox").hidden = false;
      $("markSave").textContent = `${mark.restore ? "Restore" : "Remove"} ${mark.level} Level paid mark`;
      $("markReason").focus();
    }
    if (e.target.id === "markSave") {
      try {
        await api(`/api/finance/students/${encodeURIComponent(wanted)}/mark`, { method: "POST", body: JSON.stringify({ ...mark, reason: $("markReason").value, passcode: $("markPasscode").value }) });
        toast("Record updated.");
        openStudent(wanted);
        window.loadOverview();
      } catch (err) {
        $("markError").textContent = err.message;
      }
    }
    const claim = e.target.closest("[data-claim]");
    if (claim) openClaim(claim.dataset.claim);
  });
  $("ovSearch").addEventListener("input", () => { page = 0; drawList(); });
  $("ovPrev").onclick = () => { page--; drawList(); };
  $("ovNext").onclick = () => { page++; drawList(); };
})();
