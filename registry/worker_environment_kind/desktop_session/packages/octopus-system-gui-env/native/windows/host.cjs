"use strict";

const crypto = require("node:crypto");
const { isDeepStrictEqual: same } = require("node:util");
const { createDesktopTransport, requireCondition: check, shape, nonce } = require("./transport.cjs");
const { createAuthority, verifyResume, digest } = require("./authority.cjs");
const { createApplicationPermissions } = require("./permissions.cjs");

const actions = {
  app_click: "click", app_scroll: "scroll", app_drag: "drag", app_key: "press_key", app_hotkey: "hotkey",
  app_type: "type_text", app_paste: "paste", app_set_value: "set_value", app_secondary_action: "secondary_action",
};
const task = room => ({ runId: room.formation.run, workerEnvironmentId: room.formation.worker_environment_id });
const application = (room, target) => ({ ...task(room), appId: target.app_id, name: target.name,
  title: target.title ?? "", windowId: target.window_id ?? null });

function createWindowsDesktopHost(options) {
  const { requireLive, readTurn, onEvent, setEscape, createDriver } = options;
  const authority = createAuthority(options);
  const permissions = createApplicationPermissions(options);
  const transport = createDesktopTransport({ ...options, dispatch, unavailable: error => disable(error.message) });
  const hostGeneration = transport.generation;
  const rooms = new Map(), pending = new Map();
  let enabled = false, stopped = false, driver = null, owner = null, inFlight = null, observed = null;
  let controlGeneration = 0, revision = 0, epoch = 0, error = null;

  function snapshot() {
    const awaiting = pending.values().next().value;
    return { enabled, owner: owner && task(owner), saved: permissions.list(), error,
      active: inFlight?.active ?? (observed && application(observed.room, observed.target)),
      pending: awaiting ? { ...task(awaiting.room), name: awaiting.target.name } : null };
  }

  function publish() {
    try { setEscape(Boolean(enabled && (owner || inFlight?.active || observed || pending.size))); }
    catch (failure) {
      if (enabled) disable(failure.message);
      throw failure;
    }
    onEvent(snapshot());
  }

  function release(room) {
    if (!room) return;
    if (!inFlight && (owner === room || observed?.room === room)) driver?.close();
    if (owner === room) { owner = null; controlGeneration++; }
    if (observed?.room === room) observed = null;
    for (const [id, entry] of pending) if (entry.room === room) pending.delete(id);
    if (inFlight?.room === room) {
      inFlight.abort.abort();
      driver?.close();
      observed = null;
    }
    room.turn = null;
  }

  function discardObservation() {
    if (observed) driver.close();
    observed = null;
  }

  function disable(message = null) {
    epoch++;
    enabled = false;
    error = message;
    inFlight?.abort.abort();
    driver?.close();
    if (inFlight) inFlight.active = null;
    driver = null;
    owner = null;
    observed = null;
    pending.clear();
    permissions.clearTasks();
    controlGeneration++;
    for (const room of rooms.values()) room.turn = null;
    publish();
  }

  function live() {
    try { requireLive(); }
    catch (failure) { disable(failure.message); throw failure; }
  }

  function status(room) {
    return { enabled, control_generation: controlGeneration, host_generation: hostGeneration,
      control: !enabled ? "stopped" : !owner ? "available" : owner === room ? "held" : "busy" };
  }

  function getRoom(body) {
    const f = body.formation;
    let room = rooms.get(f.worker_environment_id);
    if (room?.released && body.request_kind === "release_formation") return;
    check(!room?.released, "This desktop environment was released.", "replay_rejected");
    if (room) check(same(room.formation, f), "Windows desktop formation changed while in use.");
    if (body.request_kind === "release_formation") return room;
    if (!room) {
      check(rooms.size < 4096, "Windows desktop formation limit reached.");
      room = { formation: f, last: 0, turn: null };
      rooms.set(f.worker_environment_id, room);
    }
    return room;
  }

  function checkCurrent(job) {
    check(!stopped && transport.ready() && enabled && epoch === job.epoch && !job.abort.signal.aborted
      && !job.signal.aborted && inFlight === job, "Computer Use was stopped.", "operator_cancelled");
    live();
  }

  async function verifyTurn(job) {
    const opening = await readTurn(job.room.formation.run);
    checkCurrent(job);
    check(Number.isSafeInteger(opening) && opening >= 0 && opening <= job.body.source_movement_seq
      && (!job.room.turn || job.room.turn.opening === opening),
    "The invoking Computer Use turn is no longer active.", "operator_cancelled");
    job.room.turn ??= { opening };
  }

  function beginTarget(job, target) {
    checkCurrent(job);
    job.active = application(job.room, target);
    publish();
  }

  function operatorResponse(request, current) {
    const answer = request?.payload?.operator_approval_response;
    if (request?.label !== "operator.approval.response" || answer?.decision !== "accept") return;
    const matches = [...pending.values()].filter(({ body }) => body.formation.run === request.runId
      && body.operator_interface === request.interfaceId && body.correlation_id === answer.call_id);
    if (!matches.length) return;
    check(matches.length === 1, "Computer Use response has an ambiguous application request.");
    current();
    matches[0].response = { ...answer };
  }

  function requireTarget(target, selector) {
    check(target && digest(target.app_id) && target.app_id === selector.app_id && target.window_id === selector.window_id
      && typeof target.identity === "string" && target.identity && typeof target.name === "string" && target.name.trim()
      && typeof target.path === "string" && options.windowsStorage.absoluteHostPath(target.path)
      && (!selector.window_id || Number.isSafeInteger(target.pid) && target.pid > 0),
    "Computer Use could not resolve the exact selected application.", "application_changed");
  }

  async function access(job) {
    const { body, room, abort: { signal } } = job;
    const continuing = body.tool.operation === "app_resume";
    const entry = continuing ? pending.get(body.resume.handle) : null;
    if (continuing) {
      verifyResume(body, entry);
      check(entry.room === room && entry.turn === room.turn, "Approval belongs to a previous Computer Use turn.");
      pending.delete(entry.handle);
      if (body.resume.decision !== "accept") {
        publish();
        const declined = body.resume.decision === "decline";
        check(false, declined ? "Operator declined application access." : "Operator cancelled application access.",
          declined ? "operator_declined" : "operator_cancelled");
      }
    }
    const original = continuing ? entry.body : body;
    const launch = original.tool.operation === "app_launch";
    if (launch) check(owner === room, "Acquire Computer Use control before launching an application.", "control_busy");
    const purpose = launch ? "launch" : "window";
    const selector = launch ? original.arguments : original.arguments.app;
    discardObservation();
    const target = await driver.resolve(selector, { signal });
    checkCurrent(job);
    requireTarget(target, selector);
    const instance = launch ? null : crypto.createHash("sha256").update(hostGeneration).update(target.identity).digest("hex").slice(0, 32);
    let grant;
    if (continuing) {
      check(target.identity === entry.target.identity && target.path === entry.target.path
        && target.pid === entry.target.pid && instance === entry.instance,
      "The approved application or window has changed.", "application_changed");
      await verifyTurn(job);
      grant = await permissions.remember(body, target, purpose, () => checkCurrent(job));
    } else {
      grant = permissions.lookup(body, target, purpose);
    }
    checkCurrent(job);
    if (!grant) {
      check(pending.size < 128 && ![...pending.values()].some(value =>
        value.room === room && value.body.correlation_id === body.correlation_id),
      "Another Computer Use approval is already pending for this call.");
      const handle = nonce(), persistent = permissions.persistent();
      pending.set(handle, { handle, body, room, turn: room.turn, instance, target, persistent });
      publish();
      return { approval_required: {
        app_id: target.app_id, name: target.name, window_id: target.window_id ?? null, title: target.title ?? "",
        pid: target.pid ?? null, path: target.path, app_instance_id: instance, handle, allow_persistent_approval: persistent,
      } };
    }
    beginTarget(job, target);
    await verifyTurn(job);
    if (launch) {
      job.effect = true;
      return driver.act(target, "launch_app", {}, { signal });
    }
    const include = original.arguments.include_screenshots !== false;
    const observation = await driver.observe(target, { include_screenshot: include, activate: owner === room, signal });
    checkCurrent(job);
    check(observation.app_id === target.app_id && observation.window_id === target.window_id
      && /^[a-f0-9]{32}$/.test(observation.observation_id) && Array.isArray(observation.elements)
      && (include ? /^[a-f0-9]{32}$/.test(observation.screenshot_id) && typeof observation.image_base64 === "string"
        && observation.image_base64.length > 0 && observation.image_base64.length <= Math.ceil(5 * 1024 * 1024 / 3) * 4
        : observation.screenshot_id === undefined && observation.image_base64 === undefined),
    "Windows returned an invalid observation for the requested window.", "driver_failure");
    const app = { host_generation: hostGeneration, app_instance_id: instance };
    const scope = { grant_request_id: grant.requestId, app, observation_id: observation.observation_id, revision: ++revision,
      control_generation: controlGeneration, window_id: target.window_id };
    observed = { target, room, scope, screenshot: observation.screenshot_id };
    return { ...observation, ...scope };
  }

  async function act(job) {
    const { room, body } = job, args = body.arguments;
    const operation = body.tool.operation;
    check(Object.hasOwn(actions, operation), "Unsupported Windows input operation.", "invalid_request");
    check(owner === room, "Acquire Computer Use control before observing and using input.", "control_busy");
    const current = observed;
    observed = null;
    check(current?.room === room && current.scope.control_generation === controlGeneration
      && Object.entries(current.scope).every(([key, value]) => same(value, args[key]))
      && (args.screenshot_id === undefined || args.screenshot_id === current.screenshot),
    "Input requires the latest unconsumed observation of this exact window.", "stale_observation");
    check(permissions.lookup(body, current.target, "window")?.requestId === current.scope.grant_request_id,
      "The application permission has been revoked.");
    beginTarget(job, current.target);
    await verifyTurn(job);
    job.effect = true;
    return driver.act(current.target, actions[operation], args, { signal: job.abort.signal });
  }

  async function execute(job) {
    const { room, body } = job;
    const operation = body.tool.operation;
    await verifyTurn(job);
    if (operation === "control") {
      if (!owner) {
        discardObservation();
        owner = room;
        controlGeneration++;
        publish();
      }
      return status(room);
    }
    if (operation === "apps") return driver.inventory({ signal: job.abort.signal });
    if (["app_state", "app_launch", "app_resume"].includes(operation)) return access(job);
    return act(job);
  }

  async function dispatch(body, signal) {
    authority.validate(body);
    const startEpoch = epoch;
    const room = getRoom(body);
    if (body.request_kind === "release_formation") {
      if (!room) return { status: "already_absent" };
      release(room);
      permissions.forgetTask(room.formation.run);
      rooms.set(room.formation.worker_environment_id, { released: true });
      publish();
      return { status: "released" };
    }
    await authority.verifySource(body);
    check(!stopped && transport.ready() && epoch === startEpoch && !signal.aborted
      && rooms.get(body.formation.worker_environment_id) === room, "Computer Use disconnected.", "operator_cancelled");
    check(body.source_movement_seq > room.last, "This Computer Use invocation was already processed.", "replay_rejected");
    room.last = body.source_movement_seq;
    const operation = body.tool.operation;
    if (enabled) live();
    if (operation === "status") return status(room);
    check(enabled, "Enable Computer Use in Settings before accessing Windows.", "computer_use_disabled");
    if (operation === "cancel" || operation === "control" && body.arguments.mode === "release") {
      if (operation === "cancel") {
        check((!owner || owner === room) && (!inFlight || inFlight.room === room)
          && (!observed || observed.room === room) && [...pending.values()].every(value => value.room === room),
          "This task cannot cancel another task's input.", "control_busy");
        disable();
      } else {
        release(room);
        publish();
      }
      return status(room);
    }
    check(!inFlight && (!owner || owner === room), "Another task is using Windows Computer Use.", "control_busy");
    const job = { room, body, signal, epoch, abort: new AbortController(), effect: false, active: null };
    inFlight = job;
    const disconnect = () => { if (inFlight === job && epoch === startEpoch) disable("Computer Use disconnected from its task."); };
    signal.addEventListener("abort", disconnect, { once: true });
    try {
      const result = await execute(job);
      checkCurrent(job);
      return result;
    } catch (failure) {
      if (job.effect && (job.abort.signal.aborted || signal.aborted)) failure.indeterminate = true;
      if (failure.code === "desktop_unavailable") disable(failure.message);
      else if (["operator_cancelled", "application_changed", "window_changed", "protected_window"].includes(failure.code)
        || failure.indeterminate) release(room);
      else if (!observed && (Object.hasOwn(actions, operation) || job.active)) driver?.close();
      throw failure;
    } finally {
      signal.removeEventListener("abort", disconnect);
      inFlight = null;
      if (room !== owner && room !== observed?.room && ![...pending.values()].some(value => value.room === room)) room.turn = null;
      publish();
    }
  }

  async function settings(request, current) {
    current();
    shape(request, request?.operation === "revoke" ? ["operation", "appId"] : ["operation"]);
    check(!stopped && transport.ready(), "Windows Computer Use is unavailable.");
    switch (request.operation) {
      case "status": break;
      case "enable": {
        check(!inFlight, "Windows Computer Use is still stopping.");
        if (enabled) break;
        const generation = epoch;
        driver ??= createDriver();
        await driver.checkSession();
        current();
        check(epoch === generation && !stopped && transport.ready(), "Computer Use stopped during activation.");
        enabled = true;
        error = null;
        publish();
        break;
      }
      case "disable":
      case "stop":
        disable();
        break;
      case "revoke":
        check(digest(request.appId), "Invalid Windows application.");
        if (inFlight || observed?.target.app_id === request.appId
          || [...pending.values()].some(value => value.target.app_id === request.appId)) disable();
        await permissions.revoke(request.appId, current);
        publish();
        break;
      default: check(false, "Unsupported Windows Computer Use setting.", "invalid_request");
    }
    current();
    return snapshot();
  }

  async function refresh() {
    if (!enabled) return;
    live();
    const active = new Set([owner, observed?.room, inFlight?.room, ...[...pending.values()].map(item => item.room)]);
    active.delete(null);
    active.delete(undefined);
    for (const room of active) {
      const turn = room.turn;
      if (!turn) continue;
      const opening = await readTurn(room.formation.run);
      if (room.turn === turn && turn.opening !== opening) { release(room); publish(); }
    }
  }

  return {
    async start() { await permissions.load(); return transport.start(); },
    snapshot, settings, refresh, disable, operatorResponse,
    async stop() {
      stopped = true;
      try { disable(); } finally { await transport.stop(); }
    },
  };
}

module.exports = { createWindowsDesktopHost };
