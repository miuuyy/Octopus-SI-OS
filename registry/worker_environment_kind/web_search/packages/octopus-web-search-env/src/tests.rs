use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};

use octopus_descriptors::{ArtifactId, CheckpointId, EeId, InterfaceId, RunId};
use octopus_interfaces::{
    GrantProjection, InterfaceArtifactFile, InterfaceInvocationEnvelope, InvocationMetadata,
    RuntimeInvocationMetadata,
};
use octopus_ledger::{ArtifactRef, ContentHash};
use octopus_tool_door_runtime::{
    ToolProcessError, ToolProcessInvocation, WorkerEnvironmentLifecycleRecorder,
};
use octopus_tool_registry::{load_tool_descriptor_from_dir, ToolDescriptor};
use octopus_worker_env::{
    WorkerEnvKindRegistry, WorkerEnvKindSpec, WorkerEnvironmentFormation,
    WorkerEnvironmentFormationRequest, WorkerEnvironmentKindId,
};
use serde_json::{json, Value};

use super::web_search::WebSearchRoom;

const DOOR: &str = "system_web_search";
const WORKER: &str = "system_worker_coder_max";

struct TestLifecycleSink;

impl WorkerEnvironmentLifecycleRecorder for TestLifecycleSink {
    fn record<'a>(
        &'a self,
        _formation: &'a WorkerEnvironmentFormation,
        _lifecycle: octopus_worker_env::WorkerEnvironmentLifecycle,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(async { Ok(()) })
    }
}

fn registry_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../..")
        .canonicalize()
        .unwrap()
}

fn descriptor(id: &str) -> ToolDescriptor {
    load_tool_descriptor_from_dir(&registry_root().join("tool"), id)
        .unwrap()
        .unwrap()
}

fn effective_descriptor(id: &str) -> ToolDescriptor {
    let mut descriptor = descriptor(id);
    descriptor.interface = InterfaceId::new(DOOR);
    descriptor
}

fn formation(
    kind: &str,
    tools: &[String],
    selected_tool: &str,
) -> (WorkerEnvironmentFormation, WorkerEnvKindSpec) {
    let registry =
        WorkerEnvKindRegistry::load_from_dir(&registry_root().join("worker_environment_kind"))
            .unwrap();
    let hashes = tools
        .iter()
        .map(|tool| {
            let value = serde_json::to_value(descriptor(tool)).unwrap();
            let hash = blake3::hash(&octopus_descriptors::canonical_bytes(&value))
                .to_hex()
                .to_string();
            (tool.clone(), hash)
        })
        .collect::<BTreeMap<_, _>>();
    let process_bins = tools
        .iter()
        .map(|tool| (tool.clone(), descriptor(tool).process.bin))
        .collect::<BTreeMap<_, _>>();
    let kind_id = WorkerEnvironmentKindId::new(kind);
    let kinds = vec![kind_id.clone()];
    let door = InterfaceId::new(DOOR);
    let worker = InterfaceId::new(WORKER);
    let formed = registry
        .form(&WorkerEnvironmentFormationRequest {
            door_additional_root_bindings: &Default::default(),
            door_interface: &door,
            door_descriptor_hash: "browser-test-door-hash",
            door_driver_ref: "system_web_search",
            tool: selected_tool,
            tool_descriptor_hashes: &hashes,
            tool_process_bins: &process_bins,
            tool_worker_environment_kinds: &kinds,
            worker: &worker,
            ee: "ee_browser_test",
            run: "run_browser_test",
            granted_worker_environment_kinds: &kinds,
            granted_tools: tools,
            door_root_bindings: &BTreeMap::new(),
            door_instance_dir: std::path::Path::new("."),
            ee_root_slot_allowance: None,
        })
        .unwrap();
    let (kind, _) = registry.get(&kind_id).unwrap();
    (formed, (*kind).clone())
}

