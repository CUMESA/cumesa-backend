const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const naira = (n) => "₦" + Number(n || 0).toLocaleString("en-NG", { minimumFractionDigits: 2 });
const STATUS = { submitted: "Awaiting approval", returned: "Returned for changes", rejected: "Rejected", approved: "Approved" };
let me, budgets = [], editing = null;

async function api(path, body) {
  const res = await fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Request failed"), { status: res.status });
  return data;
}
function toast(text) {
  $("toast").textContent = text;
  $("toast").hidden = false;
  setTimeout(() => ($("toast").hidden = true), 3500);
}

function addItem(item = {}) {
  const row = document.createElement("div");
  row.className = "item-row";
  row.innerHTML = `<input placeholder="Description" aria-label="Description" value="${esc(item.description)}" required><input type="number" min="0.01" step="any" placeholder="Qty" aria-label="Quantity" value="${esc(item.quantity)}" required><input type="number" min="0" step="0.01" placeholder="Unit cost" aria-label="Unit cost" value="${esc(item.unit_cost)}" required><button type="button">Remove</button>`;
  row.querySelector("button").onclick = () => { row.remove(); total(); };
  $("items").append(row);
}
const readItems = () => [...$("items").children].map((r) => { const [d, q, u] = r.querySelectorAll("input"); return { description: d.value, quantity: q.value, unit_cost: u.value }; });
const total = () => ($("total").textContent = `Total: ${naira(readItems().reduce((t, i) => t + i.quantity * i.unit_cost, 0))}`);
function clearForm() {
  editing = null;
  $("budgetForm").reset();
  $("formTitle").textContent = "New budget";
  $("items").innerHTML = "";
  addItem();
  total();
}

const table = (items) => `<div class="scroll"><table><thead><tr><th>Description</th><th>Qty</th><th>Unit cost</th><th>Total</th></tr></thead><tbody>${items.map((i) => `<tr><td>${esc(i.description)}</td><td>${esc(i.quantity)}</td><td>${naira(i.unit_cost)}</td><td>${naira(i.quantity * i.unit_cost)}</td></tr>`).join("")}</tbody></table></div>`;
const approvals = (b) => b.events.filter((e) => e.action === "approved" && e.version === b.version);

function draw() {
  $("list").innerHTML = budgets.map((b) => {
    const mine = approvals(b).some((e) => e.role === me.role);
    const decide = ["fin", "president"].includes(me.role) && ["submitted", "approved"].includes(b.status) && !b.releases.length;
    return `<details class="card" data-id="${b.id}"><summary><span><strong>${esc(b.activity)}</strong> <span class="muted">${esc(b.position)} · ${naira(b.total_kobo / 100)} · ${when(b.updated_at)}</span></span><span class="badge ${b.status === "approved" ? "verified" : b.status === "submitted" ? "" : "rejected"}">${stage(b)}</span></summary>
      <p>${esc(b.justification)}</p><p class="muted">Proposed date: ${esc(b.event_date)}</p>${table(b.items)}
      ${b.events.map((e) => `<p class="muted">Version ${e.version}: ${esc(e.actor)} ${esc(e.action)} · ${when(e.created_at)}${e.note ? ` · “${esc(e.note)}”` : ""}</p>`).join("")}
      <button type="button" data-do="print">Download PDF</button> ${me.role === "exec" && b.status !== "rejected" && !b.releases.length ? '<button type="button" data-do="edit">Edit</button>' : ""}
      ${decide ? `<input placeholder="Reason (to return or reject)" aria-label="Reason"><div class="row"><button type="button" class="danger" data-do="rejected">Reject</button><button type="button" data-do="returned">Ask for changes</button>${b.status === "submitted" && !mine ? '<button type="button" class="primary" data-do="approved">Approve</button>' : ""}</div>` : ""}${moneyPanel(b)}</details>`;
  }).join("") || '<p class="empty">No budgets yet.</p>';
  overview();
  Notify.set(`budget:${me.position}`, budgets.flatMap((b) => {
    const last = b.events[b.events.length - 1];
    const waiting = me.role !== "exec" && b.status === "submitted" && !approvals(b).some((e) => e.role === me.role);
    const news = me.role === "exec" ? b.status !== "submitted" || last : waiting;
    return news ? [{ id: `b${b.id}:${last.action}:${b.version}:${b.events.length}`, title: waiting ? "Budget waiting for you" : `Budget ${STATUS[b.status].toLowerCase()}`, text: `${b.activity}${last.note ? ` · ${last.note}` : ""}`, time: b.updated_at,
      open: () => { const card = document.querySelector(`[data-id="${b.id}"]`); card.open = true; card.scrollIntoView(); } }] : [];
  }));
}
const load = async () => { budgets = (await api("/api/budgets")).budgets; draw(); };

