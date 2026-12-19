const API_BASE = "http://localhost:4000";

async function request(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    ...options,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export function loginStudent(matricNo) {
  return request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ matric_no: matricNo.trim().toUpperCase() }),
  });
}

export function logoutStudent() {
  return request("/api/auth/logout", { method: "POST" });
}

export function fetchStudentDues(matricNo) {
  const clean = encodeURIComponent(matricNo.trim().toUpperCase());
  return request(`/api/dues/${clean}`);
}

export function formatNairaFromKobo(amountKobo) {
  return new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency: "NGN",
    maximumFractionDigits: 2,
  }).format(Number(amountKobo) / 100);
}