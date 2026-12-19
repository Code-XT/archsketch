"use client";
import { useId } from "react";
import { SPECS, sanitizeConfig } from "@/engine/catalog";
import type { ExternalConfig, NodeKind, NodeMetrics } from "@/engine/types";
import { FIELDS, type Field } from "@/lib/fields";
import { fmtDuration, fmtMs, fmtPct, fmtRps } from "@/lib/format";
import { PROVIDERS, providerById } from "@/lib/providers";
import type { ArchData, ArchNode } from "@/lib/graph";
import { KindIcon } from "./KindIcon";
import { STATUS_COLOR, STATUS_TEXT } from "./ArchNodeView";

const LOG_STEPS = 1000;
const toLog = (v: number, min: number, max: number) =>
  Math.round((Math.log(Math.max(min, v) / min) / Math.log(max / min)) * LOG_STEPS);
const fromLog = (t: number, min: number, max: number) => {
  const raw = min * Math.pow(max / min, t / LOG_STEPS);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)) - 1);
  return Math.round(raw / mag) * mag; // two significant figures
};

function formatValue(field: Extract<Field, { type: "slider" }>, v: number): string {
  switch (field.unit) {
    case "pct":
      return fmtPct(v, field.step < 0.01 ? 1 : 0);
    case "rps":
      return `${fmtRps(v)} rps`;
    case "s":
      return fmtDuration(v);
    case "kb":
      return v >= 1024 ? `${(v / 1024).toFixed(1)} MB` : `${v} KB`;
    case "gb":
      return v >= 1024 ? `${(v / 1024).toFixed(1)} TB` : `${v} GB`;
    case "ms":
      return fmtMs(v);
    case "quota":
      return v > 0 ? `${fmtRps(v)} calls/s` : "No quota";
    case "usdPerM":
      return v > 0 ? `$${v.toLocaleString("en-US")} per million calls` : "Not billed per call";
    case "timeout":
      return v > 0 ? fmtMs(v) : "None (waits forever)";
    case "conns":
      return fmtRps(v);
    default:
      return String(v);
  }
}

