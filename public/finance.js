const API_BASE =
  window.location.protocol === "file:"
    ? "http://localhost:4000"
    : window.location.origin;

const loginView = document.getElementById("loginView");
const dashboardView = document.getElementById("dashboardView");
const officerLabel = document.getElementById("officerLabel");
const claimsBody = document.getElementById("claimsBody");
const bannerMsg = document.getElementById("bannerMsg");
const queueError = document.getElementById("queueError");

const receiptModal = document.getElementById("receiptModal");
const receiptTitle = document.getElementById("receiptTitle");
const receiptBody = document.getElementById("receiptBody");

const rejectModal = document.getElementById("rejectModal");
const rejectForm = document.getElementById("rejectForm");
const rejectReason = document.getElementById("rejectReason");
const rejectError = document.getElementById("rejectError");

const csvFileInput = document.getElementById("csvFileInput");
const previewCsvBtn = document.getElementById("previewCsvBtn");
const applyCsvBtn = document.getElementById("applyCsvBtn");
const reconSummary = document.getElementById("reconSummary");
const reconResults = document.getElementById("reconResults");

const SENSITIVE_QUERY_KEYS = ["username", "passcode", "password", "token"];

let currentStatus = "pending";
let pendingRejectClaimId = null;
let activeBlobUrl = null;

