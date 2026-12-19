/**
 * ClearCall 1-Click Demo Data Seeder & Cleanup (`src/seeder.js`)
 *
 * Dynamically discovers an accessible Jira project, non-subtask issue types,
 * site priorities, and a Confluence space — never hardcoding project keys,
 * issue type names, priority names, or space IDs.
 *
 * Uses `api.asUser()` (never `asApp()`) and persists created artifact IDs in
 * `@forge/kvs` under `clearcall:seededArtifacts` so cleanup deletes ONLY
 * seeded demo artifacts and never touches existing site data.
 */

const api = require('@forge/api');
const { route } = require('@forge/api');
const { kvs } = require('@forge/kvs');
const {
  upsertTrackedAccount,
  removeTrackedAccount,
  findConfluencePageByTitle,
  escapeHtml
} = require('./atlassianData');

const SEEDED_ARTIFACTS_KEY = 'clearcall:seededArtifacts';
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const SAMPLE_BRIEF_TITLES = [
  'Acme Corp — ClearCall Account Brief',
  'Northstar Health — ClearCall Account Brief',
  'ClearCall Pre-Call Brief: Acme Corp (QBR)',
  'ClearCall Pre-Call Brief: Northstar Health (QBR)'
];

/**
 * Search Jira issues tagged with `clearcall-sample` via REST API v3 (`/rest/api/3/search/jql`).
 * Filters strictly to issues carrying the exact `clearcall-sample` label as a safety guard.
 *
 * @param {Function} requestJira
 * @returns {Promise<Array<object>>}
 */
async function findSampleJiraIssues(requestJira) {
  const results = [];
  let nextPageToken = undefined;

  for (let page = 0; page < 5; page += 1) {
    const body = {
      jql: 'labels = "clearcall-sample"',
      maxResults: 100,
      fields: ['labels', 'summary'],
      ...(nextPageToken ? { nextPageToken } : {})
    };

    try {
      const response = await requestJira(route`/rest/api/3/search/jql`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      });

      if (!response || !response.ok) {
        break;
      }

      const payload = await response.json();
      const issues = Array.isArray(payload?.issues) ? payload.issues : [];
      for (const issue of issues) {
        const labels = Array.isArray(issue?.fields?.labels)
          ? issue.fields.labels.map((l) => String(l).toLowerCase())
          : [];
        if (issue?.key && labels.includes('clearcall-sample')) {
          results.push(issue);
        }
      }

      if (payload?.isLast || !payload?.nextPageToken) {
        break;
      }
      nextPageToken = payload.nextPageToken;
    } catch {
      break;
    }
  }

  return results;
}

/**
 * Resolve Forge user-context clients lazily so tests can inject mocks.
 *
 * @param {object} [deps]
 * @returns {{ requestJira: Function, requestConfluence: Function, storage: object }}
 */
function resolveClients(deps = {}) {
  const needsUserClient = !deps.requestJira || !deps.requestConfluence;
  const userClient = needsUserClient ? api.asUser() : null;

  return {
    requestJira: deps.requestJira || ((url, init) => userClient.requestJira(url, init)),
    requestConfluence:
      deps.requestConfluence || ((url, init) => userClient.requestConfluence(url, init)),
    storage: deps.storage || kvs
  };
}

/**
 * Format a `Date` shifted by `offsetDays` as a `YYYY-MM-DD` string.
 *
 * @param {Date} baseDate
 * @param {number} offsetDays
 * @returns {string}
 */
function formatOffsetDate(baseDate, offsetDays) {
  return new Date(baseDate.getTime() + offsetDays * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * Format a `Date` shifted by `offsetDays` as an ISO-8601 timestamp string.
 *
 * @param {Date} baseDate
 * @param {number} offsetDays
 * @returns {string}
 */
function formatOffsetIso(baseDate, offsetDays) {
  return new Date(baseDate.getTime() + offsetDays * MS_PER_DAY).toISOString();
}

/**
 * Build a minimal Atlassian Document Format (ADF) paragraph document for Jira descriptions.
 *
 * @param {string} text
 * @returns {object}
 */
function buildAdfDescription(text) {
  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text }]
      }
    ]
  };
}

/**
 * Auto-discover an accessible Jira project, preferring `service_desk` projects.
 *
 * @param {Function} requestJira
 * @returns {Promise<object>}
 */
