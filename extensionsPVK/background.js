/**
 * FocusNet - background.js
 * ------------------------
 * Manifest V3 Service Worker (ES Module).
 *
 * Responsibilities:
 * - Registers all Chrome API event listeners synchronously at top level.
 * - Preserves active tab detection and relays events to tracker.js.
 * - Handles service worker wakeup, browser startup, window focus, idle state,
 *   alarms, and popup UI commands safely.
 */

import {
  STORAGE_KEYS,
  clearUsageData,
  createDefaultSession,
  createDefaultSettings,
  ensureStorageInitialized,
  getAllState,
  getStateSlice,
  runSerialized,
  setStateSlice
} from "./storage.js";
import {
  checkpointRunningInterval,
  handleIdleStateChange,
  handleTabRemoved,
  handleTabSnapshot,
  handleWindowFocusChange,
  reconcileBrowserStateFromChrome,
  syncTrackingState
} from "./tracker.js";
import {
  addDomainRule,
  addUrlPatternRule,
  recordBlockedAttempt,
  removeDomainRule,
  removeUrlPatternRule
} from "./rules.js";
import {
  ALARM_NAMES,
  endSession,
  pauseSession,
  reconcileSessionOnStartup,
  resumeSession,
  startBreak,
  startSession,
  syncWithBackend
} from "./session.js";
import {
  clearUsageOnBackend,
  flushPendingSyncQueue,
  validateApiBaseUrl
} from "./api.js";

console.log("FocusNet background script loaded!");

const SMART_NOTIFICATION_ALARM = "focusnet-smart-deep-work";

async function scheduleSmartDeepWorkNotification() {
  try {
    const settings = await getStateSlice(
      STORAGE_KEYS.SETTINGS,
      createDefaultSettings
    );
    if (settings.demoMode || !settings.apiBaseUrl) return;
    const response = await fetch(
      `${settings.apiBaseUrl.replace(/\/+$/, "")}/api/smart-notification`,
      { headers: { Accept: "application/json" } }
    );
    if (!response.ok) return;
    const data = await response.json();
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(data.notify_at || "");
    if (!match) return;
    const now = new Date();
    const scheduled = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      Number(match[1]),
      Number(match[2]),
      0
    );
    if (scheduled <= now) scheduled.setDate(scheduled.getDate() + 1);
    await chrome.storage.local.set({
      smartDeepWorkNotification: data
    });
    chrome.alarms.create(SMART_NOTIFICATION_ALARM, {
      when: scheduled.getTime(),
      periodInMinutes: 1440
    });
  } catch (error) {
    console.warn("[FocusNet] Smart notification setup skipped:", error?.message);
  }
}

async function configureIdleAndPeriodicAlarm() {
  try {
    const settings = await getStateSlice(
      STORAGE_KEYS.SETTINGS,
      createDefaultSettings
    );
    const threshold = Math.max(
      15,
      Number(settings.idleThresholdSeconds) || 60
    );
    if (chrome.idle?.setDetectionInterval) {
      chrome.idle.setDetectionInterval(threshold);
    }
    if (chrome.alarms?.create) {
      chrome.alarms.create(ALARM_NAMES.PERIODIC_TICK, {
        periodInMinutes: 0.5
      });
    }
  } catch (error) {
    console.warn("[FocusNet] Setup warning:", error?.message);
  }
}

async function bootstrapServiceWorker(reason) {
  await ensureStorageInitialized();
  await configureIdleAndPeriodicAlarm();
  await reconcileSessionOnStartup().catch((error) =>
    console.warn("[FocusNet] Startup reconciliation skipped:", error?.message)
  );
  await scheduleSmartDeepWorkNotification().catch((error) =>
    console.warn("[FocusNet] Smart notification setup skipped:", error?.message)
  );
  console.log(`[FocusNet] Service worker ready (${reason}).`);
}

/* ---------- Lifecycle Events ---------- */

chrome.runtime.onInstalled.addListener(async () => {
  console.log("FocusNet installed successfully!");
  await bootstrapServiceWorker("onInstalled");
});

chrome.runtime.onStartup.addListener(async () => {
  await bootstrapServiceWorker("onStartup");
});

