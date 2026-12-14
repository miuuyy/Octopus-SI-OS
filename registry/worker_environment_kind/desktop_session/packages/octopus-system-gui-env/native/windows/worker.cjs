"use strict";

const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const protocol = "2025-06-18";
const maxFrame = 16 * 1024 * 1024;
const windowTools = ["bring_to_front", "get_window_state", "click", "drag", "scroll", "hotkey", "press_key", "type_text", "set_value"];

function failure(code, message, indeterminate = false) {
  return Object.assign(new Error(message), { code, indeterminate });
}

function cancelled() {
  return failure("cancelled", "Windows desktop access was stopped.");
}

function malformed() {
  return failure("invalid_driver_response", "Windows desktop driver returned an invalid response.");
}

function check(signal) {
  if (signal?.aborted) throw cancelled();
}

function environment() {
  const env = Object.create(null);
  for (const name of ["SystemRoot", "SystemDrive", "windir", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "ProgramData", "ProgramFiles", "ProgramFiles(x86)"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

function createWorkers(directory) {
  if (!path.isAbsolute(directory)) throw new Error("Windows driver directory must be absolute");
  const children = new Set();

  function spawn(binary, args, env, onExit) {
    const child = childProcess.spawn(path.join(directory, binary), args, {
      cwd: directory, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    });
    let closed = false;
    function stop(error = cancelled()) {
      if (closed) return;
      closed = true;
      children.delete(stop);
      child.stdin.destroy();
      child.stdout.destroy();
      if (child.exitCode == null && child.signalCode == null) child.kill();
      onExit(error);
    }
    children.add(stop);
    const broken = () => stop(failure("driver_unavailable", "Windows desktop driver is unavailable."));
    child.on("error", broken);
    child.stdin.on("error", broken);
    child.stdout.on("error", broken);
    child.on("close", code => code === null ? broken() : stop(code === 0 ? null : code));
    return { child, stop, closed: () => closed };
  }

  function guard(args, signal) {
    check(signal);
    return new Promise((resolve, reject) => {
      const chunks = [];
      let bytes = 0;
      const { child, stop } = spawn("octopus-windows-desktop.exe", args.map(String), environment(), error => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        if (error instanceof Error) return reject(error);
        if (error === 3) return reject(failure("desktop_unavailable", "Unlock Windows or reconnect to Remote Desktop before using Computer Use."));
        if (error === 7) return reject(failure("desktop_unavailable", "Computer Use needs a standard Windows session. Open Octopus without Run as administrator. If this account always runs elevated, sign in with a standard account."));
        if (error === 4) return reject(failure("window_changed", "The selected window is unavailable or its owner changed. Select a window again."));
        if (error === 5) return reject(failure("window_not_foreground", "Bring the selected window to the foreground, remove any obstruction and observe it again."));
        if (error === 6) return reject(failure("protected_window", "The window contains a protected field or its privacy could not be checked."));
        if (error !== null) return reject(failure("driver_unavailable", "The Windows window check failed."));
        try {
          const result = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
          const lines = result === "" ? [] : result.trimEnd().split(/\r?\n/);
          if (lines.length > 1152 || (!["--inventory", "--applications"].includes(args[0]) && lines.length !== 1)) throw malformed();
          resolve(lines.map(line => JSON.parse(line)));
        } catch { reject(malformed()); }
      });
      const timeout = setTimeout(() => stop(failure("driver_timeout", "The Windows window check timed out.")), 6000);
      const abort = () => stop(cancelled());
      signal?.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", data => {
        bytes += data.length;
        if (bytes > 4 * 1024 * 1024) return stop(malformed());
        chunks.push(data);
      });
      child.stdin.end();
    });
  }

  async function open(target, signal) {
    check(signal);
    const launch = target.window_id === undefined;
    const grant = launch ? { apps: [{ executable: target.path, launch: true }] }
      : { desktop: { display: false, windows: [{ pid: target.pid, window_id: target.window_id }] } };
    const allowed = launch ? ["launch_app"] : windowTools;
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "octopus-cua-"));
    const manifest = path.join(scratch, "capabilities.json");
    let pending, worker;
    let nextId = 0;
    function request(method, params, signal) {
      check(signal);
      if (worker.closed()) throw failure("driver_closed", "The Windows observation has ended. Observe the window again.");
      if (pending) throw failure("driver_busy", "The Windows desktop driver is busy.");
      return new Promise((resolve, reject) => {
        const abort = () => worker.stop(cancelled());
        const timer = setTimeout(() => worker.stop(failure("driver_timeout", "Windows desktop driver timed out.")), 10000);
        const id = ++nextId;
        pending = { id, finish(error, result) {
          pending = undefined;
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          if (error) reject(error);
          else resolve(result);
        } };
        signal?.addEventListener("abort", abort, { once: true });
        worker.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    }
    try {
      fs.writeFileSync(manifest, JSON.stringify({
        version: 3, expires_after: "2m", idle_timeout: "2m", resources: grant, allow: { tools: allowed },
      }), { flag: "wx", mode: 0o600 });
      worker = spawn("cua-driver.exe", ["mcp", "--direct", "--no-overlay"], {
        ...environment(),
        CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
        CUA_DRIVER_RS_UPDATE_CHECK: "0",
        CUA_DRIVER_PERMISSION_MODE: "bounded",
        CUA_DRIVER_CAPABILITY_MANIFEST_FILE: manifest,
        CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED: "1",
      }, error => {
        pending?.finish(error instanceof Error ? error : failure("driver_closed", "Windows desktop driver stopped."));
      });
      const chunks = [];
      let bytes = 0;
      worker.child.stdout.on("data", data => {
        bytes += data.length;
        if (!pending || bytes > maxFrame) return worker.stop(malformed());
        chunks.push(data);
        const end = data.indexOf(10);
        if (end < 0) return;
        if (end !== data.length - 1) return worker.stop(malformed());
        let response;
        try {
          response = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, bytes)));
        } catch { return worker.stop(malformed()); }
        chunks.length = bytes = 0;
        if (response?.jsonrpc !== "2.0" || response.id !== pending.id) return worker.stop(malformed());
        if (response.error) return worker.stop(failure("driver_refused", "Windows desktop driver refused the request."));
        if (!response.result || typeof response.result !== "object" || Array.isArray(response.result)) return worker.stop(malformed());
        pending.finish(null, response.result);
      });
      const result = await request("initialize", {
        protocolVersion: protocol, capabilities: {}, clientInfo: { name: "Octopus", version: "1" },
      }, signal);
      if (result.protocolVersion !== protocol || result.serverInfo?.name !== "cua-driver" || result.serverInfo.version !== "0.52.0" || !result.capabilities?.tools) {
        throw failure("driver_version_mismatch", "Windows desktop requires Cua Driver 0.52.0.");
      }
      worker.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      return {
        close: () => worker.stop(),
        async call(name, args, signal) {
          if (!allowed.includes(name) || (launch ? args.path !== target.path :
            args.pid !== target.pid || args.window_id !== target.window_id || (args.scope && args.scope !== "window"))) {
            throw failure("wrong_target", "The operation is outside the selected application.");
          }
          const result = await request("tools/call", { name, arguments: args }, signal);
          if (result.structuredContent?.effect === "refused") {
            const error = result.structuredContent.code === "foreground_unavailable"
              ? failure("window_not_foreground", "Windows could not focus the approved window. Observe it again.")
              : failure("input_refused", "Windows refused the action before input. Observe the selected window again.");
            throw error;
          }
          if (result.isError === true) throw failure("driver_refused", "Windows desktop driver refused the operation. Observe the application before proceeding.");
          if (!Array.isArray(result.content) || (result.isError !== undefined && result.isError !== false)) throw malformed();
          return result;
        },
      };
    } catch (error) {
      worker?.stop();
      throw error;
    } finally {
      try { fs.rmSync(scratch, { recursive: true, force: true }); }
      catch {
        worker?.stop();
        throw failure("driver_configuration", "Could not remove the temporary Windows desktop permission file.");
      }
    }
  }

  function close() {
    for (const stop of children) stop();
  }

  return { guard, open, close };
}

module.exports = { createWorkers, failure, check, malformed };
