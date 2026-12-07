import type { MetricProps } from "./types.ts";

/** Compact KPI or status figure with label, value, and optional delta. */
export function MetricView({ props }: { props: MetricProps }) {
  const tone = props.tone ?? "neutral";
  return (
    <div className="srf-metric" data-tone={tone}>
      <span className="srf-metric-label">{props.label}</span>
      <span className="srf-metric-value">{props.value}</span>
      {props.delta ? <span className="srf-metric-delta">{props.delta}</span> : null}
    </div>
  );
}