function printBudget(b) {
  $("print").innerHTML = `<img src="cumesa-logo.png" alt=""><h1>CUMESA budget #${b.id}</h1><p>${esc(b.position)} · version ${b.version} · ${STATUS[b.status]}</p><h2>${esc(b.activity)}</h2><p>${esc(b.justification)}</p><p>Proposed date: ${esc(b.event_date)}</p>${table(b.items)}<h2>Total: ${naira(b.total_kobo / 100)}</h2><h3>Approvals</h3>${approvals(b).map((e) => `<p>${esc(e.actor)} · ${new Date(e.created_at).toLocaleString("en-NG")}</p>`).join("") || "<p>Not yet approved.</p>"}`;
  window.print();
}

async function accounts() {
  $("accounts").innerHTML = (await api("/api/budgets/accounts")).accounts.map((a) => {
    const [state, tone] = !a.email ? ["Not set up", "empty-seat"] : !a.active ? ["Access off", "off"] : a.ready ? ["Active", "on"] : ["Invited", "wait"];
    const initials = a.name ? a.name.split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase() : "+";
    return `<details class="seat ${tone}"><summary><i class="face">${esc(initials)}</i><span><small>${esc(a.position)}</small><strong>${esc(a.name || "Add someone")}</strong><em>${esc(a.email || "No account yet")}</em></span><b>${state}</b></summary>
      <form data-position="${esc(a.position)}"><label>Name<input name="name" value="${esc(a.name)}" required></label><label>Email<input name="email" type="email" value="${esc(a.email)}" required></label>
      <label class="peek"><input type="checkbox" name="active" ${a.active === false ? "" : "checked"}>Can sign in</label>${a.email ? '<label class="peek"><input type="checkbox" name="reset">Reset their password</label>' : ""}<button class="primary">${a.email ? "Save" : "Send invite"}</button></form></details>`;
  }).join("");
}

document.addEventListener("click", async (e) => {
  const action = e.target.closest("[data-do]")?.dataset.do;
  if (!action) return;
  const card = e.target.closest("[data-id]");
  const b = budgets.find((x) => x.id === Number(card.dataset.id));
  if (action === "print") return printBudget(b);
  if (action === "edit") {
    editing = b.id;
    $("formTitle").textContent = `Editing: ${b.activity} (approvals will be needed again)`;
    $("activity").value = b.activity;
    $("justification").value = b.justification;
    $("date").value = b.event_date;
    $("items").innerHTML = "";
    b.items.forEach(addItem);
    total();
    return $("budgetForm").scrollIntoView();
  }
  try {
    await api(`/api/budgets/${b.id}/decision`, { decision: action, version: b.version, note: card.querySelector("input").value });
    toast("Recorded.");
    load();
  } catch (err) {
    toast(err.message);
  }
});
const submit = (id, work) => $(id).addEventListener("submit", async (e) => {
  e.preventDefault();
  try { await work(); } catch (err) { toast(err.message); }
});
submit("budgetForm", async () => {
  await api("/api/budgets", { id: editing, activity: $("activity").value, justification: $("justification").value, event_date: $("date").value, items: readItems() });
  clearForm();
  toast("Budget submitted.");
  load();
});
submit("passwordForm", async () => {
  await api("/api/budgets/password", { email: $("email").value, code: $("code").value, password: $("password").value });
  $("passwordForm").reset();
  toast("Password saved. You can sign in now.");
});
$("accounts").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api("/api/budgets/accounts", { position: f.dataset.position, name: f.elements.name.value, email: f.elements.email.value, active: f.elements.active.checked, reset: Boolean(f.elements.namedItem("reset")?.checked) });
    toast("Saved.");
    accounts();
  } catch (err) {
    toast(err.message);
  }
});
$("sendCode").onclick = () => api("/api/budgets/code", { email: $("email").value }).then(() => toast("If that email has an account, a code is on its way.")).catch((err) => toast(err.message));
$("addItem").onclick = () => addItem();
$("items").addEventListener("input", total);
$("clearBudget").onclick = clearForm;
$("out").onclick = async () => {
  await api(me.role === "fin" ? "/api/finance/auth/logout" : "/api/budgets/logout", {}).catch(() => {});
  location.href = "finance.html";
};
const tour = () => {
  const steps = [["Budgets", null, "h1", "Budgets", "A budget is approved only when both the Financial Secretary and the President approve it. Editing it cancels earlier approvals."]];
  if (me.role === "exec") steps.push(["Budgets", null, "#budgetForm", "Submit a budget", "Describe the activity and list each item. The total is worked out for you."]);
  steps.push(["Budgets", null, "#list", "Follow each budget", "Open one to see items, decisions, reasons and dates, or download it as a PDF."]);
  steps.push(["Budgets", null, "#list", "After approval", me.role === "fin" ? "Record the money when it arrives. Confirm spending receipts, then close the budget." : "Once the money is received, open the budget and upload a receipt for everything bought."]);
  if (me.role === "fin") steps.push(["Budgets", null, "#accountsBox", "Accounts", "Add the President and executives. Change the email at handover, and switch access off when needed."]);
  return steps;
};
$("tourButton").onclick = () => Tour.start(tour());

