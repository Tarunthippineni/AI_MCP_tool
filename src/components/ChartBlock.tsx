/**
 * Renders a ```chart fenced block from an AI answer as an SVG chart (bar / line / pie).
 * Dependency-free on purpose: no chart library to install, works in light and dark mode.
 *
 * Contract (also taught to the model by the grounded prompt and the charts-and-analytics skill):
 *   {"type":"bar|line|pie","title":"...","x":["A","B"],"series":[{"name":"...","values":[1,2]}],"unit":"EUR"}
 */
import { useState, type CSSProperties } from 'react';

export type ChartType = 'bar' | 'line' | 'pie';

export interface ChartSeries {
  name: string;
  values: number[];
}

export interface ChartSpec {
  type: ChartType;
  title: string;
  x: string[];
  series: ChartSeries[];
  unit?: string;
}

const MAX_POINTS = 60;
const MAX_SERIES = 5;
const PIE_MAX_SLICES = 12;

const PALETTE_LIGHT = ['#2563EB', '#0D9488', '#D97706', '#DB2777', '#7C3AED'];
const PALETTE_DARK = ['#60A5FA', '#2DD4BF', '#FBBF24', '#F472B6', '#A78BFA'];

function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const n = Number(v.replace(/[,\s]/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Parses and validates a chart block. Returns null (with a reason) when it cannot be drawn. */
export function parseChartSpec(source: string): { spec: ChartSpec | null; error?: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(source.trim());
  } catch {
    return { spec: null, error: 'incomplete' };
  }
  if (!raw || typeof raw !== 'object') return { spec: null, error: 'Chart data is not an object.' };
  const obj = raw as Record<string, unknown>;
  const type = String(obj.type ?? 'bar').toLowerCase() as ChartType;
  if (!['bar', 'line', 'pie'].includes(type)) return { spec: null, error: `Unknown chart type "${String(obj.type)}".` };
  const x = Array.isArray(obj.x) ? obj.x.map((v) => String(v ?? '')) : [];
  if (x.length === 0) return { spec: null, error: 'Chart has no categories (x).' };
  if (x.length > MAX_POINTS) return { spec: null, error: `Chart has too many points (${x.length} > ${MAX_POINTS}).` };
  const rawSeries = Array.isArray(obj.series) ? obj.series : [];
  const series: ChartSeries[] = [];
  for (const s of rawSeries.slice(0, MAX_SERIES)) {
    if (!s || typeof s !== 'object') continue;
    const so = s as Record<string, unknown>;
    const vals = Array.isArray(so.values) ? so.values.map(toNumber) : [];
    if (vals.length !== x.length || vals.some((v) => v === null)) {
      return { spec: null, error: 'Every series needs one number per category.' };
    }
    series.push({ name: String(so.name ?? `Series ${series.length + 1}`), values: vals as number[] });
  }
  if (series.length === 0) return { spec: null, error: 'Chart has no series.' };
  if (type === 'pie' && (series.length !== 1 || x.length > PIE_MAX_SLICES || series[0]!.values.some((v) => v < 0))) {
    return { spec: null, error: 'A pie chart needs one series of non-negative values (max 12 slices).' };
  }
  return {
    spec: {
      type,
      title: String(obj.title ?? '').slice(0, 120),
      x,
      series,
      ...(obj.unit ? { unit: String(obj.unit).slice(0, 16) } : {}),
    },
  };
}

function formatValue(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (abs >= 1e4) return `${(v / 1e3).toFixed(1)}K`;
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nice * exp;
}

function shortLabel(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const W = 640;
const H = 300;
const PAD = { top: 16, right: 16, bottom: 64, left: 56 };

function AxisChart({ spec, palette, text, grid }: { spec: ChartSpec; palette: string[]; text: string; grid: string }) {
  const all = spec.series.flatMap((s) => s.values);
  const minV = Math.min(0, ...all);
  const maxV = niceMax(Math.max(...all, 0));
  const span = maxV - minV || 1;
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  const yOf = (v: number) => PAD.top + plotH - ((v - minV) / span) * plotH;
  const n = spec.x.length;
  const band = plotW / n;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => minV + t * span);
  const labelEvery = Math.max(1, Math.ceil(n / 12));
  const unit = spec.unit ? ` ${spec.unit}` : '';

  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={spec.title || 'Chart'}>
      {ticks.map((t, i) => (
        <g key={`t-${i}`}>
          <line x1={PAD.left} x2={W - PAD.right} y1={yOf(t)} y2={yOf(t)} stroke={grid} strokeWidth={0.5} />
          <text x={PAD.left - 6} y={yOf(t)} textAnchor="end" dominantBaseline="central" fontSize={11} fill={text}>
            {formatValue(t)}
          </text>
        </g>
      ))}
      {spec.type === 'bar'
        ? spec.series.map((s, si) => {
            const groupW = band * 0.72;
            const barW = groupW / spec.series.length;
            return s.values.map((v, i) => {
              const x = PAD.left + i * band + (band - groupW) / 2 + si * barW;
              const y0 = yOf(Math.max(0, v));
              const h = Math.abs(yOf(v) - yOf(0));
              return (
                <rect key={`b-${si}-${i}`} x={x} y={y0} width={Math.max(1, barW - 2)} height={Math.max(0.5, h)} rx={3} fill={palette[si % palette.length]}>
                  <title>{`${spec.x[i]} · ${s.name}: ${v.toLocaleString()}${unit}`}</title>
                </rect>
              );
            });
          })
        : spec.series.map((s, si) => {
            const pts = s.values.map((v, i) => [PAD.left + i * band + band / 2, yOf(v)] as const);
            return (
              <g key={`l-${si}`}>
                <polyline
                  fill="none"
                  stroke={palette[si % palette.length]}
                  strokeWidth={2}
                  strokeLinejoin="round"
                  points={pts.map(([x, y]) => `${x},${y}`).join(' ')}
                />
                {pts.map(([x, y], i) => (
                  <circle key={`p-${si}-${i}`} cx={x} cy={y} r={3.5} fill={palette[si % palette.length]}>
                    <title>{`${spec.x[i]} · ${s.name}: ${s.values[i]!.toLocaleString()}${unit}`}</title>
                  </circle>
                ))}
              </g>
            );
          })}
      {spec.x.map((label, i) =>
        i % labelEvery === 0 ? (
          <text
            key={`x-${i}`}
            x={PAD.left + i * band + band / 2}
            y={H - PAD.bottom + 14}
            textAnchor={n > 6 ? 'end' : 'middle'}
            transform={n > 6 ? `rotate(-35 ${PAD.left + i * band + band / 2} ${H - PAD.bottom + 14})` : undefined}
            fontSize={11}
            fill={text}
          >
            {shortLabel(label, 16)}
          </text>
        ) : null,
      )}
    </svg>
  );
}

