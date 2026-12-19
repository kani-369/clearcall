/**
 * ClearCall Teamwork Graph Integration (`src/twg.js`)
 *
 * Resolves accountable engineering/support owners and Atlassian Teams for a customer account
 * using Atlassian Teamwork Graph (`api.asUser().requestTeamworkGraph(...)`) with a strict
 * defensive fallback to Jira/Confluence REST metadata.
 *
 * Platform guarantees:
 * - Zero external egress; all graph and REST calls stay inside Atlassian Cloud.
 * - Uses `api.asUser()` (never `asApp()`) for Teamwork Graph reads.
 * - Never executes raw `cypherQuery` strings at runtime.
 * - Supports persisted Cypher queries via `customQuery` + configurable `queryKey`
 *   (loaded from `@forge/kvs` key `clearcall:twgConfig` or `DEFAULT_TWG_CONFIG`).
 * - Falls back cleanly on curated queries (`atlassianUserAssignedJiraWorkItems` +
 *   `atlassianUserInTeams`), HTTP-200 GraphQL `errors`, missing `data`, empty edges,
 *   `null` nodes, or freshly-seeded unindexed graphs.
 * - Resolves raw Atlassian `accountId` strings to real `displayName`s via
 *   `/rest/api/3/user?accountId=...` with a per-request cache.
 */

const api = require('@forge/api');
const { route } = require('@forge/api');
const { kvs } = require('@forge/kvs');
const {
  buildAccountLabel,
  looksLikeAccountId,
  resolveJiraUserDisplayName
} = require('./atlassianData');

const TWG_CONFIG_STORAGE_KEY = 'clearcall:twgConfig';

/**
 * Paste your registered Atlassian TWG Labs Query Builder `queryKey` here,
 * or save `{ "queryKey": "<uuid>" }` in Forge Storage under `clearcall:twgConfig`.
 */
const DEFAULT_TWG_CONFIG = {
  queryKey: ''
};

// Explicit operationName follows `[company]_[operation]` (company >= 3 chars, operation >= 4 chars).
const PERSISTED_OWNERS_OPERATION = 'clearcall_findAccountOwners';
const PERSISTED_OWNERS_QUERY = `
  query ${PERSISTED_OWNERS_OPERATION}($queryKey: String!, $queryParams: CypherRequestParams) {
    customQuery(queryKey: $queryKey, queryParams: $queryParams, first: 50) {
      edges {
        node {
          columns {
            key
            value {
              __typename
              ... on CypherQueryResultNode {
                id
                data {
                  __typename
                  ... on AtlassianUser {
                    id
                    accountId
                    name
                  }
                  ... on AtlassianTeam {
                    id
                    displayName
                  }
                  ... on JiraWorkItem {
                    id
                    key
                  }
                  ... on ConfluencePage {
                    id
                    title
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

// Curated Teamwork Graph GraphQL query (no queryKey registration required).
const CURATED_OWNERS_OPERATION = 'clearcall_resolveTeamOwners';
const CURATED_OWNERS_QUERY = `
  query ${CURATED_OWNERS_OPERATION}($userId: ID!) {
    atlassianUserAssignedJiraWorkItems(userId: $userId, first: 25) {
      edges {
        node {
          ... on JiraWorkItem {
            id
            key
            summary
          }
        }
      }
    }
    atlassianUserInTeams(userId: $userId, first: 10) {
      edges {
        node {
          ... on AtlassianTeam {
            id
            displayName
          }
        }
      }
    }
  }
`;

// Secondary curated fallback in case `atlassianUserInTeams` is unavailable on a site.
const CURATED_WORK_ONLY_OPERATION = 'clearcall_resolveAssignedWork';
const CURATED_WORK_ONLY_QUERY = `
  query ${CURATED_WORK_ONLY_OPERATION}($userId: ID!) {
    atlassianUserAssignedJiraWorkItems(userId: $userId, first: 25) {
      edges {
        node {
          ... on JiraWorkItem {
            id
            key
            summary
          }
        }
      }
    }
  }
