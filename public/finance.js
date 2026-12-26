const API_BASE = location.protocol === "file:" ? "http://localhost:4000" : location.origin;
const $ = (id) => document.getElementById(id);
const PER_PAGE = 10;
let claims = [], status = "pending", page = 0, openId = null, blobUrl = null, toastTimer, rejectAction = "reject";

// Never leave credentials in the address bar
(() => {
  const url = new URL(location.href);
  ["username", "passcode", "password", "token"].forEach((k) => url.searchParams.delete(k));
  history.replaceState({}, "", url);
})();

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const naira = (n) => "₦" + Number(n || 0).toLocaleString("en-NG", { minimumFractionDigits: 2 });
const state = (c) => String(c.status || "pending").toLowerCase();
const due = (c) => {
  const raw = c.due_label || c.due_id || "—";
  const level = String(raw).match(/[1-5]00/);
  return level ? `${level[0]} Level dues` : raw;
};
const badge = (c) => `<span class="badge ${esc(state(c))}">${esc(state(c))}</span>`;

async function api(path, options = {}) {
  const json = typeof options.body === "string";
  const res = await fetch(API_BASE + path, { ...options, credentials: "include", headers: json ? { "Content-Type": "application/json" } : {} });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !path.includes("/auth/")) show(false);
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function show(signedIn, officer) {
  $("app").hidden = !signedIn;
  $("loginView").hidden = signedIn;
  if (!signedIn) document.querySelectorAll("dialog[open]").forEach((d) => d.close());
  if (officer) {
    $("officer").textContent = officer.username;
    $("initial").textContent = officer.username.charAt(0).toUpperCase();
  }
}

function toast(message) {
  clearTimeout(toastTimer);
  $("toast").textContent = message;
  $("toast").hidden = false;
  toastTimer = setTimeout(() => ($("toast").hidden = true), 3500);
}

function go(name) {
  if ($("detail").open) $("detail").close();
  ["claims", "recon", "help", "settings"].forEach((p) => ($(p).hidden = p !== name));
  $("search").hidden = name !== "claims";
  $("title").textContent = { claims: "Payment claims", recon: "Reconciliation", help: "Assistance requests", settings: "Settings" }[name];
  document.querySelectorAll("[data-page]").forEach((b) => b.classList.toggle("on", b.dataset.page === name));
}

function render() {
  const q = $("search").value.trim().toLowerCase();
  const level = $("level").value;
  const list = claims.filter((c) =>
    (status === "all" || state(c) === status) &&
    (!level || String(c.current_level) === level) &&
    [c.student_name, c.matric_no, c.payment_ref, c.account_name].join(" ").toLowerCase().includes(q));
  const pages = Math.max(1, Math.ceil(list.length / PER_PAGE));
  page = Math.min(page, pages - 1);
  $("rows").innerHTML = list.slice(page * PER_PAGE, (page + 1) * PER_PAGE).map((c) => `
    <tr class="${$("detail").open && String(c.id) === openId ? "sel" : ""}" data-id="${esc(c.id)}" tabindex="0">
      <td><div class="person"><i class="av">${esc(String(c.student_name || "?").split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase())}</i><span><strong>${esc(c.student_name)}</strong><br><span class="muted">${esc(c.matric_no || c.reg_no)} · ${esc(c.current_level)}L</span><br><small class="muted">${when(c.created_at)}</small></span></div></td>
      <td class="wide">${esc(due(c))}</td><td class="wide">${esc(c.payment_ref)}</td>
      <td>${naira(c.amount)}</td><td>${badge(c)}</td>
    </tr>`).join("") || `<tr><td colspan="5" class="empty">${q || level ? "No claims match your search." : "No claims here yet."}</td></tr>`;
  $("count").textContent = `${list.length} claim(s) · page ${page + 1} of ${pages}`;
  $("prev").disabled = page === 0;
  $("next").disabled = page >= pages - 1;
  document.querySelectorAll("[data-status]").forEach((b) => b.classList.toggle("on", b.dataset.status === status));

  const pending = claims.filter((c) => state(c) === "pending");
  const verified = claims.filter((c) => state(c) === "verified");
  const sum = (a) => a.reduce((t, c) => t + Number(c.amount || 0), 0);
  $("stats").innerHTML = [["Awaiting review", pending.length], ["Pending amount", naira(sum(pending))], ["Verified amount", naira(sum(verified))]]
    .map(([k, v]) => `<div><span class="muted">${k}</span><strong>${v}</strong></div>`).join("");
  feed();
}

