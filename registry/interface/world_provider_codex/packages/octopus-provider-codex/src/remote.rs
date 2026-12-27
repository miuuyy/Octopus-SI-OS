use std::collections::HashMap;
use std::collections::VecDeque;
use std::io::Error as IoError;
use std::io::ErrorKind;
use std::io::Result as IoResult;
use std::time::Duration;

use crate::AppServerEvent;
use crate::RequestResult;
use crate::SHUTDOWN_TIMEOUT;
use crate::TypedRequestError;
use crate::request_method_name;
use crate::uds::UnixStream;
use futures::SinkExt;
use futures::StreamExt;
use octopus_appserver_proto::ClientInfo;
use octopus_appserver_proto::ClientNotification;
use octopus_appserver_proto::ClientRequest;
use octopus_appserver_proto::InitializeCapabilities;
use octopus_appserver_proto::InitializeParams;
use octopus_appserver_proto::JSONRPCError;
use octopus_appserver_proto::JSONRPCErrorError;
use octopus_appserver_proto::JSONRPCMessage;
use octopus_appserver_proto::JSONRPCNotification;
use octopus_appserver_proto::JSONRPCRequest;
use octopus_appserver_proto::JSONRPCResponse;
use octopus_appserver_proto::RequestId;
use octopus_appserver_proto::Result as JsonRpcResult;
use octopus_appserver_proto::ServerRequest;
use octopus_login::ensure_rustls_crypto_provider;
use octopus_util_abspath::AbsolutePathBuf;
use serde::de::DeserializeOwned;
use tokio::io::AsyncRead;
use tokio::io::AsyncWrite;
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::sync::oneshot;
use tokio::time::timeout;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::client_async_with_config;
use tokio_tungstenite::connect_async_with_config;
use tokio_tungstenite::tungstenite::Error as TungsteniteError;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::http::header::AUTHORIZATION;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tracing::warn;
use url::Url;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(10);
const REMOTE_APP_SERVER_MAX_WEBSOCKET_MESSAGE_SIZE: usize = 128 << 20;
const UDS_WEBSOCKET_HANDSHAKE_URL: &str = "ws://localhost/rpc";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemoteAppServerEndpoint {
    WebSocket {
        websocket_url: String,
        auth_token: Option<String>,
    },
    UnixSocket {
        socket_path: AbsolutePathBuf,
    },
}

#[derive(Debug, Clone)]
pub struct RemoteAppServerConnectArgs {
    pub endpoint: RemoteAppServerEndpoint,
    pub client_name: String,
    pub client_version: String,
    pub experimental_api: bool,
    pub mcp_server_openai_form_elicitation: bool,
    pub opt_out_notification_methods: Vec<String>,
    pub channel_capacity: usize,
}
impl RemoteAppServerConnectArgs {
    pub(crate) fn initialize_params(&self) -> InitializeParams {
        let capabilities = InitializeCapabilities {
            experimental_api: self.experimental_api,
            request_attestation: false,
            opt_out_notification_methods: if self.opt_out_notification_methods.is_empty() {
                None
            } else {
                Some(self.opt_out_notification_methods.clone())
            },
            mcp_server_openai_form_elicitation: self.mcp_server_openai_form_elicitation,
        };

        InitializeParams {
            client_info: ClientInfo {
                name: self.client_name.clone(),
                title: None,
                version: self.client_version.clone(),
            },
            capabilities: Some(capabilities),
        }
    }
}

pub(crate) fn websocket_url_supports_auth_token(url: &Url) -> bool {
    match (url.scheme(), url.host()) {
        ("wss", Some(_)) => true,
        ("ws", Some(url::Host::Domain(domain))) => domain.eq_ignore_ascii_case("localhost"),
        ("ws", Some(url::Host::Ipv4(addr))) => addr.is_loopback(),
        ("ws", Some(url::Host::Ipv6(addr))) => addr.is_loopback(),
        _ => false,
    }
}

pub(crate) enum RpcClientCommand<Req> {
    Request {
        request_id: RequestId,
        payload: Req,
        response_tx: oneshot::Sender<IoResult<RequestResult>>,
    },
    Notify {
        notification: ClientNotification,
        response_tx: oneshot::Sender<IoResult<()>>,
    },
    ResolveServerRequest {
        request_id: RequestId,
        result: JsonRpcResult,
        response_tx: oneshot::Sender<IoResult<()>>,
    },
    RejectServerRequest {
        request_id: RequestId,
        error: JSONRPCErrorError,
        response_tx: oneshot::Sender<IoResult<()>>,
    },
    Shutdown {
        response_tx: oneshot::Sender<IoResult<()>>,
    },
}

