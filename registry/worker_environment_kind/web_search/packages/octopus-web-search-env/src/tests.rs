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

fn formation(selected_tool: &str) -> (WorkerEnvironmentFormation, WorkerEnvKindSpec) {
    let registry =
        WorkerEnvKindRegistry::load_from_dir(&registry_root().join("worker_environment_kind"))
            .unwrap();
    let tools = vec![selected_tool.to_string()];
    let desc = descriptor(selected_tool);
    let value = serde_json::to_value(&desc).unwrap();
    let hashes = BTreeMap::from([(
        selected_tool.to_string(),
        blake3::hash(&octopus_descriptors::canonical_bytes(&value))
            .to_hex()
            .to_string(),
    )]);
    let process_bins = BTreeMap::from([(selected_tool.to_string(), desc.process.bin)]);
    let kind_id = WorkerEnvironmentKindId::new("web_search");
    let kinds = vec![kind_id.clone()];
    let door = InterfaceId::new(DOOR);
    let worker = InterfaceId::new(WORKER);
    let formed = registry
        .form(&WorkerEnvironmentFormationRequest {
            door_additional_root_bindings: &Default::default(),
            door_interface: &door,
            door_descriptor_hash: "web-search-test-door-hash",
            door_driver_ref: "system_web_search",
            tool: selected_tool,
            tool_descriptor_hashes: &hashes,
            tool_process_bins: &process_bins,
            tool_worker_environment_kinds: &kinds,
            worker: &worker,
            ee: "ee_web_search_test",
            run: "run_web_search_test",
            granted_worker_environment_kinds: &kinds,
            granted_tools: &tools,
            door_root_bindings: &BTreeMap::new(),
            door_instance_dir: std::path::Path::new("."),
            ee_root_slot_allowance: None,
        })
        .unwrap();
    let (kind, _) = registry.get(&kind_id).unwrap();
    (formed, (*kind).clone())
}

fn envelope(root: &Path, sequence: u64, tool: &str, arguments: Value) -> InterfaceInvocationEnvelope {
    let payload = serde_json::to_vec(&json!({ "tool": tool, "arguments": arguments })).unwrap();
    let artifact_file = InterfaceArtifactFile::write(
        root.join(format!("inbound-{sequence}")),
        "tool.call",
        &payload,
    )
    .unwrap();
    let content = ContentHash::of_bytes(&payload);
    let metadata = InvocationMetadata::new(GrantProjection {
        tools: vec![tool.to_string()],
        worker_environment_kinds: vec!["web_search".to_string()],
        ..GrantProjection::default()
    })
    .with_runtime(RuntimeInvocationMetadata {
        run: RunId::new("run_web_search_test"),
        ee: EeId::new("ee_web_search_test"),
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

async fn run_web_call(tool: &str, arguments: Value, handler_config: Value) -> Value {
    let root = tempfile::tempdir().unwrap();
    let (formation, kind) = formation(tool);
    let mut call = ToolProcessInvocation {
        request_id: 1,
        descriptor: effective_descriptor(tool),
        envelope: envelope(root.path(), 1, tool, arguments),
        source_movement_seq: 1,
        worker_environment: Some(formation),
        worker_environment_kind: Some(kind),
    };
    call.descriptor.handler_config = handler_config;
    let artifact = WebSearchRoom
        .receive(call, &TestLifecycleSink)
        .await
        .unwrap_or_else(|error| match error {
            ToolProcessError::Capability(error) | ToolProcessError::Unavailable(error) => {
                panic!("web search room invocation failed: {error}")
            }
        });
    serde_json::from_slice(&artifact.read_payload_bytes().unwrap()).unwrap()
}

fn spawn_raw_http_server(
    path_suffix: &str,
    raw_response: Vec<u8>,
) -> (String, std::thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base_url = format!("http://{}{path_suffix}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut request = [0u8; 4096];
        let read = stream.read(&mut request).unwrap();
        stream.write_all(&raw_response).unwrap();
        String::from_utf8_lossy(&request[..read]).to_string()
    });
    (base_url, server)
}

fn spawn_http_server(
    path_suffix: &str,
    status: &str,
    content_type: &str,
    body: String,
) -> (String, std::thread::JoinHandle<String>) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    spawn_raw_http_server(path_suffix, response.into_bytes())
}

fn fixture_search_config(
    base_url: &str,
    max_response_bytes: Option<u64>,
    detailed_mapping: bool,
) -> Value {
    let mut config = json!({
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
                    "argument_fields": if detailed_mapping {
                        json!({"query": "query", "limit": "limit"})
                    } else {
                        json!({"query": "query"})
                    }
                },
                "response": if detailed_mapping {
                    json!({
                        "items_path": "results",
                        "title_paths": ["title"],
                        "url_paths": ["url"],
                        "snippet_paths": ["snippet"]
                    })
                } else {
                    json!({"items_path": "results"})
                },
                "retry": {"max_attempts": 1}
            }
        }
    });
    if let Some(limit) = max_response_bytes {
        config["max_response_bytes"] = json!(limit);
    }
    config
}

#[tokio::test]
async fn web_search_uses_its_own_formed_network_room() {
    let (base_url, server) = spawn_http_server(
        "/search",
        "200 OK",
        "application/json",
        json!({"results": [{"title": "Octopus", "url": "https://octopus.example", "snippet": "artifact-native"}]}).to_string(),
    );
    let searched = run_web_call(
        "web.search",
        json!({"query": "artifact architecture"}),
        fixture_search_config(&base_url, None, true),
    )
    .await;
    assert_eq!(searched["ok"], true, "{searched}");
    assert_eq!(searched["body"]["candidate_count"], 1);
    assert!(server.join().unwrap().contains("artifact architecture"));
}

