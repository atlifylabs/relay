import type { FleetSnapshot, NodeSnapshot } from "@/lib/types";

interface NodeConfig {
  region: string;
  label: string;
  location: string;
  hostname: string;
  metricsUrl: string;
}

const DEFAULT_NODES: NodeConfig[] = [
  {
    region: "us-west-2",
    label: "US West",
    location: "Oregon, USA",
    hostname: "relay-us-west.atlify.com",
    metricsUrl: "http://relay-us-west.atlify.com:9101/snapshot",
  },
  {
    region: "eu-central-1",
    label: "EU Central",
    location: "Frankfurt, Germany",
    hostname: "relay-eu-central.atlify.com",
    metricsUrl: "http://relay-eu-central.atlify.com:9101/snapshot",
  },
];

function getNodeConfigs(): NodeConfig[] {
  const raw = process.env.ATLIFY_METRICS_NODES?.trim();
  if (!raw) return DEFAULT_NODES;
  try {
    const parsed = JSON.parse(raw) as NodeConfig[];
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch {
    // Fall back to default nodes if env JSON is malformed
  }
  return DEFAULT_NODES;
}

function unreachableNode(cfg: NodeConfig, errMsg: string): NodeSnapshot {
  return {
    region: cfg.region,
    label: cfg.label,
    location: cfg.location,
    hostname: cfg.hostname,
    url: `https://${cfg.hostname}`,
    status: "unreachable",
    probe_ms: null,
    sampled_at: new Date().toISOString(),
    uptime_secs: 0,
    error: errMsg,
    relay: {
      version: "1.7.0",
      running: false,
      auth_mode: "shared_token",
      active_clients: 0,
      accepts_total: 0,
      disconnects_total: 0,
      unique_client_keys: 0,
      bytes_sent_total: 0,
      bytes_recv_total: 0,
      packets_sent_total: 0,
      packets_dropped_total: 0,
      ratelimited_bytes_total: 0,
      ratelimited_conns_total: 0,
      qad_incoming_total: 0,
      qad_error_total: 0,
      per_client_mbps: 16,
      per_client_burst_mb: 10,
    },
    quota: {
      month_utc: new Date().toISOString().slice(0, 7),
      tx_bytes: 0,
      soft_limit_bytes: 900_000_000_000,
      aws_quota_bytes: 1_024_000_000_000,
      pct_soft: 0,
      pct_aws: 0,
      projected_30d_bytes: 0,
      peak_cap_mbps: 50,
      paused: false,
    },
    host: {
      cpu_pct: 0,
      load_1m: 0,
      mem_used_mb: 0,
      mem_total_mb: 0,
      relay_rss_mb: 0,
      max_fds: 0,
    },
    tls: {
      expires_at: null,
      days_left: null,
    },
    series: [],
    daily_history: [],
  };
}

async function fetchNode(cfg: NodeConfig, token: string): Promise<NodeSnapshot> {
  const started = Date.now();
  try {
    const res = await fetch(cfg.metricsUrl, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(4500),
    });
    const probeMs = Date.now() - started;
    if (!res.ok) {
      return unreachableNode(cfg, `HTTP ${res.status}`);
    }
    const data = await res.json();
    return {
      ...data,
      label: cfg.label,
      location: cfg.location,
      probe_ms: probeMs,
    } as NodeSnapshot;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "timeout";
    return unreachableNode(cfg, msg);
  }
}

export async function collectFleetSnapshot(): Promise<FleetSnapshot> {
  const token = process.env.ATLIFY_METRICS_TOKEN?.trim() ?? "";
  const configs = getNodeConfigs();
  const nodes = await Promise.all(configs.map((cfg) => fetchNode(cfg, token)));

  const nodesOnline = nodes.filter((n) => n.status === "operational").length;
  const overallStatus: FleetSnapshot["overall_status"] =
    nodesOnline === nodes.length
      ? "operational"
      : nodesOnline > 0
        ? "degraded"
        : "outage";

  const totals = nodes.reduce(
    (acc, n) => {
      const latest = n.series[n.series.length - 1];
      acc.active_clients += n.relay.active_clients;
      acc.unique_client_keys += n.relay.unique_client_keys;
      acc.tx_bytes += n.quota.tx_bytes;
      acc.soft_limit_bytes += n.quota.soft_limit_bytes;
      acc.aws_quota_bytes += n.quota.aws_quota_bytes;
      acc.projected_30d_bytes += n.quota.projected_30d_bytes;
      acc.relayed_bytes_total +=
        n.relay.bytes_sent_total + n.relay.bytes_recv_total;
      acc.current_tx_bps += latest?.tx_bps ?? 0;
      acc.current_rx_bps += latest?.rx_bps ?? 0;
      acc.current_relayed_bps += latest?.relayed_bps ?? 0;
      acc.qad_incoming_total += n.relay.qad_incoming_total;
      acc.qad_error_total += n.relay.qad_error_total;
      acc.ratelimited_bytes_total += n.relay.ratelimited_bytes_total;
      return acc;
    },
    {
      nodes_online: nodesOnline,
      nodes_total: nodes.length,
      active_clients: 0,
      unique_client_keys: 0,
      tx_bytes: 0,
      soft_limit_bytes: 0,
      aws_quota_bytes: 0,
      projected_30d_bytes: 0,
      relayed_bytes_total: 0,
      current_tx_bps: 0,
      current_rx_bps: 0,
      current_relayed_bps: 0,
      qad_incoming_total: 0,
      qad_error_total: 0,
      ratelimited_bytes_total: 0,
    },
  );

  return {
    fetched_at: new Date().toISOString(),
    overall_status: overallStatus,
    totals,
    nodes,
  };
}