async function load(quiet) {
  $("error").textContent = "";
  if (quiet !== true && !claims.length) $("rows").innerHTML = `<tr><td colspan="5" class="empty">Loading claims…</td></tr>`;
  try {
    claims = (await api("/api/finance/claims?status=all")).claims || [];
    render();
    loadHelp();
    Live.start(() => !$("app").hidden && load(true), () => Boolean(document.querySelector("#helpList details[open]")));
    if (!document.querySelector("dialog[open]")) Tour.first(`tour:finance:${$("officer").textContent}`, window.TOUR);
  } catch (err) {
    $("error").textContent = err.message;
    if (!claims.length) $("rows").innerHTML = "";
  }
}

const reasons = { debited: "Says they were debited", unavailable: "Couldn’t complete a payment", arrangement: "Authorised arrangement", other: "Other" };
let helpTab = "pending", requests = [];
function renderHelp() {
  const inTab = (r) => (helpTab === "past" ? ["used", "declined"].includes(r.status) : r.status === helpTab);
  document.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("on", b.dataset.tab === helpTab));
  $("resetForm").hidden = $("codesForm").hidden = helpTab !== "reset";
  $("helpList").hidden = helpTab === "reset";
  $("helpList").innerHTML = requests.filter(inTab).map((r) => `
    <details class="req">
      <summary><strong>${esc(r.full_name)}</strong><span class="muted">${esc(r.due_level)} Level · ${esc(reasons[r.reason])} · ${when(r.created_at)}</span></summary>
      <p class="muted">${esc(r.matric_no || r.reg_no)}</p><p>${esc(r.message)}</p>
      ${r.officer ? `<p class="muted">${esc(r.officer)}: ${esc(r.officer_note || "no note")} ${r.decided_at ? `· ${when(r.decided_at)}` : ""}</p>` : ""}
      ${r.status === "approved" ? `<p class="muted">Approval ends ${when(r.expires_at)}</p>` : ""}
      ${["pending", "approved"].includes(r.status) ? `<input data-note="${r.id}" placeholder="Note to student (needed to decline)">
      <div class="row"><button class="danger" data-decide="decline" data-request="${r.id}">${r.status === "approved" ? "Withdraw approval" : "Decline"}</button>${r.status === "pending" ? `<button class="primary" data-decide="approve" data-request="${r.id}">Approve for 7 days</button>` : ""}</div>` : ""}
    </details>`).join("") || `<p class="empty">Nothing here.</p>`;
}
// Everything waiting on an officer, shown under the bell
function feed() {
  Notify.set("finance", [
    ...requests.filter((r) => r.status === "pending").map((r) => ({ id: `help${r.id}`, title: "Assistance request", text: `${r.full_name} · ${r.due_level} Level dues`, time: r.created_at,
      open: () => { go("help"); helpTab = "pending"; renderHelp(); } })),
    ...claims.filter((c) => state(c) === "pending").map((c) => ({ id: `claim${c.id}`, title: "New payment claim", text: `${c.student_name} · ${naira(c.amount)}`, time: c.created_at,
      open: () => { go("claims"); openClaim(String(c.id)); } })),
  ]);
}
async function loadHelp() {
  $("helpError").textContent = "";
  try {
    requests = (await api("/api/finance/assistance")).requests;
    renderHelp();
    feed();
  } catch (err) {
    $("helpError").textContent = err.message;
  }
}
$("helpTabs").addEventListener("click", (e) => {
  if (!e.target.dataset.tab) return;
  helpTab = e.target.dataset.tab;
  renderHelp();
});
$("replay").onclick = () => Tour.start(window.TOUR);
$("helpList").addEventListener("click", async (e) => {
  const button = e.target.closest("[data-decide]");
  if (!button) return;
  const id = button.dataset.request;
  try {
    await api(`/api/finance/assistance/${id}`, { method: "POST", body: JSON.stringify({ decision: button.dataset.decide, note: document.querySelector(`[data-note="${id}"]`).value }) });
    loadHelp();
  } catch (err) {
    $("helpError").textContent = err.message;
  }
});

