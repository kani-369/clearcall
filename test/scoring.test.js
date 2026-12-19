const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { computeConfidenceScore } = require('../src/scoring');

const FIXED_NOW = new Date('2026-12-17T12:00:00.000Z');

describe('computeConfidenceScore', () => {
  it('scores a HOLD account at 30/100 (1 critical JSM incident + 2 blockers + stale brief)', () => {
    const result = computeConfidenceScore(
      {
        jsmIncidents: [
          { key: 'VIP-101', priority: 'Critical', resolved: false, slaBreached: false }
        ],
        jiraBlockers: [
          { key: 'ENG-201', status: 'Blocked', blocked: true, resolved: false },
          { key: 'ENG-202', status: 'In Progress', dueDate: '2026-12-01', resolved: false }
        ],
        confluenceBrief: {
          pageId: '98765',
          updatedAt: '2026-11-01T00:00:00.000Z'
        }
      },
      { now: FIXED_NOW }
    );

    assert.equal(result.score, 30);
    assert.equal(result.verdict, 'HOLD');
    assert.equal(result.computedAt, FIXED_NOW.toISOString());
    assert.deepEqual(
      result.breakdown.map((entry) => ({ delta: entry.delta, itemKeys: entry.itemKeys })),
      [
        { delta: -30, itemKeys: ['VIP-101'] },
        { delta: -30, itemKeys: ['ENG-201', 'ENG-202'] },
        { delta: -10, itemKeys: ['98765'] }
      ]
    );
  });

  it('scores a HOLD account at 40/100 with 2 critical/breached JSM incidents', () => {
    const result = computeConfidenceScore(
      {
        jsmIncidents: [
          { key: 'VIP-11', priority: 'Highest', resolved: false },
          { key: 'VIP-12', priority: 'Medium', slaBreached: true, resolved: false }
        ],
        jiraBlockers: [],
        confluenceBrief: {
          pageId: '1001',
          updatedAt: '2026-12-10T00:00:00.000Z'
        }
      },
      { now: FIXED_NOW }
    );

    assert.equal(result.score, 40);
    assert.equal(result.verdict, 'HOLD');
    assert.equal(result.breakdown.length, 1);
    assert.equal(result.breakdown[0].delta, -60);
    assert.deepEqual(result.breakdown[0].itemKeys, ['VIP-11', 'VIP-12']);
  });

  it('scores a CAUTION account at 70/100 (1 critical JSM incident) and 60/100 (1 incident + stale brief)', () => {
    const seventy = computeConfidenceScore(
      {
        jsmIncidents: [{ key: 'VIP-20', priority: 'Critical', resolved: false }],
        jiraBlockers: [],
        confluenceBrief: { pageId: '2001', daysSinceUpdate: 5 }
      },
      { now: FIXED_NOW }
    );
    assert.equal(seventy.score, 70);
    assert.equal(seventy.verdict, 'CAUTION');

    const sixty = computeConfidenceScore(
      {
        jsmIncidents: [{ key: 'VIP-21', priority: 'Highest', resolved: false }],
        jiraBlockers: [],
        confluenceBrief: { pageId: '2002', daysSinceUpdate: 35 }
      },
      { now: FIXED_NOW }
    );
    assert.equal(sixty.score, 60);
    assert.equal(sixty.verdict, 'CAUTION');
  });

  it('scores a CAUTION account at 70/100 with 2 Jira blockers and fresh brief', () => {
    const result = computeConfidenceScore(
      {
        jsmIncidents: [],
        jiraBlockers: [
          { key: 'ENG-301', flagged: true, resolved: false },
          { key: 'ENG-302', dueDate: '2026-12-10', resolved: false }
        ],
        confluenceBrief: { pageId: '2003', daysSinceUpdate: 2 }
      },
      { now: FIXED_NOW }
    );

    assert.equal(result.score, 70);
    assert.equal(result.verdict, 'CAUTION');
  });

  it('scores a CLEAR account at 100/100 when all incidents and blockers are resolved', () => {
    const result = computeConfidenceScore(
      {
        jsmIncidents: [
          { key: 'VIP-30', priority: 'Critical', slaBreached: true, resolved: true }
        ],
        jiraBlockers: [
          { key: 'ENG-401', status: 'Done', statusCategory: 'done', blocked: true, dueDate: '2026-10-01' }
        ],
        confluenceBrief: {
          pageId: '3001',
          updatedAt: '2026-09-01T00:00:00.000Z'
        }
      },
      { now: FIXED_NOW }
    );

    // Even with a > 30 day brief, no open incident or blocker exists, so no -10 penalty applies.
    assert.equal(result.score, 100);
    assert.equal(result.verdict, 'CLEAR');
    assert.deepEqual(result.breakdown, []);
  });

  it('handles edge cases: missing Confluence page, zero issues, and exact 30-day boundary', () => {
    const zeroIssuesNoBrief = computeConfidenceScore(
      {
        jsmIncidents: [],
        jiraBlockers: [],
        confluenceBrief: null
      },
      { now: FIXED_NOW }
    );
    assert.equal(zeroIssuesNoBrief.score, 100);
    assert.equal(zeroIssuesNoBrief.verdict, 'CLEAR');
    assert.deepEqual(zeroIssuesNoBrief.breakdown, []);

    // Missing Confluence page with open blockers should not throw and applies 0 brief penalty.
    const oneBlockerNoBrief = computeConfidenceScore(
      {
        jsmIncidents: [],
        jiraBlockers: [{ key: 'ENG-500', blocked: true, resolved: false }],
        confluenceBrief: null
      },
      { now: FIXED_NOW }
    );
    assert.equal(oneBlockerNoBrief.score, 85);
    assert.equal(oneBlockerNoBrief.verdict, 'CLEAR');

    // Exactly 30 days is NOT > 30 days, so no stale brief penalty applies.
    const exactThirtyDays = computeConfidenceScore(
      {
        jsmIncidents: [{ key: 'VIP-50', priority: 'Medium', resolved: false }],
        jiraBlockers: [],
        confluenceBrief: { pageId: '5001', daysSinceUpdate: 30 }
      },
      { now: FIXED_NOW }
    );
    assert.equal(exactThirtyDays.score, 100);
    assert.equal(exactThirtyDays.verdict, 'CLEAR');
  });

  it('enforces penalty caps (-60 JSM, -30 Jira, -10 Confluence) and clamps score to [0, 100]', () => {
    const cappedResult = computeConfidenceScore(
      {
        jsmIncidents: [
          { key: 'VIP-1', priority: 'Critical', resolved: false },
          { key: 'VIP-2', priority: 'Highest', resolved: false },
          { key: 'VIP-3', priority: 'Critical', slaBreached: true, resolved: false },
          { key: 'VIP-4', slaBreached: true, resolved: false }
        ],
        jiraBlockers: [
          { key: 'ENG-1', blocked: true, resolved: false },
          { key: 'ENG-2', overdue: true, resolved: false },
          { key: 'ENG-3', status: 'Blocked', resolved: false },
          { key: 'ENG-4', dueDate: '2026-11-01', resolved: false }
        ],
        confluenceBrief: {
          pageId: '9001',
          daysSinceUpdate: 45
        }
      },
      { now: FIXED_NOW }
    );

    // 100 - 60 (cap) - 30 (cap) - 10 = 0
    assert.equal(cappedResult.score, 0);
    assert.equal(cappedResult.verdict, 'HOLD');
    assert.deepEqual(
      cappedResult.breakdown.map((entry) => entry.delta),
      [-60, -30, -10]
    );
    assert.equal(cappedResult.breakdown[0].itemKeys.length, 4);
    assert.equal(cappedResult.breakdown[1].itemKeys.length, 4);
  });
});
