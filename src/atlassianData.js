/**
 * ClearCall Atlassian Data Layer (Zero External Egress)
 *
 * All data stays strictly inside Atlassian Cloud:
 * - Tracked account registry persisted in Forge Key-Value Storage (`@forge/kvs`)
 *   under the `clearcall:accounts` namespace.
 * - Jira & Jira Service Management issues queried via Jira REST API v3 (`/rest/api/3/search/jql`).
 * - Confluence Account Brief metadata and Pre-Call Brief publishing via Confluence REST API v2
 *   (`/wiki/api/v2/pages/...`).
 */

const api = require('@forge/api');
const { route } = require('@forge/api');
const { kvs } = require('@forge/kvs');

const ACCOUNTS_STORAGE_KEY = 'clearcall:accounts';
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_RESULTS = 100;
const MAX_SEARCH_PAGES = 5;

/**
 * Resolve default Forge clients lazily so unit tests can inject mock clients
 * without requiring live Atlassian execution context.
 *
 * @param {object} [clients]
 * @returns {{ requestJira: Function, requestConfluence: Function, storage: object }}
 */
function resolveClients(clients = {}) {
  const userClient =
    clients.requestJira && clients.requestConfluence ? null : api.asUser();

  return {
    requestJira: clients.requestJira || ((url, init) => userClient.requestJira(url, init)),
    requestConfluence:
      clients.requestConfluence || ((url, init) => userClient.requestConfluence(url, init)),
    storage: clients.storage || kvs
  };
}

/**
 * Normalize an account key into a clean uppercase/slug-safe identifier.
 *
 * @param {string} accountKey
 * @returns {string}
 */
function normalizeAccountKey(accountKey) {
  return String(accountKey || '').trim();
}

/**
 * Build the Jira label used to tag issues belonging to an account.
 * Example: `DEMO-ACME` -> `clearcall-DEMO-ACME`.
 *
 * @param {string} accountKey
 * @returns {string}
 */
function buildAccountLabel(accountKey) {
  const cleanKey = normalizeAccountKey(accountKey);
  if (!cleanKey) {
    return '';
  }
  return cleanKey.toLowerCase().startsWith('clearcall-')
    ? cleanKey
    : `clearcall-${cleanKey}`;
}

/**
 * Escape a string literal for safe embedding inside a JQL double-quoted clause.
 *
 * @param {string} value
 * @returns {string}
 */
