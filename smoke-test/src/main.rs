use anyhow::{bail, Context, Result};
use iroh::endpoint::presets;
use iroh::{Endpoint, EndpointAddr, RelayConfig, RelayMap, RelayMode, RelayUrl, TransportAddr};
use std::time::{Duration, Instant};

const ALPN: &[u8] = b"atlify-iroh-smoke/1";

fn relay_mode_for(url: RelayUrl, token: Option<&str>) -> RelayMode {
    let mut cfg = RelayConfig::new(url, None);
    if let Some(t) = token.filter(|s| !s.is_empty()) {
        cfg = cfg.with_auth_token(t);
    }
    RelayMode::Custom(RelayMap::from_iter([cfg]))
}

async fn verify_unauthenticated_rejected(label: &str, url: RelayUrl) -> Result<()> {
    let ep = Endpoint::builder(presets::Minimal)
        .clear_ip_transports()
        .relay_mode(relay_mode_for(url.clone(), None))
        .bind()
        .await
        .context("bind unauthenticated probe")?;

    let res = tokio::time::timeout(Duration::from_secs(4), ep.online()).await;
    ep.close().await;
    if res.is_ok() {
        bail!("{label} ({url}) admitted an unauthenticated client!");
    }
    println!("{label:<22} | unauth=REJECTED (expected)");
    Ok(())
}

async fn bench_relay(
    label: &str,
    relay_mode: RelayMode,
    payload_bytes: usize,
    force_relay: bool,
) -> Result<()> {
    let mut sb = Endpoint::builder(presets::Minimal)
        .relay_mode(relay_mode.clone())
        .alpns(vec![ALPN.to_vec()]);
    let mut cb = Endpoint::builder(presets::Minimal).relay_mode(relay_mode);
    if force_relay {
        sb = sb.clear_ip_transports();
        cb = cb.clear_ip_transports();
    }
    let server = sb.bind().await.context("bind server endpoint")?;
    let client = cb.bind().await.context("bind client endpoint")?;

    tokio::time::timeout(Duration::from_secs(15), server.online())
        .await
        .context("server.online() timed out")?;
    tokio::time::timeout(Duration::from_secs(15), client.online())
        .await
        .context("client.online() timed out")?;

    let relay_url = server
        .addr()
        .relay_urls()
        .next()
        .cloned()
        .context("server has no home relay url")?;

    let server_id = server.id();
    let accept_ep = server.clone();
    let accept_task = tokio::spawn(async move {
        if let Some(inc) = accept_ep.accept().await {
            if let Ok(conn) = inc.await {
                if let Ok((mut send, mut recv)) = conn.accept_bi().await {
                    if let Ok(data) = recv.read_to_end(64 * 1024).await {
                        let _ = send.write_all(&data).await;
                        let _ = send.finish();
                    }
                }
                if let Ok((mut send, mut recv)) = conn.accept_bi().await {
                    if let Ok(req) = recv.read_to_end(64).await {
                        let n = std::str::from_utf8(&req)
                            .ok()
                            .and_then(|s| s.parse::<usize>().ok())
                            .unwrap_or(0);
                        let chunk = vec![0x5Au8; 64 * 1024];
                        let mut rem = n;
                        while rem > 0 {
                            let to_send = rem.min(chunk.len());
                            if send.write_all(&chunk[..to_send]).await.is_err() {
                                break;
                            }
                            rem -= to_send;
                        }
                        let _ = send.finish();
                    }
                    let _ = conn.closed().await;
                }
            }
        }
    });

    let relay_only_addr =
        EndpointAddr::from_parts(server_id, [TransportAddr::Relay(relay_url.clone())]);

    let t_conn = Instant::now();
    let conn = tokio::time::timeout(Duration::from_secs(15), client.connect(relay_only_addr, ALPN))
        .await
        .context("connect timed out")?
        .context("connect failed")?;
    let handshake_ms = t_conn.elapsed().as_secs_f64() * 1000.0;

    let t_rtt = Instant::now();
    let (mut s1, mut r1) = conn.open_bi().await?;
    let ping = vec![0xABu8; 1024];
    s1.write_all(&ping).await?;
    s1.finish()?;
    let pong = r1.read_to_end(64 * 1024).await?;
    assert_eq!(pong, ping);
    let rtt_ms = t_rtt.elapsed().as_secs_f64() * 1000.0;

    let t_bulk = Instant::now();
    let (mut s2, mut r2) = conn.open_bi().await?;
    s2.write_all(payload_bytes.to_string().as_bytes()).await?;
    s2.finish()?;
    let mut received = 0usize;
    let mut buf = vec![0u8; 64 * 1024];
    while let Some(n) = r2.read(&mut buf).await? {
        received += n;
    }
    let bulk_secs = t_bulk.elapsed().as_secs_f64();
    assert_eq!(received, payload_bytes, "bulk payload mismatch");
    let mb_per_sec = (payload_bytes as f64 / (1024.0 * 1024.0)) / bulk_secs;

    println!(
        "{label:<22} | relay={relay_url} | handshake={handshake_ms:6.1}ms | 1KB_rtt={rtt_ms:5.1}ms | {:.1}MB_photo={bulk_secs:.2}s ({mb_per_sec:.2} MB/s)",
        payload_bytes as f64 / (1024.0 * 1024.0)
    );

    conn.close(0u32.into(), b"done");
    let _ = tokio::time::timeout(Duration::from_secs(3), accept_task).await;
    client.close().await;
    server.close().await;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let bench = std::env::args().any(|a| a == "--bench");
    let verify_auth = std::env::args().any(|a| a == "--verify-auth");
    let token = std::env::var("ATLIFY_RELAY_TOKEN")
        .ok()
        .filter(|s| !s.trim().is_empty());
    let payload_bytes = if bench { 4 * 1024 * 1024 } else { 16 * 1024 };

    let us_url: RelayUrl = "https://relay-us-west.atlify.com".parse()?;
    let eu_url: RelayUrl = "https://relay-eu-central.atlify.com".parse()?;

    if verify_auth {
        verify_unauthenticated_rejected("atlify-us-west", us_url.clone()).await?;
        verify_unauthenticated_rejected("atlify-eu-central", eu_url.clone()).await?;
    }

    bench_relay(
        "atlify-us-west",
        relay_mode_for(us_url, token.as_deref()),
        payload_bytes,
        bench,
    )
    .await?;
    bench_relay(
        "atlify-eu-central",
        relay_mode_for(eu_url, token.as_deref()),
        payload_bytes,
        bench,
    )
    .await?;
    if bench {
        bench_relay("n0-public-default", RelayMode::Default, payload_bytes, true).await?;
    }
    Ok(())
}
