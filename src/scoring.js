/**
 * ClearCall Deterministic Confidence Scoring Engine
 *
 * Pure, side-effect-free scoring module with zero external calls.
 * Computes an auditable 0-100 Confidence Score ("the receipts") from
 * Atlassian Cloud signals: JSM incidents, Jira blockers, and Confluence brief freshness.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const JSM_INCIDENT_PENALTY = 30;
const JSM_INCIDENT_CAP = 60;

const JIRA_BLOCKER_PENALTY = 15;
const JIRA_BLOCKER_CAP = 30;

const STALE_BRIEF_PENALTY = 10;
const STALE_BRIEF_THRESHOLD_DAYS = 30;

/**
 * Determine whether a Jira/JSM work item is still unresolved.
 * Supports normalized items (boolean `resolved` / `statusCategory`) as well as
 * raw-like shapes (`resolution`, `status.statusCategory.key`).
 *
 * @param {object} item
 * @returns {boolean}
 */
function isItemUnresolved(item) {
  if (!item || typeof item !== 'object') {
    return false;
  }

  if (typeof item.resolved === 'boolean') {
    return !item.resolved;
  }

  if (item.resolution !== undefined && item.resolution !== null) {
    return false;
  }

  const category =
    typeof item.statusCategory === 'string'
      ? item.statusCategory
      : item.status?.statusCategory?.key;

  if (typeof category === 'string' && category.toLowerCase() === 'done') {
    return false;
  }

  return true;
}

/**
 * Extract a stable identifier (issue key preferred, falling back to id) for receipts.
 *
 * @param {object} item
 * @returns {string}
 */
function getItemKey(item) {
  return String(item?.key || item?.id || 'UNKNOWN');
}

/**
 * Normalize a priority string from either a string or `{ name }` object.
 *
 * @param {string|object|undefined} priority
 * @returns {string}
 */
function normalizePriority(priority) {
  if (typeof priority === 'string') {
    return priority.trim().toLowerCase();
  }
  if (priority && typeof priority.name === 'string') {
    return priority.name.trim().toLowerCase();
  }
  return '';
}

/**
 * Normalize a status string from either a string or `{ name }` object.
 *
 * @param {string|object|undefined} status
 * @returns {string}
 */
function normalizeStatus(status) {
  if (typeof status === 'string') {
    return status.trim().toLowerCase();
  }
  if (status && typeof status.name === 'string') {
    return status.name.trim().toLowerCase();
  }
  return '';
}

/**
 * Check whether an unresolved JSM incident counts as Critical/Highest priority
 * or has a breached SLA.
 *
 * @param {object} incident
 * @returns {boolean}
 */
function isCriticalOrBreachedJsmIncident(incident) {
  if (!isItemUnresolved(incident)) {
    return false;
  }

  const priority = normalizePriority(incident.priority);
  const isCriticalPriority = priority === 'critical' || priority === 'highest';
  const hasBreachedSla =
    incident.slaBreached === true ||
    incident.breachedSla === true ||
    incident.hasBreachedSla === true;

  return isCriticalPriority || hasBreachedSla;
}

/**
 * Determine whether an ISO date string (`YYYY-MM-DD` or timestamp) is strictly
 * before today's UTC calendar date (`YYYY-MM-DD`).
 *
 * @param {string|undefined} dueDate
 * @param {Date} referenceNow
 * @returns {boolean}
 */
function isDueDateOverdue(dueDate, referenceNow) {
  if (typeof dueDate !== 'string' || !dueDate.trim()) {
    return false;
  }

  // Jira `duedate` values are `YYYY-MM-DD`. Slice to date part so timestamps work too.
  const dueDay = dueDate.trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDay)) {
    return false;
  }

  const todayDay = referenceNow.toISOString().slice(0, 10);
  return dueDay < todayDay;
}

/**
 * Check whether an unresolved Jira work item is blocked or overdue.
 *
 * @param {object} blocker
 * @param {Date} referenceNow
 * @returns {boolean}
 */
function isBlockedOrOverdueJiraItem(blocker, referenceNow) {
  if (!isItemUnresolved(blocker)) {
    return false;
  }

  if (blocker.blocked === true || blocker.flagged === true) {
    return true;
  }

  const status = normalizeStatus(blocker.status);
  if (status === 'blocked') {
    return true;
  }

  if (Array.isArray(blocker.labels)) {
    const normalizedLabels = blocker.labels.map((label) => String(label).trim().toLowerCase());
    if (normalizedLabels.includes('blocked') || normalizedLabels.includes('blocker')) {
      return true;
    }
  }

  if (blocker.overdue === true) {
    return true;
  }

  return isDueDateOverdue(blocker.dueDate || blocker.duedate, referenceNow);
}

/**
 * Calculate exact days elapsed since the Confluence brief was last updated.
 * Returns `null` if no linked brief or valid timestamp/age is present.
 *
 * @param {object|null|undefined} confluenceBrief
 * @param {Date} referenceNow
 * @returns {number|null}
 */
function getBriefAgeInDays(confluenceBrief, referenceNow) {
  if (!confluenceBrief || typeof confluenceBrief !== 'object') {
    return null;
  }

  if (confluenceBrief.exists === false) {
    return null;
  }

  if (typeof confluenceBrief.daysSinceUpdate === 'number' && Number.isFinite(confluenceBrief.daysSinceUpdate)) {
    return Math.max(0, confluenceBrief.daysSinceUpdate);
  }

  const rawDate = confluenceBrief.updatedAt || confluenceBrief.versionDate || confluenceBrief.lastUpdated;
  if (typeof rawDate === 'string' && rawDate.trim()) {
    const parsedMs = Date.parse(rawDate);
    if (!Number.isNaN(parsedMs)) {
      return Math.max(0, (referenceNow.getTime() - parsedMs) / MS_PER_DAY);
    }
  }

  return null;
}

