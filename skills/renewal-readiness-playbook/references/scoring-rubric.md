# ClearCall Confidence Scoring Rubric & Talk Tracks

ClearCall computes a deterministic **Confidence Score (0–100)** strictly inside Atlassian Forge with zero external egress. Every deduction is recorded in the auditable `breakdown` array (`{ reason, delta, itemKeys }`) returned by `src/scoring.js`.

---

## 1. Scoring Model (Start at 100 Points)

The baseline score starts at **100** and applies deterministic deductions across three weighted rules, then clamps the final score to **[0, 100]**:

| Signal Category | Per-Item Deduction | Cap | Exact Rule |
| --- | --- | --- | --- |
| **1. JSM Incidents & SLA Health** | **-30 pts** | **-60 pts** | Subtract **30** per unresolved `Critical` or `Highest` priority JSM incident **OR** breached SLA item for the account (maximum penalty **-60**). |
| **2. Jira Engineering Blockers** | **-15 pts** | **-30 pts** | Subtract **15** per unresolved Jira work item for the account that is **blocked** (status `Blocked`, flagged impediment, or `blocked`/`blocker` label) **OR** **overdue** (`duedate` before today) (maximum penalty **-30**). |
| **3. Confluence Account Brief Freshness** | **-10 pts** | **-10 pts** | Subtract **10** if the linked Confluence Account Brief has not been updated in **> 30 days** **AND** at least one open incident or blocker exists. If no Confluence brief is linked (`null`) or zero open items exist, apply **0** deduction. |

> **Formula**: `score = clamp(100 - min(60, criticalOrBreachedJsm * 30) - min(30, blockedOrOverdueJira * 15) - (staleBriefOver30Days && hasOpenIssue ? 10 : 0), 0, 100)`

---

## 2. Classification Thresholds

| Score Range | Verdict | Operational Meaning |
| --- | --- | --- |
| **80 – 100** | **CLEAR** | Green light for renewal close or standard QBR. No severe JSM incident exposure or compounding blockers; minor items are under control. |
| **50 – 79** | **CAUTION** | Proceed with a documented mitigation plan. Account has active JSM incident friction, blocked/overdue Jira deliverables, or stale executive documentation to address before sign-off. |
| **0 – 49** | **HOLD** | Pause commercial renewal push or escalate internally before the customer call. Multiple Critical/Highest/SLA-breached JSM incidents or compounding blockers + stale brief require leadership intervention first. |

---

## 3. Standard Executive & CSM Talk Tracks

### CLEAR (80–100) — *Confident Alignment & Expansion*
- **Internal Briefing**:
  > "[Account] sits at **[Score]/100 (CLEAR)**. Active JSM incident exposure and Jira blocker penalties are minimal or zero, and engineering/support teams are aligned. Ready to proceed with the [Meeting Type] as scheduled."
- **Customer-Facing Framing**:
  > "Our engineering and support teams are aligned ahead of your upcoming milestone. Active workstreams are tracking cleanly, and we're ready to focus our conversation on adoption milestones and next-quarter value goals."

### CAUTION (50–79) — *Transparent Mitigation & Owned Dates*
- **Internal Briefing**:
  > "[Account] is **[Score]/100 (CAUTION)**. Before the [Meeting Type], review the deduction receipts (**[Item Keys]**) and confirm ETA updates from **[Teamwork Owners]** so the customer sees a single owned plan."
- **Customer-Facing Framing**:
  > "We want to address **[Blocker/Incident Summary]** directly upfront. **[Team/Owner]** is actively driving resolution on **[Item Keys]** with a target checkpoint on **[Date]**, and support monitoring is aligned."

### HOLD (0–49) — *De-Risk First, Escalate Internally*
- **Internal Briefing**:
  > "[Account] is **[Score]/100 (HOLD)** driven by **[Item Keys]**. Recommend holding commercial renewal asks until **[Teamwork Owners]** resolve the active JSM incidents/blockers and we refresh the Confluence Account Brief."
- **Customer-Facing Framing**:
  > "Your operational stability is our immediate priority right now. Rather than running a standard commercial review, we are bringing our engineering and support leads directly into a focused resolution plan with daily checkpoints until **[Item Keys]** are resolved."
