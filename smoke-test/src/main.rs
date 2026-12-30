use anyhow::{Context, Result};
use iroh::endpoint::presets;
use iroh::{Endpoint, EndpointAddr, RelayMap, RelayMode, RelayUrl, TransportAddr};
use std::time::{Duration, Instant};

const ALPN: &[u8] = b"atlify-iroh-smoke/1";

async fn test_relay(url_str: &str) -> Result<()> {
    let url: RelayUrl = url_str.parse().context("parse relay url")?;
    let map = RelayMap::from_iter([url.clone()]);

    let server = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Custom(map.clone()))
        .alpns(vec![ALPN.to_vec()])
        .bind()
        .await
        .context("bind server endpoint")?;

    let client = Endpoint::builder(presets::Minimal)
        .relay_mode(RelayMode::Custom(map))
        .bind()
        .await
        .context("bind client endpoint")?;

    // Wait for both endpoints to come online on the relay
    tokio::time::timeout(Duration::from_secs(15), server.online())
        .await
        .context("server.online() timed out")?;
    tokio::time::timeout(Duration::from_secs(15), client.online())
        .await
        .context("client.online() timed out")?;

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
                    let _ = conn.closed().await;
                }
            }
        }
    });

    // Dial STRICTLY via the relay address (no direct IP candidates) to prove relay data forwarding works.
    let relay_only_addr = EndpointAddr::from_parts(server_id, [TransportAddr::Relay(url)]);
    let t0 = Instant::now();
    let conn = tokio::time::timeout(Duration::from_secs(15), client.connect(relay_only_addr, ALPN))
        .await
        .context("connect timed out")?
        .context("connect failed")?;

    let (mut send, mut recv) = conn.open_bi().await?;
    let payload = vec![0xABu8; 16 * 1024];
    send.write_all(&payload).await?;
    send.finish()?;
    let echoed = recv.read_to_end(64 * 1024).await?;
    let elapsed = t0.elapsed();

    assert_eq!(echoed, payload, "echoed payload mismatch");
    println!(
        "PASS {url_str} — 16 KB relayed QUIC echo succeeded in {:.1} ms",
        elapsed.as_secs_f64() * 1000.0
    );

    conn.close(0u32.into(), b"done");
    let _ = tokio::time::timeout(Duration::from_secs(3), accept_task).await;
    client.close().await;
    server.close().await;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let urls = [
        "https://relay-us-west.atlify.com",
        "https://relay-eu-central.atlify.com",
    ];
    for u in urls {
        test_relay(u).await.with_context(|| format!("relay failed: {u}"))?;
    }
    Ok(())
}
