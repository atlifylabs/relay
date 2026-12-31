# Atlify Relay

> Self-hosted, authenticated dual-region Iroh 1.7 QUIC relay cluster and zero-inbound Rust telemetry pusher.

[atlify.com/status](https://atlify.com/status) · [atlify.com](https://atlify.com) · [RFC-0001](https://github.com/atlifylabs/standards/blob/main/rfcs/RFC-0001-iroh-transport-and-relays.md) · `Apache-2.0`

---

## Overview

Peer-to-peer Atlify apps ([Skriv](https://github.com/atlifylabs/skriv), [Tavle](https://github.com/atlifylabs/tavle), [Lytt](https://github.com/atlifylabs/lytt), [Heim](https://github.com/atlifylabs/heim)) use relays strictly for initial peer discovery, QUIC Address Discovery (NAT hole-punching), and TLS 1.3 encrypted fallback before upgrading to direct P2P QUIC. Relays store zero messages and collect zero PII.

The public status UI and `/api/{metrics,ingest,badge.svg,alerts/check}` endpoints live in [`atlifylabs/web`](https://github.com/atlifylabs/web) at [atlify.com/status](https://atlify.com/status).

## Architecture

| Path | Stack | Responsibility |
|---|---|---|
| `metrics-agent/` | Rust (`ureq`, `rustls`, `x509-parser`) | Sandboxed ~2 MB outbound telemetry pusher to `atlify.com/api/ingest` (zero inbound ports) |
| `smoke-test/` | Rust + Iroh 1.7 | End-to-end relayed QUIC echo test and unauthenticated rejection check (`--verify-auth`) |
| `config.toml.tmpl` | Iroh Relay | Per-app bearer token auth (`[access] shared_token`) and native rate limits |
| `scripts/provision-lightsail.sh` | Bash + AWS CLI | Idempotent dual-stack Lightsail provisioning (`us-west-2`, `eu-central-1`) |
| `scripts/deploy-node.sh` | Bash + Docker | Deploys `iroh-relay`, BBR/UDP tuning, `tc` 50 Mbit/s cap, and 900 GB/mo cutoff watchdog |
| `scripts/deploy-metrics-agent.sh` | Bash + systemd | Cross-builds path-remapped `atlify-metrics-agent` and installs hardened systemd service |
| `scripts/status.sh` | Bash | SSH fleet inspection (TLS expiry, container RSS/CPU, Prometheus counters, egress quota) |

## Quickstart

```bash
# Check Rust crates locally
mbx check --manifest-path metrics-agent/Cargo.toml
mbx check --manifest-path smoke-test/Cargo.toml

# Run live end-to-end relayed QUIC smoke test
ATLIFY_RELAY_TOKEN="<token>" cargo run --manifest-path smoke-test/Cargo.toml -- --verify-auth
```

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
- **Flat cost:** `$10/mo` total across Oregon and Frankfurt; telemetry runs on Always-Free DynamoDB and Vercel Hobby.

## License

Apache-2.0. See [LICENSE](./LICENSE).
