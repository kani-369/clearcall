// ClearCall Persisted Teamwork Graph Query (Register in Atlassian TWG Labs Query Builder)
//
// Setup instructions:
// 1. Open Atlassian Teamwork Graph Query Builder: https://teamwork-graph.atlassian.com/query-builder
//    (or register via POST https://<your-site>.atlassian.net/gateway/api/twg/cypher-queries).
// 2. Paste and register the Cypher query below to obtain your persisted `queryKey` UUID.
// 3. Configure the resulting `queryKey` in EITHER:
//    - Forge Key-Value Storage under key `clearcall:twgConfig` as `{ "queryKey": "<your-query-key>" }`, OR
//    - `DEFAULT_TWG_CONFIG.queryKey` inside `src/twg.js`.
//
// Runtime `src/twg.js` executes this query strictly via GraphQL `customQuery(queryKey, queryParams)`
// and never sends raw `cypherQuery` strings at runtime.

MATCH (owner:AtlassianUser)-[:atlassian_user_assigned_jira_work_item]->(workItem:JiraWorkItem)
WHERE owner.ari IN $userIds OR workItem.key IN $issueKeys
OPTIONAL MATCH (owner)-[:atlassian_user_is_in_atlassian_team]->(team:AtlassianTeam)
OPTIONAL MATCH (owner)-[:atlassian_user_created_confluence_page]->(page:ConfluencePage)
RETURN DISTINCT owner, team, workItem, page
LIMIT 50