function PieChart({ spec, palette, text }: { spec: ChartSpec; palette: string[]; text: string }) {
  const values = spec.series[0]!.values;
  const total = values.reduce((a, b) => a + b, 0) || 1;
  const cx = 150;
  const cy = 150;
  const r = 120;
  let angle = -Math.PI / 2;
  const unit = spec.unit ? ` ${spec.unit}` : '';
  return (
    <svg viewBox="0 0 640 300" width="100%" role="img" aria-label={spec.title || 'Pie chart'}>
      {values.map((v, i) => {
        const frac = v / total;
        const a0 = angle;
        const a1 = angle + frac * Math.PI * 2;
        angle = a1;
        const large = a1 - a0 > Math.PI ? 1 : 0;
        const p0 = [cx + r * Math.cos(a0), cy + r * Math.sin(a0)];
        const p1 = [cx + r * Math.cos(a1), cy + r * Math.sin(a1)];
        const d =
          frac >= 0.9999
            ? `M ${cx - r} ${cy} A ${r} ${r} 0 1 1 ${cx + r} ${cy} A ${r} ${r} 0 1 1 ${cx - r} ${cy} Z`
            : `M ${cx} ${cy} L ${p0[0]} ${p0[1]} A ${r} ${r} 0 ${large} 1 ${p1[0]} ${p1[1]} Z`;
        return (
          <path key={`s-${i}`} d={d} fill={palette[i % palette.length]} stroke="rgba(255,255,255,0.6)" strokeWidth={1}>
            <title>{`${spec.x[i]}: ${v.toLocaleString()}${unit} (${(frac * 100).toFixed(1)}%)`}</title>
          </path>
        );
      })}
      {spec.x.map((label, i) => (
        <g key={`lg-${i}`}>
          <rect x={310} y={24 + i * 21} width={12} height={12} rx={2} fill={palette[i % palette.length]} />
          <text x={330} y={30 + i * 21} dominantBaseline="central" fontSize={12} fill={text}>
            {`${shortLabel(label, 28)} · ${formatValue(values[i]!)}${unit} (${((values[i]! / total) * 100).toFixed(0)}%)`}
          </text>
        </g>
      ))}
    </svg>
  );
}

