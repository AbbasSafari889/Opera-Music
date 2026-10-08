interface ProgressRingProps {
  /** 0–1 */
  value: number;
  size?: number;
  /** Text in the middle — usually the percent. */
  label?: string;
  className?: string;
  /** Extra description for screen readers, e.g. "3 of 12 songs downloaded". */
  ariaLabel?: string;
}

/**
 * Circular progress indicator — a green ring whose arc fills with `value`,
 * percentage centered. Used by the sidebar download badge and the active
 * download panel.
 */
export function ProgressRing({ value, size = 34, label, className = "", ariaLabel }: ProgressRingProps) {
  const stroke = 3;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  return (
    <span
      className={`dl-ring ${className}`}
      role="img"
      aria-label={ariaLabel ?? `${Math.round(pct * 100)}%`}
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="var(--hover)"
          strokeWidth={stroke}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="var(--green)"
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - pct)}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
          style={{ transition: "stroke-dashoffset var(--dur) linear" }}
        />
      </svg>
      {label !== undefined && <span className="dl-ring-label">{label}</span>}
    </span>
  );
}