/**
 * Map numeric confidence score (0-100) to ClearCall verdict.
 *
 * @param {number} score
 * @returns {'CLEAR' | 'CAUTION' | 'HOLD'}
 */
function classifyVerdict(score) {
  if (score >= 80) {
    return 'CLEAR';
  }
  if (score >= 50) {
    return 'CAUTION';
  }
  return 'HOLD';
}

/**
 * Compute the deterministic ClearCall Confidence Score and auditable breakdown.
 *
 * @param {object} input
 * @param {Array<object>} [input.jsmIncidents=[]] - JSM / support incidents for the account.
 * @param {Array<object>} [input.jiraBlockers=[]] - Jira engineering work items for the account.
 * @param {object|null} [input.confluenceBrief=null] - Linked Confluence Account Brief metadata.
 * @param {object} [options]
 * @param {Date|string} [options.now] - Optional reference timestamp for deterministic testing.
 * @returns {{
 *   score: number,
 *   verdict: 'CLEAR' | 'CAUTION' | 'HOLD',
 *   breakdown: Array<{ reason: string, delta: number, itemKeys: string[] }>,
 *   computedAt: string
 * }}
 */
function computeConfidenceScore(
  { jsmIncidents = [], jiraBlockers = [], confluenceBrief = null } = {},
  options = {}
) {
  const referenceNow = options.now ? new Date(options.now) : new Date();
  const safeJsmIncidents = Array.isArray(jsmIncidents) ? jsmIncidents : [];
  const safeJiraBlockers = Array.isArray(jiraBlockers) ? jiraBlockers : [];

  let score = 100;
  const breakdown = [];

  // 1. JSM Incidents: -30 per unresolved Critical/Highest priority or SLA-breached incident (cap -60).
  const severeJsmIncidents = safeJsmIncidents.filter(isCriticalOrBreachedJsmIncident);
  if (severeJsmIncidents.length > 0) {
    const rawPenalty = severeJsmIncidents.length * JSM_INCIDENT_PENALTY;
    const cappedPenalty = Math.min(JSM_INCIDENT_CAP, rawPenalty);
    const delta = -cappedPenalty;
    score += delta;

    const itemKeys = severeJsmIncidents.map(getItemKey);
    const capNote = rawPenalty > JSM_INCIDENT_CAP ? ` (capped at -${JSM_INCIDENT_CAP})` : '';
    breakdown.push({
      reason: `${severeJsmIncidents.length} unresolved Critical/Highest or SLA-breached JSM incident(s)${capNote}`,
      delta,
      itemKeys
    });
  }

  // 2. Jira Blockers: -15 per unresolved blocked or overdue Jira item (cap -30).
  const activeJiraBlockers = safeJiraBlockers.filter((item) =>
    isBlockedOrOverdueJiraItem(item, referenceNow)
  );
  if (activeJiraBlockers.length > 0) {
    const rawPenalty = activeJiraBlockers.length * JIRA_BLOCKER_PENALTY;
    const cappedPenalty = Math.min(JIRA_BLOCKER_CAP, rawPenalty);
    const delta = -cappedPenalty;
    score += delta;

    const itemKeys = activeJiraBlockers.map(getItemKey);
    const capNote = rawPenalty > JIRA_BLOCKER_CAP ? ` (capped at -${JIRA_BLOCKER_CAP})` : '';
    breakdown.push({
      reason: `${activeJiraBlockers.length} blocked or overdue Jira work item(s)${capNote}`,
      delta,
      itemKeys
    });
  }

  // 3. Confluence Brief Staleness: -10 if linked brief is > 30 days stale AND at least one open incident/blocker exists.
  const hasOpenIncidentOrBlocker =
    safeJsmIncidents.some(isItemUnresolved) || safeJiraBlockers.some(isItemUnresolved);
  const briefAgeDays = getBriefAgeInDays(confluenceBrief, referenceNow);

  if (hasOpenIncidentOrBlocker && briefAgeDays !== null && briefAgeDays > STALE_BRIEF_THRESHOLD_DAYS) {
    const delta = -STALE_BRIEF_PENALTY;
    score += delta;

    const pageIdentifier = confluenceBrief.pageId || confluenceBrief.id || 'confluence-brief';
    const roundedDays = Math.floor(briefAgeDays);
    breakdown.push({
      reason: `Linked Confluence Account Brief has not been updated in ${roundedDays} days (> ${STALE_BRIEF_THRESHOLD_DAYS} days) while open risks exist`,
      delta,
      itemKeys: [String(pageIdentifier)]
    });
  }

  // Clamp final score to [0, 100] and compute verdict.
  const clampedScore = Math.max(0, Math.min(100, score));
  const verdict = classifyVerdict(clampedScore);

  return {
    score: clampedScore,
    verdict,
    breakdown,
    computedAt: referenceNow.toISOString()
  };
}

module.exports = {
  computeConfidenceScore,
  classifyVerdict,
  isItemUnresolved,
  isCriticalOrBreachedJsmIncident,
  isBlockedOrOverdueJiraItem,
  getBriefAgeInDays
};
