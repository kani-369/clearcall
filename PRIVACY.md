# Privacy Policy — ClearCall

**Effective Date:** December 2026  
**App Name:** ClearCall (Atlassian Forge App)  
**App ID:** `ari:cloud:ecosystem::app/fb8b365c-c2de-4e7e-83c0-d314494f5f2f`  
**Contact:** `[YOUR_EMAIL]`

---

## 1. Zero External Egress & Runs on Atlassian Architecture

ClearCall operates **100% on Atlassian Forge Cloud infrastructure** with:

- **ZERO external network egress** (no `permissions.external` entries, no third-party APIs, no external CDNs or webhooks)
- **ZERO third-party data processors or subprocessors**
- **ZERO external databases, logging services, or analytics/telemetry trackers**

All compute, UI asset delivery, and data persistence remain strictly inside Atlassian Cloud.

---

## 2. Data Accessed & How It Is Used

ClearCall accesses only the Atlassian product data required to compute account renewal/escalation readiness scores, resolve accountable owners, and publish requested Confluence briefs:

- **Jira & Jira Service Management (`read:jira-work`, `write:jira-work`, `read:jira-user`):** Queries issues tagged with `clearcall-<ACCOUNT_KEY>`, resolves assignee/reporter display names, and (only when a user clicks **Load Sample Accounts** / **Remove Sample Accounts**) creates or deletes ClearCall demo issues.
- **Confluence (`read:confluence-content.all`, `read:confluence-space.summary`, `write:confluence-content`, `read:page:confluence`, `read:space:confluence`, `write:page:confluence`, `delete:page:confluence`):** Reads linked account brief metadata for staleness scoring, publishes/updates formatted Pre-Call Brief pages on request, and deletes only ClearCall-seeded demo pages during cleanup.
- **Teamwork Graph (`read:graph:user:atlassian`, `read:graph:team:atlassian`, `read:graph:issue:jira`, `read:graph:page:confluence`):** Resolves accountable owners and Atlassian Teams connected to an account's issues and pages, transparently falling back to Jira/Confluence REST metadata when graph edges are unavailable.

All Jira, Jira Service Management, Confluence, and Teamwork Graph calls execute using Atlassian's **`asUser()`** authorization context, strictly respecting each user's existing Atlassian Cloud permissions.

---

## 3. Data Storage & Retention

- ClearCall stores only lightweight operational metadata inside **Atlassian-hosted Forge Key-Value Storage (`@forge/kvs`)** (`storage:app`):
  - Tracked account registry (`clearcall:accounts`) — account key, display name, label, ARR, renewal date, and linked Confluence page metadata.
  - Seeded demo artifact IDs (`clearcall:seededArtifacts`) — exact Jira issue keys and Confluence page IDs created by **Load Sample Accounts**.
  - Optional Teamwork Graph persisted query key (`clearcall:twgConfig`), if configured by a site admin.
- No customer credentials, OAuth tokens, or external secrets are stored by ClearCall.
- Clicking **Remove Sample Accounts** in ClearCall Hub permanently deletes only the exact demo Jira issues and Confluence pages recorded in `clearcall:seededArtifacts` and removes the sample accounts from Forge Storage.
- **Uninstalling ClearCall** from an Atlassian site removes the app's access to that site and schedules removal of its app-scoped Forge Storage data according to Atlassian's standard app lifecycle.

---

## 4. Security & Permissions

- ClearCall does not transmit customer data outside Atlassian Cloud.
- All Custom UI assets are bundled locally with zero external fonts, scripts, or stylesheets.
- Rovo Agent (`clearcall-copilot`), Preview Rovo Skill (`renewal-readiness-playbook`), and MCP tools (`clearcall-mcp`) execute inside the same zero-egress Forge runtime and enforce user-level Atlassian authorization.

---

## 5. Data Subject Requests & Contact

Because ClearCall stores no data outside Atlassian Cloud, access, correction, export, and deletion requests are managed directly through your Atlassian Cloud site permissions, ClearCall Hub's **Remove Sample Accounts** control, or app uninstallation.

For privacy questions, security inquiries, or Marketplace support, contact: **`[YOUR_EMAIL]`**.