fn envelope(
    root: &Path,
    sequence: u64,
    tool: &str,
    arguments: Value,
    tools: &[String],
) -> InterfaceInvocationEnvelope {
    let payload = serde_json::to_vec(&json!({ "tool": tool, "arguments": arguments })).unwrap();
    let artifact_file = InterfaceArtifactFile::write(
        root.join(format!("inbound-{sequence}")),
        "tool.call",
        &payload,
    )
    .unwrap();
    let content = ContentHash::of_bytes(&payload);
    let metadata = InvocationMetadata::new(GrantProjection {
        tools: tools.to_vec(),
        worker_environment_kinds: vec![if tool.starts_with("web.") {
            "web_search".to_string()
        } else {
            "browser_session".to_string()
        }],
        ..GrantProjection::default()
    })
    .with_runtime(RuntimeInvocationMetadata {
        run: RunId::new("run_browser_test"),
        ee: EeId::new("ee_browser_test"),
        worker: InterfaceId::new(WORKER),
        checkpoint: CheckpointId::new(format!("cp_{sequence}")),
        interface: InterfaceId::new(DOOR),
        epoch: 0,
        run_record_hash: None,
    });
    InterfaceInvocationEnvelope {
        artifact: ArtifactRef {
            id: ArtifactId::new(format!("tool.call:{}", content.to_hex())),
            content,
        },
        artifact_file,
        artifact_binding_payloads: Vec::new(),
        metadata: Some(metadata),
    }
}

fn invocation(
    root: &Path,
    sequence: u64,
    tool: &str,
    arguments: Value,
    tools: &[String],
    formation: &WorkerEnvironmentFormation,
    kind: &WorkerEnvKindSpec,
) -> ToolProcessInvocation {
    ToolProcessInvocation {
        request_id: sequence,
        descriptor: effective_descriptor(tool),
        envelope: envelope(root, sequence, tool, arguments, tools),
        source_movement_seq: sequence,
        worker_environment: Some(formation.clone()),
        worker_environment_kind: Some(kind.clone()),
    }
}

fn response(artifact: InterfaceArtifactFile) -> Value {
    serde_json::from_slice(&artifact.read_payload_bytes().unwrap()).unwrap()
}

fn received(result: Result<InterfaceArtifactFile, ToolProcessError>) -> InterfaceArtifactFile {
    result.unwrap_or_else(|error| match error {
        ToolProcessError::Capability(error) | ToolProcessError::Unavailable(error) => {
            panic!("browser room invocation failed: {error}")
        }
    })
}

#[tokio::test]
async fn web_search_uses_its_own_formed_network_room() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}/search", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 4096];
        let read = stream.read(&mut request).unwrap();
        let body = json!({"results": [{"title": "Octopus", "url": "https://octopus.example", "snippet": "artifact-native"}]}).to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(response.as_bytes()).unwrap();
        String::from_utf8_lossy(&request[..read]).to_string()
    });
    let root = tempfile::tempdir().unwrap();
    let room = WebSearchRoom;
    let tools = vec!["web.search".to_string()];
    let (formation, kind) = formation("web_search", &tools, "web.search");
    let mut call = invocation(
        root.path(),
        1,
        "web.search",
        json!({"query": "artifact architecture"}),
        &tools,
        &formation,
        &kind,
    );
    call.descriptor.handler_config = json!({
        "operation": "search",
        "default_provider": "fixture",
        "providers": {
            "fixture": {
                "base_url": base_url,
                "path": "",
                "method": "POST",
                "headers": {},
                "query": {},
                "body": {
                    "argument_fields": {"query": "query", "limit": "limit"}
                },
                "response": {
                    "items_path": "results",
                    "title_paths": ["title"],
                    "url_paths": ["url"],
                    "snippet_paths": ["snippet"]
                },
                "retry": {"max_attempts": 1}
            }
        }
    });
    let searched = response(received(room.receive(call, &TestLifecycleSink).await));
    assert_eq!(searched["ok"], true, "{searched}");
    assert_eq!(searched["body"]["candidate_count"], 1);
    assert!(server.join().unwrap().contains("artifact architecture"));
}

#[tokio::test]
async fn web_search_stops_chunked_response_at_descriptor_ceiling() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}/search", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 4096];
        let _ = stream.read(&mut request).unwrap();
        stream
            .write_all(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n20\r\n0123456789abcdef0123456789abcdef\r\n0\r\n\r\n",
            )
            .unwrap();
    });
    let root = tempfile::tempdir().unwrap();
    let room = WebSearchRoom;
    let tools = vec!["web.search".to_string()];
    let (formation, kind) = formation("web_search", &tools, "web.search");
    let mut call = invocation(
        root.path(),
        1,
        "web.search",
        json!({"query": "bounded"}),
        &tools,
        &formation,
        &kind,
    );
    call.descriptor.handler_config = json!({
        "operation": "search",
        "default_provider": "fixture",
        "max_response_bytes": 16,
        "providers": {
            "fixture": {
                "base_url": base_url,
                "path": "",
                "method": "POST",
                "headers": {},
                "query": {},
                "body": {"argument_fields": {"query": "query"}},
                "response": {"items_path": "results"},
                "retry": {"max_attempts": 1}
            }
        }
    });
    let searched = response(received(room.receive(call, &TestLifecycleSink).await));
    assert_eq!(searched["ok"], false, "{searched}");
    assert!(searched["error"]["message"]
        .as_str()
        .unwrap()
        .contains("exceeds 16 bytes"));
    server.join().unwrap();
}

