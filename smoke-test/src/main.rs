use anyhow::{Context, Result, bail};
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
        let inc = accept_ep.accept().await.context("server stopped")?;
        let conn = inc.await?;
        let (mut send, mut recv) = conn.accept_bi().await?;
        let ping = recv.read_to_end(64 * 1024).await?;
        send.write_all(&ping).await?;
        send.finish()?;

        let (mut send, mut recv) = conn.accept_bi().await?;
        let req = recv.read_to_end(64).await?;
        let mut remaining: usize = std::str::from_utf8(&req)?.parse()?;
        anyhow::ensure!(remaining == payload_bytes, "unexpected transfer size");
        let chunk = vec![0x5Au8; 64 * 1024];
        while remaining > 0 {
            let count = remaining.min(chunk.len());
            send.write_all(&chunk[..count]).await?;
            remaining -= count;
        }
        send.finish()?;
        conn.closed().await;
        Ok::<_, anyhow::Error>(())
    });

    let relay_only_addr =
        EndpointAddr::from_parts(server_id, [TransportAddr::Relay(relay_url.clone())]);

    let t_conn = Instant::now();
    let conn = tokio::time::timeout(
        Duration::from_secs(15),
        client.connect(relay_only_addr, ALPN),
    )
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
    anyhow::ensure!(pong == ping, "echo mismatch");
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
    anyhow::ensure!(received == payload_bytes, "bulk payload mismatch");
    let mb_per_sec = (payload_bytes as f64 / (1024.0 * 1024.0)) / bulk_secs;

    println!(
        "{label:<22} | relay={relay_url} | handshake={handshake_ms:6.1}ms | 1KB_rtt={rtt_ms:5.1}ms | {:.1}MB_photo={bulk_secs:.2}s ({mb_per_sec:.2} MB/s)",
        payload_bytes as f64 / (1024.0 * 1024.0)
    );

    conn.close(0u32.into(), b"done");
    let joined = tokio::time::timeout(Duration::from_secs(3), accept_task)
        .await
        .context("server shutdown timed out")?;
    joined.context("server task failed")??;
    client.close().await;
    server.close().await;
    Ok(())
}

fn probe_token(raw: Option<String>, verify_auth: bool) -> Result<Option<String>> {
    let token = raw.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
    if verify_auth && token.is_none() {
        bail!("--verify-auth requires ATLIFY_RELAY_TOKEN for the authenticated checks");
    }
    Ok(token)
}

#[tokio::main]
async fn main() -> Result<()> {
    let bench = std::env::args().any(|a| a == "--bench");
    let verify_auth = std::env::args().any(|a| a == "--verify-auth");
    let token = probe_token(std::env::var("ATLIFY_RELAY_TOKEN").ok(), verify_auth)?;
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
        bench || verify_auth,
    )
    .await?;
    bench_relay(
        "atlify-eu-central",
        relay_mode_for(eu_url, token.as_deref()),
        payload_bytes,
        bench || verify_auth,
    )
    .await?;
    if bench {
        bench_relay("n0-public-default", RelayMode::Default, payload_bytes, true).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verification_requires_credentials_before_network_access() {
        assert!(probe_token(None, true).is_err());
        assert!(probe_token(Some(" \n\t".into()), true).is_err());
        assert_eq!(probe_token(None, false).unwrap(), None);
        assert_eq!(
            probe_token(Some(" test \n".into()), true)
                .unwrap()
                .as_deref(),
            Some("test")
        );
    }

    #[test]
    fn unauthenticated_probe_does_not_inherit_the_authenticated_config() {
        let url: RelayUrl = "https://relay.example".parse().unwrap();
        for token in [Some("demo"), None] {
            let RelayMode::Custom(map) = relay_mode_for(url.clone(), token) else {
                panic!("expected one custom relay")
            };
            assert_eq!(map.get(&url).unwrap().auth_token.is_some(), token.is_some());
        }
    }
}