#[tokio::test]
async fn web_search_stops_chunked_response_at_descriptor_ceiling() {
    let (base_url, server) = spawn_raw_http_server(
        "/search",
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n20\r\n0123456789abcdef0123456789abcdef\r\n0\r\n\r\n".to_vec(),
    );
    let searched = run_web_call(
        "web.search",
        json!({"query": "bounded"}),
        fixture_search_config(&base_url, Some(16), false),
    )
    .await;
    assert_eq!(searched["ok"], false, "{searched}");
    assert!(searched["error"]["message"]
        .as_str()
        .unwrap()
        .contains("exceeds 16 bytes"));
    server.join().unwrap();
}

#[tokio::test]
async fn web_search_failure_artifact_contains_digest_not_provider_body() {
    let (base_url, server) = spawn_http_server(
        "/search",
        "403 Forbidden",
        "text/plain",
        "provider-private-response-body".to_string(),
    );
    let searched = run_web_call(
        "web.search",
        json!({"query": "private failure"}),
        fixture_search_config(&base_url, None, false),
    )
    .await;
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
    let (base_url, server) = spawn_http_server(
        "/extract",
        "200 OK",
        "application/json",
        json!({"documents": [{
            "title": "Octopus",
            "url": "https://octopus.example/docs",
            "markdown": "artifact-native content",
            "html": "<p>artifact-native content</p>"
        }]})
        .to_string(),
    );
    let mut arguments = json!({"urls": ["https://octopus.example/docs"], "max_chars": 1000});
    if let Some(include) = include_raw_content {
        arguments["include_raw_content"] = json!(include);
    }
    let extracted = run_web_call(
        "web.extract",
        arguments,
        json!({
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
        }),
    )
    .await;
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
    let extracted = run_web_call(
        "web.extract",
        json!({"urls":["https://octopus.example"], "include_raw_content":"false"}),
        json!({"operation":"extract", "providers":{}}),
    )
    .await;
    assert_eq!(extracted["ok"], false);
    assert_eq!(extracted["error"]["message"], "include_raw_content must be a boolean");
}

fn keenable_catalog(tool: &str, base_url: &str) -> Value {
    let mut config = descriptor(tool).handler_config;
    config["providers"]["keenable"]["base_url"] = json!(base_url);
    config
}

async fn run_keenable_call(tool: &str, arguments: Value, response_body: Value) -> (Value, String) {
    let (base_url, server) = spawn_http_server(
        "",
        "200 OK",
        "application/json",
        response_body.to_string(),
    );
    let result = run_web_call(tool, arguments, keenable_catalog(tool, &base_url)).await;
    (result, server.join().unwrap())
}

#[tokio::test]
async fn web_search_keenable_provider_maps_snippets_from_the_keyless_route() {
    let (searched, request) = run_keenable_call(
        "web.search",
        json!({"query": "artifact architecture", "limit": 3, "provider": "keenable"}),
        json!({"results": [{
            "title": "Octopus",
            "url": "https://octopus.example",
            "description": "",
            "snippet": "artifact-native page text",
            "published_at": "2026-10-30T12:00:00Z",
            "acquired_at": "2026-11-01T00:00:00Z"
        }]}),
    )
    .await;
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
    let (extracted, request) = run_keenable_call(
        "web.extract",
        json!({"urls": ["https://octopus.example/docs"], "max_chars": 1000, "provider": "keenable"}),
        json!({
            "url": "https://octopus.example/docs",
            "title": "Octopus",
            "content": "# Octopus\n\nartifact-native content",
            "description": ""
        }),
    )
    .await;
    assert_eq!(extracted["ok"], true, "{extracted}");
    assert_eq!(extracted["body"]["document_count"], 1);
    assert_eq!(extracted["body"]["documents"][0]["title"], "Octopus");
    assert_eq!(extracted["body"]["documents"][0]["raw_content"], "");
    assert_eq!(
        extracted["body"]["documents"][0]["content"],
        "# Octopus\n\nartifact-native content"
    );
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
    let (searched, request) = run_keenable_call(
        "web.search",
        json!({"query": "artifact architecture", "limit": 100, "provider": "keenable"}),
        json!({"results": [{"title": "Octopus", "url": "https://octopus.example", "snippet": "artifact-native"}]}),
    )
    .await;
    assert_eq!(searched["ok"], true, "{searched}");
    assert_eq!(searched["body"]["candidate_count"], 1);
    assert!(request.contains("\"max_results\":50"), "{request}");
}

#[tokio::test]
async fn web_search_rejects_a_zero_provider_max_limit() {
    let mut config = keenable_catalog("web.search", "http://127.0.0.1:9");
    config["providers"]["keenable"]["max_limit"] = json!(0);
    let searched = run_web_call(
        "web.search",
        json!({"query": "artifact architecture", "provider": "keenable"}),
        config,
    )
    .await;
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
        let mut config = effective_descriptor(tool).handler_config;
        config["providers"]["custom"]["base_url_env"] =
            json!("OCTOPUS_TEST_UNCONFIGURED_CUSTOM_ENDPOINT");
        let result = run_web_call(tool, args, config).await;
        assert_eq!(result["ok"], false);
        assert!(result["error"]["message"].as_str().unwrap().contains("has no base URL"));
    }
}
