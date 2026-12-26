const API_BASE =
  location.port === "4000" || location.protocol === "https:"
    ? ""
    : `${location.protocol}//${location.hostname}:4000`;
// Paste the payment checker's address between the quotes. The links stay hidden until you do.
const WHO_PAID_URL = "https://script.google.com/a/macros/cu.edu.ng/s/AKfycbwWEOV0T6ILyvDewwRAbDBUVZyv2jz1BbKCyXGUH6AUY8BHMSZcvQsMT0xQWPpAwZoM/exec";
const $ = (id) => document.getElementById(id);
let student = null, dues = [], claims = [], help = { restricted: false, account: null, requests: [] }, toastTimer, helpDue;

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const naira = (n) => "₦" + Number(n || 0).toLocaleString("en-NG", { minimumFractionDigits: 2 });
const levelOf = (d) => Number(d.level ?? student.current_level ?? 100);
const titleOf = (d) => `${levelOf(d)} Level course dues`;

// Rejected stays "rejected" (it used to be shown as "not paid")
function statusOf(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (["paid", "verified", "approved"].includes(s)) return ["verified", "Paid"];
  if (s.startsWith("pending")) return ["pending", "Under review"];
  if (s === "awaiting_confirmation") return ["", "Awaiting confirmation"];
  if (s === "rejected") return ["rejected", "Rejected"];
  return ["", "Not paid"];
}
const badge = (raw) => `<span class="badge ${statusOf(raw)[0]}">${statusOf(raw)[1]}</span>`;

