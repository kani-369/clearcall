import React, { useCallback, useEffect, useState } from 'react';
import {
  MODULE_KEYS,
  invokeResolver,
  loadForgeContext,
  notifyBridgeReady
} from './bridgeClient';
import { CommandCenterView } from './components/CommandCenterView';
import { IssuePanelView } from './components/IssuePanelView';
import { VipQueueView } from './components/VipQueueView';

const SUBTITLES = {
  [MODULE_KEYS.HUB]: 'Executive Renewal & Escalation Command Center · Zero External Egress',
  [MODULE_KEYS.RISK_PANEL]: 'Issue Confidence Impact · Zero External Egress',
  [MODULE_KEYS.JSM_VIP]: 'JSM VIP Risk Queue · Sorted by Confidence Score & Renewal Proximity'
};

export function App() {
  const [ctx, setCtx] = useState({
    moduleKey: MODULE_KEYS.HUB,
    siteUrl: '',
    issueKey: null,
    ready: false
  });

  const [dashboardData, setDashboardData] = useState(null);
  const [issueData, setIssueData] = useState(null);
  const [vipData, setVipData] = useState(null);

  const [loading, setLoading] = useState(true);
  const [seeding, setSeeding] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const fetchForModule = useCallback(async (moduleKey, issueKey) => {
    setLoading(true);
    setError(null);
    try {
      if (moduleKey === MODULE_KEYS.RISK_PANEL) {
        const res = await invokeResolver('getIssueAccountContext', issueKey ? { issueKey } : {});
        setIssueData(res);
      } else if (moduleKey === MODULE_KEYS.JSM_VIP) {
        const res = await invokeResolver('getVipQueueData', {});
        setVipData(res);
      } else {
        const res = await invokeResolver('getDashboardData', {});
        setDashboardData(res);
      }
    } catch (err) {
      setError(err?.message || 'Unable to load ClearCall data from Atlassian Forge.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      notifyBridgeReady();
      const resolved = await loadForgeContext();
      if (!active) {
        return;
      }
      setCtx({
        moduleKey: resolved.moduleKey,
        siteUrl: resolved.siteUrl,
        issueKey: resolved.issueKey,
        ready: true
      });
      if (resolved.contextError) {
        setNotice({
          type: 'info',
          message: `Forge context notice: ${resolved.contextError}`
        });
      }
      await fetchForModule(resolved.moduleKey, resolved.issueKey);
    })();
    return () => {
      active = false;
    };
  }, [fetchForModule]);

  const handleRefresh = () => {
    fetchForModule(ctx.moduleKey, ctx.issueKey);
  };

  const handleSeedSamples = async () => {
    setSeeding(true);
    setError(null);
    try {
      const res = await invokeResolver('seedSampleAccounts', {});
      setDashboardData(res);
      const already = Boolean(res?.seederResult?.alreadySeeded);
      setNotice({
        type: 'success',
        message: already
          ? 'Sample accounts (DEMO-ACME & DEMO-NORTHSTAR) are already seeded.'
          : `Seeded DEMO-ACME (30/100 HOLD) and DEMO-NORTHSTAR (100/100 CLEAR) in project ${
              res?.seederResult?.projectKey || ''
            }.`
      });
    } catch (err) {
      setError(err?.message || 'Failed to seed sample accounts.');
    } finally {
      setSeeding(false);
    }
  };

  const handleCleanupSamples = async () => {
    setCleaning(true);
    setError(null);
    try {
      const res = await invokeResolver('cleanupSampleAccounts', {});
      setDashboardData(res);
      const deletedIssues = res?.cleanupResult?.deletedIssues?.length || 0;
      const deletedPages = res?.cleanupResult?.deletedPages?.length || 0;
      setNotice({
        type: 'success',
        message: `Removed sample accounts and cleaned up ${deletedIssues} Jira issue(s) and ${deletedPages} Confluence page(s).`
      });
    } catch (err) {
      setError(err?.message || 'Failed to remove sample accounts.');
    } finally {
      setCleaning(false);
    }
  };

  const isCompact = ctx.moduleKey === MODULE_KEYS.RISK_PANEL;
  const isHub = ctx.moduleKey === MODULE_KEYS.HUB;

  return (
    <div className={`cc-shell ${isCompact ? 'cc-shell--compact' : ''}`}>
      <header className={`cc-header ${isCompact ? 'cc-header--compact' : ''} cc-container`}>
        <div className="cc-brand">
          <div className="cc-logo" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
              <path
                d="M7 12.5L10.5 16L17.5 8.5"
                stroke="#FFFFFF"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <div>
            <h1 className="cc-brand-title">
              ClearCall
              <span className="cc-live-dot">
                {loading ? 'Syncing' : 'Zero-Egress Live'}
              </span>
            </h1>
            <p className="cc-brand-subtitle">
              {SUBTITLES[ctx.moduleKey] || SUBTITLES[MODULE_KEYS.HUB]}
            </p>
          </div>
        </div>

        <div className="cc-actions-row">
          {isHub ? (
            <>
              <button
                type="button"
                className="cc-btn cc-btn--primary cc-btn--sm"
                disabled={seeding || cleaning}
                onClick={handleSeedSamples}
              >
                {seeding ? <span className="cc-spinner" aria-hidden="true" /> : null}
                {seeding ? 'Loading Samples...' : 'Load Sample Accounts'}
              </button>
              <button
                type="button"
                className="cc-btn cc-btn--danger cc-btn--sm"
                disabled={seeding || cleaning}
                onClick={handleCleanupSamples}
              >
                {cleaning ? <span className="cc-spinner" aria-hidden="true" /> : null}
                {cleaning ? 'Removing...' : 'Remove Sample Accounts'}
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="cc-btn cc-btn--sm"
            disabled={loading}
            onClick={handleRefresh}
          >
            {loading ? <span className="cc-spinner" aria-hidden="true" /> : null}
            Refresh
          </button>
        </div>
      </header>

      <main>
        {ctx.moduleKey === MODULE_KEYS.RISK_PANEL ? (
          <div className="cc-container">
            <IssuePanelView
              data={issueData}
              loading={loading}
              error={error}
              onRetry={handleRefresh}
            />
          </div>
        ) : ctx.moduleKey === MODULE_KEYS.JSM_VIP ? (
          <VipQueueView
            data={vipData}
            loading={loading}
            error={error}
            onRetry={handleRefresh}
          />
        ) : (
          <CommandCenterView
            data={dashboardData}
            loading={loading}
            error={error}
            seeding={seeding}
            cleaning={cleaning}
            notice={notice}
            onDismissNotice={() => setNotice(null)}
            onNotice={setNotice}
            onError={setError}
            onRetry={handleRefresh}
            onSeed={handleSeedSamples}
            onCleanup={handleCleanupSamples}
          />
        )}
      </main>
    </div>
  );
}
export default App;
