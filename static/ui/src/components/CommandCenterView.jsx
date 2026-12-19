import React, { useState } from 'react';
import {
  formatCurrency,
  formatRenewalCountdown,
  invokeResolver,
  openAtlassianPath,
  openClearCallCopilot
} from '../bridgeClient';
import { ConfidenceGauge } from './ConfidenceGauge';

function isJiraIssueKey(value) {
  return /^[A-Z][A-Z0-9_]+-\d+$/i.test(String(value || '').trim());
}

function resolveBriefPath(brief) {
  if (!brief) {
    return '';
  }
  if (brief.relativePath) {
    return brief.relativePath;
  }
  if (brief.webUrl) {
    return brief.webUrl;
  }
  if (brief.pageId) {
    return `/wiki/pages/viewpage.action?pageId=${encodeURIComponent(String(brief.pageId))}`;
  }
  return '';
}

function ItemKeyChip({ itemKey, brief, onNavigate }) {
  const cleanKey = String(itemKey || '').trim();
  if (isJiraIssueKey(cleanKey)) {
    const issuePath = `/browse/${cleanKey}`;
    return (
      <button
        type="button"
        className="cc-key-chip cc-key-chip--link"
        title={`Open ${cleanKey} in Jira`}
        onClick={() => onNavigate(issuePath)}
      >
        {cleanKey} ↗
      </button>
    );
  }
  const briefPath = resolveBriefPath(brief);
  if (briefPath && cleanKey === String(brief?.pageId || '')) {
    return (
      <button
        type="button"
        className="cc-key-chip cc-key-chip--link"
        title={`Open brief page ${cleanKey} in Confluence`}
        onClick={() => onNavigate(briefPath)}
      >
        Page {cleanKey} ↗
      </button>
    );
  }
  return <span className="cc-key-chip">{cleanKey}</span>;
}