async function openClaim(id) {
  const c = claims.find((x) => String(x.id) === id);
  if (!c) return;
  openId = id;
  const file = String(c.receipt_key || "").split("/").pop();
  const rows = [["Student", c.student_name], ["Matric no.", c.matric_no], ["Due", due(c)], ["Amount", naira(c.amount)], ["Reference", c.payment_ref], ["Sender", c.account_name], ["Date sent", c.paid_on], ["Submitted", when(c.created_at)], [state(c) === "verified" ? "Approved" : "Decided", when(c.decided_at || c.verified_at)], ["Reason", c.rejection_reason], ["Verified by", c.verified_by]];
  $("detail").innerHTML = `
    <form method="dialog" class="row" style="margin:0"><h2>Claim details</h2><button>Close</button></form>
    <p style="margin-top:16px">${badge(c)}</p>
    <dl>${rows.filter((r) => r[1]).map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
    <div id="receipt" class="muted">${file ? "Loading receipt…" : "No receipt attached."}</div>
    <p id="actionError" class="err"></p>
    ${state(c) === "pending" ? `<div class="row"><button class="danger" data-act="reject">Reject</button><button class="primary" data-act="approve">Approve</button></div>` : ""}
    ${state(c) === "verified" ? `<div class="row"><button class="danger" data-act="reverse">Reverse approval</button></div>` : ""}`;
  // Wide screens keep the register usable beside the claim
  const wide = matchMedia("(min-width:1100px)").matches;
  if ($("detail").open) $("detail").close();
  if (wide) $("detail").show();
  else $("detail").showModal();
  document.body.classList.toggle("split", wide);
  document.querySelectorAll("tr[data-id]").forEach((row) => row.classList.toggle("sel", row.dataset.id === id));
  if (!file) return;
  try {
    const res = await fetch(`${API_BASE}/api/finance/receipts/${encodeURIComponent(file)}`, { credentials: "include" });
    if (!res.ok) throw new Error(`Couldn't load the receipt (${res.status})`);
    const blob = await res.blob();
    if (openId !== id || !$("detail").open) return;
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    blobUrl = URL.createObjectURL(blob);
    const tag = blob.type === "application/pdf" ? "iframe" : "img";
    $("receipt").innerHTML = `<${tag} class="receipt" src="${blobUrl}" title="Payment receipt" alt="Payment receipt"></${tag}>`;
  } catch (err) {
    if (openId === id) $("receipt").textContent = err.message;
  }
}

$("detail").addEventListener("click", async (e) => {
  const button = e.target.closest("[data-act]");
  if (!button) return;
  if (["reject", "reverse"].includes(button.dataset.act)) {
    rejectAction = button.dataset.act;
    $("rejectForm").querySelector(".danger").textContent = rejectAction === "reverse" ? "Reverse approval" : "Reject claim";
    $("reason").value = $("rejectError").textContent = "";
    return $("reject").showModal();
  }
  // Two-step approval guards against accidental taps
  if (!button.dataset.sure) {
    button.dataset.sure = "1";
    button.textContent = "Confirm approval";
    return;
  }
  button.disabled = true;
  try {
    await api(`/api/finance/claims/${encodeURIComponent(openId)}/approve`, { method: "POST" });
    $("detail").close();
    toast("Claim approved. Due marked as paid.");
    load();
  } catch (err) {
    button.disabled = false;
    $("actionError").textContent = err.message;
  }
});