pub(crate) trait RpcTransport: Send + 'static {
    type RequestPayload: Send + 'static;

    fn kind(&self) -> &'static str;
    fn endpoint(&self) -> &str;
    fn write_request(
        &mut self,
        payload: Self::RequestPayload,
    ) -> impl std::future::Future<Output = IoResult<()>> + Send;
    fn write_message(
        &mut self,
        message: JSONRPCMessage,
    ) -> impl std::future::Future<Output = IoResult<()>> + Send;
    fn next_message(
        &mut self,
    ) -> impl std::future::Future<Output = Result<Option<String>, (ErrorKind, String)>> + Send;
    fn close(&mut self) -> impl std::future::Future<Output = IoResult<()>> + Send;

    fn observe_notification(
        &mut self,
        _event: &AppServerEvent,
    ) -> Result<(), (ErrorKind, String)> {
        Ok(())
    }

    fn handle_server_request(
        &mut self,
        request: ServerRequest,
    ) -> impl std::future::Future<Output = Result<Option<ServerRequest>, (ErrorKind, String)>> + Send
    {
        async move { Ok(Some(request)) }
    }

    fn cleanup(&mut self) -> impl std::future::Future<Output = ()> + Send {
        async {}
    }
}

pub(crate) struct RpcClientCore<Req> {
    command_tx: mpsc::Sender<RpcClientCommand<Req>>,
    event_rx: crate::AppServerEventReceiver,
    pending_events: VecDeque<AppServerEvent>,
    server_version: Option<String>,
    codex_home: Option<String>,
    worker_handle: tokio::task::JoinHandle<()>,
    label: &'static str,
}

pub(crate) struct RpcRequestHandleCore<Req> {
    command_tx: mpsc::Sender<RpcClientCommand<Req>>,
    label: &'static str,
}

impl<Req> Clone for RpcRequestHandleCore<Req> {
    fn clone(&self) -> Self {
        Self {
            command_tx: self.command_tx.clone(),
            label: self.label,
        }
    }
}

impl<Req> RpcClientCore<Req> {
    pub(crate) fn new(
        command_tx: mpsc::Sender<RpcClientCommand<Req>>,
        event_rx: crate::AppServerEventReceiver,
        pending_events: Vec<AppServerEvent>,
        server_version: Option<String>,
        codex_home: Option<String>,
        worker_handle: tokio::task::JoinHandle<()>,
        label: &'static str,
    ) -> Self {
        Self {
            command_tx,
            event_rx,
            pending_events: pending_events.into(),
            server_version,
            codex_home,
            worker_handle,
            label,
        }
    }

    pub(crate) fn server_version(&self) -> Option<&str> {
        self.server_version.as_deref()
    }

    pub(crate) fn codex_home(&self) -> Option<&str> {
        self.codex_home.as_deref()
    }

    pub(crate) fn request_handle(&self) -> RpcRequestHandleCore<Req> {
        RpcRequestHandleCore {
            command_tx: self.command_tx.clone(),
            label: self.label,
        }
    }

    fn channel_closed(&self, which: &str) -> IoError {
        IoError::new(
            ErrorKind::BrokenPipe,
            format!("{} app-server {which} channel is closed", self.label),
        )
    }

    pub(crate) async fn notify(&self, notification: ClientNotification) -> IoResult<()> {
        let (response_tx, response_rx) = oneshot::channel();
        self.command_tx
            .send(RpcClientCommand::Notify {
                notification,
                response_tx,
            })
            .await
            .map_err(|_| self.channel_closed("worker"))?;
        response_rx
            .await
            .map_err(|_| self.channel_closed("notify"))?
    }

    pub(crate) async fn resolve_server_request(
        &self,
        request_id: RequestId,
        result: JsonRpcResult,
    ) -> IoResult<()> {
        let (response_tx, response_rx) = oneshot::channel();
        self.command_tx
            .send(RpcClientCommand::ResolveServerRequest {
                request_id,
                result,
                response_tx,
            })
            .await
            .map_err(|_| self.channel_closed("worker"))?;
        response_rx
            .await
            .map_err(|_| self.channel_closed("resolve"))?
    }

    pub(crate) async fn reject_server_request(
        &self,
        request_id: RequestId,
        error: JSONRPCErrorError,
    ) -> IoResult<()> {
        let (response_tx, response_rx) = oneshot::channel();
        self.command_tx
            .send(RpcClientCommand::RejectServerRequest {
                request_id,
                error,
                response_tx,
            })
            .await
            .map_err(|_| self.channel_closed("worker"))?;
        response_rx
            .await
            .map_err(|_| self.channel_closed("reject"))?
    }

    pub(crate) async fn next_event(&mut self) -> Option<AppServerEvent> {
        if let Some(event) = self.pending_events.pop_front() {
            return Some(event);
        }
        self.event_rx.recv().await
    }

    pub(crate) fn take_ready_events(&mut self) -> Vec<AppServerEvent> {
        let mut events: Vec<_> = self.pending_events.drain(..).collect();
        while let Ok(event) = self.event_rx.try_recv() {
            events.push(event);
        }
        events
    }

    pub(crate) fn restore_ready_events(&mut self, events: Vec<AppServerEvent>) {
        for event in events.into_iter().rev() {
            self.pending_events.push_front(event);
        }
    }

    pub(crate) fn event_arrivals(&self) -> tokio::sync::watch::Receiver<u64> {
        self.event_rx.arrivals()
    }