function AccountCard({ account, onPublishSuccess, onNotice, onError, onNavigate }) {
  const [publishing, setPublishing] = useState(false);
  const [publishedPage, setPublishedPage] = useState(null);

  const renewal = formatRenewalCountdown(account.renewalDate);
  const renewalPillClass =
    renewal.tone === 'urgent'
      ? 'cc-pill cc-pill--urgent'
      : renewal.tone === 'soon'
        ? 'cc-pill cc-pill--soon'
        : 'cc-pill cc-pill--neutral';

  const isTwg = account.dataSource === 'teamwork_graph';
  const brief = publishedPage || account.confluenceBrief;
  const briefPath = resolveBriefPath(brief);
  const briefDays =
    brief && typeof brief.daysSinceUpdate === 'number' ? Math.floor(brief.daysSinceUpdate) : null;

  const handleAskCopilot = async () => {
    const prompt = `Assess renewal readiness for ${account.name} (${account.accountKey}), explain the ${account.score}/100 (${account.verdict}) score, list active blockers and Teamwork Graph owners, and recommend the next executive talk track.`;
    const res = await openClearCallCopilot(prompt);
    if (!res.opened) {
      onNotice({
        type: 'info',
        message: res.reason,
        prompt: res.prompt
      });
    }
  };

  const handlePublishBrief = async () => {
    setPublishing(true);
    try {
      const res = await invokeResolver('publishBrief', {
        accountKey: account.accountKey,
        meetingType: 'QBR'
      });
      if (res?.notFound) {
        onError(res.message || `Account ${account.accountKey} not found.`);
      } else {
        const nextBrief = {
          pageId: res.pageId,
          title: res.title,
          relativePath: res.relativePath || null,
          webUrl: res.webUrl || null,
          daysSinceUpdate: 0
        };
        setPublishedPage(nextBrief);
        onNotice({
          type: 'success',
          message: `Published Confluence brief "${res.title}" for ${account.name} (${res.score}/100 ${res.verdict}).`,
          linkUrl: resolveBriefPath(nextBrief),
          linkLabel: 'Open Confluence Brief'
        });
        if (onPublishSuccess) {
          onPublishSuccess();
        }
      }
    } catch (err) {
      onError(err?.message || `Failed to publish brief for ${account.name}.`);
    } finally {
      setPublishing(false);
    }
  };

  return (
    <article className="cc-card">
      <div className="cc-card-top">
        <div>
          <h3 className="cc-account-title">{account.name}</h3>
          <div className="cc-meta-row">
            <span className="cc-key-chip">{account.accountKey}</span>
            <span className="cc-pill cc-pill--neutral">
              ARR {account.arr || formatCurrency(account.arrNumeric)}
            </span>
            <span className={renewalPillClass}>{renewal.label}</span>
          </div>
        </div>
        <ConfidenceGauge score={account.score} verdict={account.verdict} />
      </div>

      <div className="cc-subpanel">
        <div className="cc-subpanel-header">
          <span>The Receipts</span>
          <span>
            {account.breakdown?.length
              ? `${account.breakdown.length} deduction${account.breakdown.length > 1 ? 's' : ''}`
              : '0 deductions'}
          </span>
        </div>
        {account.breakdown?.length ? (
          <ul className="cc-receipts-list">
            {account.breakdown.map((entry, idx) => (
              <li key={`${account.accountKey}-receipt-${idx}`} className="cc-receipt-item">
                <div>
                  <div>{entry.reason}</div>
                  {entry.itemKeys?.length ? (
                    <div className="cc-key-chips">
                      {entry.itemKeys.map((itemKey) => (
                        <ItemKeyChip
                          key={itemKey}
                          itemKey={itemKey}
                          brief={brief}
                          onNavigate={onNavigate}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
                <span className="cc-delta">{entry.delta} pts</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="cc-muted">No point deductions — all Jira, JSM, and brief signals are clear.</div>
        )}
      </div>

      <div className="cc-subpanel">
        <div className="cc-subpanel-header">
          <span>Accountable Owners</span>
          <span className={isTwg ? 'cc-pill cc-pill--twg' : 'cc-pill cc-pill--neutral'}>
            {isTwg ? 'TEAMWORK GRAPH' : 'REST FALLBACK'}
          </span>
        </div>
        {account.owners?.length ? (
          <ul className="cc-owners-list">
            {account.owners.map((owner, idx) => (
              <li key={`${account.accountKey}-owner-${idx}`} className="cc-owner-row">
                <div>
                  <strong>{owner.displayName}</strong>{' '}
                  <span className="cc-muted">({owner.role})</span>
                  {owner.teamName ? (
                    <span className="cc-muted"> · Team: {owner.teamName}</span>
                  ) : null}
                </div>
                {owner.relatedItems?.length ? (
                  <div className="cc-key-chips">
                    {owner.relatedItems.map((item) => (
                      <ItemKeyChip
                        key={item}
                        itemKey={item}
                        brief={brief}
                        onNavigate={onNavigate}
                      />
                    ))}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <div className="cc-muted">No accountable owners linked yet.</div>
        )}
      </div>

      <div className="cc-subpanel">
        <div className="cc-subpanel-header">
          <span>Linked Confluence Brief</span>
          {briefDays !== null ? (
            <span className={briefDays > 30 ? 'cc-pill cc-pill--hold' : 'cc-pill cc-pill--clear'}>
              {briefDays === 0 ? 'Updated today' : `${briefDays}d since update`}
            </span>
          ) : (
            <span className="cc-pill cc-pill--neutral">Not linked</span>
          )}
        </div>
        {brief ? (
          <div className="cc-brief-row">
            <span>{brief.title}</span>
            {briefPath ? (
              <button
                type="button"
                className="cc-btn cc-btn--sm"
                onClick={() => onNavigate(briefPath)}
              >
                Open Brief
              </button>
            ) : null}
          </div>
        ) : (
          <div className="cc-muted">
            No Confluence brief linked yet. Publish a Pre-Call Brief to create one.
          </div>
        )}
      </div>

      <div className="cc-card-footer">
        <button type="button" className="cc-btn" onClick={handleAskCopilot}>
          Ask ClearCall Copilot
        </button>
        <button
          type="button"
          className="cc-btn cc-btn--primary"
          disabled={publishing}
          onClick={handlePublishBrief}
        >
          {publishing ? <span className="cc-spinner" aria-hidden="true" /> : null}
          {publishing ? 'Publishing...' : 'Publish Pre-Call Brief'}
        </button>
      </div>
    </article>
  );
}

export function CommandCenterView({
  data,
  loading,
  error,
  seeding,
  cleaning,
  notice,
  onDismissNotice,
  onNotice,
  onError,
  onRetry,
  onSeed,
  onCleanup
}) {
  const accounts = data?.accounts || [];
  const totalArrAtRisk = data?.totalArrAtRisk || 0;
  const holdCount = data?.holdCount || 0;
  const cautionCount = data?.cautionCount || 0;
  const clearCount = data?.clearCount || 0;

  const handleNavigate = async (targetPath) => {
    const res = await openAtlassianPath(targetPath);
    if (!res.ok) {
      onError(
        `Navigation failed for "${res.url || targetPath}": ${res.error || 'Unknown bridge error'}`
      );
    }
  };

  return (
    <div className="cc-container">
      {notice ? (
        <div
          className={`cc-banner ${
            notice.type === 'success' ? 'cc-banner--success' : 'cc-banner--info'
          }`}
          role="status"
        >
          <div style={{ flex: '1 1 320px' }}>
            <div>{notice.message}</div>
            {notice.prompt ? <div className="cc-prompt-box">{notice.prompt}</div> : null}
          </div>
          <div className="cc-actions-row">
            {notice.linkUrl ? (
              <button
                type="button"
                className="cc-btn cc-btn--sm cc-btn--primary"
                onClick={() => handleNavigate(notice.linkUrl)}
              >
                {notice.linkLabel || 'Open Page'}
              </button>
            ) : null}
            {notice.prompt ? (
              <button
                type="button"
                className="cc-btn cc-btn--sm"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(notice.prompt);
                    onNotice({ ...notice, message: 'Copied prompt to clipboard — paste it into Rovo Chat:' });
                  } catch {
                    onNotice({ ...notice, message: 'Select and copy the prompt below into Rovo Chat:' });
                  }
                }}
              >
                Copy Prompt
              </button>
            ) : null}
            <button type="button" className="cc-btn cc-btn--sm" onClick={onDismissNotice}>
              Dismiss
            </button>
          </div>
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

      <section className="cc-kpi-grid" aria-label="Portfolio Readiness KPIs">
        <div className="cc-kpi-card">
          <div className="cc-kpi-label">Total ARR at Risk</div>
          <div className={`cc-kpi-value ${totalArrAtRisk > 0 ? 'cc-kpi-value--hold' : ''}`}>
            {formatCurrency(totalArrAtRisk)}
          </div>
        </div>
        <div className="cc-kpi-card">
          <div className="cc-kpi-label">HOLD Accounts</div>
          <div className="cc-kpi-value cc-kpi-value--hold">{holdCount}</div>
        </div>
        <div className="cc-kpi-card">
          <div className="cc-kpi-label">CAUTION Accounts</div>
          <div className="cc-kpi-value cc-kpi-value--caution">{cautionCount}</div>
        </div>
        <div className="cc-kpi-card">
          <div className="cc-kpi-label">CLEAR Accounts</div>
          <div className="cc-kpi-value cc-kpi-value--clear">{clearCount}</div>
        </div>
      </section>

      {loading && accounts.length === 0 ? (
        <div className="cc-banner cc-banner--info" role="status">
          <span>
            <span className="cc-spinner" aria-hidden="true" style={{ marginRight: 8 }} />
            Loading live Jira, JSM, Confluence, and Teamwork Graph readiness signals...
          </span>
        </div>
      ) : null}

      {!loading && accounts.length === 0 ? (
        <section className="cc-hero">
          <h2>Ready for your next renewal or escalation call?</h2>
          <p>
            ClearCall computes a deterministic, zero-egress Confidence Score across Jira blockers,
            JSM VIP incidents, Confluence account briefs, and Teamwork Graph owners.
          </p>
          <button
            type="button"
            className="cc-btn cc-btn--primary"
            disabled={seeding || cleaning}
            onClick={onSeed}
          >
            {seeding ? <span className="cc-spinner" aria-hidden="true" /> : null}
            {seeding
              ? 'Seeding Demo Accounts...'
              : 'Load Sample Accounts (DEMO-ACME & DEMO-NORTHSTAR)'}
          </button>
        </section>
      ) : null}

      {accounts.length > 0 ? (
        <section className="cc-cards-grid" aria-label="Tracked Accounts">
          {accounts.map((account) => (
            <AccountCard
              key={account.accountKey}
              account={account}
              onPublishSuccess={onRetry}
              onNotice={onNotice}
              onError={onError}
              onNavigate={handleNavigate}
            />
          ))}
        </section>
      ) : null}
    </div>
  );
}
