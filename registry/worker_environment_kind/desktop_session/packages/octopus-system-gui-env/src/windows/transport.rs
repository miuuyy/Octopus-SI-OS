use octopus_tool_handlers::ToolResultError;
use serde_json::Value;
use std::time::Duration;
use tokio::io::{AsyncWriteExt, BufReader};
use tokio::time::{timeout_at, Instant};

use super::files::Connection;
pub(super) use crate::windows_wire::uncertain;
use crate::windows_wire::{decode_response, line, signed_request, unavailable, RESPONSE_LIMIT};

pub(super) async fn exchange(
    connection: &Connection,
    body: Value,
    timeout: Duration,
) -> Result<Value, ToolResultError> {
    let deadline = Instant::now() + timeout;
    let (mut pipe, frame) = timeout_at(deadline, async {
        let stream = octopus_interface_transport::local_pipe::connect(&connection.endpoint)
            .await
            .map_err(|_| {
                unavailable(
                    "Desktop host unavailable. Open this Home in the Octopus Windows client.",
                )
            })?;
        let mut pipe = BufReader::new(stream);
        let challenge = line(&mut pipe, 4096)
            .await
            .map_err(|_| unavailable("Invalid Windows desktop challenge."))?;
        let frame = signed_request(&connection.key, &connection.generation, &challenge, body)?;
        Ok::<_, ToolResultError>((pipe, frame))
    })
    .await
    .map_err(|_| unavailable("The Windows desktop connection timed out."))??;
    let response = timeout_at(deadline, async {
        pipe.get_mut().write_all(&frame).await.map_err(|_| ())?;
        line(&mut pipe, RESPONSE_LIMIT).await
    })
    .await
    .map_err(|_| uncertain())?
    .map_err(|_| uncertain())?;
    decode_response(&response)
}