(async () => {
  clearForm();
  try {
    me = await api("/api/budgets/me");
  } catch {
    $("passwordForm").hidden = false;
    ["bell", "out", "tourButton"].forEach((id) => ($(id).hidden = true));
    return;
  }
  $("who").textContent = `${me.name} · ${me.position}`;
  $("budgetForm").hidden = me.role !== "exec";
  $("accountsBox").hidden = $("back").hidden = me.role !== "fin";
  await load();
  if (me.role === "fin") accounts();
  Tour.first(`tour:budgets:${me.position}`, tour());
  document.addEventListener("visibilitychange", () => !document.hidden && !document.querySelector("details[open]") && load().catch(() => {}));
})();

// Money after approval
const sum = (list, field) => list.reduce((t, x) => t + Number(x[field]), 0) / 100;
const stage = (b) => (b.status !== "approved" ? STATUS[b.status] : b.closed ? "Closed" : b.releases.length ? "Funds released" : "Awaiting money");
const field = (name, label, type = "number") => `<label>${label}<input name="${name}" type="${type}" ${type === "number" ? 'min="0.01" step="0.01"' : ""} required></label>`;

function moneyPanel(b) {
  if (b.status !== "approved") return "";
  const fin = me.role === "fin";
  const released = sum(b.releases, "released_kobo");
  const spent = sum(b.expenses.filter((x) => x.confirmed), "kobo");
  const remove = (type, x) => (fin ? `<button type="button" data-entry="${x.id}" data-type="${type}" data-action="remove">Remove</button>` : "");
  return `<h3>Money</h3><p><strong>${stage(b)}</strong></p>
    ${b.releases.map((r) => `<p>${esc(r.released_on)}: ${naira(r.released_kobo / 100)} received ${remove("release", r)}</p>`).join("")}
    <p class="muted">Received ${naira(released)} · Spent ${naira(spent)} · ${released >= spent ? `Unspent ${naira(released - spent)}` : `Overspent ${naira(spent - released)}`}</p>
    ${b.expenses.map((x) => `<p>${esc(x.spent_on)}: ${esc(x.description)} · ${naira(x.kobo / 100)} · <a href="/api/budgets/files/${esc(x.file_key)}" target="_blank" rel="noopener">receipt</a> · ${x.confirmed ? "Confirmed" : "Awaiting confirmation"} ${fin && !x.confirmed ? `<button type="button" data-entry="${x.id}" data-type="expense" data-action="confirm">Confirm</button>` : ""} ${remove("expense", x)}</p>`).join("")}
    ${fin && !b.closed ? `<details class="step"><summary>Money received</summary><form data-money="release">${field("date", "Date received", "date")}<label>Amount received (₦)<input name="amount" type="number" min="0.01" step="0.01" value="${Math.max(0, b.total_kobo / 100 - released) || ""}" required></label><button>Record money</button></form></details>` : ""}
    ${me.role !== "president" && b.releases.length && !b.closed ? `<details class="step"><summary>Add spending</summary><form data-money="expense">${field("date", "Date", "date")}${field("description", "What was bought", "text")}${field("amount", "Amount (₦)")}<label>Receipt (photo or PDF)<input name="file" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" required></label><button>Upload</button></form></details>` : ""}
    ${fin ? `<p><button type="button" data-close="${b.closed ? "reopen" : "close"}">${b.closed ? "Reopen budget" : "Close budget"}</button></p>` : ""}`;
}

function overview() {
  if (me.role === "exec") return;
  const approved = budgets.filter((b) => b.status === "approved");
  const releases = approved.flatMap((b) => b.releases);
  const released = sum(releases, "released_kobo");
  const spent = sum(approved.flatMap((b) => b.expenses.filter((x) => x.confirmed)), "kobo");
  const waiting = approved.filter((b) => !b.releases.length && !b.closed).reduce((t, b) => t + b.total_kobo / 100, 0);
  $("totals").innerHTML = `<p class="figures">${[["Approved budgets", sum(approved, "total_kobo")], ["Awaiting money", waiting], ["Received", released], ["Spent", spent], ["Unspent", released - spent]].map(([k, v]) => `<span><strong>${naira(v)}</strong> ${k}</span>`).join("")}</p>`;
}

// Photos are shrunk before upload
async function asData(file) {
  if (file.type.startsWith("image/") && file.size > 300000) {
    const image = await createImageBitmap(file);
    const scale = Math.min(1, 1500 / Math.max(image.width, image.height));
    const canvas = Object.assign(document.createElement("canvas"), { width: image.width * scale, height: image.height * scale });
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.75);
  }
  if (file.size > 1400000) throw new Error("That file is too large. The limit is 1.4 MB.");
  return new Promise((done) => { const reader = new FileReader(); reader.onload = () => done(reader.result); reader.readAsDataURL(file); });
}

async function send(card, path, body) {
  try {
    await api(`/api/budgets/${card.dataset.id}/${path}`, body);
    toast("Saved.");
    await load();
    document.querySelector(`[data-id="${card.dataset.id}"]`).open = true;
  } catch (err) {
    toast(err.message);
  }
}
$("list").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target;
  const kind = form.dataset.money;
  const body = Object.fromEntries([...new FormData(form)].filter(([k]) => k !== "file"));
  try {
    if (kind === "expense") body.file = await asData(form.elements.file.files[0]);
  } catch (err) {
    return toast(err.message);
  }
  send(form.closest("[data-id]"), kind === "expense" ? "expenses" : "money", kind === "expense" ? body : { ...body, action: kind });
});
$("list").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (b?.dataset.entry) send(b.closest("[data-id]"), "entry", { entry: b.dataset.entry, type: b.dataset.type, action: b.dataset.action });
  if (b?.dataset.close) send(b.closest("[data-id]"), "money", { action: b.dataset.close });
});

// Anything opened can be put away: one open at a time, each with its own Close button (Esc works too)
const closeSection = (section) => {
  section.open = false;
  section.querySelector("summary").scrollIntoView({ block: "nearest" });
};
document.addEventListener("toggle", (e) => {
  const section = e.target;
  if (section.tagName !== "DETAILS" || !section.open) return;
  [...section.parentElement.children].forEach((other) => other !== section && other.tagName === "DETAILS" && (other.open = false));
  if (section.querySelector(":scope > .shut")) return;
  const button = Object.assign(document.createElement("button"), { type: "button", className: "shut", textContent: "✕ Close" });
  button.onclick = () => closeSection(section);
  section.append(button);
}, true);
document.addEventListener("keydown", (e) => {
  const open = [...document.querySelectorAll("details[open]")].pop();
  if (e.key === "Escape" && open) closeSection(open);
});
