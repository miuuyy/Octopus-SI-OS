use std::collections::BTreeMap;
use std::path::PathBuf;

use octopus_interfaces::InterfaceArtifactFile;
use octopus_tool_door_runtime::room::{
    decode_tool_call, descriptor_operation, emit_json_artifact, formed_scope, strict_object,
};
use octopus_tool_door_runtime::{
    ToolProcessEnvironment, ToolProcessError, ToolProcessHandler, ToolProcessInvocation,
    ToolProcessIo, WorkerEnvironmentLifecycleRecorder,
};
use octopus_tool_handlers::{ToolResultArtifact, ToolResultError};
use octopus_worker_env::{
    WorkerEnvKindSpec, WorkerEnvironmentFormation, WorkerEnvironmentLifecycle,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::config::FlooSandboxConfig;

const ROOM: &str = "floo sandbox room";
const SUBSTRATE_FAMILY: &str = "floo_sandbox";
const OPERATIONS: &[&str] = &["exec", "file_read", "file_write", "file_list", "status"];
const WIRE_VERSION: &str = "1";
const MAX_WIRE_BYTES: usize = 64 * 1024 * 1024;
const OUTPUT_WAIT_SECONDS: u64 = 20;
const MAX_IMAGE_POLLS: u32 = 90;

/// A worker environment backed by a Floo sandbox.
///
/// The room speaks the same wire the `floo-sandbox` Python SDK speaks:
/// one POST per call to `{api_url}/v1/sandbox/<call>`, signed with
/// `Authorization: Bearer <FLOO_API_KEY>` and the `Floo-Sandbox-Wire: 1`
/// header, whose body is one line of JSON arguments followed by the raw
/// payload bytes the call carries. The answer has the same shape.
///
/// One formed room owns one sandbox. Its id is kept in the formation's
/// durable state directory, so a later tool process for the same formed
/// room reuses the sandbox, and the release hook terminates it.
pub struct FlooSandboxRoom {
    environment: ToolProcessEnvironment,
}

impl FlooSandboxRoom {
    pub fn new(environment: ToolProcessEnvironment) -> Self {
        Self { environment }
    }

    async fn receive(
        &self,
        invocation: ToolProcessInvocation,
        io: &ToolProcessIo,
    ) -> Result<Vec<InterfaceArtifactFile>, ToolProcessError> {
        let ToolProcessInvocation {
            descriptor,
            envelope,
            worker_environment,
            worker_environment_kind,
            ..
        } = invocation;
        let formation = worker_environment.ok_or_else(|| {
            ToolProcessError::Capability(
                "floo sandbox invocation has no formed worker environment".to_string(),
            )
        })?;
        let kind = worker_environment_kind.ok_or_else(|| {
            ToolProcessError::Capability(
                "floo sandbox invocation has no formed kind descriptor".to_string(),
            )
        })?;
        let config = FlooSandboxConfig::load_formed(&self.environment, &formation, &kind)
            .map_err(ToolProcessError::Capability)?;
        let call = decode_tool_call(ROOM, &envelope)?;
        if descriptor.id.as_str() != call.tool {
            return Err(ToolProcessError::Capability(format!(
                "tool descriptor '{}' does not match tool.call '{}'",
                descriptor.id, call.tool
            )));
        }
        let operation = descriptor_operation(
            ROOM,
            descriptor.id.as_str(),
            &descriptor.handler_config,
            OPERATIONS,
        )
        .map_err(ToolProcessError::Capability)?;
        formed_scope(ROOM, &envelope, &formation)?;
        let client = FlooClient::new(&config).map_err(ToolProcessError::Unavailable)?;
        let body = self
            .dispatch(&client, &config, &formation, operation, &call.arguments)
            .await;
        let lifecycle = if body.is_ok() {
            WorkerEnvironmentLifecycle::Active
        } else {
            WorkerEnvironmentLifecycle::Failed
        };
        let mut evidence_write_errors = Vec::new();
        if let Err(error) = io.record(&formation, lifecycle).await {
            evidence_write_errors.push(error);
        }
        let response = match (body, evidence_write_errors.is_empty()) {
            (Ok(body), true) => ToolResultArtifact::success(&call.tool, call.correlation_id, body),
            (Ok(body), false) => {
                let mut details = Map::new();
                details.insert("operation_body".to_string(), body);
                ToolResultArtifact::failure(
                    &call.tool,
                    call.correlation_id,
                    ToolResultError::new(
                        "floo_sandbox_evidence_failed",
                        "floo sandbox operation completed but its worker-environment evidence could not be fully written",
                    )
                    .with_details(details),
                )
            }
            (Err(error), true) => ToolResultArtifact::failure(
                &call.tool,
                call.correlation_id,
                ToolResultError::new("tool_execution_failed", error),
            ),
            (Err(error), false) => {
                let mut details = Map::new();
                details.insert(
                    "evidence_error".to_string(),
                    Value::String(evidence_write_errors.join("; ")),
                );
                ToolResultArtifact::failure(
                    &call.tool,
                    call.correlation_id,
                    ToolResultError::new("tool_execution_failed", error).with_details(details),
                )
            }
        };
        Ok(vec![
            emit_json_artifact(&envelope, &response.label, &response)
                .map_err(ToolProcessError::Capability)?,
        ])
    }

    async fn dispatch(
        &self,
        client: &FlooClient,
        config: &FlooSandboxConfig,
        formation: &WorkerEnvironmentFormation,
        operation: &str,
        arguments: &Value,
    ) -> Result<Value, String> {
        match operation {
            "status" => self.status(client, config, formation).await,
            "exec" => {
                let sandbox_id = self.ensure_sandbox(client, config, formation).await?;
                floo_exec(client, config, &sandbox_id, arguments).await
            }
            "file_read" => {
                let sandbox_id = self.ensure_sandbox(client, config, formation).await?;
                floo_file_read(client, config, &sandbox_id, arguments).await
            }
            "file_write" => {
                let sandbox_id = self.ensure_sandbox(client, config, formation).await?;
                floo_file_write(client, &sandbox_id, arguments).await
            }
            "file_list" => {
                let sandbox_id = self.ensure_sandbox(client, config, formation).await?;
                floo_file_list(client, &sandbox_id, arguments).await
            }
            other => Err(format!("floo sandbox room does not host operation '{other}'")),
        }
    }

    async fn status(
        &self,
        client: &FlooClient,
        config: &FlooSandboxConfig,
        formation: &WorkerEnvironmentFormation,
    ) -> Result<Value, String> {
        let Some(sandbox_id) = self.stored_sandbox(config, formation)? else {
            return Ok(json!({
                "result": "floo.status",
                "state": "not_created",
                "sandbox_id": null,
                "exit_code": null,
            }));
        };
        let (answer, _) = client
            .call("wait", json!({"sandbox_id": sandbox_id, "seconds": 0}))
            .await?;
        let exit_code = answer.get("exit_code").cloned().unwrap_or(Value::Null);
        Ok(json!({
            "result": "floo.status",
            "state": if exit_code.is_null() { "running" } else { "finished" },
            "sandbox_id": sandbox_id,
            "exit_code": exit_code,
        }))
    }

    /// Return the formed room's live sandbox, creating it on first use.
    ///
    /// A stored sandbox that has finished (or is gone) is replaced: a
    /// finished sandbox runs no further commands.
    async fn ensure_sandbox(
        &self,
        client: &FlooClient,
        config: &FlooSandboxConfig,
        formation: &WorkerEnvironmentFormation,
    ) -> Result<String, String> {
        if let Some(sandbox_id) = self.stored_sandbox(config, formation)? {
            if let Ok((answer, _)) = client
                .call("wait", json!({"sandbox_id": sandbox_id, "seconds": 0}))
                .await
            {
                if answer.get("exit_code").is_some_and(Value::is_null) {
                    return Ok(sandbox_id);
                }
            }
        }
        let (answer, _) = client
            .call(
                "app",
                json!({"name": config.app_name, "create_if_missing": true}),
            )
            .await?;
        let app_id = answer
            .get("app_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "floo 'app' answer carries no app_id".to_string())?
            .to_string();
        let mut built = false;
        for _ in 0..MAX_IMAGE_POLLS {
            let (answer, _) = client
                .call(
                    "image",
                    json!({"dockerfile": config.dockerfile.clone(), "seconds": OUTPUT_WAIT_SECONDS}),
                )
                .await?;
            if answer.get("built").and_then(Value::as_bool) == Some(true) {
                built = true;
                break;
            }
        }
        if !built {
            return Err("floo sandbox image did not finish building".to_string());
        }
        let (answer, _) = client
            .call(
                "create",
                json!({
                    "app_id": app_id,
                    "timeout": config.sandbox_timeout_seconds,
                    "dockerfile": config.dockerfile.clone(),
                }),
            )
            .await?;
        let sandbox_id = answer
            .get("sandbox_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "floo 'create' answer carries no sandbox_id".to_string())?
            .to_string();
        self.store_sandbox(config, formation, &sandbox_id)?;
        Ok(sandbox_id)
    }

    async fn release_room(
        &self,
        formation: &WorkerEnvironmentFormation,
        kind: &WorkerEnvKindSpec,
    ) -> Result<(), String> {
        let config = FlooSandboxConfig::load_formed(&self.environment, formation, kind)?;
        let Some(sandbox_id) = self.stored_sandbox(&config, formation)? else {
            return Ok(());
        };
        let client = FlooClient::new(&config)?;
        client
            .call("terminate", json!({"sandbox_id": sandbox_id}))
            .await?;
        let path = self.state_path(&config, formation)?;
        std::fs::remove_file(&path).map_err(|error| {
            format!(
                "floo sandbox state '{}' cannot be removed after release: {error}",
                path.display()
            )
        })?;
        Ok(())
    }

    fn state_path(
        &self,
        config: &FlooSandboxConfig,
        formation: &WorkerEnvironmentFormation,
    ) -> Result<PathBuf, String> {
        let root = self.environment.durable_var_dir.as_ref().ok_or_else(|| {
            "floo sandbox room requires a formation-private durable state directory".to_string()
        })?;
        Ok(root.join(format!(
            "floo-sandbox-{}-{}.json",
            formation.worker_environment_id.as_str(),
            &config.identity()?[..16]
        )))
    }

    fn stored_sandbox(
        &self,
        config: &FlooSandboxConfig,
        formation: &WorkerEnvironmentFormation,
    ) -> Result<Option<String>, String> {
        let path = self.state_path(config, formation)?;
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(format!(
                    "floo sandbox state '{}' cannot be read: {error}",
                    path.display()
                ))
            }
        };
        let state: SandboxState = serde_json::from_slice(&bytes).map_err(|error| {
            format!(
                "floo sandbox state '{}' is malformed: {error}",
                path.display()
            )
        })?;
        Ok(Some(state.sandbox_id))
    }

    fn store_sandbox(
        &self,
        config: &FlooSandboxConfig,
        formation: &WorkerEnvironmentFormation,
        sandbox_id: &str,
    ) -> Result<(), String> {
        let path = self.state_path(config, formation)?;
        let state = SandboxState {
            sandbox_id: sandbox_id.to_string(),
        };
        let bytes = serde_json::to_vec(&state)
            .map_err(|error| format!("floo sandbox state did not serialize: {error}"))?;
        std::fs::write(&path, bytes).map_err(|error| {
            format!(
                "floo sandbox state '{}' cannot be written: {error}",
                path.display()
            )
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct SandboxState {
    sandbox_id: String,
}

impl ToolProcessHandler for FlooSandboxRoom {
    fn substrate_family(&self) -> &str {
        SUBSTRATE_FAMILY
    }

    fn releases_cold(&self) -> bool {
        // The sandbox id and the formed config are all the release needs,
        // and both survive the live owner: the durable state file holds
        // the id and formation re-pins the config.
        true
    }

    fn execute<'a>(
        &'a self,
        invocation: ToolProcessInvocation,
        io: ToolProcessIo,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<Output = Result<Vec<InterfaceArtifactFile>, ToolProcessError>>
                + Send
                + 'a,
        >,
    > {
        Box::pin(async move { self.receive(invocation, &io).await })
    }

    fn release<'a>(
        &'a self,
        formation: &'a WorkerEnvironmentFormation,
        kind: &'a WorkerEnvKindSpec,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), ToolProcessError>> + Send + 'a>>
    {
        Box::pin(async move {
            self.release_room(formation, kind)
                .await
                .map_err(ToolProcessError::Unavailable)
        })
    }
}

pub async fn run_floo_sandbox_tool_process() -> Result<(), String> {
    let environment = ToolProcessEnvironment::from_env()?;
    let room = std::sync::Arc::new(FlooSandboxRoom::new(environment));
    octopus_tool_door_runtime::run_tool_process(room).await
}

/// One Floo sandbox wire client: the calls the room makes, and nothing else.
struct FlooClient {
    http: reqwest::Client,
    api_url: String,
    api_key: String,
    org_id: Option<String>,
    max_output_bytes: usize,
}

impl FlooClient {
    fn new(config: &FlooSandboxConfig) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .timeout(config.timeout())
            .build()
            .map_err(|error| format!("floo sandbox HTTP client build failed: {error}"))?;
        Ok(Self {
            http,
            api_url: config.api_url().trim_end_matches('/').to_string(),
            api_key: FlooSandboxConfig::api_key()?,
            org_id: config.org_id(),
            max_output_bytes: config.max_output_bytes,
        })
    }

    /// Make one call: POST `{api_url}/v1/sandbox/<call>` with the JSON
    /// arguments as the body's first line and `payload` after it. The
    /// answer is split the same way. An answer carrying an `error` field
    /// is the service raising, and is returned as an error here.
    async fn call(&self, call: &str, args: Value) -> Result<(Value, Vec<u8>), String> {
        self.call_with_payload(call, args, Vec::new()).await
    }

    async fn call_with_payload(
        &self,
        call: &str,
        args: Value,
        payload: Vec<u8>,
    ) -> Result<(Value, Vec<u8>), String> {
        let mut body = serde_json::to_vec(&args)
            .map_err(|error| format!("floo '{call}' arguments did not serialize: {error}"))?;
        body.push(b'\n');
        body.extend_from_slice(&payload);
        let mut request = self
            .http
            .post(format!("{}/v1/sandbox/{call}", self.api_url))
            .header("Authorization", format!("Bearer {}", self.api_key))
            .header("Content-Type", "application/octet-stream")
            .header("Floo-Sandbox-Wire", WIRE_VERSION)
            .body(body);
        if let Some(org_id) = &self.org_id {
            request = request.header("X-Floo-Org-Id", org_id.clone());
        }
        let response = request
            .send()
            .await
            .map_err(|error| format!("floo '{call}' request failed: {error}"))?;
        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| format!("floo '{call}' answer body read failed: {error}"))?;
        if bytes.len() > MAX_WIRE_BYTES {
            return Err(format!("floo '{call}' answer exceeds {MAX_WIRE_BYTES} bytes"));
        }
        let (line, payload) = match bytes.iter().position(|byte| *byte == b'\n') {
            Some(index) => (&bytes[..index], bytes[index + 1..].to_vec()),
            None => (&bytes[..], Vec::new()),
        };
        let fields: Value = serde_json::from_slice(line).map_err(|error| {
            format!("floo '{call}' answer is not a JSON line (HTTP {}): {error}", status.as_u16())
        })?;
        if let Some(error) = fields.get("error") {
            let raised = error.get("raised").and_then(Value::as_str).unwrap_or("Error");
            let message = error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("the floo service gave no message");
            return Err(format!("floo '{call}' failed: {raised}: {message}"));
        }
        if !status.is_success() {
            return Err(format!(
                "floo '{call}' returned HTTP {}",
                status.as_u16()
            ));
        }
        Ok((fields, payload))
    }
}

async fn floo_exec(
    client: &FlooClient,
    config: &FlooSandboxConfig,
    sandbox_id: &str,
    arguments: &Value,
) -> Result<Value, String> {
    let object = strict_object(
        "floo.exec",
        arguments,
        &["argv", "cwd", "env", "timeout_ms"],
    )?;
    let argv = object
        .get("argv")
        .and_then(Value::as_array)
        .filter(|argv| !argv.is_empty() && argv.len() <= 256)
        .ok_or_else(|| "floo.exec argv must be an array of 1 to 256 strings".to_string())?
        .iter()
        .map(|value| {
            value
                .as_str()
                .filter(|value| !value.is_empty() && value.len() <= 65_536)
                .map(str::to_string)
                .ok_or_else(|| "floo.exec argv entries must be non-empty strings".to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let cwd = optional_string(object, "cwd")?;
    let env = exec_env(config, object)?;
    let timeout_seconds = match object.get("timeout_ms") {
        None => None,
        Some(value) => {
            let ms = value
                .as_u64()
                .filter(|ms| *ms >= 1 && *ms <= config.sandbox_timeout_seconds * 1000)
                .ok_or_else(|| {
                    format!(
                        "floo.exec timeout_ms must be in 1..={}",
                        config.sandbox_timeout_seconds * 1000
                    )
                })?;
            Some((ms as f64) / 1000.0)
        }
    };
    let (answer, data) = client
        .call(
            "run",
            json!({
                "sandbox_id": sandbox_id,
                "args": argv,
                "workdir": cwd,
                "env": env,
                "timeout": timeout_seconds,
            }),
        )
        .await?;
    let process_id = answer
        .get("process_id")
        .and_then(Value::as_str)
        .ok_or_else(|| "floo 'run' answer carries no process_id".to_string())?
        .to_string();
    let mut output = OutputCollector::new(config.max_output_bytes);
    let mut taken = output.absorb(&answer, &data)?;
    let mut ended = answer.get("ended").and_then(Value::as_bool).unwrap_or(false);
    let mut final_answer = answer.clone();
    while !ended {
        let (answer, data) = client
            .call(
                "output",
                json!({
                    "sandbox_id": sandbox_id,
                    "process_id": process_id,
                    "after": taken,
                    "seconds": OUTPUT_WAIT_SECONDS,
                }),
            )
            .await?;
        taken += output.absorb(&answer, &data)?;
        ended = answer.get("ended").and_then(Value::as_bool).unwrap_or(false);
        final_answer = answer;
    }
    let _ = client
        .call(
            "forget",
            json!({"sandbox_id": sandbox_id, "process_id": process_id}),
        )
        .await;
    Ok(json!({
        "result": "floo.exec",
        "sandbox_id": sandbox_id,
        "process_id": process_id,
        "exit_code": final_answer.get("returncode").cloned().unwrap_or(Value::Null),
        "timed_out": final_answer.get("timed_out").and_then(Value::as_bool).unwrap_or(false),
        "stdout": output.stdout,
        "stderr": output.stderr,
        "truncated": output.truncated,
    }))
}

/// Collected stdout/stderr of one command, bounded like the room's other
/// captures: past the limit the bytes are dropped and the result says so.
struct OutputCollector {
    stdout: String,
    stderr: String,
    truncated: bool,
    max_bytes: usize,
}

impl OutputCollector {
    fn new(max_bytes: usize) -> Self {
        Self {
            stdout: String::new(),
            stderr: String::new(),
            truncated: false,
            max_bytes,
        }
    }

    /// Absorb one answer's chunks: `[fd, size]` pairs over the payload, fd
    /// 1 for stdout and 2 for stderr. Returns how many chunks were taken.
    fn absorb(&mut self, answer: &Value, data: &[u8]) -> Result<usize, String> {
        let chunks = answer
            .get("chunks")
            .and_then(Value::as_array)
            .ok_or_else(|| "floo output answer carries no chunks".to_string())?;
        let mut start = 0usize;
        for chunk in chunks {
            let pair = chunk
                .as_array()
                .filter(|pair| pair.len() == 2)
                .ok_or_else(|| "floo output chunk is not a [fd, size] pair".to_string())?;
            let fd = pair[0].as_u64().unwrap_or_default();
            let size = usize::try_from(pair[1].as_u64().unwrap_or_default())
                .map_err(|_| "floo output chunk size overflowed".to_string())?;
            let end = start
                .checked_add(size)
                .filter(|end| *end <= data.len())
                .ok_or_else(|| "floo output chunks exceed the answer payload".to_string())?;
            let text = String::from_utf8_lossy(&data[start..end]).into_owned();
            let target = if fd == 2 {
                &mut self.stderr
            } else {
                &mut self.stdout
            };
            if target.len() + text.len() <= self.max_bytes {
                target.push_str(&text);
            } else {
                self.truncated = true;
            }
            start = end;
        }
        Ok(chunks.len())
    }
}

async fn floo_file_read(
    client: &FlooClient,
    config: &FlooSandboxConfig,
    sandbox_id: &str,
    arguments: &Value,
) -> Result<Value, String> {
    let object = strict_object("floo.file_read", arguments, &["path"])?;
    let path = required_string(object, "path")?;
    let (_, data) = client
        .call("read", json!({"sandbox_id": sandbox_id, "path": path}))
        .await?;
    if data.len() > config.max_file_bytes {
        return Err(format!(
            "floo file '{path}' exceeds the {} byte read limit",
            config.max_file_bytes
        ));
    }
    let content = String::from_utf8(data)
        .map_err(|_| format!("floo file '{path}' is not valid UTF-8"))?;
    Ok(json!({
        "result": "floo.file_read",
        "sandbox_id": sandbox_id,
        "path": path,
        "size_bytes": content.len(),
        "content": content,
    }))
}

async fn floo_file_write(
    client: &FlooClient,
    sandbox_id: &str,
    arguments: &Value,
) -> Result<Value, String> {
    let object = strict_object("floo.file_write", arguments, &["path", "content"])?;
    let path = required_string(object, "path")?;
    let content = required_string(object, "content")?;
    client
        .call_with_payload(
            "write",
            json!({"sandbox_id": sandbox_id, "path": path, "mode": null}),
            content.as_bytes().to_vec(),
        )
        .await?;
    Ok(json!({
        "result": "floo.file_write",
        "sandbox_id": sandbox_id,
        "path": path,
        "size_bytes": content.len(),
    }))
}

async fn floo_file_list(
    client: &FlooClient,
    sandbox_id: &str,
    arguments: &Value,
) -> Result<Value, String> {
    let object = strict_object("floo.file_list", arguments, &["path"])?;
    let path = optional_string(object, "path")?.unwrap_or("/");
    let (answer, _) = client
        .call("children", json!({"sandbox_id": sandbox_id, "path": path}))
        .await?;
    let children = answer
        .get("children")
        .and_then(Value::as_object)
        .ok_or_else(|| "floo 'children' answer carries no children".to_string())?;
    let entries = children
        .iter()
        .map(|(name, entry)| {
            json!({
                "name": name,
                "kind": entry.get("kind").cloned().unwrap_or(Value::Null),
                "size_bytes": entry.get("size").cloned().unwrap_or(Value::Null),
                "is_dir": entry.get("is_dir").cloned().unwrap_or(Value::Null),
            })
        })
        .collect::<Vec<_>>();
    Ok(json!({
        "result": "floo.file_list",
        "sandbox_id": sandbox_id,
        "path": path,
        "entry_count": entries.len(),
        "entries": entries,
    }))
}

fn exec_env(
    config: &FlooSandboxConfig,
    object: &Map<String, Value>,
) -> Result<BTreeMap<String, String>, String> {
    let mut env = BTreeMap::new();
    let Some(values) = object.get("env") else {
        return Ok(env);
    };
    let values = values
        .as_object()
        .ok_or_else(|| "floo.exec env must be a JSON object".to_string())?;
    if values.len() > 256 {
        return Err("floo.exec env carries more than 256 entries".to_string());
    }
    for (key, value) in values {
        if !config.admits_env_override(key) {
            return Err(format!(
                "floo.exec env key '{key}' is not in the formed room's env_override_allowlist"
            ));
        }
        let value = value
            .as_str()
            .filter(|value| value.len() <= 65_536)
            .ok_or_else(|| format!("floo.exec env value for '{key}' must be a string"))?;
        env.insert(key.clone(), value.to_string());
    }
    Ok(env)
}

fn required_string<'a>(object: &'a Map<String, Value>, field: &str) -> Result<&'a str, String> {
    object
        .get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{field} must be a non-empty string"))
}

fn optional_string<'a>(
    object: &'a Map<String, Value>,
    field: &str,
) -> Result<Option<&'a str>, String> {
    match object.get(field) {
        None => Ok(None),
        Some(value) => Ok(Some(
            value
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| format!("{field} must be a non-empty string"))?,
        )),
    }
}
