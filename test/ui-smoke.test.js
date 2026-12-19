const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/**
 * Locate the built Vite IIFE production bundle inside `static/ui/dist/assets/`.
 */
function loadBuiltBundle() {
  const assetsDir = path.resolve(__dirname, '..', 'static', 'ui', 'dist', 'assets');
  const jsFile = fs
    .readdirSync(assetsDir)
    .find((name) => name.endsWith('.js'));
  assert.ok(jsFile, 'Expected a built JS bundle under static/ui/dist/assets/. Run npm run build in static/ui first.');
  return fs.readFileSync(path.join(assetsDir, jsFile), 'utf8');
}

/**
 * Mount the REAL production IIFE bundle inside a minimal Node `vm` DOM environment
 * with mocked Forge Custom UI bridge (`globalThis.__bridge.callBridge`).
 */
async function mountClearCallApp({ context, onInvoke, onNavigate, isRovoEnabled = true, openRovoResult = true }) {
  const bundleCode = loadBuiltBundle();

  let doc;
  class FakeNode {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = tagName;
      this.nodeName = tagName;
      this.children = [];
      this.style = {};
      this.attributes = {};
      this.parentNode = null;
      this.ownerDocument = doc;
      this.value = '';
    }
    appendChild(child) {
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      this.children.push(child);
      child.parentNode = this;
      return child;
    }
    removeChild(child) {
      this.children = this.children.filter((c) => c !== child);
      child.parentNode = null;
      return child;
    }
    insertBefore(child, ref) {
      const idx = this.children.indexOf(ref);
      if (idx === -1) {
        return this.appendChild(child);
      }
      this.children.splice(idx, 0, child);
      child.parentNode = this;
      return child;
    }
    prepend(child) {
      this.children.unshift(child);
      child.parentNode = this;
    }
    setAttribute(key, value) {
      this.attributes[key] = String(value);
      if (key === 'class') this.className = String(value);
      if (key === 'id') this.id = String(value);
    }
    removeAttribute(key) {
      delete this.attributes[key];
    }
    set textContent(val) {
      this._textContent = val == null ? '' : String(val);
      this.children = [];
    }
    get textContent() {
      if (this.children.length > 0) return this.children.map(extractText).join('');
      return this._textContent || '';
    }
    addEventListener() {}
    removeEventListener() {}
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 100, height: 100 };
    }
  }

  class FakeTextNode extends FakeNode {
    constructor(text) {
      super('#text');
      this.nodeType = 3;
      this.nodeValue = String(text);
    }
  }

  doc = new FakeNode('#document');
  doc.nodeType = 9;
  doc.compatMode = 'CSS1Compat';
  const rootEl = new FakeNode('DIV');
  rootEl.id = 'root';
  rootEl.ownerDocument = doc;
  doc.head = new FakeNode('HEAD');
  doc.body = new FakeNode('BODY');
  doc.documentElement = new FakeNode('HTML');
  doc.body.appendChild(rootEl);
  doc.getElementById = (id) => {
    if (id === 'root') return rootEl;
    return findNode(rootEl, (n) => n.id === id);
  };
  doc.createElement = (tag) => new FakeNode(tag.toUpperCase());
  doc.createElementNS = (_, tag) => new FakeNode(tag.toUpperCase());
  doc.createTextNode = (text) => new FakeTextNode(text);

  const consoleErrors = [];
  const bridgeCalls = [];

  const mockConsole = {
    log: () => {},
    info: () => {},
    warn: () => {},
    debug: () => {},
    error: (...args) => {
      consoleErrors.push(args.map((a) => (a && a.message ? a.message : String(a))).join(' '));
    }
  };

  let rovoEnabledState = isRovoEnabled;
  const copiedTexts = [];

  const win = {
    Node: FakeNode,
    Element: FakeNode,
    HTMLElement: FakeNode,
    Document: FakeNode,
    HTMLIFrameElement: FakeNode,
    document: doc,
    location: { href: 'https://one-atlas-pjfr.atlassian.net/' },
    navigator: {
      userAgent: 'node-smoke-test',
      clipboard: {
        writeText: async (text) => {
          copiedTexts.push(text);
        }
      }
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    postMessage: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Promise,
    URL,
    console: mockConsole,
    __bridge: {
      callBridge: async (method, payload) => {
        bridgeCalls.push({ method, payload });
        if (method === 'emitReadyEvent') return undefined;
        if (method === 'getContext') return context;
        if (method === 'invoke') return onInvoke(payload.functionKey, payload.payload);
        if (method === 'navigate') {
          if (onNavigate) return onNavigate(payload);
          return undefined;
        }
        if (method === 'isRovoEnabled') return rovoEnabledState;
        if (method === 'openRovo') return openRovoResult;
        return undefined;
      }
    }
  };
  win.window = win;
  win.self = win;
  win.top = win;
  win.parent = win;
  win.globalThis = win;

  vm.runInNewContext(bundleCode, win);

  const flush = async (ms = 60) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  };

  await flush(120);

  return {
    rootEl,
    bridgeCalls,
    consoleErrors,
    copiedTexts,
    flush,
    setRovoEnabled: (next) => {
      rovoEnabledState = next;
    },
    getText: () => extractText(rootEl),
    clickButtonByText: async (labelMatch) => {
      const btn = findNode(rootEl, (n) => {
        if (n.tagName !== 'BUTTON') return false;
        const text = extractText(n).trim();
        return labelMatch instanceof RegExp ? labelMatch.test(text) : text === labelMatch;
      });
      assert.ok(btn, `Button matching ${labelMatch} not found. Rendered text: ${extractText(rootEl)}`);
      const reactPropsKey = Object.keys(btn).find((k) => k.startsWith('__reactProps$'));
      assert.ok(reactPropsKey, `Missing React props on button "${extractText(btn)}"`);
      const onClick = btn[reactPropsKey].onClick;
      assert.equal(typeof onClick, 'function', `Button "${extractText(btn)}" has no onClick handler`);
      await onClick({ preventDefault: () => {}, stopPropagation: () => {} });
      await flush(80);
    }
  };
}

