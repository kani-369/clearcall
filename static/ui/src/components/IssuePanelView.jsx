import React, { useState } from 'react';
import {
  formatRenewalCountdown,
  openClearCallCopilot
} from '../bridgeClient';
import { ConfidenceGauge } from './ConfidenceGauge';

export function IssuePanelView({ data, loading, error, onRetry }) {
  const [copilotNotice, setCopilotNotice] = useState(null);

  const handleAskCopilot = async () => {
    const accountName = data?.account?.name || data?.account?.accountKey || 'this account';
    const prompt = `Assess how Jira issue ${data?.issueKey || ''} affects ${accountName} (${
      data?.account?.accountKey || ''
    }) renewal readiness (${data?.score}/100 ${data?.verdict}) and recommend who in Teamwork Graph owns next steps.`;
    const res = await openClearCallCopilot(prompt);
    if (!res.opened) {
      setCopilotNotice(res);
    }
  };

  if (error) {
    return (
      <div className="cc-banner cc-banner--error" role="alert">
        <span>{error}</span>
        <button type="button" className="cc-btn cc-btn--sm" onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  }

  if (loading && !data) {
    return (
      <div className="cc-banner cc-banner--info" role="status">
        <span>
          <span className="cc-spinner" aria-hidden="true" style={{ marginRight: 8 }} />
          Evaluating issue impact on account readiness...
        </span>
      </div>
    );
  }

  if (!data || !data.tracked) {
    return (
      <div className="cc-card">
        <div>
          <h3 className="cc-account-title">No ClearCall Account Linked</h3>
          <p className="cc-muted" style={{ margin: '8px 0 12px' }}>
            {data?.message ||
              'Tag this issue with an account label to see live renewal confidence and score impact.'}
          </p>
          <div className="cc-subpanel">
            <div className="cc-subpanel-header">
              <span>How to Link an Account</span>
            </div>
            <div>
              Add a Jira label such as <span className="cc-key-chip">clearcall-DEMO-ACME</span> or{' '}
              <span className="cc-key-chip">clearcall-DEMO-NORTHSTAR</span>, or seed sample data from{' '}
              <strong>ClearCall Hub</strong>.
            </div>
          </div>
        </div>
        <div className="cc-card-footer">
          <button type="button" className="cc-btn cc-btn--sm" onClick={onRetry}>
            Refresh Panel
          </button>
        </div>
      </div>
    );
  }

  const account = data.account;
  const renewal = formatRenewalCountdown(account.renewalDate);
  const impact = Number(data.issuePointImpact || 0);
  const isNegativeImpact = impact < 0;

  return (
    <div className="cc-card">
      {copilotNotice ? (
        <div className="cc-banner cc-banner--info" role="status">
          <div>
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

      <div className="cc-card-top">
        <div>
          <h3 className="cc-account-title">{account.name}</h3>
          <div className="cc-meta-row">
            <span className="cc-key-chip">{account.accountKey}</span>
            {account.arr ? <span className="cc-pill cc-pill--neutral">ARR {account.arr}</span> : null}
            <span className="cc-pill cc-pill--neutral">{renewal.label}</span>
          </div>
        </div>
        <ConfidenceGauge score={data.score} verdict={data.verdict} size={78} />
      </div>

      <div
        className={`cc-impact-callout ${
          isNegativeImpact ? 'cc-impact-callout--negative' : 'cc-impact-callout--neutral'
        }`}
      >
        {isNegativeImpact
          ? `This issue impacts ${account.name} by ${impact} pts`
          : `This issue currently impacts ${account.name} by 0 pts`}
      </div>

      {data.issueDeductions?.length ? (
        <div className="cc-subpanel">
          <div className="cc-subpanel-header">
            <span>Ticket Deduction Receipts</span>
          </div>
          <ul className="cc-receipts-list">
            {data.issueDeductions.map((entry, idx) => (
              <li key={`issue-ded-${idx}`} className="cc-receipt-item">
                <span>{entry.reason}</span>
                <span className="cc-delta">{entry.delta} pts</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="cc-card-footer">
        <button type="button" className="cc-btn cc-btn--sm" onClick={onRetry}>
          Refresh
        </button>
        <button type="button" className="cc-btn cc-btn--primary cc-btn--sm" onClick={handleAskCopilot}>
          Ask ClearCall Copilot
        </button>
      </div>
    </div>
  );
}
