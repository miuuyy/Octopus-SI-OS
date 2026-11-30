use crate::connect_policy::TargetCheckedTcpConnector;
use crate::rustls_provider::ensure_rustls_crypto_provider;
use crate::state::NetworkProxyState;
use rama_core::Layer;
use rama_core::Service;
use rama_core::error::ErrorExt as _;
use rama_core::error::extra::OpaqueError;
use rama_core::extensions::ExtensionsRef;
use rama_core::rt::Executor;
use rama_core::service::BoxService;
use rama_http::Body;
use rama_http::Request;
use rama_http::Response;
use rama_http::layer::version_adapter::RequestVersionAdapter;
use rama_http_backend::client::HttpClientService;
use rama_http_backend::client::HttpConnector;
use rama_http_backend::client::proxy::layer::HttpProxyConnector;
use rama_net::AuthorityInputExt;
use rama_net::Protocol;
use rama_net::ProtocolInputExt;
use rama_net::address::Host;
use rama_net::address::HostWithPort;
use rama_net::address::ProxyAddress;
use rama_net::client::ConnectionError;
use rama_net::client::ConnectorTarget;
use rama_net::client::EstablishedClientConnection;
use rama_net::client::ProxyRoute;
use rama_tls::client::TlsClientConfig;
use rama_tls_rustls::client::TlsConnectorLayer;
use std::sync::Arc;
use std::time::Instant;
use tracing::info;
use tracing::warn;

#[cfg(target_os = "macos")]
use rama_unix::client::UnixConnector;

#[derive(Clone, Default)]
struct ProxyConfig {
    http: Option<ProxyAddress>,
    https: Option<ProxyAddress>,
    all: Option<ProxyAddress>,
}

impl ProxyConfig {
    fn from_env() -> Self {
        let http = read_proxy_env(&["HTTP_PROXY", "http_proxy"]);
        let https = read_proxy_env(&["HTTPS_PROXY", "https_proxy"]);
        let all = read_proxy_env(&["ALL_PROXY", "all_proxy"]);
        Self { http, https, all }
    }

    fn proxy_for_protocol(&self, is_secure: bool) -> Option<ProxyAddress> {
        if is_secure {
            self.https
                .clone()
                .or_else(|| self.http.clone())
                .or_else(|| self.all.clone())
        } else {
            self.http.clone().or_else(|| self.all.clone())
        }
    }
}

fn read_proxy_env(keys: &[&str]) -> Option<ProxyAddress> {
    for key in keys {
        let Ok(value) = std::env::var(key) else {
            continue;
        };
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        match ProxyAddress::try_from(value) {
            Ok(proxy) => {
                if proxy
                    .protocol
                    .as_ref()
                    .map(rama_net::Protocol::is_http)
                    .unwrap_or(true)
                {
                    return Some(proxy);
                }
                warn!("ignoring {key}: non-http proxy protocol");
            }
            Err(err) => {
                warn!("ignoring {key}: invalid proxy address ({err})");
            }
        }
    }
    None
}

pub(crate) fn proxy_for_connect() -> Option<ProxyAddress> {
    ProxyConfig::from_env().proxy_for_protocol(true)
}

pub(crate) fn request_target(req: &Request) -> Option<HostWithPort> {
    req.authority()
        .filter(|authority| matches!(authority.host, Host::Name(_) | Host::Address(_)))
        .map(|authority| {
            authority.into_host_with_port_or(
                req.protocol_default_port()
                    .unwrap_or(Protocol::HTTP_DEFAULT_PORT),
            )
        })
}

#[derive(Clone)]
pub(crate) struct UpstreamClient {
    connector: BoxService<
        Request<Body>,
        EstablishedClientConnection<HttpClientService<Body>, Request<Body>>,
        ConnectionError,
    >,
    proxy_config: ProxyConfig,
}

impl UpstreamClient {
    pub(crate) fn direct(state: Arc<NetworkProxyState>) -> Self {
        Self::new(
            ProxyConfig::default(),
            TargetCheckedTcpConnector::new(state),
        )
    }

    pub(crate) fn from_env_proxy(state: Arc<NetworkProxyState>) -> Self {
        Self::new(
            ProxyConfig::from_env(),
            TargetCheckedTcpConnector::new(state),
        )
    }

