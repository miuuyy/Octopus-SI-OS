const http = require("node:http");
const https = require("node:https");
const { requestWatchJson } = require("./watchProfiles.cjs");

const READ_TIMEOUT_MS = 15_000;
const STREAM_IDLE_TIMEOUT_MS = 60_000;
const RECONNECT_DELAY_MS = 2_500;

function createWatchProjectionStore(profile, { onChange = () => {}, onStateChange = () => {} } = {}) {
  const hostname = profile.host.includes(":") ? `[${profile.host}]` : profile.host;
  const endpoint = `${profile.protocol}://${hostname}:${profile.port}`;
  const lifetime = new AbortController();
  let generation = 1;
  let connected = false;
  let lastError = "";
  let eventRequest = null;
  let reconnectTimer = null;

  function runtimeHostState() {
    return {
      available: true, ready: connected, phase: connected ? "ready" : lastError ? "degraded" : "probing",
      ownership: "remote-watch", home: `watch://${profile.id}`, endpoint, pid: null,
      error: lastError, readOnly: true,
      watchProfile: { id: profile.id, name: profile.name, host: profile.host, port: profile.port, protocol: profile.protocol },
    };
  }

  function setConnectionState(ready, error = "") {
    if (lifetime.signal.aborted || (connected === ready && lastError === error)) return;
    connected = ready;
    lastError = error;
    onStateChange(runtimeHostState());
  }

  function ensureWatchers() {
    if (lifetime.signal.aborted || eventRequest || reconnectTimer) return;
    const transport = profile.protocol === "https" ? https : http;
    const req = transport.request({
      hostname: profile.host, port: profile.port, path: "/v1/events", signal: lifetime.signal,
      headers: { accept: "text/event-stream", ...(profile.accessKey ? { authorization: `Bearer ${profile.accessKey}` } : {}) },
    });
    eventRequest = req;
    const handshake = setTimeout(() => req.destroy(new Error("Timed out waiting for streamer events.")), READ_TIMEOUT_MS);
    req.once("close", () => clearTimeout(handshake));
    const disconnected = (error) => {
      if (eventRequest !== req || lifetime.signal.aborted) return;
      eventRequest = null;
      req.destroy();
      setConnectionState(false, error?.message || `Disconnected from ${endpoint}. Reconnecting…`);
      reconnectTimer = setTimeout(() => { reconnectTimer = null; ensureWatchers(); }, RECONNECT_DELAY_MS);
      reconnectTimer.unref();
    };
    req.on("error", disconnected);
    req.setTimeout(STREAM_IDLE_TIMEOUT_MS, () => disconnected(new Error("Streamer stopped sending events.")));
    req.on("response", (res) => {
      clearTimeout(handshake);
      res.on("error", disconnected);
      res.on("close", () => disconnected());
      if (res.statusCode !== 200 || res.headers["content-type"]?.split(";")[0].trim() !== "text/event-stream") {
        disconnected(new Error(res.statusCode === 401 ? "Streamer rejected the access key." : "Streamer returned an invalid event stream."));
        return;
      }
      setConnectionState(true);
      res.setEncoding("utf8");
      let buffer = "";
      res.on("data", (chunk) => {
        if (eventRequest !== req) return;
        buffer += chunk;
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const block = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const data = block.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          if (!data) continue;
          try {
            const event = JSON.parse(data);
            if (!Number.isSafeInteger(event.generation) || !["structure", "runs", "files", "ledger"].includes(event.kind)) throw new Error();
            generation = Math.max(generation + 1, event.generation);
            onChange(generation, event.kind);
          } catch {
            disconnected(new Error("Streamer sent an invalid change event."));
            return;
          }
        }
        if (buffer.length > 64 * 1024) disconnected(new Error("Streamer sent an oversized change event."));
      });
    });
    req.end();
  }

  function read(request) {
    ensureWatchers();
    return requestWatchJson(profile, "/v1/projection", { method: "POST", body: request, timeoutMs: READ_TIMEOUT_MS, signal: lifetime.signal });
  }

  function close() {
    lifetime.abort();
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    eventRequest = null;
    connected = false;
  }

  return { close, ensureWatchers, generation: () => generation, profile, read, runtimeHostState };
}

module.exports = { createWatchProjectionStore };