    pub(crate) async fn shutdown(self, strict_worker_timeout: bool) -> IoResult<()> {
        let Self {
            command_tx,
            event_rx,
            pending_events: _pending_events,
            server_version: _server_version,
            codex_home: _codex_home,
            mut worker_handle,
            label,
        } = self;
        let (response_tx, response_rx) = oneshot::channel();
        let close_result = match timeout(
            SHUTDOWN_TIMEOUT,
            command_tx.send(RpcClientCommand::Shutdown { response_tx }),
        )
        .await
        {
            Ok(Ok(())) => match timeout(SHUTDOWN_TIMEOUT, response_rx).await {
                Ok(Ok(result)) => Some(result),
                Ok(Err(_)) => None,
                Err(_) => Some(Err(IoError::new(
                    ErrorKind::TimedOut,
                    format!("timed out waiting for {label} app-server shutdown response"),
                ))),
            },
            Ok(Err(_)) => None,
            Err(_) => Some(Err(IoError::new(
                ErrorKind::TimedOut,
                format!("timed out queuing {label} app-server shutdown command"),
            ))),
        };
        let worker_result = match timeout(SHUTDOWN_TIMEOUT, &mut worker_handle).await {
            Ok(result) => result.map_err(|err| {
                IoError::other(format!("{label} app-server shutdown worker failed: {err}"))
            }),
            Err(_) => {
                worker_handle.abort();
                match worker_handle.await {
                    Err(err) if err.is_panic() => Err(IoError::other(format!(
                        "{label} app-server shutdown worker failed: {err}"
                    ))),
                    _ if strict_worker_timeout => Err(IoError::new(
                        ErrorKind::TimedOut,
                        format!("timed out joining {label} app-server shutdown worker"),
                    )),
                    _ => Ok(()),
                }
            }
        };
        drop(event_rx);
        match (close_result, worker_result) {
            (Some(Err(close)), Err(worker)) => {
                Err(IoError::new(close.kind(), format!("{close}; {worker}")))
            }
            (Some(Err(close)), Ok(())) => Err(close),
            (_, Err(worker)) => Err(worker),
            (Some(Ok(())), Ok(())) | (None, Ok(())) => Ok(()),
        }
    }
}

impl<Req> RpcRequestHandleCore<Req> {
    pub(crate) async fn send_request(
        &self,
        request_id: RequestId,
        payload: Req,
    ) -> IoResult<RequestResult> {
        let (response_tx, response_rx) = oneshot::channel();
        self.command_tx
            .send(RpcClientCommand::Request {
                request_id,
                payload,
                response_tx,
            })
            .await
            .map_err(|_| {
                IoError::new(
                    ErrorKind::BrokenPipe,
                    format!("{} app-server worker channel is closed", self.label),
                )
            })?;
        response_rx.await.map_err(|_| {
            IoError::new(
                ErrorKind::BrokenPipe,
                format!("{} app-server request channel is closed", self.label),
            )
        })?
    }
}

pub(crate) fn decode_typed_response<T>(
    method: String,
    response: IoResult<RequestResult>,
) -> Result<T, TypedRequestError>
where
    T: DeserializeOwned,
{
    let response = response.map_err(|source| TypedRequestError::Transport {
        method: method.clone(),
        source,
    })?;
    let result = response.map_err(|source| TypedRequestError::Server {
        method: method.clone(),
        source,
    })?;
    serde_json::from_value(result).map_err(|source| TypedRequestError::Deserialize { method, source })
}