`;

/**
 * Resolve Forge user-context clients lazily so tests can inject mocks.
 * Always binds Teamwork Graph and Jira calls to `api.asUser()`.
 *
 * @param {object} [deps]
 * @returns {{ requestTeamworkGraph: Function, requestJira: Function, storage: object }}
 */
function resolveDependencies(deps = {}) {
  const needsUserClient = !deps.requestTeamworkGraph || !deps.requestJira;
  const userClient = needsUserClient ? api.asUser() : null;

  return {
    requestTeamworkGraph:
      deps.requestTeamworkGraph ||
      ((query, variables, operationName, extensions, headers) =>
        userClient.requestTeamworkGraph(query, variables, operationName, extensions, headers)),
    requestJira:
      deps.requestJira || ((url, init) => userClient.requestJira(url, init)),
    storage: deps.storage || kvs
  };
}

/**
 * Read the persisted Teamwork Graph configuration (`queryKey`) from Forge Storage.
 * Returns `DEFAULT_TWG_CONFIG` if storage has no entry or cannot be accessed.
 *
 * @param {object} [deps]
 * @returns {Promise<{ queryKey: string }>}
 */
async function getTwgConfig(deps = {}) {
  if (typeof deps.queryKey === 'string') {
    return { queryKey: deps.queryKey.trim() };
  }

  try {
    const { storage } = resolveDependencies(deps);
    const stored = await storage.get(TWG_CONFIG_STORAGE_KEY);
    if (stored && typeof stored.queryKey === 'string' && stored.queryKey.trim()) {
      return { queryKey: stored.queryKey.trim() };
    }
  } catch {
    // Gracefully fall back if storage is unavailable outside Forge runtime.
  }

  return { queryKey: String(DEFAULT_TWG_CONFIG.queryKey || '').trim() };
}

/**
 * Safely read and validate a Teamwork Graph HTTP response.
 * GraphQL APIs frequently return HTTP 200 even when `body.errors` is populated
 * or `data` / `edges` are empty or `null`, so we inspect the JSON body explicitly.
 *
 * @param {object} response
 * @param {string} label
 * @returns {Promise<{ ok: boolean, data: object|null, errorMessage: string|null }>}
 */
async function parseAndValidateGraphResponse(response, label) {
  if (!response || !response.ok) {
    const status = response?.status ?? 'unknown';
    let rawText = '';
    try {
      rawText = response && typeof response.text === 'function' ? await response.text() : '';
    } catch {
      rawText = '';
    }
    return {
      ok: false,
      data: null,
      errorMessage: `${label} failed with HTTP ${status}${rawText ? `: ${rawText.slice(0, 200)}` : ''}`
    };
  }

  let body;
  try {
    body = await response.json();
  } catch (err) {
    return {
      ok: false,
      data: null,
      errorMessage: `${label} returned invalid JSON: ${err.message}`
    };
  }

  if (!body || typeof body !== 'object') {
    return {
      ok: false,
      data: null,
      errorMessage: `${label} returned an empty response body`
    };
  }

  if (Array.isArray(body.errors) && body.errors.length > 0) {
    const messages = body.errors.map((e) => e?.message || 'GraphQL error').join('; ');
    return {
      ok: false,
      data: null,
      errorMessage: `${label} returned GraphQL errors: ${messages}`
    };
  }

  if (!body.data || typeof body.data !== 'object') {
    return {
      ok: false,
      data: null,
      errorMessage: `${label} returned missing data field`
    };
  }

  return {
    ok: true,
    data: body.data,
    errorMessage: null
  };
}

/**
 * Extract an accountId from either an explicit field or an Atlassian user ARI
 * (e.g., `ari:cloud:identity::user/712020:abc` -> `712020:abc`).
 *
 * @param {string|null|undefined} idOrAri
 * @returns {string|null}
 */
function extractAccountId(idOrAri) {
  if (!idOrAri || typeof idOrAri !== 'string') {
    return null;
  }
  const trimmed = idOrAri.trim();
  const ariMatch = trimmed.match(/user\/([^/]+)$/);
  return ariMatch ? ariMatch[1] : trimmed;
}

/**
 * Convert a raw user accountId into an Atlassian Identity ARI when needed.
 *
 * @param {string} accountId
 * @returns {string}
 */
function toAtlassianUserAri(accountId) {
  const clean = String(accountId || '').trim();
  if (!clean) {
    return '';
  }
  return clean.startsWith('ari:') ? clean : `ari:cloud:identity::user/${clean}`;
}

/**
 * Merge an owner observation into an accumulator map keyed by accountId/displayName.
 *
 * @param {Map<string, object>} ownerMap
 * @param {object} candidate
 */
function mergeOwnerRecord(ownerMap, candidate) {
  if (!candidate || (!candidate.accountId && !candidate.displayName)) {
    return;
  }

  const key = candidate.accountId
    ? `id:${candidate.accountId}`
    : `name:${String(candidate.displayName).toLowerCase()}`;

  const existing = ownerMap.get(key) || {
    accountId: candidate.accountId || null,
    displayName: candidate.displayName || candidate.accountId || 'Unassigned',
    role: candidate.role || 'Owner',
    teamName: candidate.teamName || null,
    relatedItems: []
  };

  if (
    (!existing.displayName || looksLikeAccountId(existing.displayName)) &&
    candidate.displayName &&
    !looksLikeAccountId(candidate.displayName)
  ) {
    existing.displayName = candidate.displayName;
  }
  if (!existing.teamName && candidate.teamName) {
    existing.teamName = candidate.teamName;
  }
  if (candidate.role && existing.role === 'Owner') {
    existing.role = candidate.role;
  }

  const nextItems = new Set(existing.relatedItems);
  for (const item of candidate.relatedItems || []) {
    if (item) {
      nextItems.add(String(item));
    }
  }
  existing.relatedItems = Array.from(nextItems);

  ownerMap.set(key, existing);
}

/**
 * Parse `customQuery` Relay edges into normalized owner records.
 * Handles null nodes, missing columns, or unhydrated values safely.
 *
 * @param {object} customQueryResult
 * @returns {Array<object>}
 */
function extractOwnersFromCustomQuery(customQueryResult) {
  const edges = customQueryResult?.edges;
  if (!Array.isArray(edges) || edges.length === 0) {
    return [];
  }

  const ownerMap = new Map();

  for (const edge of edges) {
    const columns = edge?.node?.columns;
    if (!Array.isArray(columns) || columns.length === 0) {
      continue;
    }

    let userNode = null;
    let teamNode = null;
    const relatedItems = [];

    for (const col of columns) {
      const val = col?.value;
      if (!val || typeof val !== 'object') {
        continue;
      }

      const data = val.data || val;
      const typeName = data.__typename || col.key;

      if (typeName === 'AtlassianUser' || col.key === 'owner' || col.key === 'user') {
        userNode = data;
      } else if (typeName === 'AtlassianTeam' || col.key === 'team') {
        teamNode = data;
      } else if (typeName === 'JiraWorkItem' || col.key === 'issue' || col.key === 'workItem') {
        if (data.key || data.id) {
          relatedItems.push(data.key || data.id);
        }
      } else if (typeName === 'ConfluencePage' || col.key === 'page') {
        if (data.title || data.id) {
          relatedItems.push(data.id || data.title);
        }
      }
    }

    if (userNode && (userNode.accountId || userNode.id || userNode.name)) {
      mergeOwnerRecord(ownerMap, {
        accountId: extractAccountId(userNode.accountId || userNode.id),
        displayName: userNode.name || userNode.displayName || extractAccountId(userNode.id),
        role: teamNode ? 'Team Owner' : 'Graph Owner',
        teamName: teamNode?.displayName || teamNode?.name || null,
        relatedItems
      });
    }
  }

  return Array.from(ownerMap.values());
}

/**
 * Extract owners and Atlassian Team memberships from the curated Teamwork Graph query.
 *
 * @param {object} data
 * @param {object} seedUser
 * @param {Array<string>} accountIssueKeys
 * @returns {Array<object>}
 */
function extractOwnersFromCuratedQuery(data, seedUser, accountIssueKeys = []) {
  const workEdges = data?.atlassianUserAssignedJiraWorkItems?.edges;
  const teamEdges =
    data?.atlassianUserInTeams?.edges || data?.atlassianUserIsInAtlassianTeam?.edges;

  const validWorkNodes = Array.isArray(workEdges)
    ? workEdges.map((edge) => edge?.node).filter(Boolean)
    : [];
  const validTeamNodes = Array.isArray(teamEdges)
    ? teamEdges.map((edge) => edge?.node).filter(Boolean)
    : [];

  // If both edges are empty or contain only null nodes, treat graph as unindexed/empty.
  if (validWorkNodes.length === 0 && validTeamNodes.length === 0) {
    return [];
  }

  const teamName = validTeamNodes[0]?.displayName || validTeamNodes[0]?.name || null;
  const accountKeySet = new Set(
    (Array.isArray(accountIssueKeys) ? accountIssueKeys : []).map((k) => String(k).toUpperCase())
  );

  // Prefer work items belonging to this tracked account when accountIssueKeys are known.
  const matchingWorkNodes =
    accountKeySet.size > 0
      ? validWorkNodes.filter((node) => node.key && accountKeySet.has(String(node.key).toUpperCase()))
      : validWorkNodes;

  const ownerMap = new Map();
  const effectiveNodes = matchingWorkNodes.length > 0 ? matchingWorkNodes : validWorkNodes;

  for (const workNode of effectiveNodes) {
    const assignee = workNode.assignee;
    const itemRef = workNode.key || workNode.id;
    // Only include unrelated items if we have no accountIssueKeys filter.
    if (accountKeySet.size > 0 && workNode.key && !accountKeySet.has(String(workNode.key).toUpperCase())) {
      continue;
    }

    mergeOwnerRecord(ownerMap, {
      accountId: extractAccountId(assignee?.accountId || seedUser?.accountId),
      displayName: assignee?.name || seedUser?.displayName || seedUser?.accountId || 'Graph Owner',
      role: teamName ? 'Team Owner' : seedUser?.role || 'Graph Owner',
      teamName,
      relatedItems: itemRef ? [itemRef] : accountIssueKeys
    });
  }

  if (ownerMap.size === 0 && (validTeamNodes.length > 0 || validWorkNodes.length > 0) && seedUser) {
    mergeOwnerRecord(ownerMap, {
      accountId: seedUser.accountId,
      displayName: seedUser.displayName || seedUser.accountId,
      role: teamName ? 'Team Owner' : seedUser.role || 'Graph Owner',
      teamName,
      relatedItems: accountIssueKeys
    });
  }

  return Array.from(ownerMap.values());
}

/**
 * Collect candidate user descriptors and item keys from already-fetched Jira issues
 * and Confluence brief metadata.
 *
 * @param {Array<object>} issues
 * @param {object|null} confluenceBrief
 * @returns {Array<object>}
 */
function collectMetadataCandidates(issues = [], confluenceBrief = null) {
  const ownerMap = new Map();

  for (const issue of Array.isArray(issues) ? issues : []) {
    const itemKey = issue?.key || issue?.id;
    const fields = issue?.fields || {};
    const assignee = issue?.assignee || fields.assignee;
    const reporter = issue?.reporter || fields.reporter;

    if (assignee && (assignee.accountId || assignee.displayName)) {
      const isIncident =
        issue?.projectTypeKey === 'service_desk' ||
        /(incident|service|support)/i.test(String(issue?.issueType || fields.issuetype?.name || ''));

      mergeOwnerRecord(ownerMap, {
        accountId: assignee.accountId || null,
        displayName: assignee.displayName || assignee.name || assignee.accountId || 'Assignee',
        role: isIncident ? 'Support / Incident Owner' : 'Engineering Owner',
        teamName: null,
        relatedItems: itemKey ? [itemKey] : []
      });
    }

    if (reporter && (reporter.accountId || reporter.displayName)) {
      mergeOwnerRecord(ownerMap, {
        accountId: reporter.accountId || null,
        displayName: reporter.displayName || reporter.name || reporter.accountId || 'Reporter',
        role: 'Escalation Reporter',
        teamName: null,
        relatedItems: itemKey ? [itemKey] : []
      });
    }
  }

  if (confluenceBrief && typeof confluenceBrief === 'object') {
    const authorId = confluenceBrief.authorId || confluenceBrief.version?.authorId || null;
    const authorName = confluenceBrief.authorDisplayName || null;
    const pageRef = confluenceBrief.pageId || confluenceBrief.id || null;

    if (authorId || authorName) {
      mergeOwnerRecord(ownerMap, {
        accountId: authorId,
        displayName: authorName || authorId,
        role: 'Account Brief Author',
        teamName: null,
        relatedItems: pageRef ? [String(pageRef)] : []
      });
    }
  }

  return Array.from(ownerMap.values());
}

/**
 * Hydrate any owner whose `displayName` is missing or looks like a raw Atlassian accountId
 * via `/rest/api/3/user?accountId=...`, using an in-memory per-request cache.
 *
 * @param {Array<object>} owners
 * @param {Function} requestJira
 * @param {Map<string, string|null>} userCache
 * @returns {Promise<Array<object>>}
 */
async function hydrateOwnerDisplayNames(owners, requestJira, userCache) {
  if (!Array.isArray(owners) || owners.length === 0) {
    return [];
  }

  return Promise.all(
    owners.map(async (owner) => {
      if (!looksLikeAccountId(owner.displayName)) {
        return owner;
      }

      const candidateId =
        owner.accountId ||
        (looksLikeAccountId(owner.displayName) ? extractAccountId(owner.displayName) : null);
      if (!candidateId) {
        return owner;
      }

      const resolvedName = await resolveJiraUserDisplayName(candidateId, requestJira, userCache);
      if (!resolvedName) {
        return owner;
      }

      return {
        ...owner,
        accountId: owner.accountId || candidateId,
        displayName: resolvedName
      };
    })
  );
}

/**
 * Fetch the current authenticated Jira user as a last-resort seed candidate when
 * neither issues nor Confluence brief provide an `accountId`.
 *
 * @param {Function} requestJira
 * @returns {Promise<{ accountId: string, displayName: string }|null>}
 */
async function fetchCurrentUserCandidate(requestJira) {
  if (typeof requestJira !== 'function') {
    return null;
  }
  try {
    const response = await requestJira(route`/rest/api/3/myself`, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });
    if (!response || !response.ok) {
      return null;
    }
    const user = await response.json();
    if (!user?.accountId) {
      return null;
    }
    return {
      accountId: String(user.accountId),
      displayName: user.displayName || String(user.accountId)
    };
  } catch {
    return null;
  }
}

/**
 * Query Jira REST API v3 as the current user when no issues were passed in memory
 * and REST fallback needs issue assignee/reporter metadata.
 *
 * @param {string} accountKey
 * @param {Function} requestJira
 * @returns {Promise<Array<object>>}
 */
async function fetchRestFallbackIssues(accountKey, requestJira) {
  const label = buildAccountLabel(accountKey);
  if (!label || typeof requestJira !== 'function') {
    return [];
  }

  try {
    const response = await requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        jql: `labels = "${label.replace(/"/g, '\\"')}" ORDER BY updated DESC`,
        maxResults: 50,
        fields: ['summary', 'assignee', 'reporter', 'issuetype', 'project']
      })
    });

    if (!response || !response.ok) {
      return [];
    }

    const payload = await response.json();
    return Array.isArray(payload?.issues) ? payload.issues : [];
  } catch {
    return [];
  }
}

