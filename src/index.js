/**
 * ClearCall Forge Entrypoint (`src/index.js`)
 *
 * Exports:
 * - `handler`: `@forge/resolver` definitions for ClearCall Custom UI panels & pages.
 * - `getAccountReadiness`, `listAccountBlockers`, `findTeamworkOwners`, `publishAccountBrief`:
 *   Rovo Agent & MCP action handlers declared in `manifest.yml`.
 */

const ResolverModule = require('@forge/resolver');
const Resolver = ResolverModule.default || ResolverModule;
const api = require('@forge/api');
const { route } = require('@forge/api');
const { kvs } = require('@forge/kvs');

const { getTrackedAccounts } = require('./atlassianData');
const { resolveAccountOwners } = require('./twg');
const {
  SEEDED_ARTIFACTS_KEY,
  seedSampleAccounts: runSeedSampleAccounts,
  cleanupSampleAccounts: runCleanupSampleAccounts
} = require('./seeder');
const {
  resolveTrackedAccount,
  evaluateAccountState,
  getAccountReadiness,
  listAccountBlockers,
  findTeamworkOwners,
  publishAccountBrief
} = require('./actions');

const META_CLEARCALL_LABELS = new Set([
  'clearcall-sample',
  'clearcall-incident',
  'clearcall-blocker',
  'clearcall-vip'
]);

/**
 * Parse numeric ARR from either `arrNumeric` or formatted currency string like `"$420,000"`.
 *
 * @param {object} account
 * @returns {number}
 */
function parseArrNumeric(account) {
  if (typeof account?.arrNumeric === 'number' && Number.isFinite(account.arrNumeric)) {
    return account.arrNumeric;
  }
  if (typeof account?.arr === 'string') {
    const numeric = Number(account.arr.replace(/[^0-9.]/g, ''));
    return Number.isFinite(numeric) ? numeric : 0;
  }
  return 0;
}

