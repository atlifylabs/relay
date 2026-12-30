"use client";

import * as React from "react";
import {
  Activity,
  ArrowUpDown,
  Check,
  Clock,
  Copy,
  Cpu,
  Globe,
  HardDrive,
  Lock,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Server,
  ShieldCheck,
  Wifi,
  Zap,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  XAxis,
  YAxis,
} from "recharts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  type ChartConfig,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ThemeToggle } from "@/components/theme-toggle";
import {
  type FleetSnapshot,
  type NodeSnapshot,
  formatBps,
  formatBytes,
  formatShortTime,
  formatUptime,
} from "@/lib/types";

const THROUGHPUT_CONFIG = {
  tx_kbps: { label: "Outbound TX (KB/s)", color: "var(--chart-1)" },
  rx_kbps: { label: "Inbound RX (KB/s)", color: "var(--chart-2)" },
  relayed_kbps: { label: "Relayed (KB/s)", color: "var(--chart-3)" },
} satisfies ChartConfig;

const CLIENTS_CONFIG = {
  active_clients: { label: "Active Endpoints", color: "var(--chart-1)" },
} satisfies ChartConfig;

const RESOURCES_CONFIG = {
  cpu_pct: { label: "CPU (%)", color: "var(--chart-4)" },
  mem_pct: { label: "Memory (%)", color: "var(--chart-2)" },
} satisfies ChartConfig;

const DAILY_CONFIG = {
  us_mb: { label: "US West (MB)", color: "var(--chart-1)" },
  eu_mb: { label: "EU Central (MB)", color: "var(--chart-2)" },
} satisfies ChartConfig;