/**
 * Attempt the curated Teamwork Graph query, automatically retrying with the
 * work-items-only query if `atlassianUserInTeams` returns GraphQL errors.
 *
 * @param {Function} requestTeamworkGraph
 * @param {string} curatedUserAri
 * @param {object} seedUser
 * @param {Array<string>} itemKeys
 * @param {object} graphDiagnostics
 * @returns {Promise<Array<object>>}
 */
async function attemptCuratedGraphLookup(
  requestTeamworkGraph,
  curatedUserAri,
  seedUser,
  itemKeys,
  graphDiagnostics
) {
  const attempts = [
    { query: CURATED_OWNERS_QUERY, operationName: CURATED_OWNERS_OPERATION, label: 'TWG curated query' },
    {
      query: CURATED_WORK_ONLY_QUERY,
      operationName: CURATED_WORK_ONLY_OPERATION,
      label: 'TWG curated work-items query'
    }
  ];

  for (const attempt of attempts) {
    try {
      const response = await requestTeamworkGraph(
        attempt.query,
        { userId: curatedUserAri },
        attempt.operationName
      );

      const parsed = await parseAndValidateGraphResponse(response, attempt.label);
      if (!parsed.ok) {
        graphDiagnostics.reasons.push(parsed.errorMessage);
        continue;
      }

      const owners = extractOwnersFromCuratedQuery(parsed.data, seedUser, itemKeys);
      if (owners.length > 0) {
        return owners;
      }
      graphDiagnostics.reasons.push(`${attempt.label} returned empty edges or null nodes`);
      // If the primary query returned cleanly with empty edges, no need to retry subset.
      break;
    } catch (err) {
      graphDiagnostics.reasons.push(`${attempt.label} threw: ${err.message}`);
    }
  }

  return [];
}