async function api(path, options = {}) {
  const res = await fetch(API_BASE + path, { ...options, credentials: "include" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/api/auth/")) show(false);
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function show(signedIn) {
  $("app").hidden = !signedIn;
  $("loginView").hidden = signedIn;
  if (!signedIn) {
    document.querySelectorAll("dialog[open]").forEach((d) => d.close());
    student = null;
    dues = claims = [];
  }
}

function go(page) {
  ["dues", "history", "settings"].forEach((p) => ($(p).hidden = p !== page));
  $("title").textContent = { dues: "My dues", history: "Payment history", settings: "Settings" }[page];
  $("search").hidden = page !== "history";
  document.querySelectorAll("[data-page]").forEach((b) => b.classList.toggle("on", b.dataset.page === page));
}

function renderHeader() {
  const name = String(student.full_name || "").trim() || "Student";
  $("name").textContent = name;
  $("initial").textContent = name[0].toUpperCase();
  const matric = student.matric_no || (Number(student.current_level) === 100 ? "N/A" : "-");
  $("meta").textContent = [student.program, `${student.current_level || 100} Level`, `Reg ${student.reg_no || "-"}`, `Matric ${matric}`].filter(Boolean).join(" · ");
}

// What a student can do about an unpaid due
function actions(d, i) {
  const request = help.requests.find((r) => r.due_level === levelOf(d));
  const claim = `<button class="primary" data-due="${i}">Submit payment</button>`;
  const ask = `<button data-help="${i}">Having trouble paying?</button>`;
  if (request?.usable) return `<small class="muted">Approved until ${new Date(request.expires_at).toLocaleDateString("en-NG")}</small><br>${claim}`;
  if (request?.status === "pending") return `<small class="muted">Assistance requested ${when(request.created_at)}. Please don’t pay again.</small>${help.restricted ? "" : "<br>" + claim}`;
  const note = request?.status === "declined" ? `<small class="err">${esc(request.officer_note)}</small><br>` : "";
  return note + (help.restricted ? ask : `${ask} ${claim}`);
}

function renderDues() {
  const sum = (list) => list.reduce((t, d) => t + Number(d.amount || 0), 0);
  $("balance").textContent = naira(sum(dues.filter((d) => statusOf(d.status)[0] !== "verified")));
  const review = sum(dues.filter((d) => statusOf(d.status)[0] === "pending"));
  $("review").textContent = review ? `Includes ${naira(review)} under review` : "";
  const paid = dues.filter((d) => statusOf(d.status)[0] === "verified").length;
  $("meter").style.width = `${dues.length ? (paid / dues.length) * 100 : 0}%`;
  $("paidNote").textContent = `${paid} of ${dues.length} dues paid`;
  $("dueList").innerHTML = dues.map((d, i) => `
    <div class="item ${statusOf(d.status)[0]}">
      <strong>${esc(titleOf(d))}</strong><strong>${naira(d.amount)}</strong>
      ${badge(d.status)}${d.status === "awaiting_confirmation" ? `<small class="muted" style="grid-column:1/-1;justify-self:start;order:1">We couldn’t match a payment for this yet. If you paid, submit a claim with the details.</small>` : ""}
      <span>${["", "rejected"].includes(statusOf(d.status)[0]) ? actions(d, i) : ""}</span>
    </div>`).join("") || `<p class="empty">No dues recorded for you yet.</p>`;
}

function renderClaims() {
  const q = $("search").value.trim().toLowerCase();
  const list = claims.filter((c) => `${c.payment_ref} ${c.account_name}`.toLowerCase().includes(q));
  $("claimList").innerHTML = list.map((c) => {
    const note = c.rejection_reason || c.review_note || c.note;
    return `
    <div class="item">
      <strong>${esc(c.payment_ref || c.reference || c.id)}</strong><strong>${naira(c.amount)}</strong>
      <span class="muted">${esc(c.account_name || "-")}</span>${badge(c.status)}
      <small class="muted">Sent ${when(c.created_at)}</small><small class="muted">${statusOf(c.status)[0] !== "pending" && (c.decided_at || c.verified_at) ? `${statusOf(c.status)[0] === "verified" ? "Approved" : "Rejected"} ${when(c.decided_at || c.verified_at)}` : ""}</small>
      ${note ? `<span class="err">${esc(note)}</span>` : ""}
    </div>`;
  }).join("") || `<p class="empty">${q ? "No payments match your search." : "No payment claims submitted yet."}</p>`;
  const heading = { verified: "Payment confirmed", rejected: "Claim rejected", pending: "Claim received" };
  Notify.set(`student:${student.reg_no}`, [
    ...help.requests.filter((r) => ["approved", "declined"].includes(r.status)).map((r) => ({ id: `help${r.id}:${r.status}`, title: `Assistance request ${r.status}`,
      text: `${r.due_level} Level dues${r.officer_note ? ` · ${r.officer_note}` : ""}`, time: r.decided_at || r.created_at, open: () => go("dues") })),
    ...claims.map((c) => ({ id: `claim${c.id}:${statusOf(c.status)[0]}`, title: heading[statusOf(c.status)[0]] || "Claim update",
      text: `${naira(c.amount)} · ${c.payment_ref}${c.rejection_reason ? ` · ${c.rejection_reason}` : ""}`, time: c.decided_at || c.verified_at || c.created_at, open: () => go("history") })),
  ]);
}

async function load(quiet) {
  renderHeader();
  show(true);
  $("error").textContent = "";
  if (quiet !== true) {
    $("balance").textContent = "…";
    $("dueList").innerHTML = `<p class="empty">Loading your dues…</p>`;
  }
  try {
    const [d, c, h] = await Promise.all([api("/api/dues"), api("/api/claims"), api("/api/assistance").catch(() => help)]);
    help = h;
    if (d.program) student.program = d.program;
    dues = (d.dues || []).filter((x) => levelOf(x) <= Number(student.current_level || 100)).sort((a, b) => levelOf(a) - levelOf(b));
    claims = c.claims || [];
    renderHeader();
    renderDues();
    renderClaims();
    Live.start(() => student && load(true), () => Boolean(document.querySelector("dialog[open]")));
    Tour.first(`tour:student:${student.reg_no}`, window.TOUR, () => go("dues"));
  } catch (err) {
    if (!student || quiet === true) return;
    // Never show a ₦0.00 balance just because loading failed
    $("balance").textContent = "—";
    $("dueList").innerHTML = "";
    $("error").textContent = `${err.message}. Refresh the page to try again.`;
  }
}

function openClaim(due) {
  $("claimForm").reset();
  $("claimError").textContent = "";
  $("dueId").value = due.due_id ?? due.id ?? `level-${levelOf(due)}`;
  $("claimMeta").textContent = `${titleOf(due)} · ${naira(due.amount)}`;
  $("amount").value = Number(due.amount) > 0 ? Number(due.amount).toFixed(2) : "";
  // Left empty on purpose so students enter the real sender and date
  $("paymentDate").max = new Date().toLocaleDateString("en-CA");
  $("accountNumber").textContent = help.account?.number || "";
  $("accountBank").textContent = `Pay into ${help.account?.bank || ""}`;
  $("accountName2").textContent = help.account?.name || "";
  $("claim").showModal();
}

let firstTime = false;
async function openGate() {
  firstTime = !(await api("/api/account")).hasAccount;
  $("gateForm").reset();
  $("gateError").textContent = "";
  $("gateTitle").textContent = firstTime ? "Protect your account" : "Enter your password";
  $("gateText").textContent = firstTime ? "Create a password so only you can use your account. Use at least 8 characters." : "One more step to open your account.";
  document.querySelectorAll("#gate .new").forEach((el) => {
    el.hidden = !firstTime;
    el.querySelector("input").required = firstTime;
  });
  $("gatePassword").autocomplete = firstTime ? "new-password" : "current-password";
  $("gatePassword").minLength = firstTime ? 8 : 1;
  $("forgot").hidden = firstTime;
  $("gate").showModal();
}
$("gateCancel").onclick = async () => {
  await api("/api/auth/logout", { method: "POST" }).catch(() => {});
  $("gate").close();
};
$("gateForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (firstTime && $("gatePassword").value !== $("gateRepeat").value) return ($("gateError").textContent = "The passwords don’t match.");
  try {
    await api("/api/account", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: $("gateCode").value, email: $("gateEmail").value, password: $("gatePassword").value }),
    });
    $("gate").close();
    go("dues");
    load();
  } catch (err) {
    $("gateError").textContent = err.message;
  }
});