/* ---------- Tab & Window Monitoring (Module 2) ---------- */

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    await ensureStorageInitialized();
    await syncWithBackend();
    const [tab, win] = await Promise.all([
      chrome.tabs.get(activeInfo.tabId),
      chrome.windows.get(activeInfo.windowId)
    ]);

    // Always log active tab detection (preserved from initial implementation).
    console.log("Active Tab Changed!");
    console.log("Tab Title:", tab.title);
    console.log("Tab Domain:", tab.url ? new URL(tab.url).hostname : "none");

    // Multi-window guard: only count tab switches inside the focused window.
    if (win?.focused) {
      await handleTabSnapshot(tab, "onActivated");
    }
  } catch (error) {
    console.error("Active tab error:", error?.message || error);
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  try {
    if (!tab?.active) {
      return;
    }
    if (!changeInfo.url && !changeInfo.title && changeInfo.status !== "complete") {
      return;
    }
    await syncWithBackend();

    const win = await chrome.windows.get(tab.windowId);
    if (!win?.focused) {
      return;
    }

    await ensureStorageInitialized();
    if (changeInfo.url) {
      const [session, rulesState] = await Promise.all([
        getStateSlice(STORAGE_KEYS.SESSION, createDefaultSession),
        getStateSlice(STORAGE_KEYS.RULES, () => ({ urlRules: [], blockingEnabled: false }))
      ]);
      if (session.status === "active" && rulesState.blockingEnabled) {
        const destination = new URL(changeInfo.url);
        const matchingRule = (rulesState.urlRules || []).find((rule) => {
          if (!rule.enabled || rule.action !== "block") return false;
          if (rule.scope === "session" && session.status !== "active") return false;
          try {
            const pattern = new URL(rule.pattern.includes("://") ? rule.pattern : `https://${rule.pattern}`);
            return (destination.hostname === pattern.hostname ||
              destination.hostname.endsWith(`.${pattern.hostname}`)) &&
              destination.pathname.startsWith(pattern.pathname);
          } catch {
            return false;
          }
        });
        if (matchingRule) {
          const blockedUrl = chrome.runtime.getURL(
            `blocked.html?type=url&target=${encodeURIComponent(changeInfo.url)}`
          );
          await chrome.tabs.update(tabId, { url: blockedUrl });
          await recordBlockedAttempt({ target: changeInfo.url, ruleType: "url" });
          return;
        }
      }
    }
    await handleTabSnapshot(tab, "onUpdated");
  } catch (error) {
    // Tab or window might close mid-update; fail safely.
    console.warn("[FocusNet] onUpdated ignored:", error?.message);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  try {
    await ensureStorageInitialized();
    await handleTabRemoved(tabId);
  } catch (error) {
    console.warn("[FocusNet] onRemoved error:", error?.message);
  }
});

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  try {
    await ensureStorageInitialized();
    await syncWithBackend();
    await handleWindowFocusChange(windowId);
  } catch (error) {
    console.warn("[FocusNet] onFocusChanged error:", error?.message);
  }
});

/* ---------- Idle Detection (Module 3) ---------- */

chrome.idle.onStateChanged.addListener(async (newState) => {
  try {
    await ensureStorageInitialized();
    await handleIdleStateChange(newState);
  } catch (error) {
    console.warn("[FocusNet] idle.onStateChanged error:", error?.message);
  }
});

/* ---------- Alarms for MV3 Suspension Recovery ---------- */

chrome.alarms.onAlarm.addListener(async (alarm) => {
  try {
    await ensureStorageInitialized();
    if (alarm.name === SMART_NOTIFICATION_ALARM) {
      const stored = await chrome.storage.local.get("smartDeepWorkNotification");
      const data = stored.smartDeepWorkNotification;
      if (data && chrome.notifications?.create) {
        chrome.notifications.create("focusnet-smart-deep-work", {
          type: "basic",
          iconUrl: chrome.runtime.getURL("assets/icon128.png"),
          title: data.notification_title || "Your deep-work window is ready",
          message: data.notification_message || "Protect this block for focused study.",
          priority: 1
        });
      }
    } else if (alarm.name === ALARM_NAMES.SESSION_END) {
      await syncWithBackend();
      await reconcileSessionOnStartup();
    } else if (alarm.name === ALARM_NAMES.BREAK_END) {
      await syncWithBackend();
      await reconcileSessionOnStartup();
    } else if (alarm.name === ALARM_NAMES.PERIODIC_TICK) {
      await syncWithBackend();
      await reconcileSessionOnStartup();
      await checkpointRunningInterval(Date.now());
      await flushPendingSyncQueue();
    }
  } catch (error) {
    console.error("[FocusNet] Alarm handler error:", error);
  }
});

/* ---------- Popup & Blocked Page Message Bus ---------- */

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((error) =>
      sendResponse({
        ok: false,
        error: error?.message || "Unexpected FocusNet background error."
      })
    );
  // Return true so Chrome keeps the message channel open for async response.
  return true;
});

