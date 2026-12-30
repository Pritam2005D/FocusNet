/**
 * FocusNet - popup.js
 * -------------------
 * Controller for the FocusNet popup interface (Module 7).
 * Communicates with background.js via chrome.runtime.sendMessage and ticks
 * live durations smoothly every second using stored timestamps.
 */

import { validateApiBaseUrl } from "./api.js";

let currentState = null;
let tickerId = null;

function formatDuration(ms) {
  const safeSeconds = Math.max(0, Math.floor((ms || 0) / 1000));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(
      seconds
    ).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(
    2,
    "0"
  )}`;
}

function showFeedback(text, isError = false) {
  const banner = document.getElementById("feedbackBanner");
  banner.textContent = text;
  banner.className = `feedback ${isError ? "feedback-error" : "feedback-ok"}`;
  setTimeout(() => {
    banner.classList.add("hidden");
  }, 3500);
}

async function sendAction(type, payload = {}) {
  return new Promise((resolve) => {
    if (!chrome?.runtime?.sendMessage) {
      showFeedback("FocusNet extension runtime is unavailable.", true);
      resolve(null);
      return;
    }
    chrome.runtime.sendMessage({ type, ...payload }, (response) => {
      if (chrome.runtime.lastError) {
        showFeedback(chrome.runtime.lastError.message, true);
        resolve(null);
        return;
      }
      if (!response?.ok) {
        showFeedback(response?.error || "Action failed.", true);
        resolve(null);
        return;
      }
      if (response.state) {
        currentState = response.state;
        renderState();
      }
      resolve(response);
    });
  });
}

function getLiveTrackingElapsedMs(state) {
  const tracking = state?.activeTracking;
  if (!tracking?.isTracking || !tracking.intervalStartedAt) {
    return 0;
  }
  const now = Date.now();
  const cap =
    state.session?.status === "active" && state.session?.endsAt
      ? Math.min(now, state.session.endsAt)
      : now;
  return Math.max(0, cap - tracking.intervalStartedAt);
}

function getSessionRemainingMs(session) {
  if (!session) return 0;
  if (session.status === "active" && session.endsAt) {
    return Math.max(0, session.endsAt - Date.now());
  }
  if (session.status === "paused" || session.status === "break") {
    return Math.max(0, session.remainingMsWhenPaused || 0);
  }
  if (session.status === "idle") {
    return (session.durationSeconds || 25 * 60) * 1000;
  }
  return 0;
}

function renderTimersOnly() {
  if (!currentState) return;
  const { session, activeTracking, usage } = currentState;

  // 1. Session countdown & progress bar
  const remainingMs = getSessionRemainingMs(session);
  const totalMs = (session.durationSeconds || 25 * 60) * 1000;
  document.getElementById("sessionTimer").textContent =
    formatDuration(remainingMs);

  let progressPct = 0;
  if (session.status === "completed") {
    progressPct = 100;
  } else if (session.status !== "idle" && totalMs > 0) {
    progressPct = Math.min(
      100,
      Math.max(0, ((totalMs - remainingMs) / totalMs) * 100)
    );
  }
  document.getElementById("sessionProgress").style.width = `${progressPct}%`;

  // 2. Live eligible active browsing duration
  const liveDelta = getLiveTrackingElapsedMs(currentState);
  const activeDomain = activeTracking?.domain;
  const storedSiteMs = activeDomain
    ? usage?.byDomain?.[activeDomain]?.totalMs || 0
    : 0;
  const liveSiteMs = storedSiteMs + (activeTracking?.isTracking ? liveDelta : 0);

  document.getElementById("activeSiteDuration").textContent = activeDomain
    ? formatDuration(liveSiteMs)
    : "00:00";

  const todayMs = (usage?.totalEligibleMs || 0) + liveDelta;
  document.getElementById("todayTotalTime").textContent =
    formatDuration(todayMs);
}

function renderState() {
  if (!currentState) return;
  const { settings, session, activeTracking, usage, rules, sync } = currentState;

  // Connection badge
  const connBadge = document.getElementById("connectionBadge");
  if (settings.demoMode) {
    connBadge.textContent = "Demo Mode";
    connBadge.className = "badge badge-demo";
  } else if (sync.connectionStatus === "connected") {
    connBadge.textContent = "Connected";
    connBadge.className = "badge badge-connected";
  } else {
    connBadge.textContent = "Disconnected";
    connBadge.className = "badge badge-disconnected";
  }

  // Tracking status pill
  const trackingBadge = document.getElementById("trackingBadge");
  const statusLabel = activeTracking?.statusLabel || "Idle";
  trackingBadge.textContent = statusLabel;
  if (statusLabel === "Tracking") {
    trackingBadge.className = "pill pill-tracking";
  } else if (statusLabel === "Paused" || statusLabel === "On Break") {
    trackingBadge.className = "pill pill-paused";
  } else if (statusLabel === "Session Completed") {
    trackingBadge.className = "pill pill-completed";
  } else {
    trackingBadge.className = "pill pill-idle";
  }

  // Session name & setup visibility
  document.getElementById("sessionNameDisplay").textContent =
    session.name || "No Active Study Session";
  const isIdleOrDone =
    session.status === "idle" || session.status === "completed";
  document
    .getElementById("sessionSetupFields")
    .classList.toggle("hidden", !isIdleOrDone);

  // Action buttons state
  document.getElementById("startBtn").disabled = !isIdleOrDone;
  document.getElementById("pauseBtn").disabled = session.status !== "active";
  document.getElementById("resumeBtn").disabled =
    session.status !== "paused" && session.status !== "break";
  document.getElementById("endBtn").disabled = isIdleOrDone;
  document.getElementById("breakBtn").disabled = session.status !== "active";

  const pauseTrackingBtn = document.getElementById("pauseTrackingBtn");
  pauseTrackingBtn.textContent = settings.trackingPaused
    ? "Resume Tracking"
    : "Pause Tracking";

  // Active site & reason
  document.getElementById("activeSite").textContent =
    activeTracking?.domain || "None / Inactive";
  document.getElementById("trackingReason").textContent =
    activeTracking?.reason || "Ready";

  // Domain breakdown list
  renderDomainBreakdown(usage, activeTracking);

  // Blocking status & attempts
  const blockingText = rules.blockingEnabled
    ? `Enabled (${rules.activeRuleCount} active rules)`
    : "Disabled (starts with session)";
  document.getElementById("blockingStatus").textContent = blockingText;
  document.getElementById("blockedAttempts").textContent = String(
    rules.blockedAttempts || 0
  );

  // Rules tab lists
  renderRuleLists(rules);

  // Settings tab values (only overwrite if not actively focused)
  document.getElementById("demoModeCheckbox").checked = Boolean(
    settings.demoMode
  );
  const apiInput = document.getElementById("apiUrlInput");
  if (document.activeElement !== apiInput) {
    apiInput.value = settings.apiBaseUrl || "";
  }
  const idleInput = document.getElementById("idleSecondsInput");
  if (document.activeElement !== idleInput) {
    idleInput.value = settings.idleThresholdSeconds || 60;
  }
  document.getElementById("accountStatusText").textContent = settings.authToken
    ? "Account connected. Token remains private on this device."
    : "Sign in with the account you use on the dashboard.";

  const syncTextEl = document.getElementById("syncStatusText");
  if (settings.demoMode) {
    syncTextEl.textContent =
      "Local Demo Mode active. No backend requests are sent.";
  } else {
    const queueCount = sync.pendingQueue?.length || 0;
    syncTextEl.textContent = sync.lastError
      ? `Status: ${sync.lastError} (Pending queue: ${queueCount})`
      : `Status: ${sync.connectionStatus} • Pending sync items: ${queueCount}`;
  }

  renderTimersOnly();
}

function renderDomainBreakdown(usage, activeTracking) {
  const listEl = document.getElementById("domainList");
  const liveDelta = getLiveTrackingElapsedMs(currentState);
  const entries = Object.entries(usage?.byDomain || {}).map(
    ([domain, info]) => ({
      domain,
      totalMs:
        (info.totalMs || 0) +
        (activeTracking?.isTracking && activeTracking.domain === domain
          ? liveDelta
          : 0)
    })
  );

  if (
    activeTracking?.isTracking &&
    activeTracking.domain &&
    !usage?.byDomain?.[activeTracking.domain]
  ) {
    entries.push({ domain: activeTracking.domain, totalMs: liveDelta });
  }

  entries.sort((a, b) => b.totalMs - a.totalMs);
  listEl.innerHTML = "";

  if (entries.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty-note";
    empty.textContent = "No eligible browsing recorded today.";
    listEl.appendChild(empty);
    return;
  }

  for (const item of entries.slice(0, 6)) {
    const li = document.createElement("li");
    li.className = "domain-item";
    const nameSpan = document.createElement("span");
    nameSpan.textContent = item.domain;
    const timeSpan = document.createElement("span");
    timeSpan.className = "mono";
    timeSpan.textContent = formatDuration(item.totalMs);
    li.append(nameSpan, timeSpan);
    listEl.appendChild(li);
  }
}

function renderRuleLists(rules) {
  const renderDomainList = (elId, items, listType) => {
    const ul = document.getElementById(elId);
    ul.innerHTML = "";
    if (!items || items.length === 0) {
      const empty = document.createElement("li");
      empty.className = "empty-note";
      empty.textContent = "None";
      ul.appendChild(empty);
      return;
    }
    for (const domain of items) {
      const li = document.createElement("li");
      li.className = "chip-item";
      const text = document.createElement("span");
      text.textContent = domain;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "remove-btn";
      btn.title = "Remove";
      btn.textContent = "×";
      btn.addEventListener("click", () =>
        sendAction("REMOVE_DOMAIN_RULE", { listType, domain })
      );
      li.append(text, btn);
      ul.appendChild(li);
    }
  };

  renderDomainList("allowlistEl", rules.allowlist, "allow");
  renderDomainList("blocklistEl", rules.blocklist, "block");

  const urlUl = document.getElementById("urlRulesList");
  urlUl.innerHTML = "";
  const urlRules = rules.urlRules || [];
  if (urlRules.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty-note";
    empty.textContent = "No URL pattern rules configured.";
    urlUl.appendChild(empty);
  } else {
    for (const rule of urlRules) {
      const li = document.createElement("li");
      li.className = "chip-item";
      const text = document.createElement("span");
      text.textContent = `[${rule.action.toUpperCase()}] ${rule.pattern}`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "remove-btn";
      btn.textContent = "×";
      btn.addEventListener("click", () =>
        sendAction("REMOVE_URL_RULE", { ruleId: rule.id })
      );
      li.append(text, btn);
      urlUl.appendChild(li);
    }
  }
}

function setupEventListeners() {
  // Tabs
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      document
        .querySelectorAll(".tab-btn")
        .forEach((b) => b.classList.toggle("active", b === btn));
      document
        .querySelectorAll(".tab-panel")
        .forEach((p) => p.classList.toggle("active", p.id === `tab-${target}`));
    });
  });

  // Session Controls
  document.getElementById("startBtn").addEventListener("click", async () => {
    const startButton = document.getElementById("startBtn");
    const name = document.getElementById("sessionNameInput").value.trim();
    const durationMinutes = Number(
      document.getElementById("sessionDurationSelect").value
    );
    startButton.disabled = true;
    showFeedback("Starting your focus session...");
    const result = await sendAction("START_SESSION", {
      payload: {
        name: name || "FocusNet Study Session",
        durationMinutes,
        mode: "deep",
        source: currentState?.settings?.demoMode ? "demo" : "backend"
      }
    });
    if (result) {
      showFeedback("Deep-focus session started.");
      void sendAction("SYNC_NOW");
    } else {
      startButton.disabled = false;
    }
  });

  document
    .getElementById("pauseBtn")
    .addEventListener("click", () => sendAction("PAUSE_SESSION"));

  document
    .getElementById("resumeBtn")
    .addEventListener("click", () => sendAction("RESUME_SESSION"));

  document
    .getElementById("endBtn")
    .addEventListener("click", () => sendAction("END_SESSION"));

  document
    .getElementById("breakBtn")
    .addEventListener("click", () => sendAction("START_BREAK"));

  document
    .getElementById("pauseTrackingBtn")
    .addEventListener("click", () => sendAction("TOGGLE_TRACKING_PAUSE"));

  // Domain & URL Rules
  document.getElementById("addDomainBtn").addEventListener("click", async () => {
    const input = document.getElementById("domainInput");
    const listType = document.getElementById("domainListType").value;
    const res = await sendAction("ADD_DOMAIN_RULE", {
      listType,
      domain: input.value
    });
    if (res) {
      input.value = "";
      showFeedback(`Added domain to ${listType}list.`);
    }
  });

  document
    .getElementById("addUrlRuleBtn")
    .addEventListener("click", async () => {
      const input = document.getElementById("urlPatternInput");
      const action = document.getElementById("urlActionSelect").value;
      const res = await sendAction("ADD_URL_RULE", {
        rule: { pattern: input.value, action, scope: "global" }
      });
      if (res) {
        input.value = "";
        showFeedback("Added URL filtering rule.");
      }
    });

  // Settings & Privacy
  document
    .getElementById("saveSettingsBtn")
    .addEventListener("click", async () => {
      const demoMode = document.getElementById("demoModeCheckbox").checked;
      const apiBaseUrl = document.getElementById("apiUrlInput").value.trim();
      const idleThresholdSeconds = Number(
        document.getElementById("idleSecondsInput").value
      );
      const res = await sendAction("UPDATE_SETTINGS", {
        settings: { demoMode, apiBaseUrl, idleThresholdSeconds }
      });
      if (res) {
        showFeedback("Settings saved.");
      }
    });

  document.getElementById("accountSignInBtn").addEventListener("click", async () => {
    const apiInput = document.getElementById("apiUrlInput");
    const apiBaseUrl = (
      apiInput.value.trim() || "https://focusnet-api-aefm.onrender.com"
    ).replace(/\/+$/, "");
    apiInput.value = apiBaseUrl;
    const email = document
      .getElementById("accountEmailInput")
      .value.trim()
      .toLowerCase();
    const password = document.getElementById("accountPasswordInput").value;
    if (!email || !password) {
      showFeedback("Enter your account email and password.", true);
      return;
    }
    const signInButton = document.getElementById("accountSignInBtn");
    signInButton.disabled = true;
    signInButton.textContent = "Signing in...";
    showFeedback("Connecting to the hosted account...");
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 90000);
    try {
      const urlCheck = validateApiBaseUrl(apiBaseUrl);
      if (!urlCheck.valid) throw new Error(urlCheck.error);
      const response = await fetch(`${urlCheck.normalizedUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ email, password }),
        signal: controller.signal,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail || "Sign-in failed.");
      window.clearTimeout(timeoutId);
      signInButton.disabled = false;
      signInButton.textContent = "Sign in & connect";
      document.getElementById("demoModeCheckbox").checked = false;
      if (chrome?.storage?.local) {
        const stored = await chrome.storage.local.get("focusnet_settings");
        await chrome.storage.local.set({
          focusnet_settings: {
            ...(stored?.focusnet_settings || {}),
            demoMode: false,
            apiBaseUrl,
            authToken: result.accessToken
          }
        });
      }
      void sendAction("SYNC_NOW");
      document.getElementById("accountPasswordInput").value = "";
      showFeedback(`Signed in as ${result.user.email}.`);
    } catch (error) {
      showFeedback(
        error.name === "AbortError"
          ? "The hosted backend is waking up. Wait a moment and try again."
          : error.message || "Could not connect to FocusNet.",
        true
      );
    } finally {
      window.clearTimeout(timeoutId);
      signInButton.disabled = false;
      signInButton.textContent = "Sign in & connect";
    }
  });

  document.getElementById("accountSignOutBtn").addEventListener("click", async () => {
    const settings = currentState?.settings;
    if (!settings?.authToken) {
      showFeedback("No account is signed in.", true);
      return;
    }
    try {
      await fetch(`${settings.apiBaseUrl.replace(/\/+$/, "")}/api/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${settings.authToken}` },
      });
    } catch {
      // Clearing the local token still signs this extension out if offline.
    }
    const result = await sendAction("UPDATE_SETTINGS", {
      settings: { demoMode: true, authToken: "" },
    });
    if (result) showFeedback("Signed out. Demo Mode is active.");
  });

  document
    .getElementById("syncNowBtn")
    .addEventListener("click", async () => {
      const res = await sendAction("SYNC_NOW");
      if (res) {
        showFeedback(
          currentState?.settings?.demoMode
            ? "Demo Mode active (live backend skipped)."
            : "Sync attempt completed."
        );
      }
    });

  document
    .getElementById("clearUsageBtn")
    .addEventListener("click", async () => {
      const res = await sendAction("CLEAR_USAGE_DATA");
      if (res) {
        showFeedback(res.backendCleared ? "Local and backend usage data cleared." : "Local usage data cleared (Demo Mode).");
      }
    });
}

document.addEventListener("DOMContentLoaded", async () => {
  setupEventListeners();
  await sendAction("GET_STATE");
  tickerId = setInterval(() => {
    renderTimersOnly();
  }, 1000);
});

window.addEventListener("unload", () => {
  if (tickerId) clearInterval(tickerId);
});