#[tokio::test]
async fn web_search_failure_artifact_contains_digest_not_provider_body() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}/search", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 4096];
        let _ = stream.read(&mut request).unwrap();
        let body = "provider-private-response-body";
        let response = format!(
            "HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(response.as_bytes()).unwrap();
    });
    let root = tempfile::tempdir().unwrap();
    let room = WebSearchRoom;
    let tools = vec!["web.search".to_string()];
    let (formation, kind) = formation("web_search", &tools, "web.search");
    let mut call = invocation(
        root.path(),
        1,
        "web.search",
        json!({"query": "private failure"}),
        &tools,
        &formation,
        &kind,
    );
    call.descriptor.handler_config = json!({
        "operation": "search",
        "default_provider": "fixture",
        "providers": {
            "fixture": {
                "base_url": base_url,
                "path": "",
                "method": "POST",
                "headers": {},
                "query": {},
                "body": {"argument_fields": {"query": "query"}},
                "response": {"items_path": "results"},
                "retry": {"max_attempts": 1}
            }
        }
    });
    let searched = response(received(room.receive(call, &TestLifecycleSink).await));
    let error = searched["error"]["message"].as_str().unwrap();
    assert!(!error.contains("provider-private-response-body"), "{error}");
    assert!(error.contains("bytes=30 blake3="), "{error}");
    server.join().unwrap();
}

#[tokio::test]
async fn web_extract_maps_batch_documents_inside_the_same_room_contract() {
    let doc = batch_extract_document(None).await;
    assert_eq!(doc["raw_content"], "<p>artifact-native content</p>");
}

#[tokio::test]
async fn web_extract_omits_upstream_html_when_raw_content_is_disabled() {
    let doc = batch_extract_document(Some(false)).await;
    assert_eq!(doc["raw_content"], "");
}

async fn batch_extract_document(include_raw_content: Option<bool>) -> Value {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}/extract", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 4096];
        let read = stream.read(&mut request).unwrap();
        let body = json!({"documents": [{
            "title": "Octopus",
            "url": "https://octopus.example/docs",
            "markdown": "artifact-native content",
            "html": "<p>artifact-native content</p>"
        }]})
        .to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(response.as_bytes()).unwrap();
        String::from_utf8_lossy(&request[..read]).to_string()
    });
    let root = tempfile::tempdir().unwrap();
    let room = WebSearchRoom;
    let tools = vec!["web.extract".to_string()];
    let (formation, kind) = formation("web_search", &tools, "web.extract");
    let mut arguments = json!({"urls": ["https://octopus.example/docs"], "max_chars": 1000});
    if let Some(include) = include_raw_content {
        arguments["include_raw_content"] = json!(include);
    }
    let mut call = invocation(
        root.path(),
        1,
        "web.extract",
        arguments,
        &tools,
        &formation,
        &kind,
    );
    call.descriptor.handler_config = json!({
        "operation": "extract",
        "default_provider": "fixture",
        "providers": {
            "fixture": {
                "base_url": base_url,
                "path": "",
                "method": "POST",
                "headers": {},
                "query": {},
                "body": {"argument_fields": {"urls": "urls"}},
                "response": {
                    "items_path": "documents",
                    "title_paths": ["title"],
                    "url_paths": ["url"],
                    "content_paths": ["markdown"],
                    "raw_content_paths": ["html"]
                },
                "extraction_mode": "batch",
                "retry": {"max_attempts": 1}
            }
        }
    });
    let extracted = response(received(room.receive(call, &TestLifecycleSink).await));
    assert_eq!(extracted["ok"], true, "{extracted}");
    assert_eq!(extracted["body"]["document_count"], 1);
    assert_eq!(
        extracted["body"]["documents"][0]["content"],
        "artifact-native content"
    );
    assert!(server.join().unwrap().contains("octopus.example"));
    extracted["body"]["documents"][0].clone()
}

