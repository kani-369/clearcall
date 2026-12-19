/**
 * ClearCall Shared Rovo & MCP Action Handlers (`src/actions.js`)
 *
 * Implements the 4 action modules wired to `rovo:agent` (`clearcall-copilot`),
 * `rovo:skill` (`renewal-readiness-playbook`), and `rovo:mcp` (`clearcall-mcp`).
 *
 * All operations run strictly inside Atlassian Cloud (`api.asUser()`) with
 * zero external egress.
 */

const {
  getTrackedAccounts,
  fetchAccountIssues,
  fetchConfluenceBriefMetadata,
  getDefaultTalkTrack,
  formatPreCallBriefHtml,
  upsertAccountBriefPage
} = require('./atlassianData');
const {
  computeConfidenceScore,
  isItemUnresolved,
  isCriticalOrBreachedJsmIncident,
  isBlockedOrOverdueJiraItem
} = require('./scoring');
const { resolveAccountOwners } = require('./twg');

/**
 * Defensively extract Rovo / MCP action inputs from `(payload, context)`.
 * Forge may deliver action parameters directly on `payload` or nested under `payload.inputs`.
 *
 * @param {object} [payload]
 * @returns {{ accountKey: string, meetingType: string }}
 */
function extractActionInputs(payload = {}) {
  const source =
    payload && typeof payload.inputs === 'object' && payload.inputs !== null
      ? { ...payload, ...payload.inputs }
      : payload || {};

  const accountKey = typeof source.accountKey === 'string' ? source.accountKey.trim() : '';
  const meetingType =
    typeof source.meetingType === 'string' && source.meetingType.trim()
      ? source.meetingType.trim()
      : 'QBR';

  return { accountKey, meetingType };
}

/**
 * Normalize an account query string for case-insensitive fuzzy matching.
 *
 * @param {string} value
 * @returns {string}
 */
function normalizeToken(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^clearcall-/, '')
    .replace(/[^a-z0-9]+/g, '');
}

/**
 * Fuzzy-match a user-supplied account name or slug (e.g. `"Acme"`, `"Acme Corp"`,
 * `"northstar"`, `"DEMO-ACME"`) against the tracked account registry in Forge Storage.
 *
 * @param {string} rawInput
 * @param {object} [deps]
 * @returns {Promise<{
 *   found: boolean,
 *   account: object|null,
 *   availableAccounts: Array<{ accountKey: string, name: string }>,
 *   notFoundResponse: object|null
 * }>}
 */
async function resolveTrackedAccount(rawInput, deps = {}) {
  const accounts = await getTrackedAccounts(deps);
  const availableAccounts = accounts.map((acct) => ({
    accountKey: acct.accountKey,
    name: acct.name || acct.accountKey
  }));

  const rawTrimmed = String(rawInput || '').trim();
  const needleLower = rawTrimmed.toLowerCase();
  const needleNorm = normalizeToken(rawTrimmed);

  let matched = null;

  if (needleNorm) {
    // Pass 1: exact match on accountKey, label, or display name.
    matched =
      accounts.find(
        (acct) =>
          String(acct.accountKey || '').toLowerCase() === needleLower ||
          String(acct.label || '').toLowerCase() === needleLower ||
          String(acct.name || '').toLowerCase() === needleLower
      ) || null;

    // Pass 2: normalized token exact match (ignoring `clearcall-` prefix, spaces, hyphens).
    if (!matched) {
      matched =
        accounts.find(
          (acct) =>
            normalizeToken(acct.accountKey) === needleNorm ||
            normalizeToken(acct.name) === needleNorm
        ) || null;
    }

    // Pass 3: substring / word containment match (e.g. `"acme"` -> `"DEMO-ACME"` / `"Acme Corp"`).
    if (!matched) {
      matched =
        accounts.find((acct) => {
          const keyNorm = normalizeToken(acct.accountKey);
          const nameNorm = normalizeToken(acct.name);
          return (
            keyNorm.includes(needleNorm) ||
            nameNorm.includes(needleNorm) ||
            (keyNorm.length >= 3 && needleNorm.includes(keyNorm)) ||
            (nameNorm.length >= 3 && needleNorm.includes(nameNorm))
          );
        }) || null;
    }
  }

  if (matched) {
    return {
      found: true,
      account: matched,
      availableAccounts,
      notFoundResponse: null
    };
  }

  const hint =
    availableAccounts.length > 0
      ? `Tracked accounts: ${availableAccounts
          .map((a) => `${a.name} (${a.accountKey})`)
          .join(', ')}.`
      : 'No tracked accounts exist yet. Open ClearCall Hub and click "Seed Demo Accounts" to populate Acme Corp (DEMO-ACME) and Northstar Health (DEMO-NORTHSTAR).';

  return {
    found: false,
    account: null,
    availableAccounts,
    notFoundResponse: {
      notFound: true,
      requestedAccount: rawTrimmed || null,
      message: `Account "${rawTrimmed || '(empty)'}" was not found in ClearCall. ${hint}`,
      availableAccounts
    }
  };
}