const json = (body) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
$("forgot").onclick = async () => {
  try {
    const { sentTo } = await api("/api/account/forgot", { method: "POST" });
    $("gate").close();
    $("codeForm").reset();
    $("codeError").textContent = "";
    $("codeText").textContent = `We sent a code to ${sentTo}. Check your spam folder too.`;
    $("resetCode").showModal();
  } catch (err) {
    $("gateError").textContent = err.message;
  }
};
$("codeCancel").onclick = () => $("resetCode").close();
$("codeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/account/reset", json({ code: $("code").value, password: $("codeSecret").value }));
    $("resetCode").close();
    go("dues");
    load();
  } catch (err) {
    $("codeError").textContent = err.message;
  }
});

$("changePassword").onclick = () => {
  $("passwordForm").reset();
  $("passwordError").textContent = "";
  $("passwordChange").showModal();
};
$("passwordCancel").onclick = () => $("passwordChange").close();
$("passwordForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if ($("newPassword").value !== $("againPassword").value) return ($("passwordError").textContent = "The new passwords don’t match.");
  try {
    await api("/api/account/password", json({ current: $("oldPassword").value, password: $("newPassword").value }));
    $("passwordChange").close();
    $("toast").textContent = "Password changed.";
    $("toast").hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ($("toast").hidden = true), 3500);
  } catch (err) {
    $("passwordError").textContent = err.message;
  }
});

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginError").textContent = "";
  const reg_no = $("regNo").value.trim();
  if (!reg_no) return ($("loginError").textContent = "Enter your registration number.");
  $("loginBtn").disabled = true;
  try {
    const data = await withLoader("Signing you in…", api("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reg_no, matric_no: $("matricNo").value.trim() || null }),
    }));
    if (!data.student) throw new Error("Unable to sign in. Check your details.");
    student = data.student;
    await openGate();
  } catch (err) {
    $("loginError").textContent = err.message;
  } finally {
    $("loginBtn").disabled = false;
  }
});

// Shrinks large photos in the browser to save storage and data
async function shrink(file) {
  if (!file.type.startsWith("image/") || file.size < 300 * 1024) return file;
  try {
    const image = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.75));
    return blob && blob.size < file.size ? new File([blob], "receipt.jpg", { type: "image/jpeg" }) : file;
  } catch {
    return file;
  }
}

$("claimForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("claimError").textContent = "";
  $("submit").disabled = true;
  $("submit").textContent = "Submitting…";
  try {
    const form = new FormData($("claimForm"));
    const picked = $("receipt").files[0];
    if (picked) {
      const file = await shrink(picked);
      if (file.size > 2 * 1024 * 1024) throw new Error("That file is too large. The limit is 2 MB.");
      form.set("receipt", file, file.name);
    }
    await api("/api/claims", { method: "POST", body: form });
    $("claim").close();
    $("toast").textContent = "Claim submitted for review.";
    $("toast").hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ($("toast").hidden = true), 3500);
    load();
  } catch (err) {
    $("claimError").textContent = err.message;
  } finally {
    $("submit").disabled = false;
    $("submit").textContent = "Submit claim";
  }
});

document.addEventListener("click", async (e) => {
  const t = e.target.closest("button");
  if (!t) return;
  if (t.dataset.set) setTheme(t.dataset.set);
  if (t.dataset.page) go(t.dataset.page);
  if (t.dataset.due) openClaim(dues[t.dataset.due]);
  if (t.dataset.help) {
    helpDue = dues[t.dataset.help];
    $("helpForm").reset();
    $("helpError").textContent = "";
    $("helpMeta").textContent = titleOf(helpDue);
    $("helpDialog").showModal();
  }
  if ("logout" in t.dataset && confirm("Are you sure you want to sign out?")) {
    await api("/api/auth/logout", { method: "POST" }).catch(() => {});
    $("loginForm").reset();
    show(false);
  }
});
$("copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText(help.account.number);
    $("copy").textContent = "Copied";
  } catch {
    $("copy").textContent = "Couldn’t copy. Select the number instead.";
  }
  setTimeout(() => ($("copy").textContent = "Copy account number"), 2000);
};
$("helpCancel").onclick = () => $("helpDialog").close();
$("helpForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/assistance", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ due_id: `level-${levelOf(helpDue)}`, reason: $("helpReason").value, message: $("helpMessage").value }),
    });
    $("helpDialog").close();
    load();
  } catch (err) {
    $("helpError").textContent = err.message;
  }
});
$("search").addEventListener("input", renderClaims);
$("replay").onclick = () => Tour.start(window.TOUR, () => go("dues"));
$("cancel").onclick = () => $("claim").close();

if (WHO_PAID_URL) {
  document.querySelectorAll("[data-paid]").forEach((a) => {
    a.href = WHO_PAID_URL;
    a.hidden = false;
  });
}
go("dues");
setTheme(window.theme || "system");
withLoader("Checking your session…", api("/api/auth/me")).then((me) => { student = me.student; return student ? load() : show(false); }).catch(() => show(false));