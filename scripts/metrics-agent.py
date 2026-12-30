#!/usr/bin/env python3
"""Zero-inbound, non-root telemetry pusher for atlify-iroh Lightsail relay nodes.

Opens NO listening sockets and requires NO extra firewall ports.
Every 15 seconds, collects aggregate local operational metrics (no EndpointIds,
no client IPs, no relay tokens), appends to a 60-minute (240-point) ring buffer,
and pushes a signed HTTPS POST to https://status.atlify.com/api/ingest.
"""

from collections import deque
import csv
import datetime
import json
import os
import socket
import ssl
import subprocess
import time
import urllib.error
import urllib.request

INGEST_URL = os.environ.get("ATLIFY_INGEST_URL", "https://status.atlify.com/api/ingest").strip()
TOKEN = os.environ.get("ATLIFY_METRICS_TOKEN", "").strip()
REGION = os.environ.get("RELAY_REGION", "unknown")
HOSTNAME = os.environ.get("RELAY_HOSTNAME", "localhost")
SOFT_LIMIT_BYTES = int(os.environ.get("MONTHLY_LIMIT_BYTES", "900000000000"))
AWS_QUOTA_BYTES = 1024 * 1000 * 1000 * 1000
PROM_URL = "http://127.0.0.1:9090/metrics"
STATE_FILE = "/var/lib/iroh-bandwidth-guard/tx_state"
HISTORY_FILE = "/var/lib/iroh-bandwidth-guard/history.csv"

SAMPLE_INTERVAL_SEC = 15
RING_SIZE = 240  # 60 minutes @ 15s

SERIES = deque(maxlen=RING_SIZE)
LATEST_TLS = {"expires_at": None, "days_left": None, "checked_at": 0.0}
LAST_PUSH_MS = None


def detect_iface() -> str:
    try:
        out = subprocess.check_output(["ip", "route", "show", "default"], text=True, timeout=2)
        for line in out.splitlines():
            parts = line.split()
            if "dev" in parts:
                return parts[parts.index("dev") + 1]
    except Exception:
        pass
    return "ens5"


IFACE = detect_iface()


def read_net_bytes() -> tuple[int, int]:
    try:
        with open(f"/sys/class/net/{IFACE}/statistics/rx_bytes") as f:
            rx = int(f.read().strip())
        with open(f"/sys/class/net/{IFACE}/statistics/tx_bytes") as f:
            tx = int(f.read().strip())
        return rx, tx
    except Exception:
        return 0, 0


def read_cpu_times() -> tuple[int, int]:
    with open("/proc/stat") as f:
        parts = [int(x) for x in f.readline().split()[1:]]
    idle = parts[3] + (parts[4] if len(parts) > 4 else 0)
    return idle, sum(parts)


def read_mem_info() -> tuple[float, float]:
    info = {}
    try:
        with open("/proc/meminfo") as f:
            for line in f:
                k, v = line.split(":", 1)
                info[k.strip()] = int(v.strip().split()[0])
        total_mb = info.get("MemTotal", 0) / 1024.0
        avail_mb = info.get("MemAvailable", 0) / 1024.0
        return round(total_mb - avail_mb, 1), round(total_mb, 1)
    except Exception:
        return 0.0, 0.0


def read_uptime_secs() -> int:
    try:
        with open("/proc/uptime") as f:
            return int(float(f.read().split()[0]))
    except Exception:
        return 0


def read_load_1m() -> float:
    try:
        return round(os.getloadavg()[0], 2)
    except Exception:
        return 0.0


def read_prom_metrics() -> dict[str, float]:
    result = {}
    try:
        with urllib.request.urlopen(PROM_URL, timeout=2) as resp:
            text = resp.read().decode("utf-8", errors="replace")
        for line in text.splitlines():
            if not line or line.startswith("#"):
                continue
            parts = line.split()
            if len(parts) >= 2 and parts[0].startswith("relayserver_"):
                try:
                    result[parts[0]] = float(parts[1])
                except ValueError:
                    pass
    except Exception:
        pass
    return result


def read_relay_proc_info() -> tuple[bool, float, int]:
    """Return (running, rss_mb, max_fds) readable as non-root user."""
    try:
        for pid in os.listdir("/proc"):
            if not pid.isdigit():
                continue
            try:
                with open(f"/proc/{pid}/comm") as f:
                    if f.read().strip() != "iroh-relay":
                        continue
                rss_mb = 0.0
                with open(f"/proc/{pid}/status") as f:
                    for line in f:
                        if line.startswith("VmRSS:"):
                            rss_mb = round(int(line.split()[1]) / 1024.0, 2)
                            break
                max_fds = 65536
                try:
                    with open(f"/proc/{pid}/limits") as f:
                        for line in f:
                            if line.startswith("Max open files"):
                                max_fds = int(line.split()[3])
                                break
                except PermissionError:
                    pass
                return True, rss_mb, max_fds
            except Exception:
                continue
    except Exception:
        pass
    return False, 0.0, 0