pub(crate) async fn initialize_rpc_connection<T: RpcTransport>(
    transport: &mut T,
    params: InitializeParams,
    initialize_timeout: Duration,
) -> IoResult<(Vec<AppServerEvent>, Option<String>, Option<String>)> {
    let initialize_request_id = RequestId::String("initialize".to_string());
    let mut pending_events = Vec::new();
    let mut server_version = None;
    let mut codex_home = None;
    let kind = transport.kind();
    let endpoint = transport.endpoint().to_string();

    transport
        .write_message(JSONRPCMessage::Request(jsonrpc_request_from_client_request(
            ClientRequest::Initialize {
                request_id: initialize_request_id.clone(),
                params,
            },
        )))
        .await?;

    timeout(initialize_timeout, async {
        loop {
            match transport.next_message().await {
                Ok(Some(text)) => {
                    let message = serde_json::from_str::<JSONRPCMessage>(&text).map_err(|err| {
                        IoError::other(format!(
                            "{kind} app-server `{endpoint}` sent invalid initialize message: {err}"
                        ))
                    })?;
                    match message {
                        JSONRPCMessage::Response(response)
                            if response.id == initialize_request_id =>
                        {
                            server_version = response
                                .result
                                .get("userAgent")
                                .and_then(serde_json::Value::as_str)
                                .and_then(|user_agent| {
                                    let (_, rest) = user_agent.split_once('/')?;
                                    rest.split_whitespace().next().map(str::to_string)
                                });
                            codex_home = response
                                .result
                                .get("codexHome")
                                .and_then(serde_json::Value::as_str)
                                .filter(|codex_home| !codex_home.is_empty())
                                .map(str::to_string);
                            break Ok(());
                        }
                        JSONRPCMessage::Error(error) if error.id == initialize_request_id => {
                            break Err(IoError::other(format!(
                                "{kind} app-server `{endpoint}` rejected initialize: {}",
                                error.error.message
                            )));
                        }
                        JSONRPCMessage::Notification(notification) => {
                            pending_events.push(AppServerEvent::from_notification(notification));
                        }
                        JSONRPCMessage::Request(request) => {
                            let request_id = request.id.clone();
                            let method = request.method.clone();
                            match ServerRequest::try_from(request) {
                                Ok(request) => {
                                    pending_events.push(AppServerEvent::ServerRequest(request));
                                }
                                Err(err) => {
                                    warn!(
                                        %err,
                                        method,
                                        kind,
                                        "rejecting unknown app-server request during initialize"
                                    );
                                    transport
                                        .write_message(JSONRPCMessage::Error(JSONRPCError {
                                            error: JSONRPCErrorError {
                                                code: -32601,
                                                message: format!(
                                                    "unsupported {kind} app-server request `{method}`"
                                                ),
                                                data: None,
                                            },
                                            id: request_id,
                                        }))
                                        .await?;
                                }
                            }
                        }
                        JSONRPCMessage::Response(_) | JSONRPCMessage::Error(_) => {}
                    }
                }
                Ok(None) => {
                    break Err(IoError::new(
                        ErrorKind::UnexpectedEof,
                        format!("{kind} app-server `{endpoint}` closed during initialize"),
                    ));
                }
                Err((err_kind, message)) => {
                    break Err(IoError::new(err_kind, message));
                }
            }
        }
    })
    .await
    .map_err(|_| {
        IoError::new(
            ErrorKind::TimedOut,
            format!("timed out waiting for initialize response from `{endpoint}`"),
        )
    })??;

    transport
        .write_message(JSONRPCMessage::Notification(
            jsonrpc_notification_from_client_notification(ClientNotification::Initialized),
        ))
        .await?;

    Ok((pending_events, server_version, codex_home))
}

