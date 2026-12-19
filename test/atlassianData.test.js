const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  ACCOUNTS_STORAGE_KEY,
  buildAccountLabel,
  getTrackedAccounts,
  getTrackedAccount,
  upsertTrackedAccount,
  removeTrackedAccount,
  fetchAccountIssues,
  fetchConfluenceBriefMetadata,
  buildConfluenceRelativePath,
  buildConfluenceWebUrl,
  upsertAccountBriefPage
} = require('../src/atlassianData');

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

describe('atlassianData account registry and REST helpers', () => {
  it('stores, updates, queries, and removes tracked accounts under clearcall:accounts', async () => {
    const storage = createMockStorage();

    assert.equal(buildAccountLabel('DEMO-ACME'), 'clearcall-DEMO-ACME');
    assert.equal(buildAccountLabel('clearcall-DEMO-ACME'), 'clearcall-DEMO-ACME');

    await upsertTrackedAccount(
      {
        accountKey: 'DEMO-ACME',
        name: 'Acme Corp',
        confluencePageId: '12345'
      },
      { storage }
    );

    const all = await getTrackedAccounts({ storage });
    assert.equal(all.length, 1);
    assert.equal(all[0].label, 'clearcall-DEMO-ACME');
    assert.ok(await storage.get(ACCOUNTS_STORAGE_KEY));

    const found = await getTrackedAccount('demo-acme', { storage });
    assert.equal(found.name, 'Acme Corp');
    assert.equal(found.confluencePageId, '12345');

    const removed = await removeTrackedAccount('DEMO-ACME', { storage });
    assert.equal(removed, true);
    assert.deepEqual(await getTrackedAccounts({ storage }), []);
  });

  it('queries /rest/api/3/search/jql and separates JSM incidents from Jira blockers', async () => {
    const capturedRequests = [];
    const requestJira = async (url, init) => {
      capturedRequests.push({ url: routeToPath(url), init });
      return createJsonResponse({
        isLast: true,
        issues: [
          {
            id: '1001',
            key: 'SUP-10',
            fields: {
              summary: 'SSO outage for Acme VIPs',
              project: { key: 'SUP', projectTypeKey: 'service_desk' },
              issuetype: { name: '[System] Incident' },
              status: { name: 'Investigating', statusCategory: { key: 'indeterminate' } },
              priority: { name: 'Critical' },
              labels: ['clearcall-DEMO-ACME'],
              resolution: null,
              customfield_10099: { ongoingCycle: { breached: true } }
            }
          },
          {
            id: '1002',
            key: 'ENG-42',
            fields: {
              summary: 'Fix SAML metadata parser',
              project: { key: 'ENG', projectTypeKey: 'software' },
              issuetype: { name: 'Bug' },
              status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
              priority: { name: 'High' },
              labels: ['clearcall-DEMO-ACME'],
              duedate: '2026-12-01',
              resolution: null,
              customfield_10021: [{ id: '1', value: 'Impediment' }]
            }
          }
        ]
      });
    };

    const result = await fetchAccountIssues(
      'DEMO-ACME',
      { now: '2026-12-17T12:00:00.000Z' },
      { requestJira }
    );

    assert.equal(capturedRequests.length, 1);
    assert.equal(capturedRequests[0].url, '/rest/api/3/search/jql');
    assert.match(capturedRequests[0].init.body, /clearcall-DEMO-ACME/);
    assert.equal(result.jsmIncidents.length, 1);
    assert.equal(result.jsmIncidents[0].key, 'SUP-10');
    assert.equal(result.jsmIncidents[0].slaBreached, true);
    assert.equal(result.jsmIncidents[0].isCriticalPriority, true);

    assert.equal(result.jiraBlockers.length, 1);
    assert.equal(result.jiraBlockers[0].key, 'ENG-42');
    assert.equal(result.jiraBlockers[0].blocked, true);
    assert.equal(result.jiraBlockers[0].overdue, true);
  });

  it('fetches Confluence v2 brief metadata, handles 404, and creates/updates Pre-Call Briefs', async () => {
    const storage = createMockStorage();
    await upsertTrackedAccount(
      { accountKey: 'DEMO-ACME', name: 'Acme Corp', confluenceSpaceId: 'SPACE1' },
      { storage }
    );

    const requestConfluence = async (url, init) => {
      const path = routeToPath(url);
      if (init.method === 'GET' && path === '/wiki/api/v2/pages/missing') {
        return createJsonResponse({ message: 'Not Found' }, 404);
      }
      if (init.method === 'GET' && path === '/wiki/api/v2/pages/555') {
        return createJsonResponse({
          id: '555',
          title: 'ClearCall Pre-Call Brief: Acme Corp (QBR)',
          spaceId: 'SPACE1',
          version: { number: 2, createdAt: '2026-11-01T12:00:00.000Z' },
          _links: { base: 'https://example.atlassian.net/wiki', webui: '/spaces/CS/pages/555' }
        });
      }
      if (init.method === 'POST' && path === '/wiki/api/v2/pages') {
        return createJsonResponse({
          id: '555',
          title: 'ClearCall Pre-Call Brief: Acme Corp (QBR)',
          spaceId: 'SPACE1',
          version: { number: 1 },
          _links: { base: 'https://example.atlassian.net/wiki', webui: '/spaces/CS/pages/555' }
        });
      }
      if (init.method === 'PUT' && path === '/wiki/api/v2/pages/555') {
        const parsed = JSON.parse(init.body);
        return createJsonResponse({
          id: '555',
          title: parsed.title,
          spaceId: 'SPACE1',
          version: { number: parsed.version.number },
          _links: { base: 'https://example.atlassian.net/wiki', webui: '/spaces/CS/pages/555' }
        });
      }
      throw new Error(`Unexpected Confluence call: ${init.method} ${path}`);
    };

    const missing = await fetchConfluenceBriefMetadata('missing', {}, { requestConfluence });
    assert.equal(missing, null);

    const meta = await fetchConfluenceBriefMetadata(
      '555',
      { now: '2026-12-17T12:00:00.000Z' },
      { requestConfluence }
    );
    assert.equal(meta.pageId, '555');
    assert.equal(Math.floor(meta.daysSinceUpdate), 46);
    assert.equal(meta.relativePath, '/wiki/spaces/CS/pages/555');
    assert.equal(meta.webUrl, 'https://example.atlassian.net/wiki/spaces/CS/pages/555');

    // Verify normalization when `_links.base` omits `/wiki` or `_links.webui` is missing
    assert.equal(
      buildConfluenceRelativePath({ id: '777', _links: { webui: '/spaces/ENG/pages/777' } }),
      '/wiki/spaces/ENG/pages/777'
    );
    assert.equal(
      buildConfluenceWebUrl({
        id: '777',
        _links: { base: 'https://example.atlassian.net', webui: '/spaces/ENG/pages/777' }
      }),
      'https://example.atlassian.net/wiki/spaces/ENG/pages/777'
    );
    assert.equal(
      buildConfluenceRelativePath({ id: '888', _links: {} }),
      '/wiki/pages/viewpage.action?pageId=888'
    );
    assert.equal(
      buildConfluenceWebUrl({ id: '888', _links: {} }),
      '/wiki/pages/viewpage.action?pageId=888'
    );

    const created = await upsertAccountBriefPage(
      {
        accountKey: 'DEMO-ACME',
        meetingType: 'QBR',
        readiness: { score: 40, verdict: 'HOLD', breakdown: [] }
      },
      { requestConfluence, storage }
    );
    assert.equal(created.action, 'created');
    assert.equal(created.pageId, '555');
    assert.equal(created.relativePath, '/wiki/spaces/CS/pages/555');

    const updated = await upsertAccountBriefPage(
      {
        accountKey: 'DEMO-ACME',
        meetingType: 'Exec-Sync',
        readiness: { score: 70, verdict: 'CAUTION', breakdown: [] }
      },
      { requestConfluence, storage }
    );
    assert.equal(updated.action, 'updated');
    assert.equal(updated.versionNumber, 3);
    assert.equal(updated.relativePath, '/wiki/spaces/CS/pages/555');
  });

  it('resolves Confluence HTTP 400 "A page with this title already exists" collisions by updating the existing page', async () => {
    const storage = createMockStorage();
    await upsertTrackedAccount(
      { accountKey: 'DEMO-ACME', name: 'Acme Corp', confluenceSpaceId: 'SPACE1' },
      { storage }
    );

    let postAttempts = 0;
    let putCalls = 0;
    let titleLookups = 0;

    const requestConfluence = async (url, init) => {
      const path = routeToPath(url);
      if (init.method === 'GET' && path.startsWith('/wiki/api/v2/spaces/SPACE1/pages?title=')) {
        titleLookups += 1;
        // Simulate pre-flight miss on first call, then return conflicting page on 400 fallback!
        if (titleLookups === 1) {
          return createJsonResponse({ results: [] });
        }
        return createJsonResponse({
          results: [
            {
              id: '999',
              title: 'ClearCall Pre-Call Brief: Acme Corp (QBR)',
              spaceId: 'SPACE1',
              version: { number: 4 },
              _links: { base: 'https://example.atlassian.net/wiki', webui: '/spaces/CS/pages/999' }
            }
          ]
        });
      }
      if (init.method === 'POST' && path === '/wiki/api/v2/pages') {
        postAttempts += 1;
        return createJsonResponse(
          { errors: [{ status: 400, title: 'A page with this title already exists' }] },
          400
        );
      }
      if (init.method === 'GET' && path === '/wiki/api/v2/pages/999') {
        return createJsonResponse({
          id: '999',
          title: 'ClearCall Pre-Call Brief: Acme Corp (QBR)',
          spaceId: 'SPACE1',
          version: { number: 4, createdAt: '2026-12-01T12:00:00.000Z' },
          _links: { base: 'https://example.atlassian.net/wiki', webui: '/spaces/CS/pages/999' }
        });
      }
      if (init.method === 'PUT' && path === '/wiki/api/v2/pages/999') {
        putCalls += 1;
        const parsed = JSON.parse(init.body);
        return createJsonResponse({
          id: '999',
          title: parsed.title,
          spaceId: 'SPACE1',
          version: { number: parsed.version.number },
          _links: { base: 'https://example.atlassian.net/wiki', webui: '/spaces/CS/pages/999' }
        });
      }
      throw new Error(`Unexpected Confluence call: ${init.method} ${path}`);
    };

    const result = await upsertAccountBriefPage(
      {
        accountKey: 'DEMO-ACME',
        meetingType: 'QBR',
        readiness: { score: 30, verdict: 'HOLD', breakdown: [] }
      },
      { requestConfluence, storage }
    );

    assert.equal(postAttempts, 1);
    assert.equal(putCalls, 1);
    assert.equal(result.action, 'updated');
    assert.equal(result.pageId, '999');
    assert.equal(result.versionNumber, 5);
    assert.equal(result.relativePath, '/wiki/spaces/CS/pages/999');

    const acct = await getTrackedAccount('DEMO-ACME', { storage });
    assert.equal(acct.confluencePageId, '999');
  });
});
