const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const { isIP } = require("node:net");
const path = require("node:path");
const { writeJsonFileAtomicallySync } = require("./atomicJsonFile.cjs");

const PROBE_TIMEOUT_MS = 5_000;
const MAX_PROFILES = 32;
const MAX_RESPONSE_BYTES = 128 * 1024 * 1024;

function normalizeWatchProfileInput(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Watcher profile configuration is required.");
  }
  const name = String(input.name ?? "").trim();
  if (!name || name.length > 80) {
    throw new Error("Enter a profile name (1 to 80 characters).");
  }
  const hostInput = String(input.host ?? "").trim();
  let host = hostInput;
  let protocol = input.protocol ?? "http";
  if (!["http", "https"].includes(protocol)) throw new Error("Choose HTTP or HTTPS for the watcher.");
  const explicitUrl = /^https?:\/\//i.test(host);
  let port = input.port;
  try {
    if (!host || /[\s\\?#\x00-\x1f]/.test(host)) throw new Error();
    const address = !explicitUrl && isIP(host) === 6 ? `[${host}]` : host;
    const parsed = new URL(explicitUrl ? address : `${protocol}://${address}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || !parsed.hostname) throw new Error();
    host = parsed.hostname.replace(/^\[|\]$/g, "");
    protocol = parsed.protocol.slice(0, -1);
    if (host.length > 255) throw new Error();
    const authority = (explicitUrl ? hostInput.replace(/^https?:\/\//i, "") : address).split("/")[0];
    const embeddedPort = /(?:\]|^[^:]+):(\d+)$/.exec(authority)?.[1];
    port = embeddedPort || port || (explicitUrl ? (protocol === "https" ? 443 : 80) : 8790);
  } catch {
    throw new Error("Enter a host, IP address, or HTTP(S) origin.");
  }
  port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Enter a valid port number (1 to 65535).");
  }
  const accessKey = typeof input.accessKey === "string" ? input.accessKey.trim() : "";
  if (accessKey.length > 512) {
    throw new Error("Access key is too long.");
  }
  return { name, host, port, protocol, accessKey };
}

function publicWatchProfile(profile) {
  return {
    id: profile.id,
    name: profile.name,
    host: profile.host,
    port: profile.port,
    protocol: profile.protocol === "https" ? "https" : "http",
    hasAccessKey: Boolean(profile.accessKey),
    createdAt: profile.createdAt || null,
    lastConnectedAt: profile.lastConnectedAt || null,
  };
}

function requestWatchJson(target, pathname, { method = "GET", body = null, timeoutMs = PROBE_TIMEOUT_MS, signal } = {}) {
  const transport = target.protocol === "https" ? https : http;
  const serialized = body === null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const headers = {
      accept: "application/json",
      ...(target.accessKey ? { authorization: `Bearer ${target.accessKey}` } : {}),
      ...(serialized !== null ? {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(serialized),
      } : {}),
    };
    const req = transport.request({
      hostname: target.host,
      port: target.port,
      path: pathname,
      method,
      headers,
      signal,
    }, (res) => {
      const chunks = [];
      res.on("error", reject);
      let bytes = 0;
      res.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_RESPONSE_BYTES) {
          res.destroy(new Error("Streamer response exceeds the 128 MiB limit."));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          reject(new Error("Streamer returned invalid JSON."));
          return;
        }
        if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) reject(new Error("Streamer returned an invalid projection."));
          else resolve(parsed);
          return;
        }
        const detail = typeof parsed?.error === "string" ? parsed.error : `HTTP ${res.statusCode || 0}`;
        if (res.statusCode === 401) {
          reject(new Error(`Streamer rejected the access key (${detail}).`));
          return;
        }
        reject(new Error(`Streamer request failed: ${detail}`));
      });
    });
    const deadline = setTimeout(() => {
      req.destroy(new Error(`Timed out connecting to ${target.host}:${target.port}. Check that the streamer is running and reachable.`));
    }, timeoutMs);
    req.once("close", () => clearTimeout(deadline));
    req.on("error", (error) => {
      const code = error?.code || "";
      if (code === "ECONNREFUSED") {
        reject(new Error(`Could not connect to ${target.host}:${target.port} (connection refused). Make sure the Octopus Streamer is running on that machine.`));
        return;
      }
      if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
        reject(new Error(`Host "${target.host}" could not be resolved. Check the IP or hostname and network access.`));
        return;
      }
      reject(error instanceof Error ? error : new Error(String(error)));
    });
    if (serialized !== null) req.write(serialized);
    req.end();
  });
}

async function probeWatchSource(input) {
  const normalized = normalizeWatchProfileInput({
    name: input?.name || "probe",
    host: input?.host,
    port: input?.port,
    protocol: input?.protocol,
    accessKey: input?.accessKey,
  });
  const info = await requestWatchJson(normalized, "/v1/info", { method: "GET" });
  if (info.contract !== "octopus.watch.v1" || info.readOnly !== true || !["full", "ledger-only"].includes(info.mode)) {
    throw new Error(`Endpoint ${normalized.host}:${normalized.port} is not an Octopus Watch Streamer.`);
  }
  if (![info.movementsCount, info.runsCount].every(n => Number.isSafeInteger(n) && n >= 0)
    || (info.latestSeq !== null && (!Number.isSafeInteger(info.latestSeq) || info.latestSeq < 0))
    || typeof info.sourceLabel !== "string" || typeof info.requiresKey !== "boolean") {
    throw new Error("Streamer returned incomplete source information.");
  }
  return {
    reachable: true,
    host: normalized.host,
    port: normalized.port,
    protocol: normalized.protocol,
    mode: info.mode,
    sourceLabel: info.sourceLabel,
    movementsCount: info.movementsCount,
    runsCount: info.runsCount,
    latestSeq: info.latestSeq,
    requiresKey: info.requiresKey,
  };
}

function createWatchProfileStore(options = {}) {
  if (!path.isAbsolute(options.storagePath || "")) throw new Error("Watch profile store requires an absolute storagePath.");
  const storagePath = path.resolve(options.storagePath);

  function readAll() {
    if (!fs.existsSync(storagePath)) return [];
    const raw = JSON.parse(fs.readFileSync(storagePath, "utf8"));
    if (raw?.version !== 1 || !Array.isArray(raw.profiles) || raw.profiles.some(item => !item || typeof item.id !== "string" || typeof item.host !== "string")) {
      throw new Error("The watcher profile file is invalid.");
    }
    return raw.profiles.map(profile => ({ ...profile, ...normalizeWatchProfileInput(profile) }));
  }

  function writeAll(profiles) {
    const dir = path.dirname(storagePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeJsonFileAtomicallySync(storagePath, { version: 1, profiles });
  }

  function list() {
    return readAll().map(publicWatchProfile);
  }

  function get(id) {
    if (typeof id !== "string" || !id) return null;
    return readAll().find((item) => item.id === id) ?? null;
  }

  function connection(input) {
    const normalized = normalizeWatchProfileInput(input);
    if (!input.id) return normalized;
    const previous = get(input.id);
    if (!previous) throw new Error("Watcher profile was not found.");
    if (input.keepAccessKey && !normalized.accessKey) {
      if (["host", "port", "protocol"].some(key => normalized[key] !== previous[key])) {
        throw new Error("Enter an access key for the new streamer address.");
      }
      normalized.accessKey = previous.accessKey;
    }
    return normalized;
  }

  function save(input) {
    const normalized = connection(input);
    const profiles = readAll();
    const existingIndex = typeof input.id === "string" && input.id
      ? profiles.findIndex((item) => item.id === input.id)
      : -1;
    const nowIso = new Date().toISOString();
    if (existingIndex >= 0) {
      const previous = profiles[existingIndex];
      const updated = {
        ...previous,
        name: normalized.name,
        host: normalized.host,
        port: normalized.port,
        protocol: normalized.protocol,
        accessKey: normalized.accessKey,
      };
      profiles[existingIndex] = updated;
      writeAll(profiles);
      return publicWatchProfile(updated);
    }
    if (profiles.length >= MAX_PROFILES) {
      throw new Error(`You can save at most ${MAX_PROFILES} watcher profiles.`);
    }
    const created = {
      id: `watch_${crypto.randomBytes(8).toString("hex")}`,
      name: normalized.name,
      host: normalized.host,
      port: normalized.port,
      protocol: normalized.protocol,
      accessKey: normalized.accessKey,
      createdAt: nowIso,
      lastConnectedAt: null,
    };
    profiles.push(created);
    writeAll(profiles);
    return publicWatchProfile(created);
  }

  function touchConnected(id) {
    const profiles = readAll();
    const index = profiles.findIndex((item) => item.id === id);
    if (index < 0) return;
    profiles[index] = { ...profiles[index], lastConnectedAt: new Date().toISOString() };
    writeAll(profiles);
  }

  function remove(id) {
    const profiles = readAll();
    const next = profiles.filter((item) => item.id !== id);
    if (next.length !== profiles.length) writeAll(next);
    return { removed: next.length !== profiles.length, profiles: next.map(publicWatchProfile) };
  }

  return { connection, get, list, remove, save, storagePath, touchConnected };
}

module.exports = {
  createWatchProfileStore,
  normalizeWatchProfileInput,
  probeWatchSource,
  publicWatchProfile,
  requestWatchJson,
};