/**
 * Resolve accountable owners and Atlassian Teams for an account's active issues
 * and Confluence brief, using Teamwork Graph first and falling back defensively
 * to Jira/Confluence REST metadata.
 *
 * @param {object} input
 * @param {string} input.accountKey
 * @param {Array<object>} [input.issues=[]]
 * @param {object|null} [input.confluenceBrief=null]
 * @param {object} [deps] - Optional dependency overrides for unit testing.
 * @returns {Promise<{
 *   owners: Array<{
 *     accountId: string|null,
 *     displayName: string,
 *     role: string,
 *     teamName: string|null,
 *     relatedItems: string[]
 *   }>,
 *   dataSource: 'teamwork_graph' | 'rest_fallback',
 *   graphDiagnostics: {
 *     persistedQueryAttempted: boolean,
 *     curatedQueryAttempted: boolean,
 *     fallbackUsed: boolean,
 *     reasons: string[]
 *   }
 * }>}
 */
async function resolveAccountOwners(
  { accountKey, issues = [], confluenceBrief = null } = {},
  deps = {}
) {
  const safeIssues = Array.isArray(issues) ? issues : [];
  const { requestTeamworkGraph, requestJira } = resolveDependencies(deps);
  const userCache = deps.userCache instanceof Map ? deps.userCache : new Map();

  const graphDiagnostics = {
    persistedQueryAttempted: false,
    curatedQueryAttempted: false,
    fallbackUsed: false,
    reasons: []
  };

  let restCandidates = collectMetadataCandidates(safeIssues, confluenceBrief);
  const itemKeys = safeIssues.map((item) => item?.key || item?.id).filter(Boolean);
  const candidateUserIds = restCandidates.map((c) => c.accountId).filter(Boolean);

  // 1. Attempt persisted Cypher query (`customQuery`) if a TWG Labs `queryKey` is configured.
  const twgConfig = await getTwgConfig(deps);
  if (twgConfig.queryKey) {
    graphDiagnostics.persistedQueryAttempted = true;
    try {
      const response = await requestTeamworkGraph(
        PERSISTED_OWNERS_QUERY,
        {
          queryKey: twgConfig.queryKey,
          queryParams: {
            accountKey: String(accountKey || ''),
            accountLabel: buildAccountLabel(accountKey),
            userIds: candidateUserIds.map(toAtlassianUserAri),
            issueKeys: itemKeys,
            pageId: confluenceBrief?.pageId ? String(confluenceBrief.pageId) : ''
          }
        },
        PERSISTED_OWNERS_OPERATION
      );

      const parsed = await parseAndValidateGraphResponse(response, 'TWG customQuery');
      if (!parsed.ok) {
        graphDiagnostics.reasons.push(parsed.errorMessage);
      } else {
        const rawOwners = extractOwnersFromCustomQuery(parsed.data?.customQuery);
        if (rawOwners.length > 0) {
          const owners = await hydrateOwnerDisplayNames(rawOwners, requestJira, userCache);
          console.info(
            '[ClearCall TWG]',
            JSON.stringify({ accountKey, dataSource: 'teamwork_graph', ownerCount: owners.length, graphDiagnostics })
          );
          return {
            owners,
            dataSource: 'teamwork_graph',
            graphDiagnostics
          };
        }
        graphDiagnostics.reasons.push('TWG customQuery returned empty edges or null nodes');
      }
    } catch (err) {
      graphDiagnostics.reasons.push(`TWG customQuery threw: ${err.message}`);
    }
  } else {
    graphDiagnostics.reasons.push('No TWG Labs queryKey configured in clearcall:twgConfig');
  }

  // 2. Attempt curated Teamwork Graph GraphQL query for user -> team & assigned work items.
  let primaryCandidate = restCandidates.find((c) => Boolean(c.accountId)) || null;
  if (!primaryCandidate && !deps.currentUserId && deps.resolveCurrentUser !== false) {
    const myself = await fetchCurrentUserCandidate(requestJira);
    if (myself) {
      primaryCandidate = {
        accountId: myself.accountId,
        displayName: myself.displayName,
        role: 'Account Owner'
      };
    }
  }

  const curatedUserAri = toAtlassianUserAri(
    primaryCandidate?.accountId || deps.currentUserId || ''
  );

  if (curatedUserAri) {
    graphDiagnostics.curatedQueryAttempted = true;
    const rawOwners = await attemptCuratedGraphLookup(
      requestTeamworkGraph,
      curatedUserAri,
      primaryCandidate,
      itemKeys,
      graphDiagnostics
    );

    if (rawOwners.length > 0) {
      // Preserve any additional distinct candidates (e.g. Confluence brief author) alongside TWG owner.
      const hydrated = await hydrateOwnerDisplayNames(rawOwners, requestJira, userCache);
      console.info(
        '[ClearCall TWG]',
        JSON.stringify({ accountKey, dataSource: 'teamwork_graph', ownerCount: hydrated.length, graphDiagnostics })
      );
      return {
        owners: hydrated,
        dataSource: 'teamwork_graph',
        graphDiagnostics
      };
    }
  } else {
    graphDiagnostics.reasons.push('No candidate user ARI available for curated TWG lookup');
  }

  // 3. Defensive REST fallback: use Jira issue assignees/reporters + Confluence brief author.
  graphDiagnostics.fallbackUsed = true;
  if (restCandidates.length === 0 && accountKey) {
    const fetchedIssues = await fetchRestFallbackIssues(accountKey, requestJira);
    if (fetchedIssues.length > 0) {
      restCandidates = collectMetadataCandidates(fetchedIssues, confluenceBrief);
    }
  }

  const owners = await hydrateOwnerDisplayNames(restCandidates, requestJira, userCache);
  console.info(
    '[ClearCall TWG]',
    JSON.stringify({ accountKey, dataSource: 'rest_fallback', ownerCount: owners.length, graphDiagnostics })
  );

  return {
    owners,
    dataSource: 'rest_fallback',
    graphDiagnostics
  };
}

module.exports = {
  TWG_CONFIG_STORAGE_KEY,
  DEFAULT_TWG_CONFIG,
  PERSISTED_OWNERS_OPERATION,
  PERSISTED_OWNERS_QUERY,
  CURATED_OWNERS_OPERATION,
  CURATED_OWNERS_QUERY,
  CURATED_WORK_ONLY_OPERATION,
  CURATED_WORK_ONLY_QUERY,
  getTwgConfig,
  parseAndValidateGraphResponse,
  extractOwnersFromCustomQuery,
  extractOwnersFromCuratedQuery,
  collectMetadataCandidates,
  hydrateOwnerDisplayNames,
  resolveAccountOwners
};
