use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use hmac::{Hmac, KeyInit, Mac};
use octopus_tool_handlers::ToolResultError;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

pub(crate) const WIRE: &str = "desktop.windows.v1";
pub(crate) fn valid_hex(text: &str, length: usize) -> bool {
    text.len() == length * 2
        && text
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

const REQUEST_LIMIT: usize = 8 * 1024 * 1024;
pub(crate) const RESPONSE_LIMIT: usize = 32 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Challenge {
    r#type: String,
    schema_version: u32,
    host_generation: String,
    challenge: String,
    mac: String,
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Reply {
    Success { id: u32, result: Value },
    Failure { id: u32, error: ToolResultError },
}

pub(crate) fn unavailable(message: &str) -> ToolResultError {
    ToolResultError::new("desktop_host_unavailable", message)
}

pub(crate) fn uncertain() -> ToolResultError {
    ToolResultError::new(
        "tool_effect_indeterminate",
        "The Windows client did not confirm the operation. It may have run. Observe the window again before deciding how to proceed.",
    )
}

pub(crate) fn signed_request(
    secret: &[u8; 32],
    generation: &str,
    bytes: &[u8],
    mut body: Value,
) -> Result<Vec<u8>, ToolResultError> {
    let invalid = || unavailable("The Windows client did not authenticate its desktop connection.");
    let challenge: Challenge = serde_json::from_slice(bytes).map_err(|_| invalid())?;
    if challenge.r#type != "challenge"
        || challenge.schema_version != 1
        || challenge.host_generation != generation
        || !valid_hex(&challenge.challenge, 16)
        || !valid_hex(&challenge.mac, 32)
    {
        return Err(invalid());
    }
    let key = Hmac::<Sha256>::new_from_slice(secret).map_err(|_| invalid())?;
    let mut verifier = key.clone();
    verifier
        .update(format!("{WIRE}.challenge\n{}\n{}", generation, challenge.challenge).as_bytes());
    verifier
        .verify_slice(&hex::decode(&challenge.mac).map_err(|_| invalid())?)
        .map_err(|_| invalid())?;
    body["schema_version"] = json!(1);
    body["host_generation"] = json!(generation);
    body["challenge"] = json!(challenge.challenge);
    body["request_id"] = json!(1);
    let payload =
        serde_json::to_vec(&body).map_err(|_| unavailable("Cannot encode the desktop request."))?;
    let mut signer = key;
    signer.update(&payload);
    let mut frame = serde_json::to_vec(&json!({
        "payload": STANDARD.encode(payload), "mac": hex::encode(signer.finalize().into_bytes()),
    }))
    .map_err(|_| unavailable("Cannot sign the desktop request."))?;
    frame.push(b'\n');
    if frame.len() > REQUEST_LIMIT {
        return Err(ToolResultError::new(
            "invalid_request",
            "The desktop request exceeds 8 MiB.",
        ));
    }
    Ok(frame)
}

pub(crate) async fn line(
    reader: &mut (impl AsyncBufRead + Unpin),
    limit: usize,
) -> Result<Vec<u8>, ()> {
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf().await.map_err(|_| ())?;
        if available.is_empty() {
            return Err(());
        }
        let end = available.iter().position(|byte| *byte == b'\n');
        let count = end.unwrap_or(available.len());
        if bytes.len() + count >= limit {
            return Err(());
        }
        bytes.extend_from_slice(&available[..count]);
        reader.consume(count + usize::from(end.is_some()));
        if end.is_some() {
            return Ok(bytes);
        }
    }
}

pub(crate) fn decode_response(response: &[u8]) -> Result<Value, ToolResultError> {
    match serde_json::from_slice::<Reply>(response).map_err(|_| uncertain())? {
        Reply::Success { id: 1, result } if result.is_object() => Ok(result),
        Reply::Failure { id: 1, mut error }
            if error.validate().is_ok() && error.details.is_none() =>
        {
            if error.code == "execution_uncertain" {
                error.code = "tool_effect_indeterminate".to_string();
            }
            Err(error)
        }
        _ => Err(uncertain()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn desktop_protocol() {
        let generation = "12".repeat(16);
        let key = [17u8; 32];
        let mut hello = json!({
            "schema_version":1, "type":"challenge", "host_generation":generation,
            "challenge":"ab".repeat(16),
            "mac":"e764f45c4b28ac2136b47b4b4ba35980530c4e02dc95e468fe9636e888c230c6"
        });
        let body = json!({"request_kind":"invocation","source_movement_seq":72});
        let frame = signed_request(
            &key,
            &generation,
            hello.to_string().as_bytes(),
            body.clone(),
        )
        .unwrap();
        let mut bytes = frame.as_slice();
        let signed: Value =
            serde_json::from_slice(&line(&mut bytes, REQUEST_LIMIT).await.unwrap()).unwrap();
        assert!(bytes.is_empty());
        let payload = STANDARD
            .decode(signed["payload"].as_str().unwrap())
            .unwrap();
        let mut verifier = Hmac::<Sha256>::new_from_slice(&key).unwrap();
        verifier.update(&payload);
        verifier
            .verify_slice(&hex::decode(signed["mac"].as_str().unwrap()).unwrap())
            .unwrap();
        let sent: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(
            sent,
            json!({
                "request_kind":"invocation","source_movement_seq":72,"request_id":1,
                "host_generation":generation,"challenge":hello["challenge"],"schema_version":1
            })
        );
        assert!(signed_request(
            &key,
            &"34".repeat(16),
            hello.to_string().as_bytes(),
            body.clone()
        )
        .is_err());
        hello["mac"] = json!("22d9a812570c35dac2f89efdb031fde4e9c9138cad23eafd40a41d39b0a08fde");
        assert!(signed_request(&key, &generation, hello.to_string().as_bytes(), body).is_err());
        let mut source = br#"{"id":1,"result":{"status":"released"}}
"#
        .as_slice();
        assert_eq!(
            decode_response(&line(&mut source, RESPONSE_LIMIT).await.unwrap()).unwrap(),
            json!({"status":"released"})
        );
        assert!(line(&mut &b"123\n"[..], 3).await.is_err());
        assert!(line(&mut &b"partial"[..], RESPONSE_LIMIT).await.is_err());
        for malformed in [
            r#"{"id":2,"result":{}}"#,
            r#"{"id":1,"error":{"code":"execution_uncertain","message":"No confirmation"}}"#,
            r#"{"id":1,"result":{},"error":{"code":"out_of_scope","message":"No access"}}"#,
        ] {
            assert_eq!(
                decode_response(malformed.as_bytes()).unwrap_err().code,
                "tool_effect_indeterminate"
            );
        }
        assert_eq!(
            decode_response(
                br#"{"id":1,"error":{"code":"operator_declined","message":"Declined"}}"#
            )
            .unwrap_err()
            .code,
            "operator_declined"
        );
    }
}