function scrubSensitiveUrlParams() {
  const url = new URL(window.location.href);
  let changed = false;
  for (const key of SENSITIVE_QUERY_KEYS) {
    if (url.searchParams.has(key)) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  if (changed) {
    window.history.replaceState({}, document.title, url.pathname + url.search + url.hash);
  }
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatNaira(amount) {
  const n = Number(amount || 0);
  return "₦" + n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function api(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    credentials: "include",
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function showLogin() {
  dashboardView.classList.add("hidden");
  loginView.classList.remove("hidden");
}

function showDashboard(officer) {
  officerLabel.textContent = `Officer: ${officer.username}`;
  loginView.classList.add("hidden");
  dashboardView.classList.remove("hidden");
}

function renderBadge(status) {
  const s = String(status || "pending").toLowerCase();
  const cls =
    s === "verified" ? "badge-verified" :
    s === "rejected" ? "badge-rejected" : "badge-pending";
  return `<span class="badge ${cls}">${escapeHtml(s)}</span>`;
}

function renderClaims(claims) {
  if (!claims.length) {
    claimsBody.innerHTML = `<tr><td colspan="7" class="muted">No ${escapeHtml(currentStatus)} claims.</td></tr>`;
    return;
  }

  claimsBody.innerHTML = claims.map((c) => {
    const filename = String(c.receipt_key || "").split("/").pop();
    const isPending = String(c.status || "").toLowerCase() === "pending";
    const auditNote = c.rejection_reason
      ? `<div class="msg-error" style="margin-top:4px;">Reason: ${escapeHtml(c.rejection_reason)}</div>`
      : c.verified_by
        ? `<div class="muted" style="margin-top:4px;">By ${escapeHtml(c.verified_by)}</div>`
        : "";

    return `
      <tr>
        <td>
          <strong>${escapeHtml(c.student_name)}</strong><br />
          <span class="muted">${escapeHtml(c.matric_no)} · L${escapeHtml(c.current_level)}</span>
        </td>
        <td>
          ${escapeHtml(c.due_title)}<br />
          <span class="muted">${escapeHtml(c.due_code || "")}</span>
        </td>
        <td>
          <strong>${escapeHtml(c.payment_ref)}</strong><br />
          <span class="muted">${escapeHtml(c.account_name)}</span>
        </td>
        <td>${formatNaira(c.amount)}</td>
        <td>${renderBadge(c.status)}${auditNote}</td>
        <td>
          ${filename
            ? `<button type="button" class="btn-ghost" data-receipt="${escapeHtml(filename)}" data-ref="${escapeHtml(c.payment_ref)}">View</button>`
            : `<span class="muted">None</span>`}
        </td>
        <td>
          ${isPending ? `
            <div class="row">
              <button type="button" class="btn-ok" data-approve="${escapeHtml(c.id)}">Approve</button>
              <button type="button" class="btn-bad" data-reject="${escapeHtml(c.id)}">Reject</button>
            </div>
          ` : `<span class="muted">Finalized</span>`}
        </td>
      </tr>
    `;
  }).join("");
}

async function loadClaims() {
  queueError.textContent = "";
  try {
    const data = await api(`/api/finance/claims?status=${encodeURIComponent(currentStatus)}`);
    renderClaims(data.claims || []);
  } catch (err) {
    if (err.status === 401) {
      showLogin();
      return;
    }
    queueError.textContent = err.message;
  }
}

function closeReceiptModal() {
  receiptModal.classList.remove("open");
  if (activeBlobUrl) {
    URL.revokeObjectURL(activeBlobUrl);
    activeBlobUrl = null;
  }
  receiptBody.innerHTML = "";
}

async function openReceipt(filename, ref) {
  receiptTitle.textContent = `Receipt — ${ref || filename}`;
  receiptBody.innerHTML = `<p class="muted">Loading receipt...</p>`;
  receiptModal.classList.add("open");

  try {
    const res = await fetch(`${API_BASE}/api/finance/receipts/${encodeURIComponent(filename)}`, {
      credentials: "include",
    });
    if (!res.ok) throw new Error(`Failed to fetch receipt (${res.status})`);

    const blob = await res.blob();
    if (activeBlobUrl) URL.revokeObjectURL(activeBlobUrl);
    activeBlobUrl = URL.createObjectURL(blob);

    if (blob.type === "application/pdf") {
      receiptBody.innerHTML = `<iframe class="receipt-frame" src="${activeBlobUrl}"></iframe>`;
    } else {
      receiptBody.innerHTML = `<img class="receipt-img" src="${activeBlobUrl}" alt="Payment receipt" />`;
    }
  } catch (err) {
    receiptBody.innerHTML = `<p class="msg-error">${escapeHtml(err.message)}</p>`;
  }
}

async function runReconcile(apply) {
  const file = csvFileInput.files?.[0];
  if (!file) {
    reconSummary.innerHTML = `<span class="msg-error">Choose a bank statement CSV file first.</span>`;
    return;
  }

  previewCsvBtn.disabled = true;
  applyCsvBtn.disabled = true;
  reconSummary.textContent = apply ? "Applying matched claims..." : "Previewing CSV matches...";

  try {
    const form = new FormData();
    form.append("csv", file);
    form.append("apply", String(apply));

    const res = await fetch(`${API_BASE}/api/finance/reconcile-csv`, {
      method: "POST",
      credentials: "include",
      body: form,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Reconciliation failed (${res.status})`);
    }

    const s = data.summary || {};
    reconSummary.innerHTML =
      `<span class="msg-ok" style="display:inline; margin:0;">` +
      `${apply ? "Applied" : "Preview"}: ${s.ready_or_approved || 0} matched, ` +
      `${s.amount_mismatch || 0} amount mismatches, ${s.unmatched_bank_row || 0} unmatched, ` +
      `${s.already_processed || 0} already processed, ${s.invalid_row || 0} invalid.</span>`;

    applyCsvBtn.disabled = apply || (s.ready_or_approved || 0) === 0;

    reconResults.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>Row</th>
            <th>Reference</th>
            <th>Bank Amount</th>
            <th>Outcome</th>
          </tr>
        </thead>
        <tbody>
          ${(data.results || []).map((r) => `
            <tr>
              <td>${escapeHtml(r.row)}</td>
              <td>${escapeHtml(r.payment_ref)}</td>
              <td>${r.amount != null ? formatNaira(r.amount) : "—"}</td>
              <td>${escapeHtml(r.outcome)}</td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    `;

    if (apply) {
      bannerMsg.textContent = `Reconciled ${data.approved_count || 0} claim(s).`;
      await loadClaims();
    }
  } catch (err) {
    reconSummary.innerHTML = `<span class="msg-error">${escapeHtml(err.message)}</span>`;
  } finally {
    previewCsvBtn.disabled = false;
  }
}

const loginForm = document.getElementById("loginForm");
const usernameInput = document.getElementById("username");
const passcodeInput = document.getElementById("passcode");

loginForm.setAttribute("method", "post");
loginForm.setAttribute("action", "#");
loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  e.stopPropagation();
  scrubSensitiveUrlParams();

  document.getElementById("loginError").textContent = "";
  const username = usernameInput.value.trim();
  const passcode = passcodeInput.value;

  try {
    const data = await api("/api/finance/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, passcode }),
    });
    passcodeInput.value = "";
    showDashboard(data.officer);
    await loadClaims();
  } catch (err) {
    passcodeInput.value = "";
    document.getElementById("loginError").textContent = err.message;
  }
});

document.getElementById("logoutBtn").addEventListener("click", async () => {
  await api("/api/finance/auth/logout", { method: "POST" }).catch(() => {});
  passcodeInput.value = "";
  showLogin();
});

document.getElementById("refreshBtn").addEventListener("click", () => {
  bannerMsg.textContent = "";
  loadClaims();
});

document.getElementById("statusTabs").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-status]");
  if (!btn) return;
  currentStatus = btn.dataset.status;
  document.querySelectorAll("#statusTabs .tab").forEach((t) => {
    t.classList.toggle("active", t === btn);
  });
  bannerMsg.textContent = "";
  loadClaims();
});

claimsBody.addEventListener("click", async (e) => {
  const receiptBtn = e.target.closest("button[data-receipt]");
  if (receiptBtn) {
    openReceipt(receiptBtn.dataset.receipt, receiptBtn.dataset.ref);
    return;
  }

  const approveBtn = e.target.closest("button[data-approve]");
  if (approveBtn) {
    const id = approveBtn.dataset.approve;
    approveBtn.disabled = true;
    queueError.textContent = "";
    try {
      await api(`/api/finance/claims/${encodeURIComponent(id)}/approve`, { method: "POST" });
      bannerMsg.textContent = "Claim approved and student due marked as paid.";
      await loadClaims();
    } catch (err) {
      queueError.textContent = err.message;
      approveBtn.disabled = false;
    }
    return;
  }

  const rejectBtn = e.target.closest("button[data-reject]");
  if (rejectBtn) {
    pendingRejectClaimId = rejectBtn.dataset.reject;
    rejectReason.value = "";
    rejectError.textContent = "";
    rejectModal.classList.add("open");
  }
});

rejectForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!pendingRejectClaimId) return;
  rejectError.textContent = "";

  try {
    await api(`/api/finance/claims/${encodeURIComponent(pendingRejectClaimId)}/reject`, {
      method: "POST",
      body: JSON.stringify({ reason: rejectReason.value.trim() }),
    });
    rejectModal.classList.remove("open");
    pendingRejectClaimId = null;
    bannerMsg.textContent = "Claim rejected and due returned to unpaid.";
    await loadClaims();
  } catch (err) {
    rejectError.textContent = err.message;
  }
});

csvFileInput.addEventListener("change", () => {
  applyCsvBtn.disabled = true;
  reconSummary.textContent = "";
  reconResults.innerHTML = "";
});
previewCsvBtn.addEventListener("click", () => runReconcile(false));
applyCsvBtn.addEventListener("click", () => runReconcile(true));

document.getElementById("closeReceiptBtn").addEventListener("click", closeReceiptModal);
receiptModal.addEventListener("click", (e) => {
  if (e.target === receiptModal) closeReceiptModal();
});

function closeRejectModal() {
  rejectModal.classList.remove("open");
  pendingRejectClaimId = null;
}
document.getElementById("closeRejectBtn").addEventListener("click", closeRejectModal);
document.getElementById("cancelRejectBtn").addEventListener("click", closeRejectModal);
rejectModal.addEventListener("click", (e) => {
  if (e.target === rejectModal) closeRejectModal();
});

(async function init() {
  scrubSensitiveUrlParams();
  try {
    const me = await api("/api/finance/auth/me");
    showDashboard(me.officer);
    await loadClaims();
  } catch {
    showLogin();
  }
})();