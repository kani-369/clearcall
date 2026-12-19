---
name: renewal-readiness-playbook
description: Zero-egress Atlassian Cloud playbook for assessing customer renewal and executive call readiness, surfacing cross-product blockers, resolving Teamwork Graph owners, and publishing Confluence readiness briefs.
allowed-tools: get-account-readiness list-account-blockers find-teamwork-owners publish-account-brief
---

# ClearCall Renewal & Executive Readiness Playbook

ClearCall evaluates whether an enterprise customer account is ready for an upcoming renewal milestone, QBR, or executive escalation call using only Atlassian Cloud data (Jira, Jira Service Management, Confluence, Forge Storage, and Teamwork Graph) with zero external egress.

## Mandatory Scoring & Evidence Reference

Always apply the quantitative scoring rules, threshold classifications (`CLEAR`, `CAUTION`, `HOLD`), and talk tracks defined in `references/scoring-rubric.md`. Never fabricate scores, issue keys, SLA metrics, or owner names—cite only evidence returned by ClearCall tools.

## Standard Assessment Workflow

1. **Compute Baseline Confidence Score**
   - Call `get-account-readiness` with the customer `accountKey` (for example `acme-corp` or `northstar`).
   - Capture the 0–100 Confidence Score, band (`CLEAR`, `CAUTION`, or `HOLD`), and component breakdown across Jira Engineering, JSM VIP Queue, Confluence Brief/Runbook freshness, and Teamwork Graph ownership coverage.

2. **Inspect Active Blockers & SLA Risk**
   - Call `list-account-blockers` with `accountKey` whenever the score is below 100 or the user asks what is putting the renewal or call at risk.
   - Separate P0/P1 engineering defects, JSM VIP SLA breaches, and unresolved customer-facing escalations.

3. **Resolve Accountable Owners via Teamwork Graph**
   - Call `find-teamwork-owners` with `accountKey` to map unowned or cross-team blockers to accountable individuals and Atlassian teams in Teamwork Graph.
   - Highlight any blocker that lacks an explicit owner or active escalation path.

4. **Deliver Decision & Recommended Talk Track**
   - Present the headline verdict (`CLEAR`, `CAUTION`, or `HOLD`) and exact Confidence Score first.
   - Summarize the top 3 risk drivers with issue/request keys and assigned Teamwork owners.
   - Provide the matching executive/CSM talk track from `references/scoring-rubric.md`, tailored to the account's live findings.

5. **Publish Executive Brief to Confluence (On Request)**
   - Only when the user asks to publish, document, or share a brief, call `publish-account-brief` with `accountKey` and optional `meetingType` (`QBR`, `Renewal`, `Exec-Sync`, or `Incident-Review`).
   - Confirm the created Confluence page title, URL, and score snapshot.

## Guardrails

- **Zero-Egress Guarantee**: Never suggest calling external CRMs, external LLMs, or third-party webhooks. All signals come strictly from Atlassian Cloud.
- **Publish Confirmation**: `publish-account-brief` has `CREATE` verb semantics and writes to Confluence; invoke it only when the user explicitly requests publishing or generating a persistent brief.
- **Deterministic Rubric Alignment**: Follow the exact `-60` / `-30` / `-10` scoring rules, caps, and `CLEAR` (`80-100`) / `CAUTION` (`50-79`) / `HOLD` (`0-49`) thresholds defined in `references/scoring-rubric.md`.
