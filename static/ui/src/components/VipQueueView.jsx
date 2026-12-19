import React, { useState } from 'react';
import {
  formatRenewalCountdown,
  openClearCallCopilot
} from '../bridgeClient';
import { VerdictPill } from './ConfidenceGauge';

export function VipQueueView({ data, loading, error, onRetry }) {
  const [copilotNotice, setCopilotNotice] = useState(null);

  const items = data?.items || [];

  const handleAskCopilot = async (item) => {
    const prompt = `Triage JSM VIP incident ${item.key} for ${item.accountName} (${item.accountKey}, score ${item.score}/100 ${item.verdict}). List blockers, find Teamwork Graph owners, and draft an escalation update.`;
    const res = await openClearCallCopilot(prompt);
    if (!res.opened) {
      setCopilotNotice(res);
    }
  };

  return (
    <div className="cc-container">
      {copilotNotice ? (
        <div className="cc-banner cc-banner--info" role="status">
          <div style={{ flex: '1 1 320px' }}>
            <div>{copilotNotice.reason}</div>
            <div className="cc-prompt-box">{copilotNotice.prompt}</div>
          </div>
          <button
            type="button"
            className="cc-btn cc-btn--sm"
            onClick={() => setCopilotNotice(null)}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="cc-banner cc-banner--error" role="alert">
          <span>{error}</span>
          <button type="button" className="cc-btn cc-btn--sm" onClick={onRetry}>
            Retry
          </button>
        </div>
      ) : null}

      <section className="cc-kpi-grid" aria-label="VIP Queue Summary">
        <div className="cc-kpi-card">
          <div className="cc-kpi-label">Open VIP Incidents</div>
          <div className="cc-kpi-value cc-kpi-value--hold">{data?.totalOpenIncidents ?? 0}</div>
        </div>
        <div className="cc-kpi-card">
          <div className="cc-kpi-label">Accounts Impacted</div>
          <div className="cc-kpi-value cc-kpi-value--caution">{data?.accountsAffected ?? 0}</div>
        </div>
      </section>

      {loading && items.length === 0 ? (
        <div className="cc-banner cc-banner--info" role="status">
          <span>
            <span className="cc-spinner" aria-hidden="true" style={{ marginRight: 8 }} />
            Loading JSM VIP risk queue...
          </span>
        </div>
      ) : null}

      {!loading && items.length === 0 ? (
        <div className="cc-hero">
          <h2>No open JSM VIP incidents</h2>
          <p>
            All tracked customer accounts currently have zero unresolved support incidents, or no
            sample accounts have been loaded yet from ClearCall Hub.
          </p>
          <button type="button" className="cc-btn" onClick={onRetry}>
            Refresh Queue
          </button>
        </div>
      ) : null}

      {items.length > 0 ? (
        <div className="cc-table-wrap">
          <table className="cc-table">
            <thead>
              <tr>
                <th>Account &amp; Verdict</th>
                <th>Incident</th>
                <th>Priority / SLA</th>
                <th>Renewal</th>
                <th>Assignee / Owner</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const renewal = formatRenewalCountdown(item.renewalDate);
                return (
                  <tr key={`${item.accountKey}-${item.key}`}>
                    <td>
                      <div>
                        <strong>{item.accountName}</strong>
                      </div>
                      <div className="cc-meta-row" style={{ marginTop: 4 }}>
                        <VerdictPill verdict={item.verdict} />
                        <span className="cc-key-chip">{item.score}/100</span>
                      </div>
                    </td>
                    <td>
                      <div>
                        <span className="cc-key-chip">{item.key}</span>
                      </div>
                      <div style={{ marginTop: 4 }}>{item.summary}</div>
                    </td>
                    <td>
                      <div className="cc-meta-row" style={{ marginTop: 0 }}>
                        <span
                          className={`cc-pill ${
                            item.isCriticalPriority ? 'cc-pill--hold' : 'cc-pill--neutral'
                          }`}
                        >
                          {item.priority || 'Medium'}
                        </span>
                        {item.slaBreached ? (
                          <span className="cc-pill cc-pill--hold">SLA Breached</span>
                        ) : null}
                      </div>
                    </td>
                    <td>
                      <span
                        className={`cc-pill ${
                          renewal.tone === 'urgent'
                            ? 'cc-pill--urgent'
                            : renewal.tone === 'soon'
                              ? 'cc-pill--soon'
                              : 'cc-pill--neutral'
                        }`}
                      >
                        {renewal.label}
                      </span>
                    </td>
                    <td>{item.assignee?.displayName || 'Unassigned'}</td>
                    <td>
                      <button
                        type="button"
                        className="cc-btn cc-btn--sm cc-btn--primary"
                        onClick={() => handleAskCopilot(item)}
                      >
                        Ask Copilot
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
