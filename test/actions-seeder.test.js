const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  ACCOUNTS_STORAGE_KEY,
  getTrackedAccounts,
  upsertTrackedAccount
} = require('../src/atlassianData');
const {
  SEEDED_ARTIFACTS_KEY,
  seedSampleAccounts,
  cleanupSampleAccounts
} = require('../src/seeder');
const {
  getAccountReadiness,
  listAccountBlockers,
  findTeamworkOwners,
  publishAccountBrief
} = require('../src/actions');
const {
  buildDashboardData,
  buildIssueAccountContext,
  buildVipQueueData
} = require('../src/index');

function routeToPath(url) {
  return url && typeof url.value_ === 'string' ? url.value_ : String(url);
}

function createJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    }
  };
}

function createMockStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key) {
      return store.get(key);
    },
    async set(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    }
  };
}

/**
 * In-memory Jira + Confluence mock server supporting discovery, issue creation,
 * JQL label search, issue fetch, page creation/fetch/update, and scoped deletion.
 */
function createInMemoryAtlassianEnv({ fixedNowIso }) {
  let issueSeq = 100;
  let pageSeq = 500;

  const jiraIssues = new Map([
    [
      'PRE-1',
      {
        id: '1',
        key: 'PRE-1',
        fields: {
          summary: 'Pre-existing customer unrelated issue',
          project: { key: 'JSM', projectTypeKey: 'service_desk' },
          issuetype: { name: 'Incident' },
          priority: { name: 'Medium' },
          status: { name: 'Open', statusCategory: { key: 'indeterminate' } },
          labels: ['unrelated-label'],
          resolution: null
        }
      }
    ]
  ]);

  const confluencePages = new Map([
    [
      '99',
      {
        id: '99',
        title: 'Pre-existing Handbook',
        spaceId: 'SPC-GLOBAL',
        version: { number: 1, createdAt: fixedNowIso, authorId: 'user-pre' },
        body: { storage: { value: '<p>Keep me</p>' } },
        _links: { base: 'https://demo.atlassian.net/wiki', webui: '/spaces/CS/pages/99' }
      }
    ]
  ]);

  const deletedJiraKeys = [];
  const deletedPageIds = [];

  const requestJira = async (url, init = {}) => {
    const path = routeToPath(url);
    const method = (init.method || 'GET').toUpperCase();

    if (method === 'GET' && path === '/rest/api/3/myself') {
      return createJsonResponse({
        accountId: 'user-eng-1',
        displayName: 'Priya Nair'
      });
    }

    if (method === 'GET' && path.startsWith('/rest/api/3/user?accountId=')) {
      return createJsonResponse({
        accountId: 'user-csm-1',
        displayName: 'Jordan Lee'
      });
    }

    if (method === 'GET' && path.startsWith('/rest/api/3/project/search')) {
      return createJsonResponse({
        values: [
          { id: '10', key: 'ENG', projectTypeKey: 'software' },
          { id: '20', key: 'VIP', projectTypeKey: 'service_desk' }
        ]
      });
    }

    if (method === 'GET' && path === '/rest/api/3/issue/createmeta/20/issuetypes') {
      return createJsonResponse({
        issueTypes: [
          { id: '1', name: 'Sub-task', subtask: true },
          { id: '2', name: '[System] Incident', subtask: false },
          { id: '3', name: 'Task', subtask: false }
        ]
      });
    }

    if (method === 'GET' && path === '/rest/api/3/priority') {
      return createJsonResponse([
        { id: 'p1', name: 'Highest' },
        { id: 'p2', name: 'High' },
        { id: 'p3', name: 'Medium' },
        { id: 'p4', name: 'Low' }
      ]);
    }

    if (method === 'POST' && path === '/rest/api/3/issue') {
      const { fields } = JSON.parse(init.body);
      issueSeq += 1;
      const key = `${fields.project.key}-${issueSeq}`;
      const issueTypeName =
        fields.issuetype.id === '2' ? '[System] Incident' : 'Task';
      const priorityName =
        fields.priority?.id === 'p1' ? 'Highest' : 'Medium';

      const created = {
        id: String(issueSeq),
        key,
        fields: {
          summary: fields.summary,
          project: {
            key: fields.project.key,
            projectTypeKey: fields.project.key === 'VIP' ? 'service_desk' : 'software'
          },
          issuetype: { name: issueTypeName },
          priority: { name: priorityName },
          status: { name: 'Open', statusCategory: { key: 'indeterminate' } },
          labels: fields.labels || [],
          duedate: fields.duedate || null,
          resolution: null,
          assignee: fields.assignee
            ? { accountId: fields.assignee.accountId, displayName: 'Priya Nair' }
            : { accountId: 'user-eng-1', displayName: 'Priya Nair' }
        }
      };
      jiraIssues.set(key, created);
      return createJsonResponse({ id: created.id, key }, 201);
    }

    if (method === 'POST' && path === '/rest/api/3/search/jql') {
      const { jql } = JSON.parse(init.body);
      const match = jql.match(/labels = "([^"]+)"/);
      const targetLabel = match ? match[1] : '';
      const matchedIssues = Array.from(jiraIssues.values()).filter((iss) =>
        (iss.fields.labels || []).includes(targetLabel)
      );
      return createJsonResponse({ isLast: true, issues: matchedIssues });
    }

    if (method === 'GET' && path.startsWith('/rest/api/3/issue/')) {
      const key = path.split('/')[5].split('?')[0];
      const issue = jiraIssues.get(key);
      return issue
        ? createJsonResponse(issue)
        : createJsonResponse({ errorMessages: ['Not Found'] }, 404);
    }

    if (method === 'DELETE' && path.startsWith('/rest/api/3/issue/')) {
      const key = path.split('/')[5];
      deletedJiraKeys.push(key);
      jiraIssues.delete(key);
      return createJsonResponse({}, 204);
    }

    throw new Error(`Unhandled Jira request: ${method} ${path}`);
  };

  const requestConfluence = async (url, init = {}) => {
    const path = routeToPath(url);
    const method = (init.method || 'GET').toUpperCase();

    if (method === 'GET' && path.startsWith('/wiki/api/v2/spaces?')) {
      return createJsonResponse({
        results: [
          { id: 'SPC-PERSONAL', type: 'personal', status: 'current' },
          { id: 'SPC-GLOBAL', type: 'global', status: 'current' }
        ]
      });
    }

    if (method === 'GET' && path.includes('/pages?title=')) {
      const spaceId = path.split('/')[5];
      const rawTitle = path.split('?title=')[1] || '';
      const targetTitle = decodeURIComponent(rawTitle);
      const matches = Array.from(confluencePages.values()).filter(
        (p) => String(p.spaceId) === String(spaceId) && String(p.title) === targetTitle
      );
      return createJsonResponse({ results: matches });
    }

    if (method === 'POST' && path === '/wiki/api/v2/pages') {
      const body = JSON.parse(init.body);
      pageSeq += 1;
      const id = String(pageSeq);
      const page = {
        id,
        title: body.title,
        spaceId: body.spaceId,
        version: { number: 1, createdAt: fixedNowIso, authorId: 'user-csm-1' },
        body: body.body,
        _links: { base: 'https://demo.atlassian.net/wiki', webui: `/spaces/CS/pages/${id}` }
      };
      confluencePages.set(id, page);
      return createJsonResponse(page, 200);
    }

    if (method === 'GET' && path.startsWith('/wiki/api/v2/pages/')) {
      const id = path.split('/')[5];
      const page = confluencePages.get(id);
      return page ? createJsonResponse(page) : createJsonResponse({ message: 'Not Found' }, 404);
    }

    if (method === 'PUT' && path.startsWith('/wiki/api/v2/pages/')) {
      const id = path.split('/')[5];
      const body = JSON.parse(init.body);
      const existing = confluencePages.get(id);
      if (!existing) {
        return createJsonResponse({ message: 'Not Found' }, 404);
      }
      const updated = {
        ...existing,
        title: body.title,
        body: body.body,
        version: {
          number: body.version.number,
          createdAt: fixedNowIso,
          authorId: 'user-csm-1'
        }
      };
      confluencePages.set(id, updated);
      return createJsonResponse(updated);
    }

    if (method === 'DELETE' && path.startsWith('/wiki/api/v2/pages/')) {
      const id = path.split('/')[5];
      deletedPageIds.push(id);
      confluencePages.delete(id);
      return createJsonResponse({}, 204);
    }

    throw new Error(`Unhandled Confluence request: ${method} ${path}`);
  };

  return {
    jiraIssues,
    confluencePages,
    deletedJiraKeys,
    deletedPageIds,
    requestJira,
    requestConfluence
  };
}