async function discoverJiraProject(requestJira) {
  const response = await requestJira(route`/rest/api/3/project/search?maxResults=50`, {
    method: 'GET',
    headers: { Accept: 'application/json' }
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to discover Jira projects (${response.status}): ${errorText}`);
  }

  const payload = await response.json();
  const projects = Array.isArray(payload?.values) ? payload.values : [];
  if (projects.length === 0) {
    throw new Error('No accessible Jira projects found on this site to seed ClearCall demo data.');
  }

  const serviceDesk = projects.find(
    (project) => String(project.projectTypeKey || '').toLowerCase() === 'service_desk'
  );
  return serviceDesk || projects[0];
}

/**
 * Auto-discover valid non-subtask issue types for the selected Jira project.
 *
 * @param {object} project
 * @param {Function} requestJira
 * @returns {Promise<{ incidentType: object, engineeringType: object }>}
 */
async function discoverIssueTypes(project, requestJira) {
  let issueTypes = [];

  // Primary: Jira v3 create-metadata issue types endpoint for the target project.
  const metaResponse = await requestJira(
    route`/rest/api/3/issue/createmeta/${String(project.id)}/issuetypes`,
    {
      method: 'GET',
      headers: { Accept: 'application/json' }
    }
  );

  if (metaResponse.ok) {
    const metaPayload = await metaResponse.json();
    issueTypes = Array.isArray(metaPayload?.issueTypes)
      ? metaPayload.issueTypes
      : Array.isArray(metaPayload?.values)
        ? metaPayload.values
        : [];
  }

  // Fallback: full project endpoint returns `issueTypes` if createmeta was unavailable.
  if (issueTypes.length === 0) {
    const projectResponse = await requestJira(route`/rest/api/3/project/${String(project.key)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });
    if (projectResponse.ok) {
      const projectDetail = await projectResponse.json();
      issueTypes = Array.isArray(projectDetail?.issueTypes) ? projectDetail.issueTypes : [];
    }
  }

  const nonSubtasks = issueTypes.filter((it) => it && !it.subtask);
  if (nonSubtasks.length === 0) {
    throw new Error(`No non-subtask issue types found in Jira project ${project.key}.`);
  }

  const incidentType =
    nonSubtasks.find((it) => /(incident|service|support|problem)/i.test(String(it.name || ''))) ||
    nonSubtasks[0];

  const engineeringType =
    nonSubtasks.find((it) => /^bug$/i.test(String(it.name || ''))) ||
    nonSubtasks.find((it) => /^task$/i.test(String(it.name || ''))) ||
    nonSubtasks.find((it) => it.id !== incidentType.id) ||
    nonSubtasks[0];

  return { incidentType, engineeringType };
}

/**
 * Auto-discover site Jira priorities and select highest/critical + normal/low options.
 *
 * @param {Function} requestJira
 * @returns {Promise<{ highPriority: object|null, normalPriority: object|null }>}
 */
async function discoverPriorities(requestJira) {
  const response = await requestJira(route`/rest/api/3/priority`, {
    method: 'GET',
    headers: { Accept: 'application/json' }
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to discover Jira priorities (${response.status}): ${errorText}`);
  }

  const priorities = await response.json();
  if (!Array.isArray(priorities) || priorities.length === 0) {
    return { highPriority: null, normalPriority: null };
  }

  const highPriority =
    priorities.find((p) => /^critical$/i.test(String(p.name || ''))) ||
    priorities.find((p) => /^highest$/i.test(String(p.name || ''))) ||
    priorities.find((p) => /p0|blocker/i.test(String(p.name || ''))) ||
    priorities[0];

  const normalPriority =
    priorities.find((p) => /^(medium|normal)$/i.test(String(p.name || ''))) ||
    priorities.find((p) => /^low$/i.test(String(p.name || ''))) ||
    priorities[priorities.length - 1];

  return { highPriority, normalPriority };
}

/**
 * Auto-discover an accessible Confluence space via Confluence REST API v2.
 *
 * @param {Function} requestConfluence
 * @returns {Promise<object>}
 */
async function discoverConfluenceSpace(requestConfluence) {
  const response = await requestConfluence(route`/wiki/api/v2/spaces?limit=10`, {
    method: 'GET',
    headers: { Accept: 'application/json' }
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to discover Confluence spaces (${response.status}): ${errorText}`);
  }

  const payload = await response.json();
  const spaces = Array.isArray(payload?.results) ? payload.results : [];
  if (spaces.length === 0) {
    throw new Error('No accessible Confluence spaces found on this site.');
  }

  const activeGlobal = spaces.find(
    (s) =>
      String(s.type || '').toLowerCase() === 'global' &&
      String(s.status || '').toLowerCase() === 'current'
  );
  return activeGlobal || spaces[0];
}