$("rejectForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const reason = $("reason").value.trim();
  if (!reason) return ($("rejectError").textContent = "Enter a reason.");
  try {
    await api(`/api/finance/claims/${encodeURIComponent(openId)}/${rejectAction}`, { method: "POST", body: JSON.stringify({ reason }) });
    $("reject").close();
    $("detail").close();
    toast(rejectAction === "reverse" ? "Approval reversed." : "Claim rejected. Due returned to unpaid.");
    load();
  } catch (err) {
    $("rejectError").textContent = err.message;
  }
});

async function reconcile(apply) {
  const file = $("csv").files[0];
  if (!file) return ($("summary").textContent = "Choose a CSV file first.");
  $("preview").disabled = $("apply").disabled = true;
  $("summary").textContent = apply ? "Approving matched claims…" : "Checking matches…";
  try {
    const body = new FormData();
    body.append("csv", file);
    body.append("apply", String(apply));
    const data = await api("/api/finance/reconcile-csv", { method: "POST", body });
    const s = data.summary || {};
    $("summary").textContent = `${apply ? "Applied" : "Preview"}: ${s.ready_or_approved || 0} matched, ${s.amount_mismatch || 0} amount mismatches, ${s.unmatched_bank_row || 0} unmatched, ${s.already_processed || 0} already processed, ${s.invalid_row || 0} invalid.`;
    $("apply").disabled = apply || !s.ready_or_approved;
    $("results").innerHTML = `<table><thead><tr><th>Row</th><th>Reference</th><th>Bank amount</th><th>Outcome</th></tr></thead><tbody>${(data.results || []).map((r) => `<tr><td>${esc(r.row)}</td><td>${esc(r.payment_ref)}</td><td>${r.amount != null ? naira(r.amount) : "—"}</td><td>${esc(String(r.outcome).replace(/_/g, " "))}</td></tr>`).join("")}</tbody></table>`;
    if (apply) {
      toast(`Reconciled ${data.approved_count || 0} claim(s).`);
      load();
    }
  } catch (err) {
    $("summary").textContent = err.message;
  } finally {
    $("preview").disabled = false;
  }
}

document.querySelectorAll("[data-change]").forEach((button) => (button.onclick = () => {
  $("moreSheet").close();
  $("loginChangeForm").reset();
  $("loginChangeError").textContent = "";
  $("newUsername").value = $("officer").textContent;
  $("loginChange").showModal();
  api("/api/finance/auth/email").then((d) => ($("newEmail").value = d.email)).catch(() => {});
}));
$("loginChangeCancel").onclick = () => $("loginChange").close();
$("loginChangeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if ($("newPasscode").value !== $("repeatPasscode").value) return ($("loginChangeError").textContent = "The new passcodes don’t match.");
  try {
    const data = await api("/api/finance/auth/credentials", {
      method: "POST",
      body: JSON.stringify({ currentPasscode: $("currentPasscode").value, newUsername: $("newUsername").value.trim(), newPasscode: $("newPasscode").value, newEmail: $("newEmail").value.trim() }),
    });
    $("loginChange").close();
    show(true, data.officer);
    toast("Login changed.");
  } catch (err) {
    $("loginChangeError").textContent = err.message;
  }
});

