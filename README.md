# <picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/atlifylabs/standards/main/assets/logos/atlify-dark.svg"><img src="https://raw.githubusercontent.com/atlifylabs/standards/main/assets/logos/atlify-light.svg" width="40" height="40" align="center" alt=""></picture> Atlify Relay

> These self-hosted relays carry encrypted traffic when devices on the Atlify network can’t connect directly.

[atlify.com/status](https://atlify.com/status) · [atlify.com](https://atlify.com) · [RFC-0001](https://github.com/atlifylabs/standards/blob/main/rfcs/RFC-0001-iroh-transport-and-relays.md) · `Apache-2.0`

---

## Overview

Peer-to-peer Atlify apps ([Skriv](https://github.com/atlifylabs/skriv), [Tavle](https://github.com/atlifylabs/tavle), [Lytt](https://github.com/atlifylabs/lytt), [Heim](https://github.com/atlifylabs/heim)) use relays strictly for initial peer discovery, QUIC Address Discovery (NAT hole-punching), and TLS 1.3 encrypted fallback before upgrading to direct P2P QUIC. Relays forward encrypted traffic. Operators can observe connection metadata. The public dashboard summarizes service-level metrics.

The public status UI and `/api/{metrics,ingest,badge.svg,alerts/check}` endpoints live in [`atlifylabs/web`](https://github.com/atlifylabs/web) at [atlify.com/status](https://atlify.com/status).

## Architecture

| Path | Stack | Responsibility |
|---|---|---|
| `metrics-agent/` | Rust (`ureq`, `rustls`, `x509-parser`) | Sandboxed ~2 MB outbound telemetry pusher to `www.atlify.com/api/ingest` (zero inbound ports) |
| `smoke-test/` | Rust + Iroh 1.7 | End-to-end relayed QUIC echo test and unauthenticated rejection check (`--verify-auth`) |
| `config.toml.tmpl` | Iroh Relay | Per-app bearer token auth (`[access] shared_token`) and native rate limits |
| `scripts/provision-lightsail.sh` | Bash + AWS CLI | Idempotent dual-stack Lightsail provisioning (`us-west-2`, `eu-central-1`) |
| `scripts/deploy-node.sh` | Bash + Docker | Deploys `iroh-relay`, BBR/UDP tuning, `tc` 50 Mbit/s cap, and 900 GB/mo cutoff watchdog |
| `scripts/deploy-metrics-agent.sh` | Bash + systemd | Cross-builds path-remapped `atlify-metrics-agent` and installs hardened systemd service |
| `scripts/status.sh` | Bash | SSH fleet inspection (TLS expiry, container RSS/CPU, Prometheus counters, egress quota) |

## Quickstart

```bash
# Check Rust crates locally
mbx test --locked --manifest-path metrics-agent/Cargo.toml
mbx test --locked --manifest-path smoke-test/Cargo.toml

# With the dedicated token already in the environment, run the live test
cargo run --locked --manifest-path smoke-test/Cargo.toml -- --verify-auth
```

## Monitoring

The public status monitor reads heartbeat data. The six-hour health check also runs
an authenticated QUIC transfer through each relay with direct IP transports disabled.
Set the repository Actions secret `ATLIFY_RELAY_TOKEN` to a dedicated health-check
credential accepted in both regions. A missing credential fails the check before the
Rust build. A green public dashboard alone does not verify authenticated transfers.

## Self-Hosting & Operations

1. Provision nodes with `./scripts/provision-lightsail.sh` and point DNS `A`/`AAAA` records (`DNS-only`) for `relay-us-west.atlify.com` and `relay-eu-central.atlify.com`.
2. Create gitignored `state/tokens.env` and `state/metrics.env` (`chmod 600`).
3. Deploy relays and the Rust metrics pusher:
   ```bash
   ./scripts/deploy-node.sh <IP> state/<key>.pem relay-us-west.atlify.com admin@atlify.com
   ./scripts/deploy-metrics-agent.sh <IP> state/<key>.pem us-west-2 relay-us-west.atlify.com
   ```
4. Inspect fleet health over SSH with `./scripts/status.sh` or view live metrics at [atlify.com/status](https://atlify.com/status).

## Guardrails

- **Firewall:** Only `22/tcp`, `80/tcp` (ACME), `443/tcp` (TLS relay), and `7842/udp` (QAD) are exposed.
- **Zero-overage cap:** `bandwidth-guard.sh` halts `iroh-relay` at 900 GB/month (90% of Lightsail's 1 TB allowance) and resumes automatically on the 1st of the next UTC month.
- **Capacity planning** — Monitor actual usage, account limits and billing separately from the per-node traffic guard.

## License

Apache-2.0. See [LICENSE](./LICENSE).
