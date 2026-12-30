import { initialState } from "./data.js";
import { api } from "./api.js?v=7deef5c";

const storageKey = "focusnet-state-v1";

function loadState() {
  try {
    const saved = localStorage.getItem(storageKey);
    return saved ? { ...initialState, ...JSON.parse(saved) } : structuredClone(initialState);
  } catch (error) {
    console.warn("FocusNet could not restore saved mock state.", error);
    return structuredClone(initialState);
  }
}

let state = loadState();
const listeners = new Set();
let sessionRevision = 0;
let backendSyncSequence = 0;

function setBackendStatus(connected, error = null) {
  state = { ...state, backendConnected: connected, backendError: error };
  save();
  listeners.forEach((listener) => listener(state));
}

function persistSessionEnd(session, completedAt = Date.now()) {
  if (!session.id) return;
  api.endSession({
    sessionId: session.id,
    name: session.name,
    startedAt: session.startedAt,
    completedAt,
    eligibleBrowsingMs: session.eligibleBrowsingMs || 0,
  }).catch((error) => setBackendStatus(false, error.message));
}

function save() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(state));
  } catch (error) {
    console.warn("FocusNet could not save mock state.", error);
  }
}

export const store = {
  get() {
    return state;
  },
  update(updater) {
    state = updater(state);
    save();
    listeners.forEach((listener) => listener(state));
  },
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  async restoreAuth() {
    if (!localStorage.getItem("focusnet-access-token")) return false;
    try {
      const user = await api.me();
      this.update((current) => ({ ...current, user, authError: null }));
      return true;
    } catch {
      this.update((current) => ({ ...current, user: null, authError: null }));
      return false;
    }
  },
  async authenticate(mode, { name, email, password }) {
    this.update((current) => ({ ...current, authError: null }));
    const normalizedEmail = String(email || "").trim().toLowerCase();
    const normalizedPassword = String(password || "").trim();
    try {
      const result = mode === "register"
        ? await api.register({ name, email: normalizedEmail, password: normalizedPassword })
        : await api.login({ email: normalizedEmail, password: normalizedPassword });
      api.saveToken(result.accessToken);
      this.update((current) => ({
        ...current,
        user: result.user,
        session: structuredClone(initialState.session),
        rules: structuredClone(initialState.rules),
        activity: structuredClone(initialState.activity),
        backendAnalytics: null,
        backendRecommendations: null,
        smartNotification: null,
        authMode: "login",
        authError: null,
        profile: {
          ...current.profile,
          name: result.user.name,
          email: result.user.email,
          course: result.user.course || current.profile.course,
          year: result.user.year || current.profile.year,
          initials: result.user.name.split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase(),
        },
      }));
      void this.syncFromBackend();
      return true;
    } catch (error) {
      this.update((current) => ({ ...current, authError: error.message }));
      return false;
    }
  },
  async logout() {
    try {
      if (localStorage.getItem("focusnet-access-token")) await api.logout();
    } catch (error) {
      console.warn("FocusNet could not revoke the server session; clearing the local sign-in.", error);
    } finally {
      api.clearToken();
      state = {
        ...structuredClone(initialState),
        user: null,
        authMode: "login",
        authError: null,
        backendConnected: false,
        backendAnalytics: null,
        backendRecommendations: null,
      };
      save();
      listeners.forEach((listener) => listener(state));
    }
  },
  setAuthMode(mode) {
    this.update((current) => ({ ...current, authMode: mode, authError: null }));
  },
  navigate(page) {
    this.update((current) => ({ ...current, page }));
  },
  startSession({ name, duration, mode, blockedSites = [], allowedSites = [] }) {
    sessionRevision += 1;
    const startedAt = Date.now();
    const sessionId = `dashboard-${startedAt}`;
    this.update((current) => ({
      ...current,
      page: "sessions",
      session: { id: sessionId, status: "active", name: name.trim(), duration, durationSeconds: duration * 60, mode, remaining: duration * 60, startedAt, endsAt: startedAt + duration * 60_000, blockedSites, allowedSites },
    }));
    api.startSession({
      sessionId,
      name: name.trim(),
      durationSeconds: duration * 60,
      startedAt,
      endsAt: startedAt + duration * 60_000,
      mode,
    }).then(() => {
      setBackendStatus(true);
      this.syncFromBackend();
    }).catch((error) => setBackendStatus(false, error.message));
  },
  toggleSession() {
    const currentSession = state.session;
    const sessionId = currentSession.id;
    let updatePayload = null;
    sessionRevision += 1;
    this.update((current) => {
      const session = current.session;
      if (session.status === "active") {
        const remaining = Math.max(0, session.remaining || Math.ceil((session.endsAt - Date.now()) / 1000));
        updatePayload = { sessionId, status: "paused", remainingSeconds: remaining };
        return { ...current, session: { ...session, status: "paused", remaining } };
      }
      if (session.status === "paused") {
        const endsAt = Date.now() + Math.max(0, session.remaining) * 1000;
        updatePayload = { sessionId, status: "active", endsAt };
        return { ...current, session: { ...session, status: "active", endsAt } };
      }
      return current;
    });
    if (updatePayload) {
      api.updateSessionState(updatePayload)
        .then(() => setBackendStatus(true))
        .catch((error) => setBackendStatus(false, error.message));
    }
  },
  endSession() {
    const currentSession = state.session;
    const completedAt = Date.now();
    sessionRevision += 1;
    this.update((current) => ({ ...current, session: { ...current.session, status: "completed", remaining: 0, completedAt } }));
    persistSessionEnd(currentSession, completedAt);
  },
  async syncFromBackend() {
    if (!state.user || !localStorage.getItem("focusnet-access-token")) return false;
    const requestSequence = ++backendSyncSequence;
    const revisionAtRequest = sessionRevision;
    try {
      const [health, rules, active, analytics, recommendations, smartNotification] = await Promise.all([
        api.health(),
        api.rules(),
        api.activeSession(),
        api.analytics(),
        api.recommendations(),
        api.smartNotification().catch(() => null),
      ]);
      const mappedRules = (rules.items || []).map((rule) => ({
        ...rule,
        type: rule.action === "allow" ? "allowed" : "blocked",
      }));
      const hasRemoteSession = active.active || active.status === "paused";
      const activeSession = hasRemoteSession ? {
        ...state.session,
        id: active.id,
        name: active.name,
        status: active.status || "active",
        mode: active.mode || "normal",
        duration: Math.max(1, Math.round(active.durationSeconds / 60)),
        durationSeconds: active.durationSeconds,
        remaining: active.status === "paused"
          ? Math.max(0, Number(active.remainingSeconds) || 0)
          : Math.max(0, Math.ceil((active.endsAt - Date.now()) / 1000)),
        startedAt: active.startedAt,
        endsAt: active.endsAt,
      } : state.session;
      if (requestSequence !== backendSyncSequence) return false;
      const shouldApplySession = revisionAtRequest === sessionRevision;
      state = {
        ...state,
        backendConnected: health.status === "ok",
        backendError: null,
        rules: Array.isArray(rules.items) ? mappedRules : state.rules,
        session: shouldApplySession
          ? hasRemoteSession
            ? activeSession
            : active.status === "completed" || state.session.id
              ? { ...state.session, status: "completed", remaining: 0 }
              : state.session
          : state.session,
        backendAnalytics: analytics,
        backendRecommendations: recommendations,
        smartNotification,
      };
      save();
      listeners.forEach((listener) => listener(state));
      return true;
    } catch (error) {
      setBackendStatus(false, error.message);
      return false;
    }
  },
  tick() {
    if (state.session.status !== "active") return;
    const remaining = Math.max(0, state.session.remaining - 1);
    const completed = remaining === 0;
    const endedSession = completed ? { ...state.session } : null;
    if (completed) sessionRevision += 1;
    state = { ...state, session: { ...state.session, remaining, status: remaining === 0 ? "completed" : "active" } };
    save();
    if (completed) {
      listeners.forEach((listener) => listener(state));
      persistSessionEnd(endedSession, Date.now());
    }
  },
};