function findNode(node, predicate) {
  if (!node) return null;
  if (predicate(node)) return node;
  for (const child of node.children || []) {
    const found = findNode(child, predicate);
    if (found) return found;
  }
  return null;
}

function extractText(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue || '';
  if (node.children && node.children.length > 0) {
    return node.children.map(extractText).join('');
  }
  return node.textContent || '';
}

const SAMPLE_DASHBOARD = {
  totalAccounts: 2,
  totalArrAtRisk: 420000,
  holdCount: 1,
  cautionCount: 0,
  clearCount: 1,
  hasSampleData: true,
  accounts: [
    {
      accountKey: 'DEMO-ACME',
      name: 'Acme Corp',
      arr: '$420,000',
      arrNumeric: 420000,
      renewalDate: '2026-12-24',
      score: 30,
      verdict: 'HOLD',
      dataSource: 'teamwork_graph',
      breakdown: [
        {
          reason: '1 unresolved Critical/Highest JSM incident',
          delta: -30,
          itemKeys: ['CLSD-9']
        },
        {
          reason: '2 blocked/overdue Jira work items',
          delta: -30,
          itemKeys: ['CLSD-7', 'CLSD-6']
        },
        {
          reason: 'Stale Confluence brief (> 30 days)',
          delta: -10,
          itemKeys: ['555']
        }
      ],
      owners: [
        {
          accountId: 'user-1',
          displayName: 'Priya Nair',
          role: 'Assignee',
          teamName: 'Core Platform',
          relatedItems: ['CLSD-9']
        }
      ],
      confluenceBrief: {
        pageId: '555',
        title: 'Acme Corp — ClearCall Account Brief',
        daysSinceUpdate: 45,
        relativePath: '/wiki/spaces/CS/pages/555',
        webUrl: 'https://one-atlas-pjfr.atlassian.net/wiki/spaces/CS/pages/555'
      }
    }
  ]
};