pub(crate) fn spawn_rpc_worker<T: RpcTransport>(
    mut transport: T,
    channel_capacity: usize,
) -> (
    mpsc::Sender<RpcClientCommand<T::RequestPayload>>,
    crate::AppServerEventReceiver,
    tokio::task::JoinHandle<()>,
) {
    let (command_tx, mut command_rx) =
        mpsc::channel::<RpcClientCommand<T::RequestPayload>>(channel_capacity);
    let (event_tx, event_rx) = crate::app_server_event_channel();
    let kind = transport.kind();
    let endpoint = transport.endpoint().to_string();

    let worker_handle = tokio::spawn(async move {
        let mut pending_requests =
            HashMap::<RequestId, oneshot::Sender<IoResult<RequestResult>>>::new();
        let mut worker_exit_error: Option<(ErrorKind, String)> = None;
        loop {
            tokio::select! {
                command = command_rx.recv() => {
                    let Some(command) = command else {
                        let _ = transport.close().await;
                        break;
                    };
                    match command {
                        RpcClientCommand::Request { request_id, payload, response_tx } => {
                            if pending_requests.contains_key(&request_id) {
                                let _ = response_tx.send(Err(IoError::new(
                                    ErrorKind::InvalidInput,
                                    format!("duplicate {kind} app-server request id `{request_id}`"),
                                )));
                                continue;
                            }
                            pending_requests.insert(request_id.clone(), response_tx);
                            if let Err(err) = transport.write_request(payload).await {
                                let message = format!(
                                    "{kind} app-server `{endpoint}` write failed: {err}"
                                );
                                if let Some(response_tx) = pending_requests.remove(&request_id) {
                                    let _ = response_tx.send(Err(err));
                                }
                                let _ = deliver_event(
                                    &event_tx,
                                    kind,
                                    AppServerEvent::Disconnected {
                                        message: message.clone(),
                                    },
                                );
                                worker_exit_error = Some((ErrorKind::BrokenPipe, message));
                                break;
                            }
                        }
                        RpcClientCommand::Notify { notification, response_tx } => {
                            let result = transport
                                .write_message(JSONRPCMessage::Notification(
                                    jsonrpc_notification_from_client_notification(notification),
                                ))
                                .await;
                            let _ = response_tx.send(result);
                        }
                        RpcClientCommand::ResolveServerRequest {
                            request_id,
                            result,
                            response_tx,
                        } => {
                            let result = transport
                                .write_message(JSONRPCMessage::Response(JSONRPCResponse {
                                    id: request_id,
                                    result,
                                }))
                                .await;
                            let _ = response_tx.send(result);
                        }
                        RpcClientCommand::RejectServerRequest {
                            request_id,
                            error,
                            response_tx,
                        } => {
                            let result = transport
                                .write_message(JSONRPCMessage::Error(JSONRPCError {
                                    error,
                                    id: request_id,
                                }))
                                .await;
                            let _ = response_tx.send(result);
                        }
                        RpcClientCommand::Shutdown { response_tx } => {
                            let close_result = transport.close().await;
                            let _ = response_tx.send(close_result);
                            break;
                        }
                    }
                }
                incoming = transport.next_message() => {
                    match incoming {
                        Ok(Some(text)) => {
                            match serde_json::from_str::<JSONRPCMessage>(&text) {
                                Ok(JSONRPCMessage::Response(response)) => {
                                    if let Some(response_tx) = pending_requests.remove(&response.id) {
                                        let _ = response_tx.send(Ok(Ok(response.result)));
                                    }
                                }
                                Ok(JSONRPCMessage::Error(error)) => {
                                    if let Some(response_tx) = pending_requests.remove(&error.id) {
                                        let _ = response_tx.send(Ok(Err(error.error)));
                                    }
                                }
                                Ok(JSONRPCMessage::Notification(notification)) => {
                                    let event = AppServerEvent::from_notification(notification);
                                    if let Err((err_kind, message)) =
                                        transport.observe_notification(&event)
                                    {
                                        let _ = deliver_event(
                                            &event_tx,
                                            kind,
                                            AppServerEvent::Disconnected {
                                                message: message.clone(),
                                            },
                                        );
                                        worker_exit_error = Some((err_kind, message));
                                        break;
                                    }
                                    if let Err(err) = deliver_event(&event_tx, kind, event) {
                                        warn!(%err, kind, "failed to deliver app-server event");
                                        break;
                                    }
                                }
                                Ok(JSONRPCMessage::Request(request)) => {
                                    let request_id = request.id.clone();
                                    let method = request.method.clone();
                                    match ServerRequest::try_from(request) {
                                        Ok(request) => match transport.handle_server_request(request).await {
                                            Ok(Some(request)) => {
                                                if let Err(err) = deliver_event(
                                                    &event_tx,
                                                    kind,
                                                    AppServerEvent::ServerRequest(request),
                                                ) {
                                                    warn!(%err, kind, "failed to deliver app-server server request");
                                                    break;
                                                }
                                            }
                                            Ok(None) => {}
                                            Err((err_kind, message)) => {
                                                let _ = deliver_event(
                                                    &event_tx,
                                                    kind,
                                                    AppServerEvent::Disconnected {
                                                        message: message.clone(),
                                                    },
                                                );
                                                worker_exit_error = Some((err_kind, message));
                                                break;
                                            }
                                        },
                                        Err(err) => {
                                            warn!(%err, method, kind, "rejecting unknown app-server request");
                                            if let Err(reject_err) = transport
                                                .write_message(JSONRPCMessage::Error(JSONRPCError {
                                                    error: JSONRPCErrorError {
                                                        code: -32601,
                                                        message: format!(
                                                            "unsupported {kind} app-server request `{method}`"
                                                        ),
                                                        data: None,
                                                    },
                                                    id: request_id,
                                                }))
                                                .await
                                            {
                                                let message = format!(
                                                    "{kind} app-server `{endpoint}` write failed: {reject_err}"
                                                );
                                                let _ = deliver_event(
                                                    &event_tx,
                                                    kind,
                                                    AppServerEvent::Disconnected {
                                                        message: message.clone(),
                                                    },
                                                );
                                                worker_exit_error =
                                                    Some((ErrorKind::BrokenPipe, message));
                                                break;
                                            }
                                        }
                                    }
                                }
                                Err(err) => {
                                    let message = format!(
                                        "{kind} app-server `{endpoint}` sent invalid JSON-RPC: {err}"
                                    );
                                    let _ = deliver_event(
                                        &event_tx,
                                        kind,
                                        AppServerEvent::Disconnected {
                                            message: message.clone(),
                                        },
                                    );
                                    worker_exit_error = Some((ErrorKind::InvalidData, message));
                                    break;
                                }
                            }
                        }
                        Ok(None) => {
                            let message = format!(
                                "{kind} app-server `{endpoint}` closed the connection"
                            );
                            let _ = deliver_event(
                                &event_tx,
                                kind,
                                AppServerEvent::Disconnected {
                                    message: message.clone(),
                                },
                            );
                            worker_exit_error = Some((ErrorKind::UnexpectedEof, message));
                            break;
                        }
                        Err((err_kind, message)) => {
                            let _ = deliver_event(
                                &event_tx,
                                kind,
                                AppServerEvent::Disconnected {
                                    message: message.clone(),
                                },
                            );
                            worker_exit_error = Some((err_kind, message));
                            break;
                        }
                    }
                }
            }
        }

        transport.cleanup().await;

        let (err_kind, err_message) = worker_exit_error.unwrap_or_else(|| {
            (
                ErrorKind::BrokenPipe,
                format!("{kind} app-server worker channel is closed"),
            )
        });
        for (_, response_tx) in pending_requests {
            let _ = response_tx.send(Err(IoError::new(err_kind, err_message.clone())));
        }
    });

    (command_tx, event_rx, worker_handle)
}

struct RemoteWebSocketTransport<S> {
    endpoint: String,
    stream: WebSocketStream<S>,
}