    pub(crate) fn direct_with_allow_local_binding(allow_local_binding: bool) -> Self {
        Self::new(
            ProxyConfig::default(),
            TargetCheckedTcpConnector::from_allow_local_binding(allow_local_binding),
        )
    }

    pub(crate) fn from_env_proxy_with_allow_local_binding(allow_local_binding: bool) -> Self {
        Self::new(
            ProxyConfig::from_env(),
            TargetCheckedTcpConnector::from_allow_local_binding(allow_local_binding),
        )
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn unix_socket(path: &str) -> Self {
        let connector = build_unix_connector(path);
        Self {
            connector,
            proxy_config: ProxyConfig::default(),
        }
    }

    fn new(proxy_config: ProxyConfig, transport: TargetCheckedTcpConnector) -> Self {
        let connector = build_http_connector(transport);
        Self {
            connector,
            proxy_config,
        }
    }
}

impl Service<Request<Body>> for UpstreamClient {
    type Output = Response;
    type Error = OpaqueError;

    async fn serve(&self, req: Request<Body>) -> Result<Self::Output, Self::Error> {
        let authority = if let Some(target) = request_target(&req) {
            let authority = target.to_string();
            req.extensions().insert(ConnectorTarget(target));
            authority
        } else {
            "<unknown>".to_string()
        };
        let proxy = self
            .proxy_config
            .proxy_for_protocol(req.protocol().is_some_and(Protocol::is_secure));
        match proxy.as_ref() {
            Some(proxy) => info!(
                "HTTP upstream route selected (target={authority}, route=upstream_proxy, proxy={})",
                proxy.address
            ),
            None => info!("HTTP upstream route selected (target={authority}, route=direct)"),
        }
        req.extensions()
            .insert(proxy.map_or(ProxyRoute::Direct, ProxyRoute::Proxy));

        let uri = req.uri().clone();
        let connect_started_at = Instant::now();
        let EstablishedClientConnection {
            input: req,
            conn: http_connection,
        } = match self.connector.serve(req).await {
            Ok(connection) => {
                info!(
                    "HTTP upstream connection established (target={authority}, elapsed_ms={})",
                    connect_started_at.elapsed().as_millis()
                );
                connection
            }
            Err(err) => {
                warn!(
                    "HTTP upstream connection failed (target={authority}, elapsed_ms={})",
                    connect_started_at.elapsed().as_millis()
                );
                return Err(err.into_opaque_error());
            }
        };

        req.extensions().extend(http_connection.extensions());

        let request_started_at = Instant::now();
        match http_connection.serve(req).await {
            Ok(resp) => {
                info!(
                    "HTTP upstream response headers received (target={authority}, elapsed_ms={})",
                    request_started_at.elapsed().as_millis()
                );
                Ok(resp)
            }
            Err(err) => {
                warn!(
                    "HTTP upstream response headers failed (target={authority}, elapsed_ms={})",
                    request_started_at.elapsed().as_millis()
                );
                Err(err
                    .context(format!("http request failure for uri: {uri}"))
                    .into_opaque_error())
            }
        }
    }
}

fn build_http_connector(
    transport: TargetCheckedTcpConnector,
) -> BoxService<
    Request<Body>,
    EstablishedClientConnection<HttpClientService<Body>, Request<Body>>,
    ConnectionError,
> {
    ensure_rustls_crypto_provider();
    let transport = TlsConnectorLayer::tunnel(None)
        .with_base_config(
            TlsClientConfig::new()
                .with_alpn_http_1()
                .with_webpki_roots(),
        )
        .into_layer(transport);
    let proxy = HttpProxyConnector::optional(transport);
    let tls = TlsConnectorLayer::auto()
        .with_base_config(
            TlsClientConfig::new()
                .with_alpn_http_auto()
                .with_webpki_roots(),
        )
        .into_layer(proxy);
    let tls = RequestVersionAdapter::new(tls);
    let connector = HttpConnector::new(tls, Executor::default());
    connector.boxed()
}

#[cfg(target_os = "macos")]
fn build_unix_connector(
    path: &str,
) -> BoxService<
    Request<Body>,
    EstablishedClientConnection<HttpClientService<Body>, Request<Body>>,
    ConnectionError,
> {
    let transport = UnixConnector::fixed(path);
    let connector = HttpConnector::new(transport, Executor::default());
    connector.boxed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rama_crypto::cert::GeneratedServerAuthConfig;
    use rama_crypto::cert::generate_server_auth;
    use rama_http::StatusCode;
    use rama_tls::client::TlsServerTrust;
    use rama_tls_rustls::dep::tokio_rustls::TlsAcceptor;
    use std::net::IpAddr;
    use std::net::Ipv4Addr;
    use std::time::Duration;
    use tokio::io::AsyncBufReadExt;
    use tokio::io::AsyncWriteExt;
    use tokio::io::BufReader;
    use tokio::net::TcpListener;
    use tokio::time::timeout;

    #[tokio::test]
    async fn plain_http_uses_only_the_selected_proxy_route() {
        let origin = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let proxy = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let target = format!(
            "http://{}/fixture?state=ready",
            origin.local_addr().unwrap()
        );
        let proxy_url = format!("http://{}", proxy.local_addr().unwrap());
        let client = UpstreamClient::new(
            ProxyConfig {
                http: Some(ProxyAddress::try_from(proxy_url.as_str()).unwrap()),
                ..ProxyConfig::default()
            },
            TargetCheckedTcpConnector::from_allow_local_binding(true),
        );
        let request_line = format!("GET {target} HTTP/1.1\r\n");
        let proxy_task = tokio::spawn(async move {
            let (stream, _) = proxy.accept().await.unwrap();
            let mut stream = BufReader::new(stream);
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            assert_eq!(line, request_line);
            loop {
                line.clear();
                assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
            }
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
        });
        let request = || {
            Request::builder()
                .uri(target.as_str())
                .body(Body::empty())
                .unwrap()
        };

        timeout(Duration::from_secs(5), async {
            let response = client.serve(request()).await.unwrap();
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
            proxy_task.await.unwrap();
            assert!(client.serve(request()).await.is_err());
        })
        .await
        .expect("selected proxy should respond or return its connection error");

        assert!(
            timeout(Duration::from_millis(25), origin.accept())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn https_upstream_proxy_requires_a_trusted_certificate() {
        let target = "http://127.0.0.1:9/fixture?state=ready";
        let proxy = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let proxy_url = format!("https://{}", proxy.local_addr().unwrap());
        let client = UpstreamClient::new(
            ProxyConfig {
                http: Some(ProxyAddress::try_from(proxy_url.as_str()).unwrap()),
                ..ProxyConfig::default()
            },
            TargetCheckedTcpConnector::from_allow_local_binding(false),
        );
        let certificate_config =
            GeneratedServerAuthConfig::generated_ca_for(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let (certificates, key) = generate_server_auth(certificate_config).unwrap();
        let trust = TlsServerTrust::webpki_roots()
            .try_with_additional_anchors([certificates.last().unwrap().clone()])
            .unwrap();
        let mut server_config = rustls::ServerConfig::builder()
            .with_no_client_auth()
            .with_single_cert(certificates, key)
            .unwrap();
        server_config.alpn_protocols = vec![b"http/1.1".to_vec()];
        let acceptor = TlsAcceptor::from(Arc::new(server_config));
        let proxy_task = tokio::spawn(async move {
            let (stream, _) = proxy.accept().await.unwrap();
            assert!(acceptor.accept(stream).await.is_err());

            let (stream, _) = proxy.accept().await.unwrap();
            let mut stream = BufReader::new(acceptor.accept(stream).await.unwrap());
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            assert_eq!(line, format!("GET {target} HTTP/1.1\r\n"));
            loop {
                line.clear();
                assert_ne!(stream.read_line(&mut line).await.unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
            }
            stream
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .await
                .unwrap();
        });
        let request = || Request::builder().uri(target).body(Body::empty()).unwrap();

        timeout(Duration::from_secs(5), async {
            assert!(client.serve(request()).await.is_err());

            let trusted_request = request();
            trusted_request.extensions().insert(trust);
            let response = client.serve(trusted_request).await.unwrap();
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
            proxy_task.await.unwrap();
        })
        .await
        .expect("HTTPS proxy requests should finish before timeout");
    }
}