describe('ClearCall Custom UI interaction smoke tests (production bundle)', () => {
  it('exercises all controls on clearcall-hub including nav, publish, seed/cleanup, and Rovo', async () => {
    const app = await mountClearCallApp({
      context: {
        moduleKey: 'clearcall-hub',
        siteUrl: 'https://one-atlas-pjfr.atlassian.net'
      },
      isRovoEnabled: true,
      onInvoke: async (functionKey, payload) => {
        if (functionKey === 'getDashboardData') return SAMPLE_DASHBOARD;
        if (functionKey === 'seedSampleAccounts') {
          return { ...SAMPLE_DASHBOARD, seederResult: { alreadySeeded: true, projectKey: 'CLSD' } };
        }
        if (functionKey === 'cleanupSampleAccounts') {
          return {
            totalAccounts: 0,
            totalArrAtRisk: 0,
            holdCount: 0,
            cautionCount: 0,
            clearCount: 0,
            hasSampleData: false,
            accounts: [],
            cleanupResult: { deletedIssues: ['CLSD-9'], deletedPages: ['555'] }
          };
        }
        if (functionKey === 'publishBrief') {
          assert.equal(payload.accountKey, 'DEMO-ACME');
          return {
            accountKey: 'DEMO-ACME',
            score: 30,
            verdict: 'HOLD',
            pageId: '555',
            title: 'ClearCall Pre-Call Brief: Acme Corp (QBR)',
            relativePath: '/wiki/spaces/CS/pages/555',
            webUrl: 'https://one-atlas-pjfr.atlassian.net/wiki/spaces/CS/pages/555'
          };
        }
        throw new Error(`Unexpected resolver: ${functionKey}`);
      }
    });

    assert.match(app.getText(), /Acme Corp/);
    assert.match(app.getText(), /TEAMWORK GRAPH/);

    // 1. Clicking CLSD-9 chip navigates via router.navigate to /browse/CLSD-9
    await app.clickButtonByText(/CLSD-9/);
    assert.deepEqual(
      JSON.parse(JSON.stringify(app.bridgeCalls.find((c) => c.method === 'navigate'))),
      { method: 'navigate', payload: { url: '/browse/CLSD-9', type: 'same-tab' } }
    );

    // 2. Clicking Open Brief navigates via router.navigate to /wiki/spaces/CS/pages/555
    await app.clickButtonByText('Open Brief');
    const navCallsAfterBrief = app.bridgeCalls.filter((c) => c.method === 'navigate');
    assert.deepEqual(JSON.parse(JSON.stringify(navCallsAfterBrief[1])), {
      method: 'navigate',
      payload: { url: '/wiki/spaces/CS/pages/555', type: 'same-tab' }
    });

    // 3. Clicking Publish Pre-Call Brief calls publishBrief & shows success toast with Open Confluence Brief
    await app.clickButtonByText('Publish Pre-Call Brief');
    assert.ok(
      app.bridgeCalls.some(
        (c) => c.method === 'invoke' && c.payload.functionKey === 'publishBrief'
      )
    );
    assert.match(app.getText(), /Published Confluence brief/);

    // 4. Clicking toast Open Confluence Brief calls router.navigate with /wiki/...
    await app.clickButtonByText('Open Confluence Brief');
    const navCallsAfterToast = app.bridgeCalls.filter((c) => c.method === 'navigate');
    assert.deepEqual(JSON.parse(JSON.stringify(navCallsAfterToast[2])), {
      method: 'navigate',
      payload: { url: '/wiki/spaces/CS/pages/555', type: 'same-tab' }
    });

    // 5. Clicking Ask ClearCall Copilot when Rovo enabled checks isRovoEnabled + calls openRovo
    await app.clickButtonByText('Ask ClearCall Copilot');
    assert.ok(app.bridgeCalls.some((c) => c.method === 'isRovoEnabled'));
    assert.ok(app.bridgeCalls.some((c) => c.method === 'openRovo'));

    // 6. Clicking Ask ClearCall Copilot when Rovo disabled renders fallback prompt box
    app.setRovoEnabled(false);
    await app.clickButtonByText('Ask ClearCall Copilot');
    assert.match(app.getText(), /Rovo Chat is not enabled/);
    assert.match(app.getText(), /Copy Prompt/);

    // 7. Refresh button invokes getDashboardData
    const getDashBefore = app.bridgeCalls.filter(
      (c) => c.method === 'invoke' && c.payload.functionKey === 'getDashboardData'
    ).length;
    await app.clickButtonByText('Refresh');
    const getDashAfter = app.bridgeCalls.filter(
      (c) => c.method === 'invoke' && c.payload.functionKey === 'getDashboardData'
    ).length;
    assert.ok(getDashAfter > getDashBefore);

    // 8. Load Sample Accounts invokes seedSampleAccounts
    await app.clickButtonByText('Load Sample Accounts');
    assert.ok(
      app.bridgeCalls.some(
        (c) => c.method === 'invoke' && c.payload.functionKey === 'seedSampleAccounts'
      )
    );

    // 9. Remove Sample Accounts invokes cleanupSampleAccounts
    await app.clickButtonByText('Remove Sample Accounts');
    assert.ok(
      app.bridgeCalls.some(
        (c) => c.method === 'invoke' && c.payload.functionKey === 'cleanupSampleAccounts'
      )
    );

    assert.deepEqual(app.consoleErrors, [], `Unexpected console.error calls: ${app.consoleErrors.join(' | ')}`);
  });

  it('exercises clearcall-risk-panel view including Rovo enabled/fallback and Refresh', async () => {
    const app = await mountClearCallApp({
      context: {
        moduleKey: 'clearcall-risk-panel',
        extension: { issue: { key: 'CLSD-9' } }
      },
      isRovoEnabled: false,
      onInvoke: async (functionKey, payload) => {
        assert.equal(functionKey, 'getIssueAccountContext');
        assert.equal(payload.issueKey, 'CLSD-9');
        return {
          tracked: true,
          issueKey: 'CLSD-9',
          account: { accountKey: 'DEMO-ACME', name: 'Acme Corp', arr: '$420,000', renewalDate: '2026-12-24' },
          score: 30,
          verdict: 'HOLD',
          issuePointImpact: -30,
          issueDeductions: [{ reason: 'Critical JSM incident', delta: -30 }]
        };
      }
    });

    assert.match(app.getText(), /This issue impacts Acme Corp by -30 pts/);

    await app.clickButtonByText('Ask ClearCall Copilot');
    assert.ok(app.bridgeCalls.some((c) => c.method === 'isRovoEnabled'));
    assert.match(app.getText(), /Rovo Chat is not enabled/);

    app.setRovoEnabled(true);
    await app.clickButtonByText('Ask ClearCall Copilot');
    assert.ok(app.bridgeCalls.some((c) => c.method === 'openRovo'));

    const callsBefore = app.bridgeCalls.filter((c) => c.method === 'invoke').length;
    await app.clickButtonByText('Refresh');
    assert.ok(app.bridgeCalls.filter((c) => c.method === 'invoke').length > callsBefore);

    assert.deepEqual(app.consoleErrors, []);
  });

  it('exercises clearcall-jsm-vip view including Ask Copilot and Refresh', async () => {
    const app = await mountClearCallApp({
      context: {
        moduleKey: 'clearcall-jsm-vip'
      },
      isRovoEnabled: true,
      onInvoke: async (functionKey) => {
        assert.equal(functionKey, 'getVipQueueData');
        return {
          totalOpenIncidents: 1,
          accountsAffected: 1,
          items: [
            {
              key: 'CLSD-9',
              summary: 'SSO Login Outage',
              priority: 'Highest',
              isCriticalPriority: true,
              slaBreached: true,
              renewalDate: '2026-12-24',
              accountKey: 'DEMO-ACME',
              accountName: 'Acme Corp',
              score: 30,
              verdict: 'HOLD',
              assignee: { displayName: 'Priya Nair' }
            }
          ]
        };
      }
    });

    assert.match(app.getText(), /SSO Login Outage/);
    assert.match(app.getText(), /SLA Breached/);

    await app.clickButtonByText('Ask Copilot');
    assert.ok(app.bridgeCalls.some((c) => c.method === 'isRovoEnabled'));
    assert.ok(app.bridgeCalls.some((c) => c.method === 'openRovo'));

    const callsBefore = app.bridgeCalls.filter((c) => c.method === 'invoke').length;
    await app.clickButtonByText('Refresh');
    assert.ok(app.bridgeCalls.filter((c) => c.method === 'invoke').length > callsBefore);

    assert.deepEqual(app.consoleErrors, []);
  });
});