#[tokio::test]
async fn web_extract_rejects_non_boolean_raw_content_before_provider_selection() {
    let root = tempfile::tempdir().unwrap();
    let tools = vec!["web.extract".to_string()];
    let (formation, kind) = formation("web_search", &tools, "web.extract");
    let mut call = invocation(root.path(), 1, "web.extract",
        json!({"urls":["https://octopus.example"], "include_raw_content":"false"}),
        &tools, &formation, &kind);
    call.descriptor.handler_config = json!({"operation":"extract", "providers":{}});
    let extracted = response(received(WebSearchRoom.receive(call, &TestLifecycleSink).await));
    assert_eq!(extracted["ok"], false);
    assert_eq!(extracted["error"]["message"], "include_raw_content must be a boolean");
}

fn keenable_catalog(tool: &str, base_url: &str) -> Value {
    let mut config = descriptor(tool).handler_config;
    config["providers"]["keenable"]["base_url"] = json!(base_url);
    config
}

#[tokio::test]
async fn web_search_keenable_provider_maps_snippets_from_the_keyless_route() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 4096];
        let read = stream.read(&mut request).unwrap();
        let body = json!({"results": [{
            "title": "Octopus",
            "url": "https://octopus.example",
            "description": "",
            "snippet": "artifact-native page text",
            "published_at": "2026-10-30T12:00:00Z",
            "acquired_at": "2026-11-01T00:00:00Z"
        }]})
        .to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(response.as_bytes()).unwrap();
        String::from_utf8_lossy(&request[..read]).to_string()
    });
    let root = tempfile::tempdir().unwrap();
    let room = WebSearchRoom;
    let tools = vec!["web.search".to_string()];
    let (formation, kind) = formation("web_search", &tools, "web.search");
    let mut call = invocation(
        root.path(),
        1,
        "web.search",
        json!({"query": "artifact architecture", "limit": 3, "provider": "keenable"}),
        &tools,
        &formation,
        &kind,
    );
    call.descriptor.handler_config = keenable_catalog("web.search", &base_url);
    let searched = response(received(room.receive(call, &TestLifecycleSink).await));
    assert_eq!(searched["ok"], true, "{searched}");
    assert_eq!(searched["body"]["provider"], "keenable");
    assert_eq!(searched["body"]["candidate_count"], 1);
    assert_eq!(
        searched["body"]["candidates"][0]["snippet"],
        "artifact-native page text"
    );
    assert_eq!(
        searched["body"]["candidates"][0]["published_at"],
        "2026-10-30T12:00:00Z"
    );
    let request = server.join().unwrap();
    assert!(request.starts_with("POST /v1/search/public "), "{request}");
    assert!(
        request
            .to_ascii_lowercase()
            .contains("x-keenable-title: octopus"),
        "{request}"
    );
    assert!(request.contains("\"max_results\":3"), "{request}");
    assert!(request.contains("artifact architecture"), "{request}");
}

#[tokio::test]
async fn web_extract_keenable_provider_reads_one_page_per_url() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 4096];
        let read = stream.read(&mut request).unwrap();
        let body = json!({
            "url": "https://octopus.example/docs",
            "title": "Octopus",
            "content": "# Octopus\n\nartifact-native content",
            "description": ""
        })
        .to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(response.as_bytes()).unwrap();
        String::from_utf8_lossy(&request[..read]).to_string()
    });
    let root = tempfile::tempdir().unwrap();
    let room = WebSearchRoom;
    let tools = vec!["web.extract".to_string()];
    let (formation, kind) = formation("web_search", &tools, "web.extract");
    let mut call = invocation(
        root.path(),
        1,
        "web.extract",
        json!({"urls": ["https://octopus.example/docs"], "max_chars": 1000, "provider": "keenable"}),
        &tools,
        &formation,
        &kind,
    );
    call.descriptor.handler_config = keenable_catalog("web.extract", &base_url);
    let extracted = response(received(room.receive(call, &TestLifecycleSink).await));
    assert_eq!(extracted["ok"], true, "{extracted}");
    assert_eq!(extracted["body"]["document_count"], 1);
    assert_eq!(extracted["body"]["documents"][0]["title"], "Octopus");
    assert_eq!(extracted["body"]["documents"][0]["raw_content"], "");
    assert_eq!(
        extracted["body"]["documents"][0]["content"],
        "# Octopus\n\nartifact-native content"
    );
    let request = server.join().unwrap();
    let request_line = request.lines().next().unwrap_or_default();
    assert!(
        request_line.starts_with("GET /v1/fetch/public?"),
        "{request}"
    );
    assert!(
        request_line.contains("url=https%3A%2F%2Foctopus.example%2Fdocs"),
        "{request}"
    );
    assert!(request_line.contains("max_chars=1000"), "{request}");
    assert!(
        request
            .to_ascii_lowercase()
            .contains("x-keenable-title: octopus"),
        "{request}"
    );
}