impl<S> RpcTransport for RemoteWebSocketTransport<S>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    type RequestPayload = Box<JSONRPCRequest>;

    fn kind(&self) -> &'static str {
        "remote"
    }

    fn endpoint(&self) -> &str {
        &self.endpoint
    }

    async fn write_request(&mut self, payload: Self::RequestPayload) -> IoResult<()> {
        write_jsonrpc_message(
            &mut self.stream,
            JSONRPCMessage::Request(*payload),
            &self.endpoint,
        )
        .await
    }

    async fn write_message(&mut self, message: JSONRPCMessage) -> IoResult<()> {
        write_jsonrpc_message(&mut self.stream, message, &self.endpoint).await
    }

    async fn next_message(&mut self) -> Result<Option<String>, (ErrorKind, String)> {
        loop {
            match self.stream.next().await {
                Some(Ok(Message::Text(text))) => return Ok(Some(text.to_string())),
                Some(Ok(Message::Close(frame))) => {
                    let reason = frame
                        .as_ref()
                        .map(|frame| frame.reason.to_string())
                        .filter(|reason| !reason.is_empty())
                        .unwrap_or_else(|| "connection closed".to_string());
                    return Err((
                        ErrorKind::ConnectionAborted,
                        format!(
                            "remote app server at `{}` disconnected: {reason}",
                            self.endpoint
                        ),
                    ));
                }
                Some(Ok(Message::Binary(_)))
                | Some(Ok(Message::Ping(_)))
                | Some(Ok(Message::Pong(_)))
                | Some(Ok(Message::Frame(_))) => {}
                Some(Err(err)) => {
                    return Err((
                        ErrorKind::InvalidData,
                        format!(
                            "remote app server at `{}` transport failed: {err}",
                            self.endpoint
                        ),
                    ));
                }
                None => return Ok(None),
            }
        }
    }

    async fn close(&mut self) -> IoResult<()> {
        self.stream.close(None).await.or_else(|err| {
            if websocket_close_error_is_already_closed(&err) {
                Ok(())
            } else {
                Err(IoError::other(format!(
                    "failed to close websocket app server `{}`: {err}",
                    self.endpoint
                )))
            }
        })
    }
}

pub struct RemoteAppServerClient {
    core: RpcClientCore<Box<JSONRPCRequest>>,
}

#[derive(Clone)]
pub struct RemoteAppServerRequestHandle {
    core: RpcRequestHandleCore<Box<JSONRPCRequest>>,
}

impl RemoteAppServerClient {
    pub async fn connect(args: RemoteAppServerConnectArgs) -> IoResult<Self> {
        let channel_capacity = args.channel_capacity.max(1);
        let initialize_params = args.initialize_params();
        match args.endpoint {
            RemoteAppServerEndpoint::WebSocket {
                websocket_url,
                auth_token,
            } => {
                let (endpoint, stream) =
                    connect_websocket_endpoint(websocket_url, auth_token).await?;
                Self::connect_with_stream(channel_capacity, endpoint, stream, initialize_params)
                    .await
            }
            RemoteAppServerEndpoint::UnixSocket { socket_path } => {
                let (endpoint, stream) = connect_unix_socket_endpoint(socket_path).await?;
                Self::connect_with_stream(channel_capacity, endpoint, stream, initialize_params)
                    .await
            }
        }
    }

    pub fn server_version(&self) -> Option<&str> {
        self.core.server_version()
    }

    pub fn codex_home(&self) -> Option<&str> {
        self.core.codex_home()
    }

    async fn connect_with_stream<S>(
        channel_capacity: usize,
        endpoint: String,
        stream: WebSocketStream<S>,
        initialize_params: InitializeParams,
    ) -> IoResult<Self>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let mut transport = RemoteWebSocketTransport { endpoint, stream };
        let (pending_events, server_version, codex_home) =
            initialize_rpc_connection(&mut transport, initialize_params, INITIALIZE_TIMEOUT)
                .await?;
        let (command_tx, event_rx, worker_handle) = spawn_rpc_worker(transport, channel_capacity);
        Ok(Self {
            core: RpcClientCore::new(
                command_tx,
                event_rx,
                pending_events,
                server_version,
                codex_home,
                worker_handle,
                "remote",
            ),
        })
    }

    pub fn request_handle(&self) -> RemoteAppServerRequestHandle {
        RemoteAppServerRequestHandle {
            core: self.core.request_handle(),
        }
    }

    pub async fn request(&self, request: ClientRequest) -> IoResult<RequestResult> {
        self.request_handle().request(request).await
    }

    pub async fn request_typed<T>(&self, request: ClientRequest) -> Result<T, TypedRequestError>
    where
        T: DeserializeOwned,
    {
        self.request_handle().request_typed(request).await
    }

    pub async fn notify(&self, notification: ClientNotification) -> IoResult<()> {
        self.core.notify(notification).await
    }

    pub async fn resolve_server_request(
        &self,
        request_id: RequestId,
        result: JsonRpcResult,
    ) -> IoResult<()> {
        self.core.resolve_server_request(request_id, result).await
    }

    pub async fn reject_server_request(
        &self,
        request_id: RequestId,
        error: JSONRPCErrorError,
    ) -> IoResult<()> {
        self.core.reject_server_request(request_id, error).await
    }

    pub async fn next_event(&mut self) -> Option<AppServerEvent> {
        self.core.next_event().await
    }

    pub(crate) fn take_ready_events(&mut self) -> Vec<AppServerEvent> {
        self.core.take_ready_events()
    }

    pub(crate) fn restore_ready_events(&mut self, events: Vec<AppServerEvent>) {
        self.core.restore_ready_events(events);
    }

    pub(crate) fn event_arrivals(&self) -> tokio::sync::watch::Receiver<u64> {
        self.core.event_arrivals()
    }

    pub async fn shutdown(self) -> IoResult<()> {
        self.core.shutdown(true).await
    }
}