/**
 * Sort helper placing lowest Confidence Score first, then nearest renewalDate.
 *
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
function compareByRiskAndRenewal(a, b) {
  if (a.score !== b.score) {
    return a.score - b.score;
  }
  const aDate = a.renewalDate || '9999-12-31';
  const bDate = b.renewalDate || '9999-12-31';
  return aDate.localeCompare(bDate);
}

/**
 * Build the full dashboard payload across all tracked ClearCall accounts.
 *
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function buildDashboardData(deps = {}) {
  const storage = deps.storage || kvs;
  const userCache = deps.userCache instanceof Map ? deps.userCache : new Map();
  const ownerDeps = { ...deps, userCache };
  const [accounts, seededArtifacts] = await Promise.all([
    getTrackedAccounts(deps),
    storage.get(SEEDED_ARTIFACTS_KEY).catch(() => null)
  ]);

  const enrichedAccounts = await Promise.all(
    accounts.map(async (account) => {
      const evaluated = await evaluateAccountState(account, deps);
      const ownerResolution = await resolveAccountOwners(
        {
          accountKey: account.accountKey,
          issues: evaluated.issues,
          confluenceBrief: evaluated.confluenceBrief
        },
        ownerDeps
      );

      return {
        accountKey: account.accountKey,
        name: account.name || account.accountKey,
        label: evaluated.accountLabel,
        tier: account.tier || 'Enterprise',
        arr: account.arr || null,
        arrNumeric: parseArrNumeric(account),
        renewalDate: account.renewalDate || null,
        isSample: Boolean(account.isSample),
        score: evaluated.readiness.score,
        verdict: evaluated.readiness.verdict,
        breakdown: evaluated.readiness.breakdown,
        counts: evaluated.counts,
        jsmIncidents: evaluated.jsmIncidents,
        jiraBlockers: evaluated.jiraBlockers,
        confluenceBrief: evaluated.confluenceBrief,
        owners: ownerResolution.owners,
        dataSource: ownerResolution.dataSource,
        computedAt: evaluated.readiness.computedAt
      };
    })
  );

  enrichedAccounts.sort(compareByRiskAndRenewal);

  let totalArrAtRisk = 0;
  let holdCount = 0;
  let cautionCount = 0;
  let clearCount = 0;

  for (const acct of enrichedAccounts) {
    if (acct.verdict === 'HOLD') {
      holdCount += 1;
      totalArrAtRisk += acct.arrNumeric;
    } else if (acct.verdict === 'CAUTION') {
      cautionCount += 1;
      totalArrAtRisk += acct.arrNumeric;
    } else {
      clearCount += 1;
    }
  }

  return {
    totalAccounts: enrichedAccounts.length,
    totalArrAtRisk,
    holdCount,
    cautionCount,
    clearCount,
    hasSampleData: Boolean(seededArtifacts?.seeded),
    accounts: enrichedAccounts
  };
}

/**
 * Inspect the current Jira issue's `clearcall-*` labels and return the linked
 * account's live readiness plus the exact point deduction caused by this issue.
 *
 * @param {object} req
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function buildIssueAccountContext(req, deps = {}) {
  const issueKey =
    req?.context?.extension?.issue?.key || req?.payload?.issueKey || null;

  if (!issueKey) {
    return {
      tracked: false,
      issueKey: null,
      message: 'No Jira issue key found in panel context.'
    };
  }

  const requestJira =
    deps.requestJira || ((url, init) => api.asUser().requestJira(url, init));

  const response = await requestJira(
    route`/rest/api/3/issue/${String(issueKey)}?fields=labels,summary,status,priority,duedate,issuetype`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' }
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to fetch Jira issue ${issueKey} (${response.status}): ${errorText}`);
  }

  const issue = await response.json();
  const labels = Array.isArray(issue?.fields?.labels) ? issue.fields.labels : [];
  const accountLabel = labels.find((label) => {
    const lower = String(label).toLowerCase();
    return lower.startsWith('clearcall-') && !META_CLEARCALL_LABELS.has(lower);
  });

  if (!accountLabel) {
    return {
      tracked: false,
      issueKey,
      labels,
      message: `Issue ${issueKey} does not carry a ClearCall account label (clearcall-<ACCOUNT_KEY>).`
    };
  }

  const rawAccountKey = accountLabel.replace(/^clearcall-/i, '');
  const resolution = await resolveTrackedAccount(rawAccountKey, deps);
  if (!resolution.found) {
    return {
      tracked: false,
      issueKey,
      accountLabel,
      message: resolution.notFoundResponse.message
    };
  }

  const evaluated = await evaluateAccountState(resolution.account, deps);
  const issueDeductions = evaluated.readiness.breakdown.filter(
    (entry) => Array.isArray(entry.itemKeys) && entry.itemKeys.includes(issueKey)
  );
  const issuePointImpact = issueDeductions.reduce((sum, entry) => sum + entry.delta, 0);

  return {
    tracked: true,
    issueKey,
    accountLabel,
    account: {
      accountKey: resolution.account.accountKey,
      name: resolution.account.name,
      arr: resolution.account.arr || null,
      renewalDate: resolution.account.renewalDate || null
    },
    score: evaluated.readiness.score,
    verdict: evaluated.readiness.verdict,
    breakdown: evaluated.readiness.breakdown,
    issuePointImpact,
    issueDeductions,
    computedAt: evaluated.readiness.computedAt
  };
}

/**
 * Aggregate all open JSM/support incidents across tracked accounts,
 * sorted by lowest account Confidence Score and nearest renewal date.
 *
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function buildVipQueueData(deps = {}) {
  const dashboard = await buildDashboardData(deps);
  const queueItems = [];

  for (const acct of dashboard.accounts) {
    const openIncidents = (acct.jsmIncidents || []).filter((item) => !item.resolved);
    for (const incident of openIncidents) {
      queueItems.push({
        ...incident,
        accountKey: acct.accountKey,
        accountName: acct.name,
        arr: acct.arr,
        arrNumeric: acct.arrNumeric,
        renewalDate: acct.renewalDate,
        score: acct.score,
        verdict: acct.verdict
      });
    }
  }

  queueItems.sort(compareByRiskAndRenewal);

  return {
    totalOpenIncidents: queueItems.length,
    accountsAffected: new Set(queueItems.map((item) => item.accountKey)).size,
    items: queueItems
  };
}

// ---------------------------------------------------------------------------
// Forge Resolver Definitions (Custom UI Frontend Bridge)
// ---------------------------------------------------------------------------

const resolver = new Resolver();

resolver.define('getDashboardData', async () => buildDashboardData());

resolver.define('getIssueAccountContext', async (req) => buildIssueAccountContext(req));

resolver.define('getVipQueueData', async () => buildVipQueueData());

resolver.define('seedSampleAccounts', async () => {
  const seederResult = await runSeedSampleAccounts();
  const dashboard = await buildDashboardData();
  return { ...dashboard, seederResult };
});

resolver.define('cleanupSampleAccounts', async () => {
  const cleanupResult = await runCleanupSampleAccounts();
  const dashboard = await buildDashboardData();
  return { ...dashboard, cleanupResult };
});

resolver.define('publishBrief', async (req) => {
  const accountKey = req?.payload?.accountKey || '';
  const meetingType = req?.payload?.meetingType || 'QBR';
  return publishAccountBrief({ accountKey, meetingType }, req?.context);
});

exports.handler = resolver.getDefinitions();

// Named exports wired to Rovo & MCP action modules in `manifest.yml`.
exports.getAccountReadiness = getAccountReadiness;
exports.listAccountBlockers = listAccountBlockers;
exports.findTeamworkOwners = findTeamworkOwners;
exports.publishAccountBrief = publishAccountBrief;

// Export helpers for direct unit testing if needed.
exports.buildDashboardData = buildDashboardData;
exports.buildIssueAccountContext = buildIssueAccountContext;
exports.buildVipQueueData = buildVipQueueData;