function StatusDot({
  status,
}: {
  status: "operational" | "degraded" | "outage" | "quota_paused" | "unreachable";
}) {
  const styles =
    status === "operational"
      ? "bg-emerald-500"
      : status === "degraded" || status === "quota_paused"
        ? "bg-amber-500"
        : "bg-rose-500";
  return (
    <span className="relative flex h-2.5 w-2.5 shrink-0">
      {status === "operational" && (
        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
      )}
      <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${styles}`} />
    </span>
  );
}

function StatusBadge({
  status,
}: {
  status: NodeSnapshot["status"] | FleetSnapshot["overall_status"];
}) {
  if (status === "operational") {
    return (
      <Badge
        variant="outline"
        className="gap-1.5 border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 font-medium"
      >
        <StatusDot status="operational" />
        Operational
      </Badge>
    );
  }
  if (status === "quota_paused") {
    return (
      <Badge
        variant="outline"
        className="gap-1.5 border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400 font-medium"
      >
        <StatusDot status="quota_paused" />
        Quota Paused
      </Badge>
    );
  }
  if (status === "degraded") {
    return (
      <Badge
        variant="outline"
        className="gap-1.5 border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400 font-medium"
      >
        <StatusDot status="degraded" />
        Degraded
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      className="gap-1.5 border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-400 font-medium"
    >
      <StatusDot status="unreachable" />
      Unreachable
    </Badge>
  );
}

function buildMergedSeries(nodes: NodeSnapshot[], regionFilter: string) {
  const filtered =
    regionFilter === "all"
      ? nodes
      : nodes.filter((n) => n.region === regionFilter);

  // Align points into 15-second buckets so multi-region lines merge cleanly
  const buckets = new Map<
    number,
    {
      ts: number;
      active_clients: number;
      tx_bps: number;
      rx_bps: number;
      relayed_bps: number;
      cpu_sum: number;
      mem_sum: number;
      count: number;
    }
  >();

  for (const node of filtered) {
    for (const pt of node.series) {
      const bucket = Math.round(pt.ts / 15000) * 15000;
      const cur = buckets.get(bucket) ?? {
        ts: bucket,
        active_clients: 0,
        tx_bps: 0,
        rx_bps: 0,
        relayed_bps: 0,
        cpu_sum: 0,
        mem_sum: 0,
        count: 0,
      };
      cur.active_clients += pt.active_clients;
      cur.tx_bps += pt.tx_bps;
      cur.rx_bps += pt.rx_bps;
      cur.relayed_bps += pt.relayed_bps;
      cur.cpu_sum += pt.cpu_pct;
      cur.mem_sum += pt.mem_pct;
      cur.count += 1;
      buckets.set(bucket, cur);
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.ts - b.ts)
    .map((b) => ({
      time: formatShortTime(b.ts),
      ts: b.ts,
      active_clients: b.active_clients,
      tx_kbps: Number((b.tx_bps / 1000).toFixed(2)),
      rx_kbps: Number((b.rx_bps / 1000).toFixed(2)),
      relayed_kbps: Number((b.relayed_bps / 1000).toFixed(2)),
      cpu_pct: Number((b.cpu_sum / Math.max(b.count, 1)).toFixed(1)),
      mem_pct: Number((b.mem_sum / Math.max(b.count, 1)).toFixed(1)),
    }));
}

function buildDailyHistory(nodes: NodeSnapshot[]) {
  const byDate = new Map<string, { date: string; us_mb: number; eu_mb: number }>();
  for (const node of nodes) {
    for (const row of node.daily_history) {
      const entry = byDate.get(row.date) ?? { date: row.date, us_mb: 0, eu_mb: 0 };
      const mb = Number((row.month_tx_bytes / 1_000_000).toFixed(2));
      if (node.region.startsWith("us")) entry.us_mb = mb;
      else entry.eu_mb = mb;
      byDate.set(row.date, entry);
    }
  }
  return Array.from(byDate.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-14);
}

export function RelayDashboard({ initialData }: { initialData: FleetSnapshot }) {
  const [data, setData] = React.useState<FleetSnapshot>(initialData);
  const [live, setLive] = React.useState(true);
  const [refreshing, setRefreshing] = React.useState(false);
  const [regionFilter, setRegionFilter] = React.useState<string>("all");
  const [copiedHost, setCopiedHost] = React.useState<string | null>(null);

  const fetchMetrics = React.useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch("/api/metrics", { cache: "no-store" });
      if (res.ok) {
        const next = (await res.json()) as FleetSnapshot;
        setData(next);
      }
    } catch {
      // Keep last good snapshot on transient network errors
    } finally {
      setRefreshing(false);
    }
  }, []);

  React.useEffect(() => {
    if (!live) return;
    const id = setInterval(fetchMetrics, 10_000);
    return () => clearInterval(id);
  }, [live, fetchMetrics]);

  const series = React.useMemo(
    () => buildMergedSeries(data.nodes, regionFilter),
    [data.nodes, regionFilter],
  );
  const dailyData = React.useMemo(() => buildDailyHistory(data.nodes), [data.nodes]);

  const totalSoftPct =
    data.totals.soft_limit_bytes > 0
      ? (data.totals.tx_bytes / data.totals.soft_limit_bytes) * 100
      : 0;
  const qadTotal = data.totals.qad_incoming_total;
  const qadOkPct =
    qadTotal > 0
      ? (((qadTotal - data.totals.qad_error_total) / qadTotal) * 100).toFixed(1)
      : "100.0";

  const handleCopy = (url: string) => {
    navigator.clipboard?.writeText(url);
    setCopiedHost(url);
    setTimeout(() => setCopiedHost((c) => (c === url ? null : c)), 1500);
  };

  return (
    <div className="min-h-screen bg-background">
      {/* Sticky Top Header */}
      <header className="sticky top-0 z-30 border-b bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg border bg-card shadow-xs">
              <Radio className="h-4 w-4 text-emerald-500" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold tracking-tight">
                  Atlify Iroh Relays
                </h1>
                <StatusBadge status={data.overall_status} />
              </div>
              <p className="text-xs text-muted-foreground">
                Dual-region QUIC relay &amp; NAT traversal cluster ·{" "}
                <span className="font-mono">relays.atlify.com</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="hidden items-center gap-1.5 rounded-md border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground sm:flex">
              <Clock className="h-3.5 w-3.5" />
              <span className="font-mono">
                {new Date(data.fetched_at).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </span>
            </div>

            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant={live ? "secondary" : "outline"}
                    size="sm"
                    className="h-8 gap-1.5 text-xs"
                    onClick={() => setLive((v) => !v)}
                  >
                    {live ? (
                      <>
                        <Pause className="h-3.5 w-3.5" />
                        Live · 10s
                      </>
                    ) : (
                      <>
                        <Play className="h-3.5 w-3.5" />
                        Paused
                      </>
                    )}
                  </Button>
                }
              />
              <TooltipContent>
                {live ? "Pause 10s auto-refresh" : "Resume 10s auto-refresh"}
              </TooltipContent>
            </Tooltip>

            <Button
              variant="outline"
              size="icon"
              className="h-8 w-8"
              onClick={fetchMetrics}
              disabled={refreshing}
              aria-label="Refresh metrics"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            </Button>

            <ThemeToggle />
          </div>
        </div>
      </header>

      <main className="mx-auto flex max-w-7xl flex-col gap-6 px-4 py-6 sm:px-6">
        {/* Top KPI Strip */}
        <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-2">
              <CardDescription className="text-xs font-medium uppercase tracking-wider">
                Active Endpoints
              </CardDescription>
              <Activity className="h-4 w-4 text-emerald-500" />
            </CardHeader>
            <CardContent>
              <div className="font-mono text-3xl font-semibold tracking-tight">
                {data.totals.active_clients}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {data.totals.unique_client_keys} unique keys ·{" "}
                {data.totals.nodes_online}/{data.totals.nodes_total} regions online
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-2">
              <CardDescription className="text-xs font-medium uppercase tracking-wider">
                Monthly Egress Quota
              </CardDescription>
              <HardDrive className="h-4 w-4 text-sky-500" />
            </CardHeader>
            <CardContent>
              <div className="font-mono text-3xl font-semibold tracking-tight">
                {formatBytes(data.totals.tx_bytes)}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <Progress value={Math.min(totalSoftPct, 100)} className="h-1.5" />
                <span className="font-mono text-xs text-muted-foreground">
                  {totalSoftPct.toFixed(2)}%
                </span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                of {formatBytes(data.totals.soft_limit_bytes)} cutoff · est.{" "}
                {formatBytes(data.totals.projected_30d_bytes)}/mo
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-2">
              <CardDescription className="text-xs font-medium uppercase tracking-wider">
                Live Throughput
              </CardDescription>
              <ArrowUpDown className="h-4 w-4 text-violet-500" />
            </CardHeader>
            <CardContent>
              <div className="font-mono text-3xl font-semibold tracking-tight">
                {formatBps(data.totals.current_tx_bps)}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                RX {formatBps(data.totals.current_rx_bps)} · total relayed{" "}
                {formatBytes(data.totals.relayed_bytes_total)}
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-row items-center justify-between pb-2">
              <CardDescription className="text-xs font-medium uppercase tracking-wider">
                NAT Traversal (QAD)
              </CardDescription>
              <ShieldCheck className="h-4 w-4 text-amber-500" />
            </CardHeader>
            <CardContent>
              <div className="font-mono text-3xl font-semibold tracking-tight">
                {qadTotal}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {qadOkPct}% clean · rate-limited{" "}
                {formatBytes(data.totals.ratelimited_bytes_total)}
              </p>
            </CardContent>
          </Card>
        </section>

        {/* Main Realtime Telemetry Chart + Quota Panel */}
        <section className="grid gap-6 lg:grid-cols-3">
          <Card className="lg:col-span-2">
            <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <CardTitle className="text-base">Realtime Telemetry (60 min)</CardTitle>
                <CardDescription>
                  15-second live sampling from relay host interfaces &amp; Prometheus counters
                </CardDescription>
              </div>
              <div className="flex flex-wrap items-center gap-1 rounded-lg border bg-muted/40 p-1">
                {[
                  { id: "all", label: "All Regions" },
                  ...data.nodes.map((n) => ({ id: n.region, label: n.label })),
                ].map((opt) => (
                  <Button
                    key={opt.id}
                    variant={regionFilter === opt.id ? "secondary" : "ghost"}
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setRegionFilter(opt.id)}
                  >
                    {opt.label}
                  </Button>
                ))}
              </div>
            </CardHeader>
            <CardContent>
              <Tabs defaultValue="throughput" className="w-full">
                <TabsList className="mb-4">
                  <TabsTrigger value="throughput" className="gap-1.5 text-xs">
                    <ArrowUpDown className="h-3.5 w-3.5" />
                    Throughput
                  </TabsTrigger>
                  <TabsTrigger value="clients" className="gap-1.5 text-xs">
                    <Wifi className="h-3.5 w-3.5" />
                    Active Clients
                  </TabsTrigger>
                  <TabsTrigger value="resources" className="gap-1.5 text-xs">
                    <Cpu className="h-3.5 w-3.5" />
                    CPU &amp; Memory
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="throughput">
                  <ChartContainer config={THROUGHPUT_CONFIG} className="h-[280px] w-full">
                    <AreaChart data={series} margin={{ left: 4, right: 12, top: 8 }}>
                      <defs>
                        <linearGradient id="fillTx" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="var(--color-tx_kbps)" stopOpacity={0.35} />
                          <stop offset="95%" stopColor="var(--color-tx_kbps)" stopOpacity={0.02} />
                        </linearGradient>
                        <linearGradient id="fillRx" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="var(--color-rx_kbps)" stopOpacity={0.28} />
                          <stop offset="95%" stopColor="var(--color-rx_kbps)" stopOpacity={0.02} />
                        </linearGradient>
                        <linearGradient id="fillRelayed" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="var(--color-relayed_kbps)" stopOpacity={0.32} />
                          <stop offset="95%" stopColor="var(--color-relayed_kbps)" stopOpacity={0.02} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid vertical={false} strokeDasharray="3 3" />
                      <XAxis
                        dataKey="time"
                        tickLine={false}
                        axisLine={false}
                        tickMargin={8}
                        minTickGap={36}
                      />
                      <YAxis
                        tickLine={false}
                        axisLine={false}
                        width={54}
                        tickFormatter={(v) => `${v} KB/s`}
                      />
                      <ChartTooltip content={<ChartTooltipContent indicator="dot" />} />
                      <ChartLegend content={<ChartLegendContent />} />
                      <Area
                        dataKey="tx_kbps"
                        type="monotone"
                        fill="url(#fillTx)"
                        stroke="var(--color-tx_kbps)"
                        strokeWidth={2}
                      />
                      <Area
                        dataKey="rx_kbps"
                        type="monotone"
                        fill="url(#fillRx)"
                        stroke="var(--color-rx_kbps)"
                        strokeWidth={2}
                      />
                      <Area
                        dataKey="relayed_kbps"
                        type="monotone"
                        fill="url(#fillRelayed)"
                        stroke="var(--color-relayed_kbps)"
                        strokeWidth={2}
                      />
                    </AreaChart>
                  </ChartContainer>
                </TabsContent>

                <TabsContent value="clients">
                  <ChartContainer config={CLIENTS_CONFIG} className="h-[280px] w-full">
                    <AreaChart data={series} margin={{ left: 4, right: 12, top: 8 }}>
                      <defs>
                        <linearGradient id="fillClients" x1="0" y1="0" x2="0" y2="1">
                          <stop
                            offset="5%"
                            stopColor="var(--color-active_clients)"
                            stopOpacity={0.35}
                          />
                          <stop
                            offset="95%"
                            stopColor="var(--color-active_clients)"
                            stopOpacity={0.02}
                          />
                        </linearGradient>
                      </defs>
                      <CartesianGrid vertical={false} strokeDasharray="3 3" />
                      <XAxis
                        dataKey="time"
                        tickLine={false}
                        axisLine={false}
                        tickMargin={8}
                        minTickGap={36}
                      />
                      <YAxis
                        tickLine={false}
                        axisLine={false}
                        width={36}
                        allowDecimals={false}
                      />
                      <ChartTooltip content={<ChartTooltipContent indicator="line" />} />
                      <Area
                        dataKey="active_clients"
                        type="stepAfter"
                        fill="url(#fillClients)"
                        stroke="var(--color-active_clients)"
                        strokeWidth={2}
                      />
                    </AreaChart>
                  </ChartContainer>
                </TabsContent>

                <TabsContent value="resources">
                  <ChartContainer config={RESOURCES_CONFIG} className="h-[280px] w-full">
                    <AreaChart data={series} margin={{ left: 4, right: 12, top: 8 }}>
                      <defs>
                        <linearGradient id="fillCpu" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="var(--color-cpu_pct)" stopOpacity={0.32} />
                          <stop offset="95%" stopColor="var(--color-cpu_pct)" stopOpacity={0.02} />
                        </linearGradient>
                        <linearGradient id="fillMem" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="var(--color-mem_pct)" stopOpacity={0.28} />
                          <stop offset="95%" stopColor="var(--color-mem_pct)" stopOpacity={0.02} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid vertical={false} strokeDasharray="3 3" />
                      <XAxis
                        dataKey="time"
                        tickLine={false}
                        axisLine={false}
                        tickMargin={8}
                        minTickGap={36}
                      />
                      <YAxis
                        tickLine={false}
                        axisLine={false}
                        width={42}
                        domain={[0, 100]}
                        tickFormatter={(v) => `${v}%`}
                      />
                      <ChartTooltip content={<ChartTooltipContent indicator="dot" />} />
                      <ChartLegend content={<ChartLegendContent />} />
                      <Area
                        dataKey="cpu_pct"
                        type="monotone"
                        fill="url(#fillCpu)"
                        stroke="var(--color-cpu_pct)"
                        strokeWidth={2}
                      />
                      <Area
                        dataKey="mem_pct"
                        type="monotone"
                        fill="url(#fillMem)"
                        stroke="var(--color-mem_pct)"
                        strokeWidth={2}
                      />
                    </AreaChart>
                  </ChartContainer>
                </TabsContent>
              </Tabs>
            </CardContent>
          </Card>

          {/* Monthly Quota & Protection Column */}
          <Card className="flex flex-col justify-between">
            <CardHeader>
              <CardTitle className="text-base">Bandwidth Quota &amp; Guardrails</CardTitle>
              <CardDescription>
                UTC monthly egress tracked against 900 GB cutoff (1 TB AWS bundle)
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-1 flex-col gap-5">
              <div className="space-y-4">
                {data.nodes.map((node) => (
                  <div key={node.region} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium">
                        {node.label}{" "}
                        <span className="font-mono text-muted-foreground">({node.region})</span>
                      </span>
                      <span className="font-mono text-muted-foreground">
                        {formatBytes(node.quota.tx_bytes)} / 900 GB
                      </span>
                    </div>
                    <Progress value={Math.min(node.quota.pct_soft, 100)} className="h-2" />
                    <div className="flex justify-between text-[11px] text-muted-foreground">
                      <span>{node.quota.pct_aws.toFixed(2)}% of AWS 1 TB</span>
                      <span>Est. {formatBytes(node.quota.projected_30d_bytes)} / 30d</span>
                    </div>
                  </div>
                ))}
              </div>

              <Separator />

              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-medium">Daily Cumulative TX (MB)</span>
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {data.nodes[0]?.quota.month_utc}
                  </span>
                </div>
                <ChartContainer config={DAILY_CONFIG} className="h-[110px] w-full">
                  <BarChart data={dailyData} margin={{ left: 0, right: 0, top: 4, bottom: 0 }}>
                    <CartesianGrid vertical={false} strokeDasharray="3 3" />
                    <XAxis
                      dataKey="date"
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={(d: string) => d.slice(5)}
                    />
                    <ChartTooltip content={<ChartTooltipContent />} />
                    <Bar dataKey="us_mb" fill="var(--color-us_mb)" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="eu_mb" fill="var(--color-eu_mb)" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ChartContainer>
              </div>

              <Separator />

              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-md border bg-muted/30 p-2">
                  <div className="flex items-center gap-1 text-muted-foreground">
                    <Lock className="h-3 w-3" />
                    Access
                  </div>
                  <div className="mt-0.5 font-mono font-medium">Bearer Token</div>
                </div>
                <div className="rounded-md border bg-muted/30 p-2">
                  <div className="flex items-center gap-1 text-muted-foreground">
                    <Zap className="h-3 w-3" />
                    Per-Client
                  </div>
                  <div className="mt-0.5 font-mono font-medium">2 MiB/s · 10 MiB</div>
                </div>
                <div className="rounded-md border bg-muted/30 p-2">
                  <div className="flex items-center gap-1 text-muted-foreground">
                    <Server className="h-3 w-3" />
                    Host Ceiling
                  </div>
                  <div className="mt-0.5 font-mono font-medium">50 Mbit/s · BBR</div>
                </div>
                <div className="rounded-md border bg-muted/30 p-2">
                  <div className="flex items-center gap-1 text-muted-foreground">
                    <ShieldCheck className="h-3 w-3" />
                    Auto Cutoff
                  </div>
                  <div className="mt-0.5 font-mono font-medium">900 GB / mo</div>
                </div>
              </div>
            </CardContent>
          </Card>
        </section>

        {/* Per-Region Relay Nodes */}
        <section className="grid gap-4 md:grid-cols-2">
          {data.nodes.map((node) => (
            <Card key={node.region}>
              <CardHeader className="pb-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <Globe className="h-4 w-4 text-muted-foreground" />
                      <CardTitle className="text-base">
                        {node.label} · {node.location}
                      </CardTitle>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleCopy(node.url)}
                        className="inline-flex items-center gap-1.5 rounded border bg-muted/50 px-2 py-0.5 font-mono text-xs text-muted-foreground transition hover:bg-muted hover:text-foreground"
                      >
                        {node.url}
                        {copiedHost === node.url ? (
                          <Check className="h-3 w-3 text-emerald-500" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                      <span className="font-mono text-xs text-muted-foreground">
                        {node.region}
                      </span>
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <StatusBadge status={node.status} />
                    {node.probe_ms !== null && (
                      <span className="font-mono text-[11px] text-muted-foreground">
                        probe {node.probe_ms} ms
                      </span>
                    )}
                  </div>
                </div>
              </CardHeader>

              <CardContent className="space-y-4">
                <div className="flex flex-wrap gap-1.5">
                  <Badge variant="secondary" className="font-mono text-[11px]">
                    iroh-relay v{node.relay.version}
                  </Badge>
                  <Badge variant="secondary" className="font-mono text-[11px]">
                    TLS {node.tls.days_left ?? "—"}d left
                  </Badge>
                  <Badge variant="secondary" className="font-mono text-[11px]">
                    FDs {node.host.max_fds.toLocaleString()}
                  </Badge>
                  <Badge variant="secondary" className="font-mono text-[11px]">
                    Uptime {formatUptime(node.uptime_secs)}
                  </Badge>
                </div>

                <div className="grid grid-cols-3 gap-3 rounded-lg border bg-muted/25 p-3 text-xs">
                  <div>
                    <div className="text-muted-foreground">Active</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold">
                      {node.relay.active_clients}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Unique Keys</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold">
                      {node.relay.unique_client_keys}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Relayed Data</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold">
                      {formatBytes(node.relay.bytes_sent_total + node.relay.bytes_recv_total)}
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Host CPU</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold">
                      {node.host.cpu_pct.toFixed(1)}%
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">Relay RAM</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold">
                      {node.host.relay_rss_mb.toFixed(1)} MB
                    </div>
                  </div>
                  <div>
                    <div className="text-muted-foreground">QAD Probes</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold">
                      {node.relay.qad_incoming_total}
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </section>
      </main>

      <footer className="mt-8 border-t">
        <div className="mx-auto flex max-w-7xl flex-col items-center justify-between gap-2 px-4 py-5 text-xs text-muted-foreground sm:flex-row sm:px-6">
          <span>
            End-to-end TLS 1.3 encrypted QUIC · Zero message visibility · Aggregate metrics only
          </span>
          <a
            href="https://github.com/kongeskog/atlify-relay"
            target="_blank"
            rel="noreferrer"
            className="font-mono underline-offset-4 hover:text-foreground hover:underline"
          >
            github.com/kongeskog/atlify-relay
          </a>
        </div>
      </footer>
    </div>
  );
}