impl RemoteAppServerRequestHandle {
    pub async fn request(&self, request: ClientRequest) -> IoResult<RequestResult> {
        self.request_json_rpc(jsonrpc_request_from_client_request(request))
            .await
    }

    pub async fn request_json_rpc(&self, request: JSONRPCRequest) -> IoResult<RequestResult> {
        self.core
            .send_request(request.id.clone(), Box::new(request))
            .await
    }

    pub async fn request_typed<T>(&self, request: ClientRequest) -> Result<T, TypedRequestError>
    where
        T: DeserializeOwned,
    {
        let method = request_method_name(&request);
        let response = self.request(request).await;
        decode_typed_response(method, response)
    }
}

async fn connect_websocket_endpoint(
    websocket_url: String,
    auth_token: Option<String>,
) -> IoResult<(String, WebSocketStream<MaybeTlsStream<TcpStream>>)> {
    let url = Url::parse(&websocket_url).map_err(|err| {
        IoError::new(
            ErrorKind::InvalidInput,
            format!("invalid websocket URL `{websocket_url}`: {err}"),
        )
    })?;
    if auth_token.is_some() && !websocket_url_supports_auth_token(&url) {
        return Err(IoError::new(
            ErrorKind::InvalidInput,
            format!(
                "remote auth tokens require `wss://` or loopback `ws://` URLs; got `{websocket_url}`"
            ),
        ));
    }

    let mut request = url.as_str().into_client_request().map_err(|err| {
        IoError::new(
            ErrorKind::InvalidInput,
            format!("invalid websocket URL `{websocket_url}`: {err}"),
        )
    })?;
    if let Some(auth_token) = auth_token.as_deref() {
        let header_value =
            HeaderValue::from_str(&format!("Bearer {auth_token}")).map_err(|err| {
                IoError::new(
                    ErrorKind::InvalidInput,
                    format!("invalid remote authorization header value: {err}"),
                )
            })?;
        request.headers_mut().insert(AUTHORIZATION, header_value);
    }

    ensure_rustls_crypto_provider();
    let websocket_config = remote_websocket_config();
    let stream = timeout(
        CONNECT_TIMEOUT,
        connect_async_with_config(request, Some(websocket_config), false),
    )
    .await
    .map_err(|_| {
        IoError::new(
            ErrorKind::TimedOut,
            format!("timed out connecting to remote app server at `{websocket_url}`"),
        )
    })?
    .map(|(stream, _response)| stream)
    .map_err(|err| {
        IoError::other(format!(
            "failed to connect to remote app server at `{websocket_url}`: {err}"
        ))
    })?;

    Ok((websocket_url, stream))
}

async fn connect_unix_socket_endpoint(
    socket_path: AbsolutePathBuf,
) -> IoResult<(String, WebSocketStream<UnixStream>)> {
    let endpoint = format!("unix://{}", socket_path.display());
    let request = UDS_WEBSOCKET_HANDSHAKE_URL
        .into_client_request()
        .map_err(|err| {
            IoError::new(
                ErrorKind::InvalidInput,
                format!("invalid UDS websocket handshake URL: {err}"),
            )
        })?;
    let stream = timeout(CONNECT_TIMEOUT, UnixStream::connect(socket_path.as_path()))
        .await
        .map_err(|_| {
            IoError::new(
                ErrorKind::TimedOut,
                format!("timed out connecting to remote app server at `{endpoint}`"),
            )
        })?
        .map_err(|err| {
            IoError::other(format!(
                "failed to connect to remote app server at `{endpoint}`: {err}"
            ))
        })?;
    let websocket_config = remote_websocket_config();
    let stream = timeout(
        CONNECT_TIMEOUT,
        client_async_with_config(request, stream, Some(websocket_config)),
    )
    .await
    .map_err(|_| {
        IoError::new(
            ErrorKind::TimedOut,
            format!("timed out upgrading remote app server at `{endpoint}`"),
        )
    })?
    .map(|(stream, _response)| stream)
    .map_err(|err| {
        IoError::other(format!(
            "failed to upgrade remote app server at `{endpoint}`: {err}"
        ))
    })?;

    Ok((endpoint, stream))
}

