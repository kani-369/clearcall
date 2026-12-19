import React from 'react';

const VERDICT_CONFIG = {
  CLEAR: { stroke: '#10b981', pillClass: 'cc-pill cc-pill--clear' },
  CAUTION: { stroke: '#f59e0b', pillClass: 'cc-pill cc-pill--caution' },
  HOLD: { stroke: '#ef4444', pillClass: 'cc-pill cc-pill--hold' }
};

export function VerdictPill({ verdict }) {
  const clean = String(verdict || 'CLEAR').toUpperCase();
  const cfg = VERDICT_CONFIG[clean] || VERDICT_CONFIG.CLEAR;
  return <span className={cfg.pillClass}>{clean}</span>;
}

/**
 * Custom SVG radial Confidence Score gauge (`0-100`).
 */
export function ConfidenceGauge({ score = 100, verdict = 'CLEAR', size = 92 }) {
  const clamped = Math.max(0, Math.min(100, Number(score ?? 0)));
  const cleanVerdict = String(verdict || 'CLEAR').toUpperCase();
  const cfg = VERDICT_CONFIG[cleanVerdict] || VERDICT_CONFIG.CLEAR;

  const strokeWidth = 8;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (clamped / 100) * circumference;

  return (
    <div className="cc-gauge-wrap">
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        role="img"
        aria-label={`Confidence Score ${clamped} out of 100 (${cleanVerdict})`}
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="#1e293b"
          strokeWidth={strokeWidth}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={cfg.stroke}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
        <text
          x="50%"
          y="48%"
          textAnchor="middle"
          dominantBaseline="central"
          fill="#f8fafc"
          fontSize={size >= 90 ? '22' : '18'}
          fontWeight="700"
        >
          {clamped}
        </text>
        <text
          x="50%"
          y="71%"
          textAnchor="middle"
          dominantBaseline="central"
          fill="#94a3b8"
          fontSize="10"
          fontWeight="600"
        >
          / 100
        </text>
      </svg>
      <VerdictPill verdict={cleanVerdict} />
    </div>
  );
}
