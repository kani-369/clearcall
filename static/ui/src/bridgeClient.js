/**
 * ClearCall Forge Bridge Client (`static/ui/src/bridgeClient.js`)
 *
 * Calls `globalThis.__bridge.callBridge` lazily inside async helpers (and waits
 * up to 5 seconds if Forge injects `__bridge` asynchronously), so top-level
 * module evaluation can NEVER throw `BridgeAPIError` before React mounts.
 */

import 'iframe-resizer/js/iframeResizer.contentWindow';

export const MODULE_KEYS = {
  HUB: 'clearcall-hub',
  RISK_PANEL: 'clearcall-risk-panel',
  JSM_VIP: 'clearcall-jsm-vip'
};

const BRIDGE_WAIT_TIMEOUT_MS = 5000;
const BRIDGE_POLL_INTERVAL_MS = 40;
const CONTEXT_TIMEOUT_MS = 5000;

/**
 * Wait until Forge's Custom UI host attaches `globalThis.__bridge.callBridge`.
 *
 * @param {number} [timeoutMs]
 * @returns {Promise<Function>}
 */
async function waitForCallBridge(timeoutMs = BRIDGE_WAIT_TIMEOUT_MS) {
  const existing = globalThis?.__bridge?.callBridge;
  if (typeof existing === 'function') {
    return existing;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, BRIDGE_POLL_INTERVAL_MS));
    const ready = globalThis?.__bridge?.callBridge;
    if (typeof ready === 'function') {
      return ready;
    }
  }

  throw new Error(
    'Unable to establish a connection with the Forge Custom UI bridge (globalThis.__bridge unavailable).'
  );
}

/**
 * Signal to the host Atlassian product that the Custom UI frame has mounted.
 */
export async function notifyBridgeReady() {
  try {
    const callBridge = await waitForCallBridge(2000);
    await callBridge('emitReadyEvent');
  } catch {
    // Ignore when host product or local preview does not implement emitReadyEvent.
  }
}

/**
 * Resolve Forge context with a 5-second timeout and fallback to `clearcall-hub`.
 *
 * @returns {Promise<{ moduleKey: string, siteUrl: string, issueKey: string|null, contextError: string|null }>}
 */
export async function loadForgeContext() {
  let timeoutId = null;
  try {
    const callBridge = await waitForCallBridge(BRIDGE_WAIT_TIMEOUT_MS);

    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error('Timed out waiting for Forge getContext() after 5000ms.'));
      }, CONTEXT_TIMEOUT_MS);
    });

    const context = await Promise.race([callBridge('getContext'), timeoutPromise]);
    return {
      moduleKey: context?.moduleKey || MODULE_KEYS.HUB,
      siteUrl: context?.siteUrl || '',
      issueKey: context?.extension?.issue?.key || null,
      contextError: null
    };
  } catch (err) {
    return {
      moduleKey: MODULE_KEYS.HUB,
      siteUrl: '',
      issueKey: null,
      contextError: err?.message || 'Unable to read Forge view context; defaulting to ClearCall Hub.'
    };
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
  }
}

/**
 * Call a backend Forge resolver method cleanly via `callBridge('invoke', ...)`.
 *
 * @param {string} functionKey
 * @param {object} [payload]
 * @returns {Promise<any>}
 */
export async function invokeResolver(functionKey, payload = {}) {
  const callBridge = await waitForCallBridge(BRIDGE_WAIT_TIMEOUT_MS);
  return callBridge('invoke', { functionKey, payload });
}

/**
 * Normalize any Jira/JSM or Confluence path/URL into a guaranteed relative
 * Atlassian path (e.g. `/browse/CLSD-9` or `/wiki/spaces/CS/pages/555`).
 *
 * Strips `https://<site>.atlassian.net` origins down to `pathname + search + hash`
 * and prefixes `/wiki` onto Confluence `/spaces/...` paths missing it.
 *
 * @param {string} pathOrUrl
 * @returns {string}
 */
export function normalizeAtlassianRelativePath(pathOrUrl) {
  const raw = String(pathOrUrl || '').trim();
  if (!raw) {
    return '';
  }

  let relativePath = raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      relativePath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      relativePath = raw;
    }
  }

  if (!relativePath.startsWith('/')) {
    relativePath = `/${relativePath}`;
  }

  if (relativePath.startsWith('/spaces/')) {
    relativePath = `/wiki${relativePath}`;
  }

  return relativePath;
}

/**
 * Navigate to an internal Atlassian path (`/browse/...` or `/wiki/...`) using
 * Forge's bridge `navigate` API (`router.navigate` same-tab first, falling back
 * to `router.open` new-tab only if same-tab throws).
 *
 * Never swallows errors silently — logs `[ClearCall Nav]` and returns `{ ok, method, url, error }`
 * so the UI can show an explicit error banner with the exact path and message.
 *
 * @param {string} pathOrUrl
 * @returns {Promise<{ ok: boolean, method: 'navigate' | 'open' | null, url: string, error: string | null }>}
 */