$("resetForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const reset = e.submitter?.value === "reset";
  const reg_no = $("resetReg").value.trim();
  try {
    const data = await api(reset ? "/api/finance/students/reset" : "/api/finance/codes", { method: "POST", body: JSON.stringify({ reg_no }) });
    $("oneCode").textContent = `${reg_no}: activation code ${reset ? data.code : data.codes[0].code}. It is only shown once.`;
  } catch (err) {
    $("oneCode").textContent = err.message;
  }
});
$("codesForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const level = $("codeLevel").value;
  try {
    const { codes } = await api("/api/finance/codes", { method: "POST", body: JSON.stringify({ level }) });
    // Quoted, and formulas neutralised, so a spreadsheet opens it safely
    const cell = (v) => `"${String(v ?? "").replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
    const lines = [["Reg number", "Matric number", "Name", "Level", "Activation code"], ...codes.map((c) => [c.reg_no, c.matric_no, c.full_name, c.current_level, c.code])];
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob(["\ufeff" + lines.map((l) => l.map(cell).join(",")).join("\r\n")], { type: "text/csv" }));
    link.download = `activation-codes-${level}-level.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
    toast(`${codes.length} codes downloaded.`);
  } catch (err) {
    toast(err.message);
  }
});
$("forgot").onclick = async () => {
  $("loginError").textContent = "";
  try {
    await api("/api/finance/auth/forgot", { method: "POST" });
    $("codeForm").reset();
    $("codeError").textContent = "";
    $("codeText").textContent = "We sent a code to the finance email address.";
    $("resetCode").showModal();
  } catch (err) {
    $("loginError").textContent = err.message;
  }
};
$("codeCancel").onclick = () => $("resetCode").close();
$("codeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/finance/auth/reset", { method: "POST", body: JSON.stringify({ code: $("code").value, passcode: $("codeSecret").value }) });
    $("resetCode").close();
    toast("Passcode changed. Sign in with the new one.");
  } catch (err) {
    $("codeError").textContent = err.message;
  }
});

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginError").textContent = "";
  try {
    const data = await withLoader("Opening the books…", api("/api/finance/auth/login", { method: "POST", body: JSON.stringify({ username: $("username").value.trim(), passcode: $("passcode").value }) }));
    show(true, data.officer);
    load();
  } catch (err) {
    $("loginError").textContent = err.message;
  }
  $("passcode").value = "";
});

document.addEventListener("click", async (e) => {
  const t = e.target.closest("button, tr[data-id]");
  if (!t) return;
  if (t.dataset.set) setTheme(t.dataset.set);
  if (t.dataset.page) go(t.dataset.page);
  if (t.dataset.status) { status = t.dataset.status; page = 0; render(); }
  if (t.dataset.id) openClaim(t.dataset.id);
  if ("logout" in t.dataset) {
    await api("/api/finance/auth/logout", { method: "POST" }).catch(() => {});
    claims = [];
    show(false);
  }
});
$("rows").addEventListener("keydown", (e) => e.key === "Enter" && e.target.dataset.id && openClaim(e.target.dataset.id));
$("search").addEventListener("input", () => { page = 0; render(); });
$("level").addEventListener("change", () => { page = 0; render(); });
$("prev").onclick = () => { page--; render(); };
$("next").onclick = () => { page++; render(); };
$("refresh").onclick = load;
$("cancel").onclick = () => $("reject").close();
$("preview").onclick = () => reconcile(false);
$("apply").onclick = () => reconcile(true);
$("csv").onchange = () => { $("apply").disabled = true; $("summary").textContent = $("results").innerHTML = ""; };

go("claims");
setTheme(window.theme || "system");
withLoader("Checking your session…", api("/api/finance/auth/me")).then((me) => { show(true, me.officer); load(); }).catch(() => show(false));

// Clicking outside a panel closes it
document.querySelectorAll("dialog").forEach((d) => d.addEventListener("mousedown", (e) => {
  const r = d.getBoundingClientRect();
  if (e.target === d && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) d.close();
}));

$("detail").addEventListener("close", () => {
  if ($("detail").open) return; // reopened for another claim
  document.body.classList.remove("split");
  document.querySelectorAll("tr.sel").forEach((row) => row.classList.remove("sel"));
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("reject").open && $("detail").open) $("detail").close();
});
