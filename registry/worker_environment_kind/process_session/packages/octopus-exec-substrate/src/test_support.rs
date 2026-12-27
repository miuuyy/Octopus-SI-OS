use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::task::Context;
use std::task::Poll;
use std::time::Duration;

use crate::jsonrpc_lite::JSONRPCMessage;
use crate::jsonrpc_lite::JSONRPCRequest;
use crate::jsonrpc_lite::RequestId;
use futures::Sink;
use futures::SinkExt;
use futures::Stream;
use futures::StreamExt;
use futures::channel::mpsc as futures_mpsc;
use futures::task::AtomicWaker;
use tokio::net::TcpListener;
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::accept_async;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message;

pub(crate) async fn websocket_pair() -> anyhow::Result<(
    WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>,
    WebSocketStream<TcpStream>,
)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let websocket_url = format!("ws://{}", listener.local_addr()?);
    let server_task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await?;
        accept_async(stream).await.map_err(anyhow::Error::from)
    });
    let (client_websocket, _) = connect_async(websocket_url).await?;
    let server_websocket = server_task.await??;
    Ok((client_websocket, server_websocket))
}

pub(crate) fn test_jsonrpc_message() -> JSONRPCMessage {
    JSONRPCMessage::Request(JSONRPCRequest {
        id: RequestId::Integer(1),
        method: "test".to_string(),
        params: None,
    })
}

pub(crate) async fn read_jsonrpc_websocket(
    websocket: &mut WebSocketStream<TcpStream>,
) -> JSONRPCMessage {
    loop {
        match timeout(Duration::from_secs(1), websocket.next())
            .await
            .expect("json-rpc websocket read should not time out")
            .expect("websocket should stay open")
            .expect("websocket frame should read")
        {
            Message::Text(text) => {
                return serde_json::from_str(text.as_ref())
                    .expect("json-rpc text frame should parse");
            }
            Message::Binary(bytes) => {
                return serde_json::from_slice(bytes.as_ref())
                    .expect("json-rpc binary frame should parse");
            }
            Message::Ping(_) | Message::Pong(_) => {}
            other => panic!("expected json-rpc websocket frame, got {other:?}"),
        }
    }
}

pub(crate) async fn write_jsonrpc_websocket(
    websocket: &mut WebSocketStream<TcpStream>,
    message: JSONRPCMessage,
) {
    let encoded = serde_json::to_string(&message).expect("json-rpc should serialize");
    websocket
        .send(Message::Text(encoded.into()))
        .await
        .expect("json-rpc websocket frame should write");
}

pub(crate) struct ControlledWebSocket {
    inbound_rx: futures_mpsc::UnboundedReceiver<Result<Message, std::convert::Infallible>>,
    outbound_tx: futures_mpsc::UnboundedSender<Message>,
    write_ready: Arc<AtomicBool>,
    write_blocked: Arc<AtomicBool>,
    write_blocked_waker: Arc<AtomicWaker>,
    write_waker: Arc<AtomicWaker>,
}

pub(crate) struct ControlledWebSocketHandle {
    inbound_tx: futures_mpsc::UnboundedSender<Result<Message, std::convert::Infallible>>,
    write_ready: Arc<AtomicBool>,
    write_blocked: Arc<AtomicBool>,
    write_blocked_waker: Arc<AtomicWaker>,
    write_waker: Arc<AtomicWaker>,
}

impl ControlledWebSocket {
    pub(crate) fn new(
        write_ready: bool,
    ) -> (
        Self,
        ControlledWebSocketHandle,
        futures_mpsc::UnboundedReceiver<Message>,
    ) {
        let (inbound_tx, inbound_rx) = futures_mpsc::unbounded();
        let (outbound_tx, outbound_rx) = futures_mpsc::unbounded();
        let write_ready = Arc::new(AtomicBool::new(write_ready));
        let write_blocked = Arc::new(AtomicBool::new(false));
        let write_blocked_waker = Arc::new(AtomicWaker::new());
        let write_waker = Arc::new(AtomicWaker::new());
        (
            Self {
                inbound_rx,
                outbound_tx,
                write_ready: Arc::clone(&write_ready),
                write_blocked: Arc::clone(&write_blocked),
                write_blocked_waker: Arc::clone(&write_blocked_waker),
                write_waker: Arc::clone(&write_waker),
            },
            ControlledWebSocketHandle {
                inbound_tx,
                write_ready,
                write_blocked,
                write_blocked_waker,
                write_waker,
            },
            outbound_rx,
        )
    }
}

impl ControlledWebSocketHandle {
    pub(crate) fn send_inbound(&self, message: Message) -> anyhow::Result<()> {
        self.inbound_tx
            .unbounded_send(Ok(message))
            .map_err(anyhow::Error::from)
    }

    pub(crate) fn set_write_blocked(&self) {
        self.write_ready.store(false, Ordering::Release);
    }

    pub(crate) fn set_write_ready(&self) {
        self.write_ready.store(true, Ordering::Release);
        self.write_waker.wake();
    }

    pub(crate) async fn wait_for_blocked_write(&self) -> anyhow::Result<()> {
        timeout(
            Duration::from_secs(1),
            futures::future::poll_fn(|cx| {
                if self.write_blocked.load(Ordering::Acquire) {
                    Poll::Ready(())
                } else {
                    self.write_blocked_waker.register(cx.waker());
                    Poll::Pending
                }
            }),
        )
        .await?;
        Ok(())
    }
}

impl Sink<Message> for ControlledWebSocket {
    type Error = std::convert::Infallible;

    fn poll_ready(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        if self.write_ready.load(Ordering::Acquire) {
            Poll::Ready(Ok(()))
        } else {
            self.write_blocked.store(true, Ordering::Release);
            self.write_blocked_waker.wake();
            self.write_waker.register(cx.waker());
            Poll::Pending
        }
    }

    fn start_send(self: Pin<&mut Self>, item: Message) -> Result<(), Self::Error> {
        self.outbound_tx
            .unbounded_send(item)
            .expect("test outbound receiver should stay open");
        Ok(())
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn poll_close(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }
}

impl Stream for ControlledWebSocket {
    type Item = Result<Message, std::convert::Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        Pin::new(&mut self.inbound_rx).poll_next(cx)
    }
}