fn remote_websocket_config() -> WebSocketConfig {
    WebSocketConfig::default()
        .max_frame_size(Some(REMOTE_APP_SERVER_MAX_WEBSOCKET_MESSAGE_SIZE))
        .max_message_size(Some(REMOTE_APP_SERVER_MAX_WEBSOCKET_MESSAGE_SIZE))
}

pub(crate) fn deliver_event(
    event_tx: &crate::AppServerEventSender,
    kind: &str,
    event: AppServerEvent,
) -> IoResult<()> {
    event_tx.send(event).map_err(|_| {
        IoError::new(
            ErrorKind::BrokenPipe,
            format!("{kind} app-server event consumer channel is closed"),
        )
    })
}

fn jsonrpc_request_from_client_request(request: ClientRequest) -> JSONRPCRequest {
    let value = match serde_json::to_value(request) {
        Ok(value) => value,
        Err(err) => panic!("client request should serialize: {err}"),
    };
    match serde_json::from_value(value) {
        Ok(request) => request,
        Err(err) => panic!("client request should encode as JSON-RPC request: {err}"),
    }
}

fn jsonrpc_notification_from_client_notification(
    notification: ClientNotification,
) -> JSONRPCNotification {
    let value = match serde_json::to_value(notification) {
        Ok(value) => value,
        Err(err) => panic!("client notification should serialize: {err}"),
    };
    match serde_json::from_value(value) {
        Ok(notification) => notification,
        Err(err) => panic!("client notification should encode as JSON-RPC notification: {err}"),
    }
}

async fn write_jsonrpc_message<S>(
    stream: &mut WebSocketStream<S>,
    message: JSONRPCMessage,
    endpoint: &str,
) -> IoResult<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let payload = serde_json::to_string(&message).map_err(IoError::other)?;
    stream
        .send(Message::Text(payload.into()))
        .await
        .map_err(|err| {
            IoError::other(format!(
                "failed to write websocket message to `{endpoint}`: {err}"
            ))
        })
}

fn websocket_close_error_is_already_closed(err: &TungsteniteError) -> bool {
    match err {
        TungsteniteError::ConnectionClosed | TungsteniteError::AlreadyClosed => true,
        TungsteniteError::Io(err) => matches!(
            err.kind(),
            ErrorKind::BrokenPipe | ErrorKind::ConnectionReset | ErrorKind::NotConnected
        ),
        _ => false,
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn shutdown_tolerates_worker_exit_after_command_is_queued() {
        let (command_tx, mut command_rx) = mpsc::channel(1);
        let (_event_tx, event_rx) = crate::app_server_event_channel();
        let worker_handle = tokio::spawn(async move {
            let _ = command_rx.recv().await;
        });
        let client = RemoteAppServerClient {
            core: RpcClientCore::new(
                command_tx,
                event_rx,
                Vec::new(),
                None,
                None,
                worker_handle,
                "remote",
            ),
        };

        client
            .shutdown()
            .await
            .expect("shutdown should complete when worker exits first");
    }

    #[tokio::test]
    async fn shutdown_reports_failures_after_joining_worker() {
        for failure in ["close", "panic", "response_timeout", "worker_timeout"] {
            let (command_tx, mut command_rx) = mpsc::channel(1);
            let (_event_tx, event_rx) = crate::app_server_event_channel();
            let (finished_tx, mut finished_rx) = oneshot::channel::<()>();
            let worker_handle = tokio::spawn(async move {
                let _finished = finished_tx;
                let Some(RpcClientCommand::Shutdown { response_tx }) = command_rx.recv().await
                else {
                    panic!("expected shutdown command");
                };
                match failure {
                    "close" => {
                        response_tx
                            .send(Err(IoError::other("exact close failure")))
                            .unwrap();
                        tokio::task::yield_now().await;
                    }
                    "panic" => panic!("exact shutdown worker panic"),
                    "response_timeout" => {
                        let _response_tx = response_tx;
                        std::future::pending::<()>().await;
                    }
                    "worker_timeout" => {
                        response_tx.send(Ok(())).unwrap();
                        std::future::pending::<()>().await;
                    }
                    _ => unreachable!(),
                }
            });
            let client = RemoteAppServerClient {
                core: RpcClientCore::new(
                    command_tx,
                    event_rx,
                    Vec::new(),
                    None,
                    None,
                    worker_handle,
                    "remote",
                ),
            };
            let error = client.shutdown().await.expect_err(failure);
            assert!(matches!(
                finished_rx.try_recv(),
                Err(oneshot::error::TryRecvError::Closed)
            ));
            match failure {
                "close" => assert_eq!(error.to_string(), "exact close failure"),
                "panic" => assert!(error.to_string().contains("exact shutdown worker panic")),
                "response_timeout" => {
                    assert_eq!(error.kind(), ErrorKind::TimedOut);
                    assert!(error.to_string().contains("shutdown response"));
                }
                "worker_timeout" => {
                    assert_eq!(error.kind(), ErrorKind::TimedOut);
                    assert!(error.to_string().contains("joining"));
                }
                _ => unreachable!(),
            }
        }
    }
}
