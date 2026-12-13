import { metaStyle } from "../../design/tiers";
import { Verb } from "./Verb";

export type RecordSyncState = "loading" | "offline" | "failed";

export function SyncPulse({ height = 24 }: { height?: number }) {
  return (
    <span aria-hidden="true" style={{ display: "inline-flex", alignItems: "center", gap: "3px", height }}>
      {["0.9s", "1.1s", "0.7s"].map((duration) => (
        <span key={duration} className="chinotto-rec-bar" style={{
          width: "3px",
          height,
          background: "var(--live)",
          animation: `chinotto-rec ${duration} ease-in-out infinite`,
        }} />
      ))}
    </span>
  );
}

const message: Record<RecordSyncState, string> = {
  loading: "loading your record…",
  offline: "waiting for a connection.",
  failed: "couldn’t load your record.",
};

const waveHeights = [12, 19, 28, 37, 43, 37, 28, 19, 12];

export function RecordSyncProgress({ state, onRetry, prominent = false }: {
  state: RecordSyncState;
  onRetry: () => void;
  prominent?: boolean;
}) {
  if (state === "loading" && prominent) {
    return (
      <div role="status" style={{ display: "grid", justifyItems: "start", gap: "10px" }}>
        <span aria-hidden="true" style={{ display: "inline-flex", alignItems: "center", height: 56, gap: 6 }}>
          {waveHeights.map((height, index) => (
            <span key={index} className="chinotto-rec-bar" style={{
              width: 4,
              height,
              background: "var(--live)",
              animation: `chinotto-rec 1.65s ease-in-out ${index * -0.13}s infinite`,
            }} />
          ))}
        </span>
        <span style={{ fontSize: "var(--size-utility-head)", lineHeight: 1.24, color: "var(--ink)" }}>
          {message.loading}
        </span>
        <span style={metaStyle("var(--size-utility-2)")}>you can keep writing.</span>
      </div>
    );
  }
  const textStyle = prominent ? {
    fontSize: "var(--size-utility-head)",
    lineHeight: 1.24,
    letterSpacing: "var(--track-d0)",
    color: "var(--ink)",
  } : metaStyle("var(--size-utility-2)");
  return (
    <div style={{ ...textStyle, display: "flex", alignItems: "baseline", gap: "12px", flexWrap: "wrap" }}>
      <span role="status" style={{ display: "inline-flex", alignItems: "center", gap: "10px" }}>
        {state === "loading" ? <SyncPulse height={12} /> : null}
        {message[state]}
      </span>
      {state === "failed" ? <Verb quiet onClick={onRetry}>try again</Verb> : null}
    </div>
  );
}