export function ChartBlock({ source, isDark = false }: { source: string; isDark?: boolean }) {
  const [showData, setShowData] = useState(false);
  const { spec, error } = parseChartSpec(source);
  const text = isDark ? '#CBD5E1' : '#475569';
  const grid = isDark ? 'rgba(255,255,255,0.12)' : 'rgba(15,23,42,0.1)';
  const basePalette = isDark ? PALETTE_DARK : PALETTE_LIGHT;
  // Pie charts need more distinct colours than series charts.
  const palette =
    spec?.type === 'pie' ? [...basePalette, ...basePalette.map((c) => `${c}99`), ...basePalette.map((c) => `${c}55`)] : basePalette;

  const frame: CSSProperties = {
    padding: '10px 12px',
    borderRadius: 12,
    border: isDark ? '1px solid rgba(255,255,255,0.1)' : '1px solid rgba(15,23,42,0.1)',
    background: isDark ? 'rgba(15,23,42,0.45)' : 'rgba(255,255,255,0.7)',
  };

  if (!spec) {
    return (
      <div style={{ ...frame, fontSize: 12, color: text }}>
        {error === 'incomplete' ? 'Preparing chart…' : `Chart could not be drawn: ${error}`}
      </div>
    );
  }

  return (
    <figure style={{ ...frame, margin: 0 }}>
      {spec.title ? (
        <figcaption style={{ fontSize: 13, fontWeight: 600, marginBottom: 6, color: isDark ? '#F1F5F9' : '#0F172A' }}>
          {spec.title}
        </figcaption>
      ) : null}
      {spec.type === 'pie' ? (
        <PieChart spec={spec} palette={palette} text={text} />
      ) : (
        <AxisChart spec={spec} palette={palette} text={text} grid={grid} />
      )}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, fontSize: 12, color: text, marginTop: 4 }}>
        {spec.type !== 'pie'
          ? spec.series.map((s, si) => (
              <span key={`lg-${si}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span style={{ width: 10, height: 10, borderRadius: 2, background: palette[si % palette.length] }} />
                {s.name}
                {spec.unit ? ` (${spec.unit})` : ''}
              </span>
            ))
          : null}
        <button
          type="button"
          onClick={() => setShowData((v) => !v)}
          style={{
            marginLeft: 'auto',
            fontSize: 12,
            background: 'transparent',
            border: 'none',
            color: isDark ? '#93C5FD' : '#2563EB',
            cursor: 'pointer',
          }}
        >
          {showData ? 'Hide data' : 'Show data'}
        </button>
      </div>
      {showData ? (
        <div className="advisor-md-table-wrap" style={{ marginTop: 6 }}>
          <table className="advisor-md-table">
            <thead>
              <tr>
                <th>Label</th>
                {spec.series.map((s, si) => (
                  <th key={`h-${si}`}>{s.name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {spec.x.map((label, i) => (
                <tr key={`r-${i}`}>
                  <td>{label}</td>
                  {spec.series.map((s, si) => (
                    <td key={`c-${si}`}>{s.values[i]!.toLocaleString()}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </figure>
  );
}