/**
 * Shared evaluation helper that fetches live Jira/JSM issues and Confluence brief
 * metadata for a tracked account and runs `computeConfidenceScore`.
 *
 * @param {object} account
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function evaluateAccountState(account, deps = {}) {
  const [{ accountLabel, issues, jsmIncidents, jiraBlockers }, confluenceBrief] = await Promise.all([
    fetchAccountIssues(
      account.accountKey,
      { labelOverride: account.label, now: deps.now },
      deps
    ),
    fetchConfluenceBriefMetadata(
      account.confluencePageId,
      { lastReviewedAt: account.lastReviewedAt, now: deps.now },
      deps
    )
  ]);

  const readiness = computeConfidenceScore(
    { jsmIncidents, jiraBlockers, confluenceBrief },
    { now: deps.now }
  );

  const unresolvedIncidents = jsmIncidents.filter(isItemUnresolved);
  const criticalOrBreachedIncidents = jsmIncidents.filter(isCriticalOrBreachedJsmIncident);
  const referenceNow = deps.now ? new Date(deps.now) : new Date();
  const blockedOrOverdueBlockers = jiraBlockers.filter((item) =>
    isBlockedOrOverdueJiraItem(item, referenceNow)
  );

  return {
    account,
    accountLabel,
    issues,
    jsmIncidents,
    jiraBlockers,
    confluenceBrief,
    readiness,
    counts: {
      totalIssues: issues.length,
      jsmIncidents: jsmIncidents.length,
      unresolvedIncidents: unresolvedIncidents.length,
      criticalOrBreachedIncidents: criticalOrBreachedIncidents.length,
      jiraBlockers: jiraBlockers.length,
      blockedOrOverdueBlockers: blockedOrOverdueBlockers.length
    }
  };
}

/**
 * Action 1 (`get-account-readiness`):
 * Compute the live ClearCall Confidence Score, verdict, breakdown receipts, and counts.
 *
 * @param {object} payload
 * @param {object} [context]
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function getAccountReadiness(payload, context = {}, deps = {}) {
  const { accountKey } = extractActionInputs(payload);
  const resolution = await resolveTrackedAccount(accountKey, deps);
  if (!resolution.found) {
    return resolution.notFoundResponse;
  }

  const evaluated = await evaluateAccountState(resolution.account, deps);

  return {
    account: {
      accountKey: resolution.account.accountKey,
      name: resolution.account.name,
      label: evaluated.accountLabel,
      arr: resolution.account.arr || null,
      renewalDate: resolution.account.renewalDate || null
    },
    score: evaluated.readiness.score,
    verdict: evaluated.readiness.verdict,
    breakdown: evaluated.readiness.breakdown,
    counts: evaluated.counts,
    confluenceBrief: evaluated.confluenceBrief,
    computedAt: evaluated.readiness.computedAt
  };
}

/**
 * Format a normalized Jira/JSM work item concisely for Rovo/MCP tool output.
 *
 * @param {object} item
 * @returns {object}
 */
function summarizeWorkItem(item) {
  return {
    key: item.key,
    summary: item.summary,
    priority: item.priority,
    status: item.status,
    dueDate: item.dueDate || null,
    resolved: Boolean(item.resolved),
    blocked: Boolean(item.blocked),
    flagged: Boolean(item.flagged),
    overdue: Boolean(item.overdue),
    slaBreached: Boolean(item.slaBreached),
    assignee: item.assignee || null
  };
}