function escapeJqlString(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Escape special XML/HTML characters so dynamic issue summaries or owner names
 * cannot break Confluence Storage Format (XHTML) rendering.
 *
 * @param {string} value
 * @returns {string}
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Detect whether a string looks like an Atlassian accountId or ARI rather than
 * a human-readable display name (e.g. `712020:1b23c3aa-...` or UUID).
 *
 * @param {string|null|undefined} value
 * @returns {boolean}
 */
function looksLikeAccountId(value) {
  if (!value || typeof value !== 'string') {
    return true;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return true;
  }
  if (trimmed.includes(':')) {
    return true;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return true;
  }
  if (/^[0-9a-f]{24,}$/i.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Resolve an Atlassian accountId to a human-readable `displayName` via Jira REST API v3
 * (`/rest/api/3/user?accountId=...`), caching results per request so repeated lookups
 * across accounts or issues only hit Jira once.
 *
 * @param {string|null|undefined} accountId
 * @param {Function} requestJira
 * @param {Map<string, string|null>} [userCache]
 * @returns {Promise<string|null>}
 */
async function resolveJiraUserDisplayName(accountId, requestJira, userCache = new Map()) {
  const cleanId = accountId ? String(accountId).trim() : '';
  if (!cleanId) {
    return null;
  }

  if (userCache.has(cleanId)) {
    return userCache.get(cleanId);
  }

  if (typeof requestJira !== 'function') {
    return null;
  }

  try {
    const response = await requestJira(route`/rest/api/3/user?accountId=${cleanId}`, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });

    if (!response || !response.ok) {
      userCache.set(cleanId, null);
      return null;
    }

    const user = await response.json();
    const displayName =
      typeof user?.displayName === 'string' && user.displayName.trim()
        ? user.displayName.trim()
        : typeof user?.publicName === 'string' && user.publicName.trim()
          ? user.publicName.trim()
          : null;

    userCache.set(cleanId, displayName);
    return displayName;
  } catch {
    userCache.set(cleanId, null);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Forge Storage: Tracked Account Registry (`clearcall:accounts`)
// ---------------------------------------------------------------------------

/**
 * Load all tracked customer accounts from Forge Storage (`clearcall:accounts`).
 *
 * @param {object} [clients]
 * @returns {Promise<Array<object>>}
 */
async function getTrackedAccounts(clients = {}) {
  const { storage } = resolveClients(clients);
  const stored = await storage.get(ACCOUNTS_STORAGE_KEY);
  return Array.isArray(stored) ? stored : [];
}

/**
 * Find a single tracked account by key (case-insensitive) or label.
 *
 * @param {string} accountKey
 * @param {object} [clients]
 * @returns {Promise<object|null>}
 */
async function getTrackedAccount(accountKey, clients = {}) {
  const cleanKey = normalizeAccountKey(accountKey).toLowerCase();
  if (!cleanKey) {
    return null;
  }

  const accounts = await getTrackedAccounts(clients);
  return (
    accounts.find(
      (acct) =>
        String(acct.accountKey || '').toLowerCase() === cleanKey ||
        String(acct.label || '').toLowerCase() === cleanKey
    ) || null
  );
}

/**
 * Create or update a tracked account entry in the `clearcall:accounts` registry.
 *
 * @param {object} accountInput
 * @param {string} accountInput.accountKey
 * @param {string} [accountInput.name]
 * @param {string} [accountInput.label]
 * @param {string} [accountInput.confluencePageId]
 * @param {string} [accountInput.confluenceSpaceId]
 * @param {string} [accountInput.tier]
 * @param {string} [accountInput.renewalDate]
 * @param {object} [clients]
 * @returns {Promise<object>}
 */
async function upsertTrackedAccount(accountInput, clients = {}) {
  const accountKey = normalizeAccountKey(accountInput?.accountKey);
  if (!accountKey) {
    throw new Error('accountKey is required to register a tracked account.');
  }

  const { storage } = resolveClients(clients);
  const accounts = await getTrackedAccounts({ storage });
  const existingIndex = accounts.findIndex(
    (acct) => String(acct.accountKey || '').toLowerCase() === accountKey.toLowerCase()
  );

  const existing = existingIndex >= 0 ? accounts[existingIndex] : {};
  const record = {
    ...existing,
    ...accountInput,
    accountKey,
    name: accountInput.name || existing.name || accountKey,
    label: accountInput.label || existing.label || buildAccountLabel(accountKey),
    updatedAt: new Date().toISOString()
  };

  if (existingIndex >= 0) {
    accounts[existingIndex] = record;
  } else {
    accounts.push(record);
  }

  await storage.set(ACCOUNTS_STORAGE_KEY, accounts);
  return record;
}

/**
 * Remove a tracked account from the `clearcall:accounts` registry.
 *
 * @param {string} accountKey
 * @param {object} [clients]
 * @returns {Promise<boolean>} True if an account was removed.
 */
async function removeTrackedAccount(accountKey, clients = {}) {
  const cleanKey = normalizeAccountKey(accountKey).toLowerCase();
  const { storage } = resolveClients(clients);
  const accounts = await getTrackedAccounts({ storage });
  const nextAccounts = accounts.filter(
    (acct) => String(acct.accountKey || '').toLowerCase() !== cleanKey
  );

  if (nextAccounts.length === accounts.length) {
    return false;
  }

  await storage.set(ACCOUNTS_STORAGE_KEY, nextAccounts);
  return true;
}

// ---------------------------------------------------------------------------
// Jira & JSM Issue Classification + REST API v3 (`/rest/api/3/search/jql`)
// ---------------------------------------------------------------------------

/**
 * Inspect custom fields and labels to determine if a JSM/Jira issue has a breached SLA.
 * Jira Service Management stores SLA state in custom field objects containing
 * `ongoingCycle` and/or `completedCycles`.
 *
 * @param {object} fields
 * @returns {boolean}
 */
function detectSlaBreach(fields) {
  if (!fields || typeof fields !== 'object') {
    return false;
  }

  const labels = Array.isArray(fields.labels)
    ? fields.labels.map((label) => String(label).toLowerCase())
    : [];
  if (labels.includes('sla-breached') || labels.includes('breached-sla')) {
    return true;
  }

  for (const value of Object.values(fields)) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    if (value.ongoingCycle && value.ongoingCycle.breached === true) {
      return true;
    }
    if (
      Array.isArray(value.completedCycles) &&
      value.completedCycles.some((cycle) => cycle && cycle.breached === true)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Determine if an issue's Jira Flagged field (`customfield_10021` or `flagged`) is set.
 *
 * @param {object} fields
 * @returns {boolean}
 */
function detectFlaggedField(fields) {
  const candidates = [fields?.flagged, fields?.customfield_10021];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length > 0) {
      return true;
    }
    if (candidate === true) {
      return true;
    }
  }
  return false;
}

/**
 * Determine whether a Jira issue represents a JSM / support incident
 * rather than a core Jira engineering work item.
 *
 * @param {object} issue
 * @returns {boolean}
 */
function isJsmSupportIssue(issue) {
  const fields = issue?.fields || {};
  const labels = Array.isArray(fields.labels)
    ? fields.labels.map((label) => String(label).toLowerCase())
    : [];

  if (
    labels.includes('jsm') ||
    labels.includes('incident') ||
    labels.includes('clearcall-incident') ||
    labels.includes('sla-breached')
  ) {
    return true;
  }

  // Explicit engineering task/blocker tags take precedence even inside a service_desk project.
  if (labels.includes('clearcall-blocker') || labels.includes('clearcall-task')) {
    return false;
  }

  const issueTypeName = String(fields.issuetype?.name || '').toLowerCase();
  if (/(incident|service request|support|problem|outage|alert)/.test(issueTypeName)) {
    return true;
  }

  // Fallback: presence of JSM SLA cycle structures on any custom field.
  for (const value of Object.values(fields)) {
    if (
      value &&
      typeof value === 'object' &&
      (Object.prototype.hasOwnProperty.call(value, 'ongoingCycle') ||
        Object.prototype.hasOwnProperty.call(value, 'completedCycles'))
    ) {
      return true;
    }
  }

  const projectTypeKey = String(fields.project?.projectTypeKey || '').toLowerCase();
  if (projectTypeKey === 'service_desk') {
    return !/^(task|bug|story|epic|sub-task|subtask)$/.test(issueTypeName);
  }

  return false;
}

/**
 * Normalize a raw Jira REST API v3 issue into ClearCall's structured work item shape.
 *
 * @param {object} issue
 * @param {Date} [referenceNow]
 * @returns {object}
 */
function normalizeJiraIssue(issue, referenceNow = new Date()) {
  const fields = issue?.fields || {};
  const statusName = fields.status?.name || 'Unknown';
  const statusCategory = fields.status?.statusCategory?.key || '';
  const priorityName = fields.priority?.name || 'Medium';
  const labels = Array.isArray(fields.labels) ? fields.labels : [];
  const resolved =
    fields.resolution !== null && fields.resolution !== undefined
      ? true
      : statusCategory.toLowerCase() === 'done';

  const normalizedLabels = labels.map((label) => String(label).toLowerCase());
  const flagged = detectFlaggedField(fields);
  const blocked =
    !resolved &&
    (statusName.toLowerCase().includes('blocked') ||
      flagged ||
      normalizedLabels.includes('blocked') ||
      normalizedLabels.includes('blocker'));

  const dueDate = typeof fields.duedate === 'string' ? fields.duedate : null;
  const todayDay = referenceNow.toISOString().slice(0, 10);
  const overdue = Boolean(!resolved && dueDate && dueDate.slice(0, 10) < todayDay);

  const slaBreached = detectSlaBreach(fields);
  const isCriticalPriority = ['critical', 'highest'].includes(priorityName.toLowerCase());

  return {
    id: issue?.id || null,
    key: issue?.key || 'UNKNOWN',
    summary: fields.summary || '',
    issueType: fields.issuetype?.name || 'Task',
    projectKey: fields.project?.key || null,
    projectTypeKey: fields.project?.projectTypeKey || null,
    status: statusName,
    statusCategory,
    priority: priorityName,
    isCriticalPriority,
    resolved,
    blocked,
    flagged,
    overdue,
    dueDate,
    slaBreached,
    labels,
    assignee: fields.assignee
      ? {
          accountId: fields.assignee.accountId,
          displayName: fields.assignee.displayName
        }
      : null,
    updatedAt: fields.updated || null
  };
}

/**
 * Query Jira REST API v3 (`/rest/api/3/search/jql`) for all issues tagged with
 * the account's label (e.g., `clearcall-DEMO-ACME`) and split them cleanly into
 * `jsmIncidents` and `jiraBlockers`.
 *
 * @param {string} accountKey
 * @param {object} [options]
 * @param {string} [options.labelOverride]
 * @param {Date|string} [options.now]
 * @param {object} [clients]
 * @returns {Promise<{
 *   accountLabel: string,
 *   jql: string,
 *   issues: Array<object>,
 *   jsmIncidents: Array<object>,
 *   jiraBlockers: Array<object>
 * }>}
 */
async function fetchAccountIssues(accountKey, options = {}, clients = {}) {
  const accountLabel = options.labelOverride || buildAccountLabel(accountKey);
  if (!accountLabel) {
    throw new Error('accountKey is required to query Jira issues.');
  }

  const { requestJira } = resolveClients(clients);
  const referenceNow = options.now ? new Date(options.now) : new Date();
  const jql = `labels = "${escapeJqlString(accountLabel)}" ORDER BY priority DESC, updated DESC`;

  const rawIssues = [];
  let nextPageToken = undefined;

  for (let page = 0; page < MAX_SEARCH_PAGES; page += 1) {
    const body = {
      jql,
      maxResults: DEFAULT_MAX_RESULTS,
      fields: ['*navigable'],
      ...(nextPageToken ? { nextPageToken } : {})
    };

    const response = await requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Jira search failed (${response.status}): ${errorText}`);
    }

    const payload = await response.json();
    if (Array.isArray(payload.issues)) {
      rawIssues.push(...payload.issues);
    }

    if (payload.isLast || !payload.nextPageToken) {
      break;
    }
    nextPageToken = payload.nextPageToken;
  }

  const issues = [];
  const jsmIncidents = [];
  const jiraBlockers = [];

  for (const rawIssue of rawIssues) {
    const normalized = normalizeJiraIssue(rawIssue, referenceNow);
    issues.push(normalized);

    if (isJsmSupportIssue(rawIssue)) {
      jsmIncidents.push(normalized);
    } else {
      jiraBlockers.push(normalized);
    }
  }

  return {
    accountLabel,
    jql,
    issues,
    jsmIncidents,
    jiraBlockers
  };
}

// ---------------------------------------------------------------------------
// Confluence REST API v2 (`/wiki/api/v2/pages/...`)
// ---------------------------------------------------------------------------

/**
 * Normalize a Confluence v2 page's `_links.webui` (or fallback `page.id`) into a
 * guaranteed relative path starting with `/wiki/`.
 *
 * Confluence REST v2 returns `_links.webui` without the `/wiki` prefix
 * (e.g., `/spaces/CS/pages/555`), which 404s unless prefixed with `/wiki`.
 *
 * @param {object} page
 * @returns {string|null}
 */
function buildConfluenceRelativePath(page) {
  const rawWebui = typeof page?._links?.webui === 'string' ? page._links.webui.trim() : '';

  if (rawWebui) {
    let pathPart = rawWebui;

    if (/^https?:\/\//i.test(rawWebui)) {
      try {
        const parsed = new URL(rawWebui);
        pathPart = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      } catch {
        pathPart = rawWebui;
      }
    }

    if (!pathPart.startsWith('/')) {
      pathPart = `/${pathPart}`;
    }

    if (pathPart === '/wiki' || pathPart.startsWith('/wiki/')) {
      return pathPart;
    }

    return `/wiki${pathPart}`;
  }

  const pageId = page?.id ? String(page.id).trim() : '';
  if (pageId) {
    return `/wiki/pages/viewpage.action?pageId=${encodeURIComponent(pageId)}`;
  }

  return null;
}

/**
 * Build a clean web URL from Confluence v2 `_links` metadata, always ensuring
 * `/wiki/` is present (and falling back to the normalized relative path when
 * `_links.base` is omitted).
 *
 * @param {object} page
 * @returns {string|null}
 */
function buildConfluenceWebUrl(page) {
  const relativePath = buildConfluenceRelativePath(page);
  if (!relativePath) {
    return null;
  }

  const rawBase = typeof page?._links?.base === 'string' ? page._links.base.trim() : '';
  if (rawBase && /^https?:\/\//i.test(rawBase)) {
    try {
      const baseUrl = new URL(rawBase);
      return `${baseUrl.origin}${relativePath}`;
    } catch {
      const cleanOrigin = rawBase.replace(/\/wiki\/?$/i, '').replace(/\/$/, '');
      return `${cleanOrigin}${relativePath}`;
    }
  }

  return relativePath;
}

/**
 * Fetch linked Confluence Account Brief metadata via Confluence REST API v2
 * (`/wiki/api/v2/pages/{pageId}`) and compute days since last update.
 * Returns `null` when no `pageId` is provided or if the page returns 404.
 *
 * @param {string|null|undefined} pageId
 * @param {object} [options]
 * @param {Date|string} [options.now]
 * @param {object} [clients]
 * @returns {Promise<{
 *   pageId: string,
 *   title: string,
 *   spaceId: string|null,
 *   versionNumber: number,
 *   updatedAt: string|null,
 *   daysSinceUpdate: number|null,
 *   webUrl: string|null
 * } | null>}
 */
async function fetchConfluenceBriefMetadata(pageId, options = {}, clients = {}) {
  const cleanPageId = pageId ? String(pageId).trim() : '';
  if (!cleanPageId) {
    return null;
  }

  const { requestConfluence } = resolveClients(clients);
  const referenceNow = options.now ? new Date(options.now) : new Date();

  const response = await requestConfluence(route`/wiki/api/v2/pages/${cleanPageId}`, {
    method: 'GET',
    headers: {
      Accept: 'application/json'
    }
  });

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Confluence page lookup failed (${response.status}): ${errorText}`);
  }

  const page = await response.json();
  const pageUpdatedAt = page.version?.createdAt || null;
  const overrideReviewedAt = options.lastReviewedAt || null;

  // If the tracked account carries an older explicit `lastReviewedAt` timestamp
  // (e.g. seeded historical brief metadata), use the older date for staleness checks.
  let effectiveUpdatedAt = pageUpdatedAt;
  if (overrideReviewedAt) {
    const overrideMs = Date.parse(overrideReviewedAt);
    const pageMs = pageUpdatedAt ? Date.parse(pageUpdatedAt) : NaN;
    if (!Number.isNaN(overrideMs) && (Number.isNaN(pageMs) || overrideMs < pageMs)) {
      effectiveUpdatedAt = overrideReviewedAt;
    }
  }

  let daysSinceUpdate = null;

  if (effectiveUpdatedAt) {
    const updatedMs = Date.parse(effectiveUpdatedAt);
    if (!Number.isNaN(updatedMs)) {
      daysSinceUpdate = Math.max(0, (referenceNow.getTime() - updatedMs) / MS_PER_DAY);
    }
  }

  const resolvedPageId = String(page.id || cleanPageId);
  const pageWithId = { ...page, id: resolvedPageId };

  return {
    pageId: resolvedPageId,
    title: page.title || 'Account Brief',
    spaceId: page.spaceId ? String(page.spaceId) : null,
    versionNumber: Number(page.version?.number || 1),
    authorId: page.version?.authorId ? String(page.version.authorId) : null,
    updatedAt: effectiveUpdatedAt,
    pageUpdatedAt,
    daysSinceUpdate,
    relativePath: buildConfluenceRelativePath(pageWithId),
    webUrl: buildConfluenceWebUrl(pageWithId)
  };
}

/**
 * Resolve a Confluence space ID when creating a new Pre-Call Brief page.
 *
 * @param {string|undefined} preferredSpaceId
 * @param {object} clients
 * @returns {Promise<string>}
 */
async function resolveTargetSpaceId(preferredSpaceId, clients) {
  if (preferredSpaceId) {
    return String(preferredSpaceId);
  }

  const { requestConfluence } = resolveClients(clients);
  const response = await requestConfluence(route`/wiki/api/v2/spaces?limit=1`, {
    method: 'GET',
    headers: {
      Accept: 'application/json'
    }
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Confluence space lookup failed (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  const firstSpace = Array.isArray(data.results) ? data.results[0] : null;
  if (!firstSpace?.id) {
    throw new Error('No Confluence space available to publish the ClearCall brief.');
  }
  return String(firstSpace.id);
}

/**
 * Format a Confluence Storage Format XHTML body for the Pre-Call Executive Brief.
 *
 * @param {object} params
 * @returns {string}
 */
function getDefaultTalkTrack(verdict, accountName, score) {
  if (verdict === 'CLEAR') {
    return `${accountName} sits at ${score}/100 (CLEAR). Active JSM incident exposure and Jira blocker penalties are minimal or zero, and engineering/support teams are aligned. Ready to proceed with the call as scheduled.`;
  }
  if (verdict === 'CAUTION') {
    return `${accountName} is ${score}/100 (CAUTION). Review the deduction receipts below and confirm owner ETAs before the customer call so the customer sees a single owned mitigation plan.`;
  }
  return `${accountName} is ${score}/100 (HOLD). Recommend pausing commercial renewal asks until accountable owners resolve the active critical JSM incidents/blockers and stabilize the account.`;
}

function formatPreCallBriefHtml({
  accountName,
  accountKey,
  meetingType = 'QBR',
  arr = null,
  renewalDate = null,
  readiness,
  jsmIncidents = [],
  jiraBlockers = [],
  owners = [],
  dataSource = 'rest_fallback',
  talkTrack = ''
}) {
  const score = readiness?.score ?? 100;
  const verdict = readiness?.verdict || 'CLEAR';
  const breakdown = Array.isArray(readiness?.breakdown) ? readiness.breakdown : [];
  const computedAt = readiness?.computedAt || new Date().toISOString();
  const sourceBadge = dataSource === 'teamwork_graph' ? 'Teamwork Graph' : 'REST Fallback';
  const resolvedTalkTrack = talkTrack || getDefaultTalkTrack(verdict, accountName, score);

  const breakdownRows = breakdown.length
    ? breakdown
        .map(
          (entry) =>
            `<tr><td>${escapeHtml(entry.reason)}</td><td><strong>${escapeHtml(
              entry.delta
            )}</strong></td><td>${escapeHtml((entry.itemKeys || []).join(', '))}</td></tr>`
        )
        .join('')
    : '<tr><td colspan="3">No deductions — all signals healthy.</td></tr>';

  const incidentItems = jsmIncidents.filter((item) => !item.resolved);
  const incidentList = incidentItems.length
    ? `<ul>${incidentItems
        .map(
          (item) =>
            `<li><strong>${escapeHtml(item.key)}</strong> (${escapeHtml(
              item.priority
            )}${item.slaBreached ? ', SLA Breached' : ''}): ${escapeHtml(item.summary)}</li>`
        )
        .join('')}</ul>`
    : '<p>No open JSM support incidents.</p>';

  const blockerItems = jiraBlockers.filter((item) => !item.resolved && (item.blocked || item.overdue));
  const blockerList = blockerItems.length
    ? `<ul>${blockerItems
        .map(
          (item) =>
            `<li><strong>${escapeHtml(item.key)}</strong> (${escapeHtml(
              item.status
            )}${item.overdue ? `, Due ${escapeHtml(item.dueDate)}` : ''}): ${escapeHtml(
              item.summary
            )}</li>`
        )
        .join('')}</ul>`
    : '<p>No blocked or overdue Jira engineering items.</p>';

  const ownerList = owners.length
    ? `<ul>${owners
        .map(
          (owner) =>
            `<li><strong>${escapeHtml(owner.displayName || owner.name || 'Unassigned')}</strong> (${escapeHtml(
              owner.role || 'Owner'
            )})${owner.teamName ? ` — Team: ${escapeHtml(owner.teamName)}` : ''}${
              Array.isArray(owner.relatedItems) && owner.relatedItems.length
                ? ` [${escapeHtml(owner.relatedItems.join(', '))}]`
                : ''
            }</li>`
        )
        .join('')}</ul>`
    : '<p>No accountable owners identified yet.</p>';

  const summaryRows = [
    `<tr><th>Account</th><td>${escapeHtml(accountName)} (<code>${escapeHtml(accountKey)}</code>)</td></tr>`,
    `<tr><th>Confidence Score</th><td><strong>${escapeHtml(score)}/100</strong></td></tr>`,
    `<tr><th>Verdict</th><td><strong>${escapeHtml(verdict)}</strong></td></tr>`,
    `<tr><th>Meeting Type</th><td>${escapeHtml(meetingType)}</td></tr>`,
    arr ? `<tr><th>ARR</th><td>${escapeHtml(arr)}</td></tr>` : '',
    renewalDate ? `<tr><th>Renewal Date</th><td>${escapeHtml(renewalDate)}</td></tr>` : '',
    `<tr><th>Computed At</th><td>${escapeHtml(computedAt)}</td></tr>`
  ]
    .filter(Boolean)
    .join('');

  return [
    `<h2>ClearCall Verdict: ${escapeHtml(verdict)} (${escapeHtml(score)}/100)</h2>`,
    `<table><tbody>${summaryRows}</tbody></table>`,
    `<h3>The Receipts (Score Deductions)</h3>`,
    `<table><thead><tr><th>Signal</th><th>Delta</th><th>Item Keys</th></tr></thead><tbody>${breakdownRows}</tbody></table>`,
    `<h3>Open JSM Incidents</h3>`,
    incidentList,
    `<h3>Blocked / Overdue Jira Work</h3>`,
    blockerList,
    `<h3>Accountable Owners <span class="clearcall-badge">[Source: ${escapeHtml(
      sourceBadge
    )}]</span></h3>`,
    ownerList,
    `<h3>Recommended Talk Track</h3>`,
    `<blockquote><p>${escapeHtml(resolvedTalkTrack)}</p></blockquote>`
  ].join('\n');
}

/**
 * Look up a Confluence page by exact title inside a given space.
 *
 * Uses `@forge/api` `route` interpolation so the title query parameter is
 * properly URL-encoded without double-encoding.
 *
 * @param {string} spaceId
 * @param {string} title
 * @param {Function} requestConfluence
 * @returns {Promise<object|null>}
 */
async function findConfluencePageByTitle(spaceId, title, requestConfluence) {
  const cleanSpaceId = spaceId ? String(spaceId).trim() : '';
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  if (!cleanSpaceId || !cleanTitle || typeof requestConfluence !== 'function') {
    return null;
  }

  try {
    const response = await requestConfluence(
      route`/wiki/api/v2/spaces/${cleanSpaceId}/pages?title=${cleanTitle}`,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json'
        }
      }
    );

    if (!response || !response.ok) {
      return null;
    }

    const payload = await response.json();
    const results = Array.isArray(payload?.results) ? payload.results : [];
    if (results.length === 0) {
      return null;
    }

    const exact = results.find((p) => String(p?.title || '').trim() === cleanTitle);
    return exact || results[0];
  } catch {
    return null;
  }
}

/**
 * Helper to execute a Confluence v2 page update (`PUT /wiki/api/v2/pages/{id}`),
 * incrementing `version.number`.
 *
 * @param {object} args
 * @returns {Promise<{ response: object, nextVersion: number }>}
 */
async function sendConfluencePageUpdate({ pageId, title, storageValue, meetingType, versionNumber, requestConfluence }) {
  const nextVersion = Number(versionNumber || 1) + 1;
  const response = await requestConfluence(route`/wiki/api/v2/pages/${String(pageId)}`, {
    method: 'PUT',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      id: String(pageId),
      status: 'current',
      title,
      body: {
        representation: 'storage',
        value: storageValue
      },
      version: {
        number: nextVersion,
        message: `Updated by ClearCall (${meetingType})`
      }
    })
  });
  return { response, nextVersion };
}

/**
 * Create or update a formatted Confluence Pre-Call Brief page for `publish-account-brief`.
 *
 * Handles title collisions cleanly so `Publish Pre-Call Brief` never fails with
 * HTTP 400 `"A page with this title already exists"`:
 * 1. Before creating or renaming a page to `title` in `spaceId`, searches for an
 *    existing page with that exact title and updates/re-links to it if found.
 * 2. Keeps a defensive fallback if `PUT` or `POST` still returns HTTP 400 mentioning
 *    `"already exists"` — looks up the conflicting page by title and updates it
 *    (or keeps the current page's existing title).
 *
 * @param {object} params
 * @param {string} params.accountKey
 * @param {string} [params.accountName]
 * @param {string} [params.meetingType='QBR']
 * @param {string} [params.spaceId]
 * @param {string} [params.pageId]
 * @param {object} params.readiness
 * @param {Array<object>} [params.jsmIncidents=[]]
 * @param {Array<object>} [params.jiraBlockers=[]]
 * @param {Array<object>} [params.owners=[]]
 * @param {object} [clients]
 * @returns {Promise<{
 *   action: 'created' | 'updated',
 *   pageId: string,
 *   title: string,
 *   versionNumber: number,
 *   relativePath: string|null,
 *   webUrl: string|null
 * }>}
 */
async function upsertAccountBriefPage(params, clients = {}) {
  const accountKey = normalizeAccountKey(params?.accountKey);
  if (!accountKey) {
    throw new Error('accountKey is required to publish a Confluence brief.');
  }

  const resolvedClients = resolveClients(clients);
  const { requestConfluence } = resolvedClients;
  const tracked = await getTrackedAccount(accountKey, resolvedClients);

  const accountName = params.accountName || tracked?.name || accountKey;
  const meetingType = params.meetingType || 'QBR';
  const targetPageId = params.pageId || tracked?.confluencePageId || null;

  const title = params.title || `ClearCall Pre-Call Brief: ${accountName} (${meetingType})`;
  const storageValue =
    params.bodyHtml ||
    formatPreCallBriefHtml({
      accountName,
      accountKey,
      meetingType,
      arr: params.arr || tracked?.arr || null,
      renewalDate: params.renewalDate || tracked?.renewalDate || null,
      readiness: params.readiness,
      jsmIncidents: params.jsmIncidents,
      jiraBlockers: params.jiraBlockers,
      owners: params.owners,
      dataSource: params.dataSource,
      talkTrack: params.talkTrack
    });
  const nowIso = new Date().toISOString();

  /**
   * Persist updated page link metadata and return normalized result.
   */
  const finalizeResult = async (action, pageObj, fallbackPageId, fallbackTitle, fallbackVersion, fallbackSpaceId, fallbackMeta = null) => {
    const finalPageId = String(pageObj?.id || fallbackPageId);
    const pageWithId = { ...(pageObj || {}), id: finalPageId };
    const result = {
      action,
      pageId: finalPageId,
      title: pageObj?.title || fallbackTitle,
      versionNumber: Number(pageObj?.version?.number || fallbackVersion || 1),
      relativePath: buildConfluenceRelativePath(pageWithId) || fallbackMeta?.relativePath || null,
      webUrl: buildConfluenceWebUrl(pageWithId) || fallbackMeta?.webUrl || null
    };

    await upsertTrackedAccount(
      {
        accountKey,
        name: accountName,
        confluencePageId: result.pageId,
        confluenceSpaceId: String(
          pageObj?.spaceId || fallbackSpaceId || tracked?.confluenceSpaceId || ''
        ) || undefined,
        lastReviewedAt: nowIso
      },
      resolvedClients
    );

    return result;
  };

  /**
   * Update a specific existing page by ID, handling HTTP 400 title conflicts defensively.
   */
  const updateTargetPage = async (pageMeta, effectiveSpaceId) => {
    const { response: updateResponse, nextVersion } = await sendConfluencePageUpdate({
      pageId: pageMeta.pageId,
      title,
      storageValue,
      meetingType,
      versionNumber: pageMeta.versionNumber,
      requestConfluence
    });

    if (updateResponse.ok) {
      const updatedPage = await updateResponse.json();
      return finalizeResult(
        'updated',
        updatedPage,
        pageMeta.pageId,
        title,
        nextVersion,
        effectiveSpaceId,
        pageMeta
      );
    }

    const errorText = await updateResponse.text();
    if (updateResponse.status === 400 && /already exists/i.test(errorText)) {
      const conflict = await findConfluencePageByTitle(effectiveSpaceId, title, requestConfluence);
      if (conflict?.id && String(conflict.id) !== String(pageMeta.pageId)) {
        const conflictMeta =
          (await fetchConfluenceBriefMetadata(conflict.id, {}, resolvedClients)) || {
            pageId: String(conflict.id),
            title: conflict.title || title,
            spaceId: conflict.spaceId ? String(conflict.spaceId) : effectiveSpaceId,
            versionNumber: Number(conflict.version?.number || 1),
            relativePath: buildConfluenceRelativePath(conflict),
            webUrl: buildConfluenceWebUrl(conflict)
          };
        const retryConflict = await sendConfluencePageUpdate({
          pageId: conflictMeta.pageId,
          title,
          storageValue,
          meetingType,
          versionNumber: conflictMeta.versionNumber,
          requestConfluence
        });
        if (!retryConflict.response.ok) {
          const retryErr = await retryConflict.response.text();
          throw new Error(
            `Confluence page update failed (${retryConflict.response.status}): ${retryErr}`
          );
        }
        const updatedConflict = await retryConflict.response.json();
        return finalizeResult(
          'updated',
          updatedConflict,
          conflictMeta.pageId,
          title,
          retryConflict.nextVersion,
          conflictMeta.spaceId || effectiveSpaceId,
          conflictMeta
        );
      }

      // Otherwise keep the current page's existing title so the update succeeds cleanly.
      const keepTitle = pageMeta.title || title;
      const retryKeep = await sendConfluencePageUpdate({
        pageId: pageMeta.pageId,
        title: keepTitle,
        storageValue,
        meetingType,
        versionNumber: pageMeta.versionNumber,
        requestConfluence
      });
      if (!retryKeep.response.ok) {
        const retryErr = await retryKeep.response.text();
        throw new Error(`Confluence page update failed (${retryKeep.response.status}): ${retryErr}`);
      }
      const updatedKeep = await retryKeep.response.json();
      return finalizeResult(
        'updated',
        updatedKeep,
        pageMeta.pageId,
        keepTitle,
        retryKeep.nextVersion,
        effectiveSpaceId,
        pageMeta
      );
    }

    throw new Error(`Confluence page update failed (${updateResponse.status}): ${errorText}`);
  };

  if (targetPageId) {
    const existing = await fetchConfluenceBriefMetadata(targetPageId, {}, resolvedClients);
    if (existing) {
      const effectiveSpaceId = existing.spaceId || params.spaceId || tracked?.confluenceSpaceId || null;

      // Pre-flight collision check when renaming to a different title in the same space.
      if (effectiveSpaceId && String(existing.title || '').trim() !== title.trim()) {
        const conflict = await findConfluencePageByTitle(effectiveSpaceId, title, requestConfluence);
        if (conflict?.id && String(conflict.id) !== String(existing.pageId)) {
          const conflictMeta =
            (await fetchConfluenceBriefMetadata(conflict.id, {}, resolvedClients)) || {
              pageId: String(conflict.id),
              title: conflict.title || title,
              spaceId: conflict.spaceId ? String(conflict.spaceId) : effectiveSpaceId,
              versionNumber: Number(conflict.version?.number || 1),
              relativePath: buildConfluenceRelativePath(conflict),
              webUrl: buildConfluenceWebUrl(conflict)
            };
          return updateTargetPage(conflictMeta, effectiveSpaceId);
        }
      }

      return updateTargetPage(existing, effectiveSpaceId);
    }
  }

  const spaceId = await resolveTargetSpaceId(
    params.spaceId || tracked?.confluenceSpaceId,
    resolvedClients
  );

  // Pre-flight collision check before creating a new page with `title`.
  const existingByTitle = await findConfluencePageByTitle(spaceId, title, requestConfluence);
  if (existingByTitle?.id) {
    const existingMeta =
      (await fetchConfluenceBriefMetadata(existingByTitle.id, {}, resolvedClients)) || {
        pageId: String(existingByTitle.id),
        title: existingByTitle.title || title,
        spaceId: existingByTitle.spaceId ? String(existingByTitle.spaceId) : spaceId,
        versionNumber: Number(existingByTitle.version?.number || 1),
        relativePath: buildConfluenceRelativePath(existingByTitle),
        webUrl: buildConfluenceWebUrl(existingByTitle)
      };
    return updateTargetPage(existingMeta, spaceId);
  }

  const createResponse = await requestConfluence(route`/wiki/api/v2/pages`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      spaceId,
      status: 'current',
      title,
      body: {
        representation: 'storage',
        value: storageValue
      }
    })
  });

  if (!createResponse.ok) {
    const errorText = await createResponse.text();
    // Defensive fallback if another page with the exact same title appeared or wasn't returned pre-flight.
    if (createResponse.status === 400 && /already exists/i.test(errorText)) {
      const conflict = await findConfluencePageByTitle(spaceId, title, requestConfluence);
      if (conflict?.id) {
        const conflictMeta =
          (await fetchConfluenceBriefMetadata(conflict.id, {}, resolvedClients)) || {
            pageId: String(conflict.id),
            title: conflict.title || title,
            spaceId: conflict.spaceId ? String(conflict.spaceId) : spaceId,
            versionNumber: Number(conflict.version?.number || 1),
            relativePath: buildConfluenceRelativePath(conflict),
            webUrl: buildConfluenceWebUrl(conflict)
          };
        return updateTargetPage(conflictMeta, spaceId);
      }
    }
    throw new Error(`Confluence page creation failed (${createResponse.status}): ${errorText}`);
  }

  const createdPage = await createResponse.json();
  return finalizeResult('created', createdPage, String(createdPage.id), title, 1, spaceId);
}

module.exports = {
  ACCOUNTS_STORAGE_KEY,
  normalizeAccountKey,
  buildAccountLabel,
  getTrackedAccounts,
  getTrackedAccount,
  upsertTrackedAccount,
  removeTrackedAccount,
  isJsmSupportIssue,
  normalizeJiraIssue,
  fetchAccountIssues,
  fetchConfluenceBriefMetadata,
  findConfluencePageByTitle,
  buildConfluenceRelativePath,
  buildConfluenceWebUrl,
  looksLikeAccountId,
  resolveJiraUserDisplayName,
  getDefaultTalkTrack,
  escapeHtml,
  formatPreCallBriefHtml,
  upsertAccountBriefPage
};