#[tokio::test]
async fn web_search_clamps_limit_to_the_provider_max_limit() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 4096];
        let read = stream.read(&mut request).unwrap();
        let body = json!({"results": [{"title": "Octopus", "url": "https://octopus.example", "snippet": "artifact-native"}]}).to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(response.as_bytes()).unwrap();
        String::from_utf8_lossy(&request[..read]).to_string()
    });
    let root = tempfile::tempdir().unwrap();
    let room = WebSearchRoom;
    let tools = vec!["web.search".to_string()];
    let (formation, kind) = formation("web_search", &tools, "web.search");
    let mut call = invocation(
        root.path(),
        1,
        "web.search",
        json!({"query": "artifact architecture", "limit": 100, "provider": "keenable"}),
        &tools,
        &formation,
        &kind,
    );
    call.descriptor.handler_config = keenable_catalog("web.search", &base_url);
    let searched = response(received(room.receive(call, &TestLifecycleSink).await));
    assert_eq!(searched["ok"], true, "{searched}");
    assert_eq!(searched["body"]["candidate_count"], 1);
    let request = server.join().unwrap();
    assert!(request.contains("\"max_results\":50"), "{request}");
}

#[tokio::test]
async fn web_search_rejects_a_zero_provider_max_limit() {
    let root = tempfile::tempdir().unwrap();
    let room = WebSearchRoom;
    let tools = vec!["web.search".to_string()];
    let (formation, kind) = formation("web_search", &tools, "web.search");
    let mut call = invocation(
        root.path(),
        1,
        "web.search",
        json!({"query": "artifact architecture", "provider": "keenable"}),
        &tools,
        &formation,
        &kind,
    );
    let mut config = keenable_catalog("web.search", "http://127.0.0.1:9");
    config["providers"]["keenable"]["max_limit"] = json!(0);
    call.descriptor.handler_config = config;
    let searched = response(received(room.receive(call, &TestLifecycleSink).await));
    assert_eq!(searched["ok"], false, "{searched}");
    assert!(searched["error"]["message"]
        .as_str()
        .unwrap()
        .contains("max_limit must be at least 1"));
}

#[tokio::test]
async fn default_custom_without_endpoint_fails_closed() {
    for (tool, args) in [
        ("web.search", json!({"query": "example"})),
        ("web.extract", json!({"urls": ["https://example.org"]})),
    ] {
        let root = tempfile::tempdir().unwrap();
        let tools = vec![tool.to_string()];
        let (formation, kind) = formation("web_search", &tools, tool);
        let mut call = invocation(root.path(), 1, tool, args, &tools, &formation, &kind);
        call.descriptor.handler_config["providers"]["custom"]["base_url_env"] =
            json!("OCTOPUS_TEST_UNCONFIGURED_CUSTOM_ENDPOINT");
        let result = response(received(WebSearchRoom.receive(call, &TestLifecycleSink).await));
        assert_eq!(result["ok"], false);
        assert!(result["error"]["message"].as_str().unwrap().contains("has no base URL"));
    }
}

fn youdotcom_server(body: Value) -> (String, std::thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 4096];
        let read = stream.read(&mut request).unwrap();
        let body = body.to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream.write_all(response.as_bytes()).unwrap();
        String::from_utf8_lossy(&request[..read]).to_string()
    });
    (base_url, server)
}

async fn youdotcom_call(
    tool: &str,
    arguments: Value,
    provider: &str,
    base_url: &str,
    key_env: Option<&str>,
) -> Value {
    let root = tempfile::tempdir().unwrap();
    let tools = vec![tool.to_string()];
    let (formation, kind) = formation("web_search", &tools, tool);
    let mut call = invocation(root.path(), 1, tool, arguments, &tools, &formation, &kind);
    let mut config = descriptor(tool).handler_config;
    config["providers"][provider]["base_url"] = json!(base_url);
    if let Some(env) = key_env {
        config["providers"][provider]["auth"]["env"] = json!(env);
    }
    call.descriptor.handler_config = config;
    response(received(WebSearchRoom.receive(call, &TestLifecycleSink).await))
}