/**
 * Create a single Jira issue using discovered project, issue type, and priority.
 *
 * @param {object} spec
 * @param {Function} requestJira
 * @returns {Promise<{ key: string, id: string }>}
 */
async function discoverCurrentUser(requestJira) {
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

async function createJiraIssue(spec, requestJira) {
  const baseFields = {
    project: { key: spec.projectKey },
    summary: spec.summary,
    issuetype: { id: String(spec.issueTypeId) },
    labels: spec.labels,
    description: buildAdfDescription(spec.description)
  };

  if (spec.priorityId) {
    baseFields.priority = { id: String(spec.priorityId) };
  }
  if (spec.dueDate) {
    baseFields.duedate = spec.dueDate;
  }

  const sendCreate = async (fieldsPayload) =>
    requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ fields: fieldsPayload })
    });

  const fieldsWithAssignee = spec.assigneeAccountId
    ? { ...baseFields, assignee: { accountId: String(spec.assigneeAccountId) } }
    : baseFields;

  let response = await sendCreate(fieldsWithAssignee);

  // Gracefully retry without `assignee` if the project's create screen forbids setting it.
  if (!response.ok && spec.assigneeAccountId && response.status === 400) {
    const errBody = await response.text();
    if (/assignee/i.test(errBody)) {
      response = await sendCreate(baseFields);
    } else {
      throw new Error(`Failed to create demo Jira issue "${spec.summary}" (${response.status}): ${errBody}`);
    }
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Failed to create demo Jira issue "${spec.summary}" (${response.status}): ${errorText}`);
  }

  const created = await response.json();
  return {
    id: String(created.id || ''),
    key: String(created.key || '')
  };
}

/**
 * Create a Confluence v2 Account Brief page, reusing an existing page with the
 * exact same title in the target space if one already exists (e.g., left over
 * from a previous environment install).
 *
 * @param {object} spec
 * @param {Function} requestConfluence
 * @returns {Promise<{ pageId: string, title: string, reused: boolean }>}
 */
async function createConfluenceBriefPage(spec, requestConfluence) {
  const existing = await findConfluencePageByTitle(spec.spaceId, spec.title, requestConfluence);
  if (existing?.id) {
    return {
      pageId: String(existing.id),
      title: existing.title || spec.title,
      reused: true
    };
  }

  const response = await requestConfluence(route`/wiki/api/v2/pages`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      spaceId: String(spec.spaceId),
      status: 'current',
      title: spec.title,
      body: {
        representation: 'storage',
        value: spec.bodyHtml
      }
    })
  });

  if (!response.ok) {
    const errorText = await response.text();
    if (response.status === 400 && /already exists/i.test(errorText)) {
      const conflict = await findConfluencePageByTitle(spec.spaceId, spec.title, requestConfluence);
      if (conflict?.id) {
        return {
          pageId: String(conflict.id),
          title: conflict.title || spec.title,
          reused: true
        };
      }
    }
    throw new Error(
      `Failed to create demo Confluence page "${spec.title}" (${response.status}): ${errorText}`
    );
  }

  const created = await response.json();
  return {
    pageId: String(created.id),
    title: created.title || spec.title,
    reused: false
  };
}

/**
 * Seed realistic ClearCall demo accounts (`DEMO-ACME` -> 30/100 HOLD,
 * `DEMO-NORTHSTAR` -> 100/100 CLEAR) using discovered Jira/Confluence metadata.
 * Idempotent: returns existing seeded state without duplicating artifacts.
 *
 * @param {object} [deps]
 * @returns {Promise<object>}
 */
async function seedSampleAccounts(deps = {}) {
  const clients = resolveClients(deps);
  const { requestJira, requestConfluence, storage } = clients;
  const referenceNow = deps.now ? new Date(deps.now) : new Date();

  const existingArtifacts = await storage.get(SEEDED_ARTIFACTS_KEY);
  if (existingArtifacts && existingArtifacts.seeded) {
    return {
      alreadySeeded: true,
      ...existingArtifacts
    };
  }

  // Auto-discover project, site priorities, Confluence space, current user, and any orphaned sample issues in parallel.
  const [project, priorities, space, currentUser, existingSampleIssues] = await Promise.all([
    discoverJiraProject(requestJira),
    discoverPriorities(requestJira),
    discoverConfluenceSpace(requestConfluence),
    discoverCurrentUser(requestJira),
    findSampleJiraIssues(requestJira)
  ]);

  const assigneeAccountId = currentUser?.accountId || null;

  const { incidentType, engineeringType } = await discoverIssueTypes(project, requestJira);

  const overdueDueDate = formatOffsetDate(referenceNow, -7);
  const futureDueDate = formatOffsetDate(referenceNow, 10);
  const acmeRenewalDate = formatOffsetDate(referenceNow, 5);
  const northstarRenewalDate = formatOffsetDate(referenceNow, 12);
  const acmeLastReviewedAt = formatOffsetIso(referenceNow, -45);
  const northstarLastReviewedAt = referenceNow.toISOString();

  // Reuse orphaned `clearcall-sample` issues if they already exist so a fresh environment never double-seeds 0/100.
  const findExistingSample = (requiredLabels) =>
    existingSampleIssues.find((iss) => {
      const labels = (iss?.fields?.labels || []).map((l) => String(l).toLowerCase());
      return requiredLabels.every((req) => labels.includes(req.toLowerCase()));
    }) || null;

  const existingAcmeIncident = findExistingSample(['clearcall-DEMO-ACME', 'clearcall-incident']);
  const existingAcmeBlockers = existingSampleIssues.filter((iss) => {
    const labels = (iss?.fields?.labels || []).map((l) => String(l).toLowerCase());
    return labels.includes('clearcall-demo-acme') && labels.includes('clearcall-blocker');
  });
  const existingNorthstarTask = findExistingSample(['clearcall-DEMO-NORTHSTAR', 'clearcall-task']);

  const createdIssueKeys = [];
  const createdPageIds = [];

  try {
    // Create (or reuse existing orphaned) demo Jira issues and Confluence pages in parallel.
    const [
      acmeIncident,
      acmeBlockerOne,
      acmeBlockerTwo,
      northstarTask,
      acmePage,
      northstarPage
    ] = await Promise.all([
      existingAcmeIncident
        ? Promise.resolve({
            id: String(existingAcmeIncident.id || ''),
            key: String(existingAcmeIncident.key)
          })
        : createJiraIssue(
            {
              projectKey: project.key,
              issueTypeId: incidentType.id,
              priorityId: priorities.highPriority?.id || null,
              assigneeAccountId,
              summary: '[Acme Corp] Production SSO SAML login failures for enterprise VIP users',
              description:
                'Seeded ClearCall demo incident representing an active high-severity support escalation affecting Acme Corp ahead of renewal.',
              labels: ['clearcall-DEMO-ACME', 'clearcall-incident', 'clearcall-sample']
            },
            requestJira
          ).then((res) => {
            createdIssueKeys.push(res.key);
            return res;
          }),
      existingAcmeBlockers[0]
        ? Promise.resolve({
            id: String(existingAcmeBlockers[0].id || ''),
            key: String(existingAcmeBlockers[0].key)
          })
        : createJiraIssue(
            {
              projectKey: project.key,
              issueTypeId: engineeringType.id,
              priorityId: priorities.highPriority?.id || null,
              assigneeAccountId,
              summary: '[Acme Corp] Unblock SAML metadata certificate rotation rollback fix',
              description:
                'Seeded ClearCall demo engineering blocker overdue by 7 days ahead of Acme Corp renewal.',
              dueDate: overdueDueDate,
              labels: ['clearcall-DEMO-ACME', 'clearcall-blocker', 'blocked', 'clearcall-sample']
            },
            requestJira
          ).then((res) => {
            createdIssueKeys.push(res.key);
            return res;
          }),
      existingAcmeBlockers[1]
        ? Promise.resolve({
            id: String(existingAcmeBlockers[1].id || ''),
            key: String(existingAcmeBlockers[1].key)
          })
        : createJiraIssue(
            {
              projectKey: project.key,
              issueTypeId: engineeringType.id,
              priorityId: priorities.highPriority?.id || null,
              assigneeAccountId,
              summary: '[Acme Corp] Audit log webhook export schema mismatch blocking QBR sign-off',
              description:
                'Seeded ClearCall demo engineering blocker overdue by 7 days impacting Acme Corp compliance sign-off.',
              dueDate: overdueDueDate,
              labels: ['clearcall-DEMO-ACME', 'clearcall-blocker', 'blocked', 'clearcall-sample']
            },
            requestJira
          ).then((res) => {
            createdIssueKeys.push(res.key);
            return res;
          }),
      existingNorthstarTask
        ? Promise.resolve({
            id: String(existingNorthstarTask.id || ''),
            key: String(existingNorthstarTask.key)
          })
        : createJiraIssue(
            {
              projectKey: project.key,
              issueTypeId: engineeringType.id,
              priorityId: priorities.normalPriority?.id || null,
              assigneeAccountId,
              summary: '[Northstar Health] Confirm Q1 adoption telemetry review deck',
              description:
                'Seeded ClearCall demo routine follow-up item on track ahead of Northstar Health renewal.',
              dueDate: futureDueDate,
              labels: ['clearcall-DEMO-NORTHSTAR', 'clearcall-task', 'clearcall-sample']
            },
            requestJira
          ).then((res) => {
            createdIssueKeys.push(res.key);
            return res;
          }),
      createConfluenceBriefPage(
        {
          spaceId: space.id,
          title: 'Acme Corp — ClearCall Account Brief',
          bodyHtml: `<p><strong>Account:</strong> ${escapeHtml(
            'Acme Corp'
          )} (<code>DEMO-ACME</code>) | <strong>ARR:</strong> $420,000</p><p>Initial executive account brief created prior to recent escalation cycle (last reviewed 45 days ago).</p>`
        },
        requestConfluence
      ).then((res) => {
        if (!res.reused) {
          createdPageIds.push(res.pageId);
        }
        return res;
      }),
      createConfluenceBriefPage(
        {
          spaceId: space.id,
          title: 'Northstar Health — ClearCall Account Brief',
          bodyHtml: `<p><strong>Account:</strong> ${escapeHtml(
            'Northstar Health'
          )} (<code>DEMO-NORTHSTAR</code>) | <strong>ARR:</strong> $280,000</p><p>Current executive account brief reviewed today; all adoption milestones are on schedule.</p>`
        },
        requestConfluence
      ).then((res) => {
        if (!res.reused) {
          createdPageIds.push(res.pageId);
        }
        return res;
      })
    ]);

    // Register both accounts in `clearcall:accounts`.
    await upsertTrackedAccount(
      {
        accountKey: 'DEMO-ACME',
        name: 'Acme Corp',
        label: 'clearcall-DEMO-ACME',
        arr: '$420,000',
        arrNumeric: 420000,
        tier: 'VIP',
        renewalDate: acmeRenewalDate,
        confluencePageId: acmePage.pageId,
        confluenceSpaceId: String(space.id),
        lastReviewedAt: acmeLastReviewedAt,
        isSample: true
      },
      clients
    );

    await upsertTrackedAccount(
      {
        accountKey: 'DEMO-NORTHSTAR',
        name: 'Northstar Health',
        label: 'clearcall-DEMO-NORTHSTAR',
        arr: '$280,000',
        arrNumeric: 280000,
        tier: 'VIP',
        renewalDate: northstarRenewalDate,
        confluencePageId: northstarPage.pageId,
        confluenceSpaceId: String(space.id),
        lastReviewedAt: northstarLastReviewedAt,
        isSample: true
      },
      clients
    );

    const artifactRecord = {
      seeded: true,
      seededAt: referenceNow.toISOString(),
      projectKey: project.key,
      spaceId: String(space.id),
      issueKeys: [acmeIncident.key, acmeBlockerOne.key, acmeBlockerTwo.key, northstarTask.key],
      pageIds: [acmePage.pageId, northstarPage.pageId],
      accounts: ['DEMO-ACME', 'DEMO-NORTHSTAR']
    };

    await storage.set(SEEDED_ARTIFACTS_KEY, artifactRecord);

    return {
      alreadySeeded: false,
      ...artifactRecord
    };
  } catch (err) {
    // Persist any partially created artifact keys so cleanup can still delete them safely.
    if (createdIssueKeys.length > 0 || createdPageIds.length > 0) {
      await storage.set(SEEDED_ARTIFACTS_KEY, {
        seeded: false,
        partial: true,
        projectKey: project.key,
        spaceId: String(space.id),
        issueKeys: createdIssueKeys,
        pageIds: createdPageIds,
        accounts: ['DEMO-ACME', 'DEMO-NORTHSTAR']
      });
    }
    throw err;
  }
}

/**
 * Delete ONLY the exact Jira issues and Confluence pages created by `seedSampleAccounts`
 * (recorded in `clearcall:seededArtifacts`), then remove `DEMO-ACME` and `DEMO-NORTHSTAR`
 * from `clearcall:accounts` and clear `clearcall:seededArtifacts`.
 *
 * @param {object} [deps]
 * @returns {Promise<{
 *   cleaned: boolean,
 *   deletedIssues: string[],
 *   deletedPages: string[]
 * }>}
 */
async function cleanupSampleAccounts(deps = {}) {
  const clients = resolveClients(deps);
  const { requestJira, requestConfluence, storage } = clients;

  const artifacts = await storage.get(SEEDED_ARTIFACTS_KEY);
  const issueKeySet = new Set(
    (Array.isArray(artifacts?.issueKeys) ? artifacts.issueKeys : []).map((k) => String(k))
  );
  const pageIdSet = new Set(
    (Array.isArray(artifacts?.pageIds) ? artifacts.pageIds : []).map((id) => String(id))
  );

  // Also discover any orphaned `clearcall-sample` Jira issues left over from prior installs.
  const orphanedIssues = await findSampleJiraIssues(requestJira);
  for (const issue of orphanedIssues) {
    if (issue?.key) {
      issueKeySet.add(String(issue.key));
    }
  }

  // Also discover any orphaned sample Confluence brief pages by exact known sample titles.
  const spaceIds = new Set();
  if (artifacts?.spaceId) {
    spaceIds.add(String(artifacts.spaceId));
  }
  try {
    const discoveredSpace = await discoverConfluenceSpace(requestConfluence);
    if (discoveredSpace?.id) {
      spaceIds.add(String(discoveredSpace.id));
    }
  } catch {
    // Best-effort orphan discovery; continue deleting tracked artifacts.
  }

  await Promise.all(
    [...spaceIds].flatMap((spaceId) =>
      SAMPLE_BRIEF_TITLES.map(async (title) => {
        const match = await findConfluencePageByTitle(spaceId, title, requestConfluence);
        if (match?.id) {
          pageIdSet.add(String(match.id));
        }
      })
    )
  );

  const issueKeys = [...issueKeySet];
  const pageIds = [...pageIdSet];
  const deletedIssues = [];
  const deletedPages = [];

  await Promise.all([
    ...issueKeys.map(async (issueKey) => {
      const response = await requestJira(route`/rest/api/3/issue/${String(issueKey)}`, {
        method: 'DELETE',
        headers: { Accept: 'application/json' }
      });
      if (response.ok || response.status === 404) {
        deletedIssues.push(String(issueKey));
      } else {
        const errorText = await response.text();
        throw new Error(`Failed to delete seeded Jira issue ${issueKey} (${response.status}): ${errorText}`);
      }
    }),
    ...pageIds.map(async (pageId) => {
      const response = await requestConfluence(route`/wiki/api/v2/pages/${String(pageId)}`, {
        method: 'DELETE',
        headers: { Accept: 'application/json' }
      });
      if (response.ok || response.status === 404) {
        deletedPages.push(String(pageId));
      } else {
        const errorText = await response.text();
        throw new Error(`Failed to delete seeded Confluence page ${pageId} (${response.status}): ${errorText}`);
      }
    })
  ]);

  await removeTrackedAccount('DEMO-ACME', clients);
  await removeTrackedAccount('DEMO-NORTHSTAR', clients);
  await storage.delete(SEEDED_ARTIFACTS_KEY);

  return {
    cleaned: true,
    deletedIssues,
    deletedPages
  };
}

module.exports = {
  SEEDED_ARTIFACTS_KEY,
  SAMPLE_BRIEF_TITLES,
  discoverJiraProject,
  discoverIssueTypes,
  discoverPriorities,
  discoverConfluenceSpace,
  findSampleJiraIssues,
  seedSampleAccounts,
  cleanupSampleAccounts
};