describe('ClearCall seeder, cleanup, actions, and resolver integration', () => {
  const FIXED_NOW = '2026-12-17T12:00:00.000Z';

  it('seeds DEMO-ACME (30/100 HOLD) and DEMO-NORTHSTAR (100/100 CLEAR), stays idempotent, and cleans up safely', async () => {
    const storage = createMockStorage();
    const env = createInMemoryAtlassianEnv({ fixedNowIso: FIXED_NOW });
    const deps = {
      now: FIXED_NOW,
      storage,
      requestJira: env.requestJira,
      requestConfluence: env.requestConfluence
    };

    const seeded = await seedSampleAccounts(deps);
    assert.equal(seeded.alreadySeeded, false);
    assert.equal(seeded.projectKey, 'VIP');
    assert.equal(seeded.spaceId, 'SPC-GLOBAL');
    assert.equal(seeded.issueKeys.length, 4);
    assert.equal(seeded.pageIds.length, 2);

    // Verify idempotency: second call returns existing state without creating extra artifacts.
    const secondSeed = await seedSampleAccounts(deps);
    assert.equal(secondSeed.alreadySeeded, true);
    assert.deepEqual(secondSeed.issueKeys, seeded.issueKeys);
    assert.equal(env.jiraIssues.size, 5); // 1 pre-existing + 4 seeded

    // Verify DEMO-ACME deterministically evaluates to 30/100 HOLD and DEMO-NORTHSTAR to 100/100 CLEAR.
    const acmeReadiness = await getAccountReadiness({ accountKey: 'DEMO-ACME' }, {}, deps);
    assert.equal(acmeReadiness.score, 30);
    assert.equal(acmeReadiness.verdict, 'HOLD');
    assert.deepEqual(
      acmeReadiness.breakdown.map((b) => b.delta),
      [-30, -30, -10]
    );

    const northstarReadiness = await getAccountReadiness({ accountKey: 'DEMO-NORTHSTAR' }, {}, deps);
    assert.equal(northstarReadiness.score, 100);
    assert.equal(northstarReadiness.verdict, 'CLEAR');
    assert.deepEqual(northstarReadiness.breakdown, []);

    // Add a non-sample custom account to verify cleanup never touches non-seeded accounts or pre-existing data.
    await upsertTrackedAccount({ accountKey: 'CUSTOM-1', name: 'Custom Account' }, { storage });

    const cleanup = await cleanupSampleAccounts(deps);
    assert.equal(cleanup.cleaned, true);
    assert.equal(cleanup.deletedIssues.length, 4);
    assert.equal(cleanup.deletedPages.length, 2);
    assert.equal(env.jiraIssues.has('PRE-1'), true);
    assert.equal(env.confluencePages.has('99'), true);
    assert.equal(await storage.get(SEEDED_ARTIFACTS_KEY), undefined);

    const remainingAccounts = await getTrackedAccounts({ storage });
    assert.equal(remainingAccounts.length, 1);
    assert.equal(remainingAccounts[0].accountKey, 'CUSTOM-1');
  });

  it('supports fuzzy account matching across all 4 Rovo/MCP action handlers and formats XHTML brief', async () => {
    const storage = createMockStorage();
    const env = createInMemoryAtlassianEnv({ fixedNowIso: FIXED_NOW });
    const requestTeamworkGraph = async () =>
      createJsonResponse({
        data: {
          atlassianUserAssignedJiraWorkItems: {
            edges: [
              {
                node: {
                  id: 'ari:cloud:jira:site:issue/101',
                  key: 'VIP-101',
                  assignee: { accountId: 'user-eng-1', name: 'Priya Nair' }
                }
              }
            ]
          },
          atlassianUserInTeams: {
            edges: [
              {
                node: {
                  id: 'ari:cloud:identity::team/t-1',
                  displayName: 'Core Identity Escalation'
                }
              }
            ]
          }
        }
      });

    const deps = {
      now: FIXED_NOW,
      storage,
      requestJira: env.requestJira,
      requestConfluence: env.requestConfluence,
      requestTeamworkGraph
    };

    await seedSampleAccounts(deps);

    // 1. Fuzzy match "Acme Corp" via nested `payload.inputs.accountKey`
    const readiness = await getAccountReadiness(
      { inputs: { accountKey: 'Acme Corp' } },
      {},
      deps
    );
    assert.equal(readiness.account.accountKey, 'DEMO-ACME');
    assert.equal(readiness.score, 30);
    assert.equal(readiness.verdict, 'HOLD');

    // 2. Fuzzy match "acme" for listAccountBlockers
    const blockers = await listAccountBlockers({ accountKey: 'acme' }, {}, deps);
    assert.equal(blockers.accountKey, 'DEMO-ACME');
    assert.equal(blockers.jsmIncidents.length, 1);
    assert.equal(blockers.jiraBlockers.length, 2);
    assert.equal(blockers.confluenceBrief.isStaleOver30Days, true);

    // 3. Fuzzy match "Northstar" for findTeamworkOwners
    const owners = await findTeamworkOwners({ accountKey: 'Northstar' }, {}, deps);
    assert.equal(owners.accountKey, 'DEMO-NORTHSTAR');
    assert.equal(owners.dataSource, 'teamwork_graph');
    assert.equal(owners.owners[0].teamName, 'Core Identity Escalation');

    // 4. Publish brief for "Acme" and verify XHTML structure + updated Confluence page
    const published = await publishAccountBrief(
      { inputs: { accountKey: 'Acme', meetingType: 'Exec-Sync' } },
      {},
      deps
    );
    assert.equal(published.accountKey, 'DEMO-ACME');
    assert.equal(published.score, 30);
    assert.equal(published.verdict, 'HOLD');
    assert.equal(published.action, 'updated');
    assert.equal(published.title, 'ClearCall Pre-Call Brief: Acme Corp (Exec-Sync)');

    const storedPage = env.confluencePages.get(published.pageId);
    const xhtml = storedPage.body.value;
    assert.match(xhtml, /ClearCall Verdict: HOLD \(30\/100\)/);
    assert.match(xhtml, /The Receipts \(Score Deductions\)/);
    assert.match(xhtml, /\[Source: Teamwork Graph\]/);
    assert.match(xhtml, /Recommended Talk Track/);
    assert.match(xhtml, /Core Identity Escalation/);

    // Unknown account returns helpful structured notFound message
    const missing = await getAccountReadiness({ accountKey: 'Globex' }, {}, deps);
    assert.equal(missing.notFound, true);
    assert.match(missing.message, /DEMO-ACME/);
    assert.ok(missing.availableAccounts.length === 2);
  });

  it('builds dashboard KPIs, issue panel impact, and VIP queue sorted by risk and renewal', async () => {
    const storage = createMockStorage();
    const env = createInMemoryAtlassianEnv({ fixedNowIso: FIXED_NOW });
    const requestTeamworkGraph = async () =>
      createJsonResponse({ data: { atlassianUserAssignedJiraWorkItems: { edges: [] } } });

    const deps = {
      now: FIXED_NOW,
      storage,
      requestJira: env.requestJira,
      requestConfluence: env.requestConfluence,
      requestTeamworkGraph
    };

    const seeded = await seedSampleAccounts(deps);

    const dashboard = await buildDashboardData(deps);
    assert.equal(dashboard.totalAccounts, 2);
    assert.equal(dashboard.holdCount, 1);
    assert.equal(dashboard.cautionCount, 0);
    assert.equal(dashboard.clearCount, 1);
    assert.equal(dashboard.totalArrAtRisk, 420000);
    assert.equal(dashboard.hasSampleData, true);
    assert.equal(dashboard.accounts[0].accountKey, 'DEMO-ACME');

    const acmeIncidentKey = seeded.issueKeys[0];
    const issueContext = await buildIssueAccountContext(
      { context: { extension: { issue: { key: acmeIncidentKey } } } },
      deps
    );
    assert.equal(issueContext.tracked, true);
    assert.equal(issueContext.account.accountKey, 'DEMO-ACME');
    assert.equal(issueContext.score, 30);
    assert.equal(issueContext.issuePointImpact, -30);

    const vipQueue = await buildVipQueueData(deps);
    assert.equal(vipQueue.totalOpenIncidents, 1);
    assert.equal(vipQueue.items[0].key, acmeIncidentKey);
    assert.equal(vipQueue.items[0].accountKey, 'DEMO-ACME');
    assert.equal(vipQueue.items[0].score, 30);

    // Ensure ACCOUNTS_STORAGE_KEY remains consistent.
    const rawAccounts = await storage.get(ACCOUNTS_STORAGE_KEY);
    assert.equal(rawAccounts.length, 2);
  });

  it('cleans up orphaned clearcall-sample issues and brief pages not listed in clearcall:seededArtifacts and avoids double-seeding', async () => {
    const storage = createMockStorage(); // Empty clearcall:seededArtifacts simulates fresh prod install
    const env = createInMemoryAtlassianEnv({ fixedNowIso: FIXED_NOW });
    const deps = {
      now: FIXED_NOW,
      storage,
      requestJira: env.requestJira,
      requestConfluence: env.requestConfluence
    };

    // Plant orphaned sample artifacts left over from a prior `development` install.
    env.jiraIssues.set('ORPHAN-1', {
      id: '901',
      key: 'ORPHAN-1',
      fields: {
        summary: '[Acme Corp] Orphaned incident',
        project: { key: 'VIP', projectTypeKey: 'service_desk' },
        issuetype: { name: '[System] Incident' },
        priority: { name: 'Highest' },
        status: { name: 'Open', statusCategory: { key: 'indeterminate' } },
        labels: ['clearcall-DEMO-ACME', 'clearcall-incident', 'clearcall-sample'],
        resolution: null
      }
    });
    env.jiraIssues.set('ORPHAN-2', {
      id: '902',
      key: 'ORPHAN-2',
      fields: {
        summary: '[Acme Corp] Orphaned blocker 1',
        project: { key: 'VIP', projectTypeKey: 'service_desk' },
        issuetype: { name: 'Task' },
        priority: { name: 'High' },
        status: { name: 'Open', statusCategory: { key: 'indeterminate' } },
        duedate: '2026-12-10',
        labels: ['clearcall-DEMO-ACME', 'clearcall-blocker', 'blocked', 'clearcall-sample'],
        resolution: null
      }
    });
    env.jiraIssues.set('ORPHAN-3', {
      id: '903',
      key: 'ORPHAN-3',
      fields: {
        summary: '[Acme Corp] Orphaned blocker 2',
        project: { key: 'VIP', projectTypeKey: 'service_desk' },
        issuetype: { name: 'Task' },
        priority: { name: 'High' },
        status: { name: 'Open', statusCategory: { key: 'indeterminate' } },
        duedate: '2026-12-10',
        labels: ['clearcall-DEMO-ACME', 'clearcall-blocker', 'blocked', 'clearcall-sample'],
        resolution: null
      }
    });
    env.confluencePages.set('777', {
      id: '777',
      title: 'Acme Corp — ClearCall Account Brief',
      spaceId: 'SPC-GLOBAL',
      version: { number: 2, createdAt: FIXED_NOW, authorId: 'user-csm-1' },
      _links: { base: 'https://demo.atlassian.net/wiki', webui: '/spaces/CS/pages/777' }
    });
    env.confluencePages.set('778', {
      id: '778',
      title: 'ClearCall Pre-Call Brief: Acme Corp (QBR)',
      spaceId: 'SPC-GLOBAL',
      version: { number: 1, createdAt: FIXED_NOW, authorId: 'user-csm-1' },
      _links: { base: 'https://demo.atlassian.net/wiki', webui: '/spaces/CS/pages/778' }
    });

    // 1. Seed should reuse ORPHAN-1/2/3 and page 777 without duplicating Acme issues (30/100 HOLD, not 0/100).
    const seeded = await seedSampleAccounts(deps);
    assert.ok(seeded.issueKeys.includes('ORPHAN-1'));
    assert.ok(seeded.issueKeys.includes('ORPHAN-2'));
    assert.ok(seeded.issueKeys.includes('ORPHAN-3'));
    assert.ok(seeded.pageIds.includes('777'));
    const acmeReadiness = await getAccountReadiness({ accountKey: 'DEMO-ACME' }, {}, deps);
    assert.equal(acmeReadiness.score, 30);
    assert.equal(acmeReadiness.verdict, 'HOLD');

    // 2. Wipe clearcall:seededArtifacts to simulate orphan cleanup on a fresh install.
    await storage.delete(SEEDED_ARTIFACTS_KEY);
    const cleanup = await cleanupSampleAccounts(deps);
    assert.equal(cleanup.cleaned, true);
    assert.equal(env.jiraIssues.has('ORPHAN-1'), false);
    assert.equal(env.jiraIssues.has('ORPHAN-2'), false);
    assert.equal(env.jiraIssues.has('ORPHAN-3'), false);
    assert.equal(env.confluencePages.has('777'), false);
    assert.equal(env.confluencePages.has('778'), false);
    // Pre-existing unrelated data must remain untouched.
    assert.equal(env.jiraIssues.has('PRE-1'), true);
    assert.equal(env.confluencePages.has('99'), true);
  });

  it('falls back to live Jira label discovery when @forge/kvs is empty (cross-product MCP partition)', async () => {
    const seededStorage = createMockStorage();
    const emptyMcpStorage = createMockStorage(); // Simulates isolated MCP/Confluence KVS partition
    const env = createInMemoryAtlassianEnv({ fixedNowIso: FIXED_NOW });
    const seedDeps = {
      now: FIXED_NOW,
      storage: seededStorage,
      requestJira: env.requestJira,
      requestConfluence: env.requestConfluence
    };

    await seedSampleAccounts(seedDeps);

    const mcpDeps = {
      now: FIXED_NOW,
      storage: emptyMcpStorage,
      requestJira: env.requestJira,
      requestConfluence: env.requestConfluence,
      requestTeamworkGraph: async () =>
        createJsonResponse({
          data: {
            atlassianUserAssignedJiraWorkItems: {
              edges: [
                {
                  node: {
                    id: 'ari:cloud:jira:site:issue/101',
                    key: 'VIP-101',
                    assignee: { accountId: 'user-eng-1', name: 'Priya Nair' }
                  }
                }
              ]
            },
            atlassianUserInTeams: { edges: [] }
          }
        })
    };

    const readiness = await getAccountReadiness({ accountKey: 'DEMO-ACME' }, {}, mcpDeps);
    assert.equal(readiness.account.accountKey, 'DEMO-ACME');
    assert.equal(readiness.verdict, 'HOLD');
    assert.ok(readiness.score <= 40);

    const blockers = await listAccountBlockers({ accountKey: 'Acme Corp' }, {}, mcpDeps);
    assert.equal(blockers.jsmIncidents.length, 1);
    assert.equal(blockers.jiraBlockers.length, 2);

    const owners = await findTeamworkOwners({ accountKey: 'DEMO-ACME' }, {}, mcpDeps);
    assert.equal(owners.dataSource, 'teamwork_graph');
    assert.ok(owners.owners.length >= 1);
  });
});