function FieldControl({
  field,
  value,
  onChange,
}: {
  field: Field;
  value: unknown;
  onChange: (v: unknown) => void;
}) {
  const id = useId();
  if (field.type === "toggle") {
    return (
      <label className="field field--toggle" htmlFor={id}>
        <span>
          <span className="field__label">{field.label}</span>
          {field.hint && <span className="field__hint">{field.hint}</span>}
        </span>
        <input id={id} type="checkbox" role="switch" checked={Boolean(value)} onChange={(e) => onChange(e.target.checked)} />
      </label>
    );
  }
  if (field.type === "select") {
    return (
      <label className="field" htmlFor={id}>
        <span className="field__label">{field.label}</span>
        <select id={id} value={String(value)} onChange={(e) => onChange(e.target.value)}>
          {field.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    );
  }
  const v = Number(value);
  const log = field.scale === "log";
  return (
    <label className="field" htmlFor={id}>
      <span className="field__row">
        <span className="field__label">{field.label}</span>
        <output className="field__value">{formatValue(field, v)}</output>
      </span>
      <input
        id={id}
        type="range"
        min={log ? 0 : field.min}
        max={log ? LOG_STEPS : field.max}
        step={log ? 1 : field.step}
        value={log ? toLog(v, field.min, field.max) : v}
        onChange={(e) => {
          const t = Number(e.target.value);
          onChange(log ? Math.min(field.max, Math.max(field.min, fromLog(t, field.min, field.max))) : t);
        }}
      />
    </label>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "bad" | "warn" }) {
  return (
    <div className={`stat ${tone ? `stat--${tone}` : ""}`}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

export function NodeStats({ m, kind }: { m: NodeMetrics; kind: NodeKind }) {
  const managed = SPECS[kind].managed;
  return (
    <dl className="stats">
      <Stat label="Arrivals" value={`${fmtRps(m.inRps)} rps`} />
      {m.throttledRps > 0.5 && <Stat label="Rate-limited" value={`${fmtRps(m.throttledRps)} rps`} tone="warn" />}
      {m.droppedRps > 0.5 && <Stat label="Dropped" value={`${fmtRps(m.droppedRps)} rps`} tone="bad" />}
      {!managed && <Stat label="Capacity" value={`${fmtRps(m.capacityRps)} rps`} />}
      {!managed && (
        <Stat label="Utilisation" value={fmtPct(m.demand, 0)} tone={m.demand > 1 ? "bad" : m.demand > 0.85 ? "warn" : undefined} />
      )}
      {kind !== "client" && <Stat label="Own p50 / p99" value={`${fmtMs(m.p50Ms)} / ${fmtMs(m.p99Ms)}`} />}
      <Stat label="Downstream p50 / p99" value={`${fmtMs(m.e2eP50Ms)} / ${fmtMs(m.e2eP99Ms)}`} />
      <Stat label="Failing" value={fmtPct(m.failRate, 2)} tone={m.failRate > 0.01 ? "bad" : undefined} />
      {m.effectiveHitRate !== undefined && <Stat label="Effective hit rate" value={fmtPct(m.effectiveHitRate)} />}
      {m.queue && (
        <>
          <Stat label="Backlog" value={`${fmtRps(m.queue.backlog)} msgs`} tone={m.queue.growthRps > 0.5 ? "warn" : undefined} />
          <Stat label="Consumers" value={`${fmtRps(m.queue.consumeRps)} of ${fmtRps(m.queue.consumerCapacityRps)} msg/s`} />
          <Stat label="Consumer lag" value={fmtDuration(m.queue.lagSec)} />
        </>
      )}
      {m.external && (
        <>
          <Stat
            label="Calls incl. retries"
            value={`${fmtRps(m.external.attemptsRps)}/s`}
            tone={m.external.attemptsRps > m.inRps * 1.15 ? "warn" : undefined}
          />
          {m.external.quotaUse > 0 && (
            <Stat label="Quota used" value={fmtPct(m.external.quotaUse, 0)} tone={m.external.quotaUse > 1 ? "bad" : m.external.quotaUse > 0.8 ? "warn" : undefined} />
          )}
        </>
      )}
      {m.hotShardShare !== undefined && <Stat label="Hottest shard" value={`${fmtPct(m.hotShardShare, 0)} of traffic`} />}
      {m.autoscale && (
        <Stat
          label="Instances running"
          value={
            m.autoscale.desired > m.autoscale.current
              ? `${m.autoscale.current}, starting ${m.autoscale.desired - m.autoscale.current} more`
              : m.autoscale.desired < m.autoscale.current
                ? `${m.autoscale.current}, scaling in to ${m.autoscale.desired}`
                : `${m.autoscale.current} of ${m.autoscale.min}–${m.autoscale.max}`
          }
          tone={m.autoscale.current >= m.autoscale.max && m.demand > 0.85 ? "bad" : m.autoscale.desired > m.autoscale.current ? "warn" : undefined}
        />
      )}
      {m.realtime && (
        <>
          <Stat
            label="Connections"
            value={`${fmtRps(m.realtime.connections)} of ${fmtRps(m.realtime.connectionLimit)}`}
            tone={m.realtime.connections > m.realtime.connectionLimit ? "bad" : m.realtime.connections > m.realtime.connectionLimit * 0.85 ? "warn" : undefined}
          />
          <Stat label="Pushes" value={`${fmtRps(m.realtime.deliveriesPerSec)}/s`} />
        </>
      )}
      {m.timeoutRate !== undefined && m.timeoutRate > 0.0005 && (
        <Stat label="Slowest call timing out" value={fmtPct(m.timeoutRate, 1)} tone={m.timeoutRate > 0.01 ? "bad" : "warn"} />
      )}
      {m.openCircuits && <Stat label="Circuit open to" value={m.openCircuits.length === 1 ? "1 dependency" : `${m.openCircuits.length} dependencies`} tone="warn" />}
      {m.lostRps !== undefined && m.lostRps > 0.01 && (
        <Stat label="Lost (no DLQ)" value={`${fmtRps(m.lostRps)} msg/s`} tone="bad" />
      )}
    </dl>
  );
}

/** Name and values a component had before a provider was picked, so "Custom" can put them back. */
const beforeProvider = new Map<string, { label: string; config: ExternalConfig }>();

function ProviderPicker({
  nodeId,
  label,
  config,
  onPick,
}: {
  nodeId: string;
  label: string;
  config: ExternalConfig;
  onPick: (label: string, config: ExternalConfig) => void;
}) {
  const id = useId();
  // The selection follows the component itself: a provider's name means that provider.
  const current = PROVIDERS.find((p) => p.name === label);
  const edited = current && (Object.keys(current.config) as (keyof ExternalConfig)[]).some((k) => current.config[k] !== config[k]);

  const choose = (value: string) => {
    const chosen = providerById(value);
    if (chosen) {
      if (!current) beforeProvider.set(nodeId, { label, config: { ...config } });
      onPick(chosen.name, { ...chosen.config });
      return;
    }
    const saved = beforeProvider.get(nodeId);
    beforeProvider.delete(nodeId);
    onPick(saved?.label ?? SPECS.external.title, { ...(saved?.config ?? SPECS.external.defaults) });
  };

  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        Provider
      </label>
      <select id={id} value={current?.id ?? ""} onChange={(e) => choose(e.target.value)}>
        <option value="">Custom: set your own values</option>
        {PROVIDERS.map((x) => (
          <option key={x.id} value={x.id}>
            {x.name}: {x.use}
          </option>
        ))}
      </select>
      {current && (
        <p className="field__hint">
          {current.note} Latency and error rate are typical estimates{edited ? "; you have changed some values" : ""}.{" "}
          <a href={current.source} target="_blank" rel="noreferrer">
            Provider docs
          </a>
        </p>
      )}
    </div>
  );
}

export interface InspectorProps {
  node: ArchNode;
  metrics: NodeMetrics | undefined;
  onChange: (id: string, patch: Partial<ArchData>) => void;
  onDelete: (id: string) => void;
  children?: React.ReactNode;
}

export function Inspector({ node, metrics, onChange, onDelete, children }: InspectorProps) {
  const { kind } = node.data;
  const spec = SPECS[kind];
  const status = metrics?.status ?? "idle";
  const setField = (key: string, value: unknown) =>
    onChange(node.id, { config: sanitizeConfig(kind, { [key]: value }, node.data.config as never) });

  return (
    <div className="inspector">
      <header className="inspector__head">
        <span className="inspector__icon">
          <KindIcon kind={kind} size={20} />
        </span>
        <div>
          <input
            className="inspector__name"
            value={node.data.label}
            maxLength={40}
            aria-label="Component name"
            onChange={(e) => onChange(node.id, { label: e.target.value })}
          />
          <p className="inspector__kind">
            {spec.title}
            <span className="inspector__status" style={{ color: STATUS_COLOR[status] }}>
              {STATUS_TEXT[status]}
            </span>
          </p>
        </div>
      </header>
      <p className="inspector__desc">{spec.description}</p>

      <section className="inspector__section" aria-label="Configuration">
        <h3>Configuration</h3>
        {kind === "external" && (
          <ProviderPicker
            nodeId={node.id}
            label={node.data.label}
            config={node.data.config as ExternalConfig}
            onPick={(label, config) => onChange(node.id, { label, config })}
          />
        )}
        {FIELDS[kind]
          .filter((f) => !f.when || (node.data.config as unknown as Record<string, unknown>)[f.when])
          .map((f) => (
          <FieldControl
            key={f.key}
            field={f}
            value={(node.data.config as unknown as Record<string, unknown>)[f.key]}
            onChange={(v) => setField(f.key, v)}
          />
        ))}
      </section>

      {metrics && (
        <section className="inspector__section" aria-label="Live metrics">
          <h3>Live metrics</h3>
          <NodeStats m={metrics} kind={kind} />
        </section>
      )}

      {children}

      <button type="button" className="btn btn--ghost btn--danger" onClick={() => onDelete(node.id)}>
        Remove component
      </button>
    </div>
  );
}
