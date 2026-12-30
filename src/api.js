const API_BASE_URL = (
  window.FOCUSNET_API_URL ||
  document.querySelector('meta[name="focusnet-api-url"]')?.content ||
  "http://127.0.0.1:8000"
).replace(/\/+$/, "");
const AUTH_TOKEN_KEY = "focusnet-access-token";

async function request(path, { method = "GET", body, headers = {}, authenticated = true } = {}) {
  const token = localStorage.getItem(AUTH_TOKEN_KEY);
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 90000);
  let response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(authenticated && token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("The hosted server is taking too long to respond. Wait for it to wake and try again.");
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
  }
  if (response.status === 401 && authenticated) {
    localStorage.removeItem(AUTH_TOKEN_KEY);
  }
  if (!response.ok) {
    const raw = await response.text();
    let detail = raw;
    try {
      detail = JSON.parse(raw).detail || raw;
    } catch {
      detail = raw;
    }
    throw new Error(String(detail) || `Request failed (${response.status}).`);
  }
  return response.status === 204 ? null : response.json();
}

export const api = {
  health: () => request("/api/health"),
  register: (payload) => request("/api/auth/register", { method: "POST", body: payload, authenticated: false }),
  login: (payload) => request("/api/auth/login", { method: "POST", body: payload, authenticated: false }),
  me: () => request("/api/auth/me"),
  logout: () => request("/api/auth/logout", { method: "POST" }),
  saveToken: (token) => localStorage.setItem(AUTH_TOKEN_KEY, token),
  clearToken: () => localStorage.removeItem(AUTH_TOKEN_KEY),
  rules: () => request("/api/rules"),
  activeSession: () => request("/api/sessions/active"),
  startSession: (payload) => request("/api/sessions/start", { method: "POST", body: payload }),
  updateSessionState: (payload) => request("/api/sessions/state", { method: "POST", body: payload }),
  endSession: (payload) => request("/api/sessions/end", { method: "POST", body: payload }),
  analytics: () => request("/api/analytics"),
  recommendations: () => request("/api/recommendations"),
  smartNotification: () => request("/api/smart-notification", { authenticated: false }),
  usage: (payload, idempotencyKey) => request("/api/usage", {
    method: "POST",
    body: payload,
    headers: idempotencyKey ? { "X-Idempotency-Key": idempotencyKey } : {},
  }),
  saveRule: (payload) => request("/api/rules", { method: "POST", body: payload }),
  deleteRule: (id) => request(`/api/rules/${encodeURIComponent(id)}`, { method: "DELETE" }),
  clearUsage: () => request("/api/usage", { method: "DELETE" }),
};
