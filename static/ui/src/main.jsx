import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './index.css';

class ClearCallErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('[ClearCall UI ErrorBoundary]', error, info);
  }

  render() {
    if (this.state.error) {
      const message = this.state.error?.message || String(this.state.error);
      return (
        <div className="cc-shell">
          <div className="cc-container">
            <div className="cc-banner cc-banner--error" role="alert">
              <div>
                <strong>ClearCall encountered a UI rendering error:</strong> {message}
              </div>
              <button
                type="button"
                className="cc-btn cc-btn--sm"
                onClick={() => window.location.reload()}
              >
                Reload
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function showGlobalRuntimeBanner(prefix, detail) {
  const host = document.getElementById('cc-global-error-host') || document.body;
  if (!host) {
    return;
  }
  const existing = document.getElementById('cc-global-error-banner');
  const message = `${prefix}: ${detail || 'Unknown runtime error'}`;
  if (existing) {
    existing.textContent = message;
    return;
  }
  const banner = document.createElement('div');
  banner.id = 'cc-global-error-banner';
  banner.setAttribute('role', 'alert');
  banner.className = 'cc-banner cc-banner--error';
  banner.style.margin = '12px 24px';
  banner.textContent = message;
  host.prepend(banner);
}

if (typeof window !== 'undefined') {
  window.addEventListener('error', (event) => {
    showGlobalRuntimeBanner(
      'ClearCall runtime error',
      event?.error?.message || event?.message || 'Script error'
    );
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event?.reason;
    showGlobalRuntimeBanner(
      'ClearCall unhandled error',
      reason?.message || (typeof reason === 'string' ? reason : 'Promise rejected')
    );
  });
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <ClearCallErrorBoundary>
        <div id="cc-global-error-host" />
        <App />
      </ClearCallErrorBoundary>
    </React.StrictMode>
  );
}
