"use strict";

const { isDeepStrictEqual: same } = require("node:util");
const { windowsTool } = require("./catalog.cjs");
const { requireCondition: check, shape, decode } = require("./transport.cjs");

const header = ["schema_version", "host_generation", "challenge", "request_id", "request_kind", "formation"];
const invocation = [...header, "source_movement_seq", "artifact_content_hash", "run_id", "tool",
  "tool_descriptor", "arguments", "correlation_id", "operator_interface", "resume_tool"];
const identity = value => typeof value === "string" && value && value.length <= 2048
  && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const requestId = value => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);

function checkArtifact(ref, label, hash) {
  shape(ref, ["id", "content"]);
  check(ref.id === label + ":" + hash && same(ref.content, [...Buffer.from(hash, "hex")]),
    "Computer Use artifact does not match the admitted movement.");
}

function createAuthority({ validFormation, descriptorHash, compile, readSource }) {
  const validators = new Map();
  function validate(body) {
    const release = body.request_kind === "release_formation";
    shape(body, release ? [...header, "release_mode"] : body.tool?.operation === "app_resume" ? [...invocation, "resume"] : invocation);
    const formation = body.formation;
    check(formation && validFormation(formation) && formation.worker_environment_kind === "desktop_session"
      && formation.requires_release === true, "Invalid Windows desktop formation.");
    if (release) {
      check(["live_owner", "cold_recovery"].includes(body.release_mode), "Unsupported Computer Use release.");
      return;
    }
    check(body.request_kind === "invocation" && body.run_id === formation.run && identity(body.correlation_id)
      && identity(body.operator_interface) && identity(body.resume_tool)
      && Number.isSafeInteger(body.source_movement_seq) && body.source_movement_seq > 0 && digest(body.artifact_content_hash),
    "Computer Use requires the exact admitted task, tool call and source artifact.");
    shape(body.tool, ["id", "operation"]);
    const { id, operation } = body.tool;
    check(identity(id) && identity(operation) && formation.granted_tools.includes(id),
      "Computer Use operation is outside this task's formed tools.");
    check(typeof body.tool_descriptor === "string" && body.tool_descriptor.length <= 1024 * 1024, "Invalid desktop tool descriptor.");
    const bytes = Buffer.from(body.tool_descriptor, "base64");
    check(bytes.toString("base64") === body.tool_descriptor && descriptorHash(bytes) === formation.tool_descriptor_hashes[id],
      "Desktop tool descriptor differs from the formation.");
    const tool = decode(bytes);
    check(tool.id === id && tool.interface === formation.door_interface && tool.handler_config?.operation === operation
      && same(tool.supported_worker_environment_kinds, ["desktop_session"])
      && tool.process?.authority?.allow_local_ipc === true && tool.process.authority.allow_network === false
      && same(tool.process.private_read_subpaths, [{ path: "secrets/desktop-native-host.auth", optional: true,
        connect: { root_slot: "desktop_native_host_root", relative_path: "engine.sock" } }]),
    "Desktop tool does not own this door or operation.");
    if (!validators.has(operation)) validators.set(operation, compile(windowsTool(operation).args_schema));
    check(validators.get(operation)(body.arguments), "Computer Use arguments do not match this operation.", "invalid_request");
    if (operation.startsWith("app_")) {
      check(formation.granted_tools.includes(body.resume_tool) && (operation === "app_resume") === (id === body.resume_tool),
        "Computer Use requires its exact formed continuation tool.");
    }
  }

  async function verifySource(body) {
    const approval = body.tool.operation === "app_resume";
    const payload = await readSource(body, approval ? "operator.approval.response" : "tool.call");
    if (!approval) {
      check(payload?.tool === body.tool.id && payload.correlation_id === body.correlation_id && same(payload.arguments, body.arguments),
        "Computer Use call does not match the admitted artifact.");
      return;
    }
    const response = body.resume;
    shape(response, ["request_id", "call_id", "handle", "decision", "original", "application", "operator_artifact",
      ...(response?.decision === "cancel" ? [] : ["selected_persistence"])]);
    checkArtifact(response.operator_artifact, "operator.approval.response", body.artifact_content_hash);
    const answer = { request_id: response.request_id, call_id: response.call_id, decision: response.decision,
      ...(response.decision === "cancel" ? {} : { selected_persistence: response.selected_persistence }) };
    check(requestId(response.request_id) && response.request_id === body.arguments.request_id
      && body.correlation_id === "app-resume:" + response.request_id.slice(7)
      && same(payload, { operator_approval_response: answer })
      && (response.decision === "accept" && ["always", "session"].includes(response.selected_persistence)
        || response.decision === "decline" && response.selected_persistence === "once" || response.decision === "cancel"),
    "Computer Use continuation differs from the admitted operator response.");
  }
  return { validate, verifySource };
}

function verifyResume(body, pending) {
  const res = body.resume;
  check(pending && pending.handle === res.handle, "Computer Use approval is missing, expired or already consumed.");
  const original = pending.body, f = original.formation, target = pending.target;
  check(same(f, body.formation) && original.operator_interface === body.operator_interface
    && original.resume_tool === body.tool.id && original.correlation_id === res.call_id
    && original.source_movement_seq < body.source_movement_seq,
  "Computer Use approval belongs to a different task or application request.");
  checkArtifact(res.original?.source_artifact, "tool.call", original.artifact_content_hash);
  check(same(res.original, { run: f.run, ee: f.ee, worker: f.worker, door_interface: f.door_interface,
    tool: original.tool.id, correlation_id: original.correlation_id, arguments: original.arguments,
    source_movement_seq: original.source_movement_seq, source_artifact: res.original.source_artifact }),
  "Computer Use continuation changed its original call.");
  check(same(res.application, {
    bundle_id: target.app_id, bundle_path: target.path, display_name: target.name,
    instance: target.window_id ? {
      app: { host_generation: body.host_generation, app_instance_id: pending.instance },
      process_id: target.pid, launch_time_unix_ms: null,
    } : null,
  }), "Computer Use continuation changed the approved application.");
  check(res.selected_persistence !== "always" || pending.persistent, "Permanent permission was not offered for this target.");
  if (res.decision === "accept") {
    check(same(pending.response, { decision: res.decision, call_id: res.call_id, request_id: res.request_id,
      selected_persistence: res.selected_persistence }), "The operator did not approve this application from the active client.");
  }
}

module.exports = { createAuthority, verifyResume, digest, requestId };
