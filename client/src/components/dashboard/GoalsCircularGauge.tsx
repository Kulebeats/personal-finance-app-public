/**
 * GoalsCircularGauge - Extracted from GoalsWidget (Rule 2 LOC)
 */
/**
 * Circular progress gauge component
 */
export function CircularGauge({
  progress,
  size = 80,
  strokeWidth = 6,
  colorClass,
  label,
  sublabel,
  delay = 0,
}: {
  progress: number;
  size?: number;
  strokeWidth?: number;
  colorClass: string;
  label: string;
  sublabel: string;
  delay?: number;
}) {
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (progress / 100) * circumference;

  return (
    <div
      className="flex flex-col items-center animate-count-up opacity-0"
      style={{ animationFillMode: "forwards", animationDelay: `${delay}s` }}
    >
      <div className="relative" style={{ width: size, height: size }}>
        <svg width={size} height={size} className="transform -rotate-90">
          {/* Background ring */}
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="hsl(var(--muted))"
            strokeWidth={strokeWidth}
            className="opacity-50"
          />
          {/* Progress ring */}
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={`hsl(var(${colorClass}))`}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={offset}
            className="transition-all duration-1000 ease-out"
            style={{ transitionDelay: `${delay + 0.3}s` }}
          />
        </svg>
        {/* Center content */}
        <div className="absolute inset-0 flex flex-col items-center justify-center">
          <span className="font-display text-lg font-semibold text-foreground">
            {Math.round(progress)}%
          </span>
        </div>
      </div>
      <span className="mt-2 font-body text-xs font-medium text-foreground">
        {label}
      </span>
      <span className="font-body text-[10px] text-muted-foreground">
        {sublabel}
      </span>
    </div>
  );
}