async function handleMessage(message) {
  await ensureStorageInitialized();

  switch (message?.type) {
    case "GET_STATE": {
      // Refresh window/tab reality when popup opens so UI shows accurate live state.
      void syncWithBackend();
      await reconcileSessionOnStartup();
      const state = await getAllState();
      return { state };
    }

    case "START_SESSION": {
      const session = await startSession(message.payload || {});
      const state = await getAllState();
      return { session, state };
    }

    case "PAUSE_SESSION": {
      const session = await pauseSession();
      const state = await getAllState();
      return { session, state };
    }

    case "RESUME_SESSION": {
      const session = await resumeSession();
      const state = await getAllState();
      return { session, state };
    }

    case "START_BREAK": {
      const session = await startBreak();
      const state = await getAllState();
      return { session, state };
    }

    case "END_SESSION": {
      const session = await endSession("manual");
      const state = await getAllState();
      return { session, state };
    }

    case "TOGGLE_TRACKING_PAUSE": {
      await runSerialized(async () => {
        const settings = await getStateSlice(
          STORAGE_KEYS.SETTINGS,
          createDefaultSettings
        );
        const nextPaused =
          typeof message.paused === "boolean"
            ? message.paused
            : !settings.trackingPaused;
        await setStateSlice(STORAGE_KEYS.SETTINGS, {
          ...settings,
          trackingPaused: nextPaused
        });
      });
      await syncTrackingState(Date.now());
      const state = await getAllState();
      return { state };
    }

    case "ADD_DOMAIN_RULE": {
      const session = await getStateSlice(
        STORAGE_KEYS.SESSION,
        createDefaultSession
      );
      const res = await addDomainRule(
        message.listType,
        message.domain,
        session.status === "active"
      );
      if (!res.ok) throw new Error(res.error);
      const state = await getAllState();
      return { state };
    }

    case "REMOVE_DOMAIN_RULE": {
      const session = await getStateSlice(
        STORAGE_KEYS.SESSION,
        createDefaultSession
      );
      await removeDomainRule(
        message.listType,
        message.domain,
        session.status === "active"
      );
      const state = await getAllState();
      return { state };
    }

    case "ADD_URL_RULE": {
      const session = await getStateSlice(
        STORAGE_KEYS.SESSION,
        createDefaultSession
      );
      const res = await addUrlPatternRule(
        message.rule || {},
        session.status === "active"
      );
      if (!res.ok) throw new Error(res.error);
      const state = await getAllState();
      return { state };
    }

    case "REMOVE_URL_RULE": {
      const session = await getStateSlice(
        STORAGE_KEYS.SESSION,
        createDefaultSession
      );
      await removeUrlPatternRule(message.ruleId, session.status === "active");
      const state = await getAllState();
      return { state };
    }

    case "UPDATE_SETTINGS": {
      const patch = message.settings || {};
      if (patch.apiBaseUrl !== undefined && !patch.demoMode) {
        const check = validateApiBaseUrl(patch.apiBaseUrl);
        if (!check.valid) {
          throw new Error(check.error);
        }
        patch.apiBaseUrl = check.normalizedUrl;
      }

      await runSerialized(async () => {
        const current = await getStateSlice(
          STORAGE_KEYS.SETTINGS,
          createDefaultSettings
        );
        await setStateSlice(STORAGE_KEYS.SETTINGS, { ...current, ...patch });
      });

      await configureIdleAndPeriodicAlarm();
      if (patch.demoMode === true) {
        await flushPendingSyncQueue();
      }
      const state = await getAllState();
      return { state };
    }

    case "SYNC_NOW": {
      const syncResult = await syncWithBackend();
      const flushResult = await flushPendingSyncQueue();
      const state = await getAllState();
      return { syncResult, flushResult, state };
    }

    case "CLEAR_USAGE_DATA": {
      await clearUsageData();
      const backendResult = await clearUsageOnBackend();
      if (!backendResult.ok && !backendResult.skipped) {
        throw new Error(backendResult.error || "Could not clear backend usage data.");
      }
      await reconcileBrowserStateFromChrome();
      const state = await getAllState();
      return { state, backendCleared: backendResult.ok };
    }

    case "RECORD_BLOCKED_ATTEMPT": {
      const [rulesState, session] = await Promise.all([
        recordBlockedAttempt({
          target: message.target,
          ruleType: message.ruleType
        }),
        getStateSlice(STORAGE_KEYS.SESSION, createDefaultSession)
      ]);
      return {
        blockedAttempts: rulesState.blockedAttempts,
        sessionName: session.name
      };
    }

    default:
      throw new Error(`Unknown message type: ${message?.type}`);
  }
}