export async function openAtlassianPath(pathOrUrl) {
  const relativePath = normalizeAtlassianRelativePath(pathOrUrl);
  if (!relativePath) {
    const error = 'No valid Atlassian navigation path was provided.';
    console.error('[ClearCall Nav]', { target: pathOrUrl, error });
    return { ok: false, method: null, url: '', error };
  }

  console.info('[ClearCall Nav] Navigating to:', relativePath);

  let callBridge;
  try {
    callBridge = await waitForCallBridge(2000);
  } catch (bridgeErr) {
    const error = bridgeErr?.message || 'Forge Custom UI bridge is unavailable.';
    console.error('[ClearCall Nav] Bridge unavailable:', relativePath, bridgeErr);
    return { ok: false, method: null, url: relativePath, error };
  }

  try {
    await callBridge('navigate', { url: relativePath, type: 'same-tab' });
    return { ok: true, method: 'navigate', url: relativePath, error: null };
  } catch (navErr) {
    console.warn('[ClearCall Nav] router.navigate failed, falling back to router.open:', {
      relativePath,
      error: navErr?.message || String(navErr)
    });

    try {
      await callBridge('navigate', { url: relativePath, type: 'new-tab' });
      return { ok: true, method: 'open', url: relativePath, error: null };
    } catch (openErr) {
      const error =
        openErr?.message || navErr?.message || `Failed to navigate to ${relativePath}.`;
      console.error('[ClearCall Nav] Both router.navigate and router.open failed:', {
        relativePath,
        navigateError: navErr?.message || String(navErr),
        openError: openErr?.message || String(openErr)
      });
      return { ok: false, method: null, url: relativePath, error };
    }
  }
}

/**
 * Open ClearCall Copilot in Rovo if available, otherwise return the suggested
 * prompt so the UI can show a clear inline notice instead of failing silently.
 *
 * @param {string} prompt
 * @returns {Promise<{ opened: boolean, prompt: string, reason: string|null }>}
 */
export async function openClearCallCopilot(prompt) {
  const cleanPrompt = String(prompt || '').trim();

  try {
    const callBridge = await waitForCallBridge(2000);
    const enabled = await callBridge('isRovoEnabled');
    if (!enabled) {
      console.info('[ClearCall Rovo] Rovo Chat is not enabled for this user/site.');
      return {
        opened: false,
        prompt: cleanPrompt,
        reason: 'Rovo Chat is not enabled for this user or site. Copy and run this prompt in Rovo Chat:'
      };
    }

    const success = await callBridge('openRovo', {
      agentName: 'ClearCall Copilot',
      agentKey: 'clearcall-copilot',
      prompt: cleanPrompt
    });

    if (success === false) {
      console.warn('[ClearCall Rovo] openRovo returned false in current view.');
      return {
        opened: false,
        prompt: cleanPrompt,
        reason: 'Unable to open Rovo Chat automatically in this view. Copy and run this prompt in Rovo Chat:'
      };
    }

    return {
      opened: true,
      prompt: cleanPrompt,
      reason: null
    };
  } catch (err) {
    console.error('[ClearCall Rovo] Failed to open ClearCall Copilot:', err);
    return {
      opened: false,
      prompt: cleanPrompt,
      reason:
        err?.message ||
        'Unable to open Rovo Copilot automatically here. Copy and run this prompt in Rovo Chat:'
    };
  }
}

/**
 * Format currency numbers such as `420000` -> `$420,000`.
 *
 * @param {number} amount
 * @returns {string}
 */
export function formatCurrency(amount) {
  const numeric = Number(amount || 0);
  if (!Number.isFinite(numeric)) {
    return '$0';
  }
  return `$${Math.round(numeric).toLocaleString('en-US')}`;
}

/**
 * Compute human-friendly renewal countdown metadata from an ISO `YYYY-MM-DD` date.
 *
 * @param {string|null|undefined} renewalDate
 * @returns {{ label: string, tone: 'urgent' | 'soon' | 'normal' }}
 */
export function formatRenewalCountdown(renewalDate) {
  if (!renewalDate) {
    return { label: 'No renewal date', tone: 'normal' };
  }

  const targetMs = Date.parse(`${String(renewalDate).slice(0, 10)}T00:00:00.000Z`);
  if (Number.isNaN(targetMs)) {
    return { label: String(renewalDate), tone: 'normal' };
  }

  const todayStr = new Date().toISOString().slice(0, 10);
  const todayMs = Date.parse(`${todayStr}T00:00:00.000Z`);
  const diffDays = Math.round((targetMs - todayMs) / (24 * 60 * 60 * 1000));

  if (diffDays < 0) {
    return { label: `Overdue ${Math.abs(diffDays)}d (${renewalDate})`, tone: 'urgent' };
  }
  if (diffDays === 0) {
    return { label: 'Renews today', tone: 'urgent' };
  }
  if (diffDays <= 7) {
    return { label: `${diffDays}d to renewal`, tone: 'urgent' };
  }
  if (diffDays <= 21) {
    return { label: `${diffDays}d to renewal`, tone: 'soon' };
  }
  return { label: `${diffDays}d to renewal`, tone: 'normal' };
}