#[tokio::test]
async fn web_search_youdotcom_provider_is_keyless_and_clamps_the_limit() {
    let (base_url, server) = youdotcom_server(json!({"results": {"web": [{
        "url": "https://octopus.example",
        "title": "Octopus",
        "snippets": ["artifact-native page text"]
    }]}, "metadata": {"query": "artifact architecture"}}));
    let searched = youdotcom_call(
        "web.search",
        json!({"query": "artifact architecture", "limit": 100, "provider": "youdotcom"}),
        "youdotcom",
        &base_url,
        None,
    )
    .await;
    assert_eq!(searched["ok"], true, "{searched}");
    assert_eq!(searched["body"]["provider"], "youdotcom");
    assert_eq!(searched["body"]["candidate_count"], 1);
    assert_eq!(
        searched["body"]["candidates"][0]["snippet"],
        "artifact-native page text"
    );
    let request = server.join().unwrap();
    assert!(request.starts_with("GET /v1/agents/search?"), "{request}");
    assert!(request.contains("count=50"), "{request}");
    assert!(request.contains("query=artifact"), "{request}");
    let lowered = request.to_ascii_lowercase();
    assert!(
        lowered.contains("user-agent: youdotcom-integration/miuuyy-octopus-si-os"),
        "{request}"
    );
    assert!(!lowered.contains("x-api-key"), "{request}");
}

#[tokio::test]
async fn web_search_youdotcom_keyed_provider_sends_the_key_header() {
    let (base_url, server) = youdotcom_server(json!({"results": {"web": [{
        "url": "https://octopus.example",
        "title": "Octopus",
        "description": "artifact-native description",
        "snippets": ["artifact-native page text"]
    }]}}));
    std::env::set_var("OCTOPUS_TEST_YDC_KEY_SEARCH", "test-key-123");
    let searched = youdotcom_call(
        "web.search",
        json!({"query": "artifact architecture", "limit": 3, "provider": "youdotcom_keyed"}),
        "youdotcom_keyed",
        &base_url,
        Some("OCTOPUS_TEST_YDC_KEY_SEARCH"),
    )
    .await;
    assert_eq!(searched["ok"], true, "{searched}");
    assert_eq!(searched["body"]["candidate_count"], 1);
    let request = server.join().unwrap();
    assert!(request.starts_with("POST /v1/search "), "{request}");
    assert!(request.contains("\"count\":3"), "{request}");
    let lowered = request.to_ascii_lowercase();
    assert!(lowered.contains("x-api-key: test-key-123"), "{request}");
    assert!(
        lowered.contains("user-agent: youdotcom-integration/miuuyy-octopus-si-os"),
        "{request}"
    );
}

#[tokio::test]
async fn web_search_youdotcom_keyed_provider_fails_closed_without_a_key() {
    let searched = youdotcom_call(
        "web.search",
        json!({"query": "artifact architecture", "provider": "youdotcom_keyed"}),
        "youdotcom_keyed",
        "http://127.0.0.1:9",
        Some("OCTOPUS_TEST_YDC_KEY_UNSET"),
    )
    .await;
    assert_eq!(searched["ok"], false, "{searched}");
    assert!(searched["error"]["message"]
        .as_str()
        .unwrap()
        .contains("OCTOPUS_TEST_YDC_KEY_UNSET"));
}

#[tokio::test]
async fn web_extract_youdotcom_keyed_provider_reads_one_page_per_url() {
    let (base_url, server) = youdotcom_server(json!({
        "url": "https://octopus.example/docs",
        "title": "Octopus",
        "contents": {"full_page": {"markdown": "# Octopus\n\nartifact-native content"}}
    }));
    std::env::set_var("OCTOPUS_TEST_YDC_KEY_EXTRACT", "test-key-456");
    let extracted = youdotcom_call(
        "web.extract",
        json!({"urls": ["https://octopus.example/docs"], "provider": "youdotcom_keyed"}),
        "youdotcom_keyed",
        &base_url,
        Some("OCTOPUS_TEST_YDC_KEY_EXTRACT"),
    )
    .await;
    assert_eq!(extracted["ok"], true, "{extracted}");
    assert_eq!(extracted["body"]["document_count"], 1);
    assert_eq!(extracted["body"]["documents"][0]["title"], "Octopus");
    assert_eq!(
        extracted["body"]["documents"][0]["content"],
        "# Octopus\n\nartifact-native content"
    );
    let request = server.join().unwrap();
    assert!(request.starts_with("POST /v1/extract "), "{request}");
    assert!(request.contains("https://octopus.example/docs"), "{request}");
    assert!(
        request.to_ascii_lowercase().contains("x-api-key: test-key-456"),
        "{request}"
    );
}
