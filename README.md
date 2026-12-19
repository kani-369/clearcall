# ClearCall

**Zero-egress Customer & Renewal Confidence Hub for Business Teams** — built on Atlassian Forge (`nodejs22.x`) for **Codegeist 2026 (Apps for Business Teams)**.

ClearCall gives Sales, Customer Success, Support, Marketing, and Executive stakeholders a deterministic, auditable **0–100 Confidence Score** (`CLEAR` / `CAUTION` / `HOLD`) ahead of every renewal call, QBR, or executive escalation—computed **100% inside Atlassian Cloud** across Jira, Jira Service Management, Confluence, Forge Key-Value Storage, and Teamwork Graph with **zero external network calls**.

---

## Live Demo Environment

- **Demo Site:** `https://one-atlas-pjfr.atlassian.net`
- **App ID:** `ari:cloud:ecosystem::app/fb8b365c-c2de-4e7e-83c0-d314494f5f2f`
- **ClearCall Hub (`jira:globalPage`):** `https://one-atlas-pjfr.atlassian.net/jira/apps/fb8b365c-c2de-4e7e-83c0-d314494f5f2f/066923ab-289a-4273-ae76-139a64234cb9`
- **JSM VIP Risk Queue (`jiraServiceManagement:queuePage`):** `https://one-atlas-pjfr.atlassian.net/jira/servicedesk/projects/<JSM_PROJECT_KEY>/queues` (listed under the project's **Queues** sidebar as **ClearCall VIP Risk Queue**; exact module key `clearcall-jsm-vip`)
- **Jira Issue Panel (`jira:issuePanel`):** Open any Jira issue tagged with `clearcall-<ACCOUNT_KEY>` (e.g., `clearcall-DEMO-ACME`) and expand **ClearCall Confidence**

---

## How ClearCall Scores Accounts (Zero External Egress)

Defined identically in [`src/scoring.js`](src/scoring.js) and [`skills/renewal-readiness-playbook/references/scoring-rubric.md`](skills/renewal-readiness-playbook/references/scoring-rubric.md):

| Signal | Rule | Cap |
| --- | --- | --- |
| **JSM Incidents & SLA Health** | `-30` pts per unresolved `Critical`/`Highest` JSM incident or breached SLA item | `-60` pts |
| **Jira Engineering Blockers** | `-15` pts per unresolved blocked (`Blocked` status, Flagged impediment, `blocked`/`blocker` label) or overdue (`duedate < today`) Jira work item | `-30` pts |
| **Confluence Account Brief** | `-10` pts if the linked Confluence Account Brief has not been updated in `> 30` days while at least one open incident or blocker exists | `-10` pts |

- **Verdicts:** `80–100` → **CLEAR** | `50–79` → **CAUTION** | `0–49` → **HOLD**
- Every point deduction includes an auditable receipt (`{ reason, delta, itemKeys }`).

---

## Codegeist 2026 Bonus Track Coverage

### 1. Best Agents (Rovo)
- **`rovo:agent` (`clearcall-copilot`)** in [`manifest.yml`](manifest.yml): **"ClearCall Copilot"** wired with 4 conversation starters for Acme Corp and Northstar.
- **`rovo:skill` (`renewal-readiness-playbook`)**: Preview Rovo Skill packaged at [`skills/renewal-readiness-playbook/SKILL.md`](skills/renewal-readiness-playbook/SKILL.md) and [`skills/renewal-readiness-playbook/references/scoring-rubric.md`](skills/renewal-readiness-playbook/references/scoring-rubric.md).
- **4 Shared Rovo Actions** ([`src/actions.js`](src/actions.js)):
  - `get-account-readiness` (`GET`) — Live Confidence Score, verdict, and deduction receipts
  - `list-account-blockers` (`GET`) — Active JSM incidents, Jira blockers, and brief freshness
  - `find-teamwork-owners` (`GET`) — Accountable Teamwork Graph owners & teams
  - `publish-account-brief` (`CREATE`) — Formatted Confluence Storage Format XHTML Pre-Call Brief

### 2. Best App with Atlassian MCP
- **`rovo:mcp` (`clearcall-mcp`)** in [`manifest.yml`](manifest.yml): Exposes all 4 ClearCall actions as Atlassian MCP tools (`https://mcp.atlassian.com/forge/fb8b365c-c2de-4e7e-83c0-d314494f5f2f`).
- Includes [`mcp-config.example.json`](mcp-config.example.json) for Antigravity / MCP clients and pairs with the open-source Rovo Skill at [`skills/renewal-readiness-playbook/SKILL.md`](skills/renewal-readiness-playbook/SKILL.md).

### 3. Best Teamwork Graph Integration
- Implemented in [`src/twg.js`](src/twg.js) using `api.asUser().requestTeamworkGraph(...)` (never `asApp()`, never raw `cypherQuery` strings at runtime).
- Supports persisted Cypher queries via `customQuery(queryKey, queryParams)` ([`twg-queries/account-owners.cypher`](twg-queries/account-owners.cypher), configurable via `@forge/kvs` key `clearcall:twgConfig`) and curated Teamwork Graph queries (`atlassianUserAssignedJiraWorkItems`, `atlassianUserInTeams`) with explicit `[company]_[operation]` operation names.
- Automatically inspects HTTP-200 JSON bodies for `body.errors`, missing `data`, empty `edges`, or `null` nodes and falls back transparently to Jira/Confluence REST metadata (`dataSource: "teamwork_graph" | "rest_fallback"`).

### 4. Best Marketplace Published App / Runs on Atlassian
- **100% Forge-hosted, zero external egress**: No external `fetch` URLs, no external CDNs, no third-party servers.
- Built on Forge `nodejs22.x` (`arm64`), `@forge/api`, `@forge/kvs`, `@forge/resolver`, `@forge/bridge`, and a CSP-safe React + Vite Custom UI bundle in [`static/ui`](static/ui).

---

## 60-Second Judge Quickstart

1. **Open ClearCall Hub** in Jira:
   `https://one-atlas-pjfr.atlassian.net/jira/apps/fb8b365c-c2de-4e7e-83c0-d314494f5f2f/066923ab-289a-4273-ae76-139a64234cb9`
2. **Click "Load Sample Accounts"**:
   ClearCall auto-discovers an accessible Jira project, issue types, priorities, and Confluence space, then seeds two accounts in parallel:
   - **`DEMO-ACME` (Acme Corp, `$420,000` ARR):** `30/100 (HOLD)` — 1 critical incident (`-30`), 2 overdue blockers (`-30`), and a 45-day stale brief (`-10`).
   - **`DEMO-NORTHSTAR` (Northstar Health, `$280,000` ARR):** `100/100 (CLEAR)` — 1 on-track task and a fresh brief.
3. **Inspect Multi-Product Context**:
   - Click any `CLSD-*` issue key chip on `DEMO-ACME` in **The Receipts** to open it in Jira and view the **ClearCall Confidence** issue panel (`-30 pts` / `-15 pts` impact).
   - Open your JSM project's **Queues → ClearCall VIP Risk Queue** to see open VIP incidents sorted by lowest score and nearest renewal date.
4. **Test Rovo Copilot & Confluence Brief Publishing**:
   - Click **"Ask ClearCall Copilot"** on `DEMO-ACME` (opens Rovo Agent `clearcall-copilot`, or displays a copyable prompt banner if Rovo is disabled on the site).
   - Click **"Publish Pre-Call Brief"** to generate and link a formatted Confluence executive brief page with score summary, receipts, Teamwork Graph owners, and recommended talk track, then click **Open Confluence Brief** in the toast banner.
5. **Enable ClearCall MCP (Optional)**:
   - Open **Atlassian Administration > Apps > Sites > `[site]` > Connected apps > `clearcall` > View app details** and enable **Expose tools to MCP-compatible apps**.
   - Prime user consent once by asking **ClearCall Copilot** a question in Rovo Chat (so your Atlassian account authorizes the app's scopes).
   - Copy [`mcp-config.example.json`](mcp-config.example.json) (`https://mcp.atlassian.com/forge/fb8b365c-c2de-4e7e-83c0-d314494f5f2f`) into Antigravity (or your MCP client) and authenticate via **OAuth 2.1**.
   - Pair with the open-source Rovo Skill at [`skills/renewal-readiness-playbook/SKILL.md`](skills/renewal-readiness-playbook/SKILL.md).
6. **Clean Teardown**:
   - Click **"Remove Sample Accounts"** in ClearCall Hub to delete only the seeded demo issues and Confluence pages tracked in `clearcall:seededArtifacts`.

---

## Local Development & Testing

```bash
# Build the CSP-safe Custom UI bundle into static/ui/dist
npm --prefix static/ui run build

# Run all unit tests + production-bundle UI smoke tests
npm test

# Run zero-dependency pre-production QA audit (manifest, Rovo/MCP, contracts, CSP)
npm run preflight

# Validate manifest, scopes, and Rovo skill definitions
forge lint
```

---

## Production Deployment & Marketplace Submission

1. **Deploy to Production**:
   ```bash
   npm --prefix static/ui run build
   forge deploy --non-interactive -e production
   ```
2. **Install Production Version onto Target Site**:
   ```bash
   forge install --non-interactive --confirm-scopes --site one-atlas-pjfr.atlassian.net --product jira -e production
   forge install --non-interactive --confirm-scopes --site one-atlas-pjfr.atlassian.net --product confluence -e production
   ```
3. **Enable App Sharing & Submit to Atlassian Marketplace**:
   - Open the [Forge Developer Console](https://developer.atlassian.com/console/myapps/fb8b365c-c2de-4e7e-83c0-d314494f5f2f/distribution) and click **Start sharing your app** (set distribution to **Sharing** for demo testing, or prepare a Marketplace listing).
   - Verify **Runs on Atlassian** eligibility (`forge eligibility`)—ClearCall already declares zero external egress and stores all state in Atlassian Forge Storage (`@forge/kvs`).
   - Submit the production listing via [Atlassian Marketplace Partner Portal](https://marketplace.atlassian.com/manage/apps/create) using App ID `ari:cloud:ecosystem::app/fb8b365c-c2de-4e7e-83c0-d314494f5f2f`.