def read_tx_state() -> tuple[str, int]:
    month = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m")
    total = 0
    try:
        with open(STATE_FILE) as f:
            for line in f:
                if line.startswith("MONTH="):
                    month = line.strip().split("=", 1)[1]
                elif line.startswith("TOTAL_BYTES="):
                    total = int(line.strip().split("=", 1)[1])
    except Exception:
        pass
    return month, total


def read_daily_history() -> list[dict]:
    rows = []
    try:
        with open(HISTORY_FILE, newline="") as f:
            for row in csv.DictReader(f):
                rows.append(
                    {
                        "date": row.get("date_utc", ""),
                        "month_tx_bytes": int(row.get("month_tx_bytes", 0) or 0),
                        "relay_sent_bytes": int(row.get("relay_sent_bytes", 0) or 0),
                        "relay_recv_bytes": int(row.get("relay_recv_bytes", 0) or 0),
                        "unique_clients": int(row.get("unique_clients", 0) or 0),
                    }
                )
    except Exception:
        pass
    return rows[-30:]


def refresh_tls_info() -> dict:
    now = time.time()
    if LATEST_TLS["expires_at"] and (now - LATEST_TLS["checked_at"]) < 3600:
        return LATEST_TLS
    try:
        ctx = ssl.create_default_context()
        with socket.create_connection(("127.0.0.1", 443), timeout=3) as sock:
            with ctx.wrap_socket(sock, server_hostname=HOSTNAME) as ssock:
                cert = ssock.getpeercert()
                dt = datetime.datetime.strptime(
                    cert["notAfter"], "%b %d %H:%M:%S %Y %Z"
                ).replace(tzinfo=datetime.timezone.utc)
                days_left = max(
                    int((dt - datetime.datetime.now(datetime.timezone.utc)).total_seconds() // 86400),
                    0,
                )
                LATEST_TLS["expires_at"] = dt.isoformat()
                LATEST_TLS["days_left"] = days_left
                LATEST_TLS["checked_at"] = now
    except Exception:
        pass
    return LATEST_TLS


def build_snapshot(prom: dict[str, float], running: bool, relay_rss_mb: float, max_fds: int) -> dict:
    month_utc, tx_bytes = read_tx_state()
    mem_used_mb, mem_total_mb = read_mem_info()
    tls = refresh_tls_info()

    now_utc = datetime.datetime.now(datetime.timezone.utc)
    days_elapsed = max(
        (now_utc - now_utc.replace(day=1, hour=0, minute=0, second=0, microsecond=0)).total_seconds()
        / 86400.0,
        0.05,
    )
    projected_30d = int((tx_bytes / days_elapsed) * 30.0)
    quota_paused = (not running) and (tx_bytes >= SOFT_LIMIT_BYTES)

    if running and prom:
        status = "operational"
    elif quota_paused:
        status = "quota_paused"
    else:
        status = "degraded"

    accepts = int(prom.get("relayserver_accepts_total", 0))
    disconnects = int(prom.get("relayserver_disconnects_total", 0))
    latest_cpu = SERIES[-1]["cpu_pct"] if SERIES else 0.0

    return {
        "region": REGION,
        "hostname": HOSTNAME,
        "url": f"https://{HOSTNAME}",
        "status": status,
        "probe_ms": LAST_PUSH_MS,
        "sampled_at": now_utc.isoformat(),
        "uptime_secs": read_uptime_secs(),
        "relay": {
            "version": "1.7.0",
            "running": running,
            "auth_mode": "shared_token",
            "active_clients": max(accepts - disconnects, 0) if running else 0,
            "accepts_total": accepts,
            "disconnects_total": disconnects,
            "unique_client_keys": int(prom.get("relayserver_unique_client_keys_total", 0)),
            "bytes_sent_total": int(prom.get("relayserver_bytes_sent_total", 0)),
            "bytes_recv_total": int(prom.get("relayserver_bytes_recv_total", 0)),
            "packets_sent_total": int(prom.get("relayserver_send_packets_sent_total", 0)),
            "packets_dropped_total": int(prom.get("relayserver_send_packets_dropped_total", 0)),
            "ratelimited_bytes_total": int(prom.get("relayserver_bytes_rx_ratelimited_total", 0)),
            "ratelimited_conns_total": int(prom.get("relayserver_conns_rx_ratelimited_total", 0)),
            "qad_incoming_total": int(prom.get("relayserver_qad_incoming_total", 0)),
            "qad_error_total": int(prom.get("relayserver_qad_incoming_error_total", 0)),
            "per_client_mbps": 16,
            "per_client_burst_mb": 10,
        },
        "quota": {
            "month_utc": month_utc,
            "tx_bytes": tx_bytes,
            "soft_limit_bytes": SOFT_LIMIT_BYTES,
            "aws_quota_bytes": AWS_QUOTA_BYTES,
            "pct_soft": round((tx_bytes / SOFT_LIMIT_BYTES) * 100.0, 3),
            "pct_aws": round((tx_bytes / AWS_QUOTA_BYTES) * 100.0, 3),
            "projected_30d_bytes": projected_30d,
            "peak_cap_mbps": 50,
            "paused": quota_paused,
        },
        "host": {
            "cpu_pct": latest_cpu,
            "load_1m": read_load_1m(),
            "mem_used_mb": mem_used_mb,
            "mem_total_mb": mem_total_mb,
            "relay_rss_mb": relay_rss_mb,
            "max_fds": max_fds,
        },
        "tls": {
            "expires_at": tls["expires_at"],
            "days_left": tls["days_left"],
        },
        "series": list(SERIES),
        "daily_history": read_daily_history(),
    }


def push_snapshot(snapshot: dict) -> None:
    global LAST_PUSH_MS
    body = json.dumps(snapshot).encode("utf-8")
    req = urllib.request.Request(
        INGEST_URL,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {TOKEN}",
            "Content-Type": "application/json",
            "User-Agent": "atlify-metrics-pusher/1.0",
        },
    )
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            resp.read()
        LAST_PUSH_MS = int((time.monotonic() - t0) * 1000)
    except Exception as exc:
        print(f"push failed: {exc}", flush=True)