/**
 * Action 2 (`list-account-blockers`):
 * Return exact JSM incidents, Jira engineering blockers, and Confluence brief freshness.
 *
 * @param {object} payload
 * @param {object} [context]
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function listAccountBlockers(payload, context = {}, deps = {}) {
  const { accountKey } = extractActionInputs(payload);
  const resolution = await resolveTrackedAccount(accountKey, deps);
  if (!resolution.found) {
    return resolution.notFoundResponse;
  }

  const evaluated = await evaluateAccountState(resolution.account, deps);

  return {
    accountKey: resolution.account.accountKey,
    accountName: resolution.account.name,
    jsmIncidents: evaluated.jsmIncidents.map(summarizeWorkItem),
    jiraBlockers: evaluated.jiraBlockers.map(summarizeWorkItem),
    confluenceBrief: evaluated.confluenceBrief
      ? {
          pageId: evaluated.confluenceBrief.pageId,
          title: evaluated.confluenceBrief.title,
          updatedAt: evaluated.confluenceBrief.updatedAt,
          daysSinceUpdate:
            typeof evaluated.confluenceBrief.daysSinceUpdate === 'number'
              ? Math.floor(evaluated.confluenceBrief.daysSinceUpdate)
              : null,
          isStaleOver30Days:
            typeof evaluated.confluenceBrief.daysSinceUpdate === 'number' &&
            evaluated.confluenceBrief.daysSinceUpdate > 30,
          relativePath: evaluated.confluenceBrief.relativePath || null,
          webUrl: evaluated.confluenceBrief.webUrl
        }
      : null
  };
}

/**
 * Action 3 (`find-teamwork-owners`):
 * Resolve accountable owners and Atlassian Teams via Teamwork Graph (with REST fallback).
 *
 * @param {object} payload
 * @param {object} [context]
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function findTeamworkOwners(payload, context = {}, deps = {}) {
  const { accountKey } = extractActionInputs(payload);
  const resolution = await resolveTrackedAccount(accountKey, deps);
  if (!resolution.found) {
    return resolution.notFoundResponse;
  }

  const evaluated = await evaluateAccountState(resolution.account, deps);
  const ownerResolution = await resolveAccountOwners(
    {
      accountKey: resolution.account.accountKey,
      issues: evaluated.issues,
      confluenceBrief: evaluated.confluenceBrief
    },
    deps
  );

  return {
    accountKey: resolution.account.accountKey,
    accountName: resolution.account.name,
    owners: ownerResolution.owners,
    dataSource: ownerResolution.dataSource,
    graphDiagnostics: ownerResolution.graphDiagnostics
  };
}

/**
 * Action 4 (`publish-account-brief`):
 * Compute live readiness, blockers, and Teamwork Graph owners, format clean Confluence
 * Storage Format XHTML, and create/update the Confluence Pre-Call Brief page.
 *
 * @param {object} payload
 * @param {object} [context]
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function publishAccountBrief(payload, context = {}, deps = {}) {
  const { accountKey, meetingType } = extractActionInputs(payload);
  const resolution = await resolveTrackedAccount(accountKey, deps);
  if (!resolution.found) {
    return resolution.notFoundResponse;
  }

  const evaluated = await evaluateAccountState(resolution.account, deps);
  const ownerResolution = await resolveAccountOwners(
    {
      accountKey: resolution.account.accountKey,
      issues: evaluated.issues,
      confluenceBrief: evaluated.confluenceBrief
    },
    deps
  );

  const talkTrack = getDefaultTalkTrack(
    evaluated.readiness.verdict,
    resolution.account.name,
    evaluated.readiness.score
  );

  const bodyHtml = formatPreCallBriefHtml({
    accountName: resolution.account.name,
    accountKey: resolution.account.accountKey,
    meetingType,
    arr: resolution.account.arr || null,
    renewalDate: resolution.account.renewalDate || null,
    readiness: evaluated.readiness,
    jsmIncidents: evaluated.jsmIncidents,
    jiraBlockers: evaluated.jiraBlockers,
    owners: ownerResolution.owners,
    dataSource: ownerResolution.dataSource,
    talkTrack
  });

  const published = await upsertAccountBriefPage(
    {
      accountKey: resolution.account.accountKey,
      accountName: resolution.account.name,
      meetingType,
      readiness: evaluated.readiness,
      jsmIncidents: evaluated.jsmIncidents,
      jiraBlockers: evaluated.jiraBlockers,
      owners: ownerResolution.owners,
      dataSource: ownerResolution.dataSource,
      talkTrack,
      bodyHtml
    },
    deps
  );

  return {
    accountKey: resolution.account.accountKey,
    score: evaluated.readiness.score,
    verdict: evaluated.readiness.verdict,
    pageId: published.pageId,
    title: published.title,
    relativePath: published.relativePath || null,
    webUrl: published.webUrl,
    action: published.action,
    dataSource: ownerResolution.dataSource
  };
}

module.exports = {
  extractActionInputs,
  resolveTrackedAccount,
  evaluateAccountState,
  getAccountReadiness,
  listAccountBlockers,
  findTeamworkOwners,
  publishAccountBrief
};
