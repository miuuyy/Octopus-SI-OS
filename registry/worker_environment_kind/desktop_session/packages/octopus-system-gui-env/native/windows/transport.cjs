"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const REQUEST_LIMIT = 8 * 1024 * 1024;
const RESPONSE_LIMIT = 32 * 1024 * 1024;
const nonce = () => crypto.randomBytes(16).toString("hex");
const hmac = (key, bytes) => crypto.createHmac("sha256", key).update(bytes).digest("hex");

function requireCondition(valid, message, code = "authority_denied") {
  if (!valid) throw Object.assign(new Error(message), { code });
}

function shape(value, keys) {
  requireCondition(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)),
  "Unexpected Windows desktop request fields.", "invalid_request");
}

function decode(bytes) {
  return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
}

function authenticatedRequest(line, key, generation, challenge) {
  const frame = decode(line);
  shape(frame, ["payload", "mac"]);
  requireCondition(typeof frame.payload === "string" && frame.payload && typeof frame.mac === "string"
    && /^[0-9a-f]{64}$/.test(frame.mac), "Invalid Computer Use authentication frame.");
  const bytes = Buffer.from(frame.payload, "base64");
  requireCondition(bytes.toString("base64") === frame.payload &&
    crypto.timingSafeEqual(Buffer.from(frame.mac, "hex"), Buffer.from(hmac(key, bytes), "hex")),
  "Invalid Computer Use signature.");
  const request = decode(bytes);
  requireCondition(request?.schema_version === 1 && request.host_generation === generation
    && request.challenge === challenge && request.request_id === 1, "Obsolete Computer Use challenge.");
  return request;
}

function createDesktopTransport({ hostRoot, windowsStorage, localEndpoint, dispatch, unavailable, timeout }) {
  const key = crypto.randomBytes(32);
  const generation = nonce();
  const clients = new Set();
  const socketPath = path.join(hostRoot, "engine.sock");
  const manifestPath = path.join(hostRoot, "host.json");
  const keyPath = path.join(hostRoot, "auth.key");
  const published = new Map();
  let server, ready = false, closed = false;

  async function requireRoot() {
    requireCondition(windowsStorage.absoluteHostPath(hostRoot) && path.resolve(hostRoot) === hostRoot
      && await fs.promises.realpath(hostRoot) === hostRoot && (await fs.promises.lstat(hostRoot)).isDirectory(),
    "Computer Use requires its configured private host directory.");
    windowsStorage.nativeWindowsStorage().assertPrivateHostEntry(hostRoot);
  }

  async function publish(file, data) {
    await requireRoot();
    try {
      const prior = await fs.promises.lstat(file);
      requireCondition(prior.isFile() && !prior.isSymbolicLink() && prior.nlink === 1,
        "Computer Use host entry must be a regular private file.");
      windowsStorage.nativeWindowsStorage().assertPrivateHostEntry(file);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    const temporary = path.join(hostRoot, nonce() + ".tmp");
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
    const handle = await windowsStorage.openPlainFile(temporary, flags);
    try {
      let identity;
      try {
        windowsStorage.nativeWindowsStorage().assertPrivateHostEntry(temporary);
        await handle.writeFile(data);
        await handle.sync();
        identity = await handle.stat({ bigint: true });
      } finally { await handle.close(); }
      await windowsStorage.moveFile(temporary, file);
      published.set(file, identity);
      windowsStorage.nativeWindowsStorage().assertPrivateHostEntry(file);
    } finally {
      await fs.promises.unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
  }

  async function unpublish() {
    if (!published.size) return;
    await requireRoot();
    for (const [file, original] of [...published].reverse()) {
      const current = await fs.promises.lstat(file, { bigint: true }).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (current?.isFile() && current.dev === original.dev && current.ino === original.ino) {
        windowsStorage.nativeWindowsStorage().assertPrivateHostEntry(file);
        await fs.promises.unlink(file);
      }
      published.delete(file);
    }
  }

  function accept(socket) {
    if (!ready || closed) return socket.destroy();
    const challenge = nonce(), abort = new AbortController();
    const chunks = [];
    let length = 0, handled = false, replied = false;
    clients.add(socket);
    const timer = setTimeout(() => socket.destroy(), timeout);
    timer.unref();
    const disconnect = () => { if (!replied) abort.abort(); };
    socket.on("error", disconnect);
    socket.on("end", disconnect);
    socket.on("close", () => {
      clearTimeout(timer);
      clients.delete(socket);
      disconnect();
    });
    const mac = hmac(key, "desktop.windows.v1.challenge\n" + generation + "\n" + challenge);
    socket.write(JSON.stringify({ type: "challenge", schema_version: 1, host_generation: generation, challenge, mac }) + "\n");
    socket.on("data", chunk => {
      length += chunk.length;
      if (handled || length > REQUEST_LIMIT) return socket.destroy();
      const end = chunk.indexOf(10);
      if (end < 0) { chunks.push(chunk); return; }
      if (end !== chunk.length - 1) return socket.destroy();
      handled = true;
      chunks.push(chunk.subarray(0, end));
      let request;
      try { request = authenticatedRequest(Buffer.concat(chunks), key, generation, challenge); }
      catch { socket.destroy(); return; }
      chunks.length = 0;
      function reply(value) {
        if (abort.signal.aborted || socket.destroyed) return;
        const line = JSON.stringify({ id: 1, ...value }) + "\n";
        requireCondition(Buffer.byteLength(line) <= RESPONSE_LIMIT, "Windows Computer Use response exceeded 32 MiB.", "result_too_large");
        socket.end(line, () => { replied = true; });
      }
      Promise.resolve().then(() => dispatch(request, abort.signal)).then(result => reply({ result })).catch(error => {
        const code = error.indeterminate ? "execution_uncertain" : error.code || "driver_failure";
        reply({ error: { code, message: String(error.message || "Windows Computer Use failed.").slice(0, 2048) } });
      }).catch(() => socket.destroy());
    });
  }

  async function start() {
    requireCondition(!server && !closed, "Computer Use host already started or stopped.");
    await requireRoot();
    const endpoint = localEndpoint(socketPath);
    server = net.createServer(accept);
    server.maxConnections = 16;
    const descriptor = { schema_version: 1, host_generation: generation, socket_path: socketPath };
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen({ path: endpoint, exclusive: true, readableAll: false, writableAll: false }, () => {
          server.off("error", reject);
          resolve();
        });
      });
      server.on("error", error => { ready = false; unavailable(error); });
      windowsStorage.nativeWindowsStorage().secureOwnerPipe(endpoint);
      await publish(keyPath, key);
      await publish(manifestPath, JSON.stringify(descriptor));
      await windowsStorage.syncDirectory(hostRoot);
      ready = true;
      return descriptor;
    } catch (error) {
      await stop();
      throw error;
    }
  }

  async function stop() {
    if (closed) return;
    closed = true;
    ready = false;
    for (const socket of clients) socket.destroy();
    key.fill(0);
    try { await unpublish(); }
    finally {
      if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }

  return { start, stop, generation, ready: () => ready && server.listening && !closed };
}

module.exports = { createDesktopTransport, requireCondition, nonce, shape, decode };