def main() -> None:
    if not TOKEN:
        raise SystemExit("ATLIFY_METRICS_TOKEN must be set")

    print(
        f"atlify-metrics-pusher started for {REGION} ({HOSTNAME}) -> {INGEST_URL} (zero open ports)",
        flush=True,
    )

    prev_idle, prev_total = read_cpu_times()
    prev_rx, prev_tx = read_net_bytes()
    prev_prom = read_prom_metrics()
    prev_relayed = prev_prom.get("relayserver_bytes_sent_total", 0.0) + prev_prom.get(
        "relayserver_bytes_recv_total", 0.0
    )
    prev_t = time.monotonic()

    # Initial point + immediate push on startup
    running, rss_mb, max_fds = read_relay_proc_info()
    accepts = int(prev_prom.get("relayserver_accepts_total", 0))
    disconnects = int(prev_prom.get("relayserver_disconnects_total", 0))
    mem_used, mem_total = read_mem_info()
    SERIES.append(
        {
            "ts": int(time.time() * 1000),
            "active_clients": max(accepts - disconnects, 0) if running else 0,
            "tx_bps": 0.0,
            "rx_bps": 0.0,
            "relayed_bps": 0.0,
            "cpu_pct": 0.0,
            "mem_pct": round((mem_used / mem_total) * 100.0, 1) if mem_total else 0.0,
        }
    )
    push_snapshot(build_snapshot(prev_prom, running, rss_mb, max_fds))

    while True:
        time.sleep(SAMPLE_INTERVAL_SEC)
        try:
            now_t = time.monotonic()
            dt = max(now_t - prev_t, 1.0)

            idle, total = read_cpu_times()
            d_idle = max(idle - prev_idle, 0)
            d_total = max(total - prev_total, 1)
            cpu_pct = round((1.0 - d_idle / d_total) * 100.0, 1)
            prev_idle, prev_total = idle, total

            rx, tx = read_net_bytes()
            rx_bps = round(max(rx - prev_rx, 0) / dt, 1)
            tx_bps = round(max(tx - prev_tx, 0) / dt, 1)
            prev_rx, prev_tx = rx, tx

            prom = read_prom_metrics()
            relayed = prom.get("relayserver_bytes_sent_total", 0.0) + prom.get(
                "relayserver_bytes_recv_total", 0.0
            )
            relayed_bps = round(max(relayed - prev_relayed, 0.0) / dt, 1)
            prev_relayed = relayed
            prev_t = now_t

            running, rss_mb, max_fds = read_relay_proc_info()
            accepts = int(prom.get("relayserver_accepts_total", 0))
            disconnects = int(prom.get("relayserver_disconnects_total", 0))
            mem_used, mem_total = read_mem_info()

            SERIES.append(
                {
                    "ts": int(time.time() * 1000),
                    "active_clients": max(accepts - disconnects, 0) if running else 0,
                    "tx_bps": tx_bps,
                    "rx_bps": rx_bps,
                    "relayed_bps": relayed_bps,
                    "cpu_pct": cpu_pct,
                    "mem_pct": round((mem_used / mem_total) * 100.0, 1) if mem_total else 0.0,
                }
            )
            push_snapshot(build_snapshot(prom, running, rss_mb, max_fds))
        except Exception as exc:
            print(f"sample loop error: {exc}", flush=True)


if __name__ == "__main__":
    main()
