const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  TWG_CONFIG_STORAGE_KEY,
  PERSISTED_OWNERS_OPERATION,
  CURATED_OWNERS_OPERATION,
  resolveAccountOwners
} = require('../src/twg');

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
    }
  };
}

describe('Teamwork Graph owner resolution (resolveAccountOwners)', () => {
  it('returns normalized owners and Atlassian teams on successful persisted customQuery response', async () => {
    const storage = createMockStorage({
      [TWG_CONFIG_STORAGE_KEY]: { queryKey: 'twg-query-key-1234' }
    });

    const recordedCalls = [];
    const requestTeamworkGraph = async (query, variables, operationName) => {
      recordedCalls.push({ query, variables, operationName });
      assert.equal(operationName, PERSISTED_OWNERS_OPERATION);
      assert.match(operationName, /^[a-z]{3,}_[A-Za-z0-9]{4,}$/);
      assert.equal(query.includes('cypherQuery'), false);
      assert.equal(variables.queryKey, 'twg-query-key-1234');

      return createJsonResponse({
        data: {
          customQuery: {
            edges: [
              {
                node: {
                  columns: [
                    {
                      key: 'owner',
                      value: {
                        __typename: 'CypherQueryResultNode',
                        id: 'ari:cloud:identity::user/acc-101',
                        data: {
                          __typename: 'AtlassianUser',
                          id: 'ari:cloud:identity::user/acc-101',
                          accountId: 'acc-101',
                          name: 'Priya Nair'
                        }
                      }
                    },
                    {
                      key: 'team',
                      value: {
                        __typename: 'CypherQueryResultNode',
                        id: 'ari:cloud:identity::team/team-1',
                        data: {
                          __typename: 'AtlassianTeam',
                          id: 'ari:cloud:identity::team/team-1',
                          displayName: 'Identity Platform Core'
                        }
                      }
                    },
                    {
                      key: 'workItem',
                      value: {
                        __typename: 'CypherQueryResultNode',
                        id: 'ari:cloud:jira:site:issue/1',
                        data: {
                          __typename: 'JiraWorkItem',
                          id: '10001',
                          key: 'ENG-42'
                        }
                      }
                    }
                  ]
                }
              }
            ]
          }
        }
      });
    };

    const result = await resolveAccountOwners(
      {
        accountKey: 'DEMO-ACME',
        issues: [{ key: 'ENG-42', assignee: { accountId: 'acc-101', displayName: 'Priya Nair' } }]
      },
      { requestTeamworkGraph, storage }
    );

    assert.equal(recordedCalls.length, 1);
    assert.equal(result.dataSource, 'teamwork_graph');
    assert.equal(result.graphDiagnostics.persistedQueryAttempted, true);
    assert.equal(result.graphDiagnostics.fallbackUsed, false);
    assert.deepEqual(result.owners, [
      {
        accountId: 'acc-101',
        displayName: 'Priya Nair',
        role: 'Team Owner',
        teamName: 'Identity Platform Core',
        relatedItems: ['ENG-42']
      }
    ]);
  });

  it('falls back cleanly to REST when Teamwork Graph returns HTTP 200 containing body.errors', async () => {
    const storage = createMockStorage({
      [TWG_CONFIG_STORAGE_KEY]: { queryKey: 'twg-query-key-1234' }
    });

    const requestTeamworkGraph = async () =>
      createJsonResponse(
        {
          errors: [{ message: 'Graph query failed validation or permissions' }],
          data: null
        },
        200
      );

    const result = await resolveAccountOwners(
      {
        accountKey: 'DEMO-ACME',
        issues: [
          {
            key: 'SUP-10',
            projectTypeKey: 'service_desk',
            issueType: '[System] Incident',
            assignee: { accountId: 'acc-202', displayName: 'Alex Rivera' }
          }
        ],
        confluenceBrief: {
          pageId: '555',
          authorId: 'acc-303',
          authorDisplayName: 'Jordan Lee'
        }
      },
      { requestTeamworkGraph, storage }
    );

    assert.equal(result.dataSource, 'rest_fallback');
    assert.equal(result.graphDiagnostics.persistedQueryAttempted, true);
    assert.equal(result.graphDiagnostics.curatedQueryAttempted, true);
    assert.equal(result.graphDiagnostics.fallbackUsed, true);
    assert.ok(result.graphDiagnostics.reasons.some((r) => r.includes('GraphQL errors')));
    assert.equal(result.owners.length, 2);
    assert.deepEqual(result.owners[0], {
      accountId: 'acc-202',
      displayName: 'Alex Rivera',
      role: 'Support / Incident Owner',
      teamName: null,
      relatedItems: ['SUP-10']
    });
    assert.deepEqual(result.owners[1], {
      accountId: 'acc-303',
      displayName: 'Jordan Lee',
      role: 'Account Brief Author',
      teamName: null,
      relatedItems: ['555']
    });
  });

  it('falls back cleanly to REST when Teamwork Graph returns empty edges or null nodes', async () => {
    const storage = createMockStorage({
      [TWG_CONFIG_STORAGE_KEY]: { queryKey: 'twg-query-key-9999' }
    });

    const requestTeamworkGraph = async (query, variables, operationName) => {
      if (operationName === PERSISTED_OWNERS_OPERATION) {
        return createJsonResponse({
          data: {
            customQuery: {
              edges: [{ node: null }]
            }
          }
        });
      }
      return createJsonResponse({
        data: {
          atlassianUserAssignedJiraWorkItems: { edges: [] },
          atlassianUserInTeams: { edges: [{ node: null }] }
        }
      });
    };

    const result = await resolveAccountOwners(
      {
        accountKey: 'NORTHSTAR',
        issues: [
          {
            key: 'ENG-99',
            assignee: { accountId: 'acc-404', displayName: 'Sam Patel' }
          }
        ]
      },
      { requestTeamworkGraph, storage }
    );

    assert.equal(result.dataSource, 'rest_fallback');
    assert.equal(result.graphDiagnostics.fallbackUsed, true);
    assert.equal(result.owners.length, 1);
    assert.equal(result.owners[0].displayName, 'Sam Patel');
    assert.deepEqual(result.owners[0].relatedItems, ['ENG-99']);
  });

  it('falls back cleanly to curated query when queryKey is missing, and to REST if curated returns empty', async () => {
    const emptyStorage = createMockStorage();

    // Case A: Missing queryKey succeeds via curated Teamwork Graph query.
    const curatedSuccessCalls = [];
    const requestTwgCuratedSuccess = async (query, variables, operationName) => {
      curatedSuccessCalls.push({ query, variables, operationName });
      assert.equal(operationName, CURATED_OWNERS_OPERATION);
      assert.match(operationName, /^[a-z]{3,}_[A-Za-z0-9]{4,}$/);
      return createJsonResponse({
        data: {
          atlassianUserAssignedJiraWorkItems: {
            edges: [
              {
                node: {
                  id: 'ari:cloud:jira:site:issue/88',
                  key: 'ENG-88',
                  summary: 'SAML sync fix'
                }
              }
            ]
          },
          atlassianUserInTeams: {
            edges: [
              {
                node: {
                  id: 'ari:cloud:identity::team/t-9',
                  displayName: 'Enterprise Reliability'
                }
              }
            ]
          }
        }
      });
    };

    const curatedResult = await resolveAccountOwners(
      {
        accountKey: 'DEMO-ACME',
        issues: [{ key: 'ENG-88', assignee: { accountId: 'acc-505', displayName: 'Maya Chen' } }]
      },
      { requestTeamworkGraph: requestTwgCuratedSuccess, storage: emptyStorage }
    );

    assert.equal(curatedSuccessCalls.length, 1);
    assert.equal(curatedResult.dataSource, 'teamwork_graph');
    assert.equal(curatedResult.graphDiagnostics.persistedQueryAttempted, false);
    assert.equal(curatedResult.graphDiagnostics.curatedQueryAttempted, true);
    assert.equal(curatedResult.owners[0].teamName, 'Enterprise Reliability');

    // Case B: Missing queryKey + curated throws -> falls back to Jira REST without throwing.
    const requestTwgThrows = async () => {
      throw new Error('TWG temporarily unavailable');
    };
    const requestJira = async () =>
      createJsonResponse({
        issues: [
          {
            key: 'ENG-77',
            fields: {
              issuetype: { name: 'Bug' },
              project: { projectTypeKey: 'software' },
              assignee: { accountId: 'acc-707', displayName: 'Taylor Brooks' }
            }
          }
        ]
      });

    const restResult = await resolveAccountOwners(
      { accountKey: 'DEMO-ACME', issues: [] },
      {
        resolveCurrentUser: false,
        requestTeamworkGraph: requestTwgThrows,
        requestJira,
        storage: emptyStorage
      }
    );

    assert.equal(restResult.dataSource, 'rest_fallback');
    assert.equal(restResult.graphDiagnostics.curatedQueryAttempted, false);
    assert.equal(restResult.graphDiagnostics.fallbackUsed, true);
    assert.equal(restResult.owners.length, 1);
    assert.equal(restResult.owners[0].displayName, 'Taylor Brooks');
    assert.deepEqual(restResult.owners[0].relatedItems, ['ENG-77']);

    // Also verify curated TWG is attempted when currentUserId is supplied and falls back cleanly on throw.
    const restWithUserResult = await resolveAccountOwners(
      { accountKey: 'DEMO-ACME', issues: [] },
      {
        currentUserId: 'acc-707',
        requestTeamworkGraph: requestTwgThrows,
        requestJira,
        storage: emptyStorage
      }
    );

    assert.equal(restWithUserResult.dataSource, 'rest_fallback');
    assert.equal(restWithUserResult.graphDiagnostics.curatedQueryAttempted, true);
    assert.equal(restWithUserResult.owners.length, 1);
    assert.equal(restWithUserResult.owners[0].displayName, 'Taylor Brooks');
    assert.deepEqual(restWithUserResult.owners[0].relatedItems, ['ENG-77']);
  });

  it('resolves raw Atlassian accountIds to real displayNames via /rest/api/3/user with per-request cache', async () => {
    const emptyStorage = createMockStorage();
    const userLookupCalls = [];
    const requestJira = async (url) => {
      const path = url && typeof url.value_ === 'string' ? url.value_ : String(url);
      if (path.startsWith('/rest/api/3/user?accountId=')) {
        userLookupCalls.push(path);
        return createJsonResponse({
          accountId: '712020:1b23c3aa-6db2-4556-af1e-58f3d403ec48',
          displayName: 'K Square'
        });
      }
      return createJsonResponse({ issues: [] });
    };

    const requestTeamworkGraph = async () =>
      createJsonResponse({ data: { atlassianUserAssignedJiraWorkItems: { edges: [] } } });

    const userCache = new Map();
    const first = await resolveAccountOwners(
      {
        accountKey: 'DEMO-ACME',
        issues: [],
        confluenceBrief: {
          pageId: '555',
          authorId: '712020:1b23c3aa-6db2-4556-af1e-58f3d403ec48'
        }
      },
      { requestTeamworkGraph, requestJira, storage: emptyStorage, userCache }
    );

    const second = await resolveAccountOwners(
      {
        accountKey: 'DEMO-NORTHSTAR',
        issues: [],
        confluenceBrief: {
          pageId: '556',
          authorId: '712020:1b23c3aa-6db2-4556-af1e-58f3d403ec48'
        }
      },
      { requestTeamworkGraph, requestJira, storage: emptyStorage, userCache }
    );

    assert.equal(first.owners[0].displayName, 'K Square');
    assert.equal(second.owners[0].displayName, 'K Square');
    assert.equal(userLookupCalls.length, 1);
  });
});
