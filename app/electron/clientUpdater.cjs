"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const {
  acquireHomeUpdateLock,
  checkHomeArchive,
  checkHomeDirectory,
  inspectHomeUpdateConflicts,
  readLiveRuntimePid,
  runtimeLockCommand,
  stopRuntimeCleanly,
  writePreviousHomeRecord,
} = require("./homeConflict.cjs");

const REPOSITORY = "miuuyy/Octopus-SI-OS";
const RELEASE_API_URL = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;
const RELEASES_PAGE_URL = `https://github.com/${REPOSITORY}/releases`;
const USER_AGENT = "octopus-desktop-updater";
const MAX_REDIRECTS = 5;
const UPDATE_CHECK_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000];
const BACKGROUND_RECHECK_INTERVAL_MS = 30 * 60_000;

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(value || "").trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || null,
  };
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new Error(`Invalid release version comparison: ${left} / ${right}`);
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return a.prerelease.localeCompare(b.prerelease, "en", { numeric: true });
}

function releaseVersion(tagName) {
  const version = String(tagName || "").replace(/^v/, "");
  if (!parseVersion(version)) throw new Error(`GitHub returned an invalid release tag: ${tagName}`);
  return version;
}

function releaseAssetName(version, platform = process.platform, arch = process.arch) {
  if (platform === "win32" && arch === "x64") return `Octopus-${version}-windows-x64-setup.exe`;
  if (platform === "darwin" && ["arm64", "x64"].includes(arch)) {
    return `Octopus-${version}-macos-${arch}.dmg`;
  }
  return null;
}

function expectedChecksum(contents, assetName) {
  for (const line of String(contents || "").split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match && match[2] === assetName) return match[1].toLowerCase();
  }
  throw new Error(`checksums.txt has no entry for ${assetName}`);
}

function validateReleaseAssetUrl(raw, version, assetName) {
  const url = new URL(raw);
  const expectedPath = `/${REPOSITORY}/releases/download/v${version}/${assetName}`;
  if (url.origin !== "https://github.com" || url.pathname !== expectedPath
      || url.username || url.password || url.search || url.hash) {
    throw new Error(`GitHub returned an unexpected release asset URL for ${assetName}`);
  }
  return url.toString();
}

function releasePageUrlForVersion(version) {
  if (!version || !parseVersion(version)) return RELEASES_PAGE_URL;
  return `https://github.com/${REPOSITORY}/releases/tag/v${version}`;
}

function validateReleasePageUrl(raw) {
  if (!raw) return RELEASES_PAGE_URL;
  const url = new URL(raw);
  const prefix = `/${REPOSITORY}/releases`;
  if (
    url.origin !== "https://github.com"
    || (url.pathname !== prefix && !(url.pathname.startsWith(`${prefix}/tag/v`) && parseVersion(url.pathname.slice(prefix.length + 6))))
    || url.search
    || url.hash
    || url.username
    || url.password
  ) {
    return RELEASES_PAGE_URL;
  }
  return url.toString();
}

function macApplicationPath(executablePath) {
  const match = /^(.*\.app)[\\/]Contents[\\/]MacOS[\\/][^\\/]+$/.exec(executablePath);
  if (!match?.[1]) throw new Error(`Could not resolve the macOS application bundle from ${executablePath}`);
  return match[1];
}

function assertWritableMacApplication(appPath) {
  const resolved = path.resolve(appPath);
  if (resolved.startsWith("/Volumes/")) {
    throw new Error("Octopus is running from a mounted disk image. Copy Octopus.app to Applications first, then update from there.");
  }
  const parent = path.dirname(resolved);
  try {
    fs.accessSync(parent, fs.constants.W_OK);
  } catch {
    throw new Error(`Octopus cannot replace ${resolved} without write permission to ${parent}. Download the new release from GitHub or run install.sh instead.`);
  }
  return resolved;
}

function createUpdateDownloader(createRequest, idleTimeoutMs = 60_000) {
  const validateUrl = (value) => {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) {
      throw new Error("Refusing non-HTTPS or credential-bearing update URL");
    }
    return url.toString();
  };

  function headerValue(headers, name) {
    const value = headers?.[name] ?? headers?.[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
  }

  function makeHttpError(url, response) {
    const error = new Error(`Update request failed with HTTP ${response.statusCode}`);
    if (
      url === RELEASE_API_URL
      && (response.statusCode === 429
        || (response.statusCode === 403 && headerValue(response.headers, "x-ratelimit-remaining") === "0"))
    ) {
      error.message = "GitHub temporarily limited update checks. Please try again later.";
      const reset = headerValue(response.headers, "x-ratelimit-reset");
      const after = headerValue(response.headers, "retry-after");
      const now = Date.now();
      const retryAt = typeof after === "string" && /^\d+$/.test(after)
        ? now + Number(after) * 1000
        : typeof reset === "string" && /^\d+$/.test(reset) ? Number(reset) * 1000 : NaN;
      if (Number.isSafeInteger(retryAt) && retryAt > now && retryAt - now <= 24 * 60 * 60_000) {
        error.retryAt = retryAt + 1000;
      }
    }
    return error;
  }

  function runRequest(url, { extraHeaders = {}, signal = null, handleResponse }) {
    if (signal?.aborted) {
      const aborted = new Error("Update download was cancelled");
      aborted.code = "ABORT_ERR";
      return Promise.reject(aborted);
    }
    let validatedUrl;
    try {
      validatedUrl = validateUrl(url);
    } catch (error) {
      return Promise.reject(error);
    }

    return new Promise((resolve, reject) => {
      const request = createRequest({
        url: validatedUrl,
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": USER_AGENT,
          ...extraHeaders,
        },
        credentials: "omit",
        cache: "no-store",
        redirect: "manual",
      });

      let timer = null;
      let response = null;
      let settled = false;
      let cleanupHook = null;

      const teardown = (abortConnection) => {
        clearTimeout(timer);
        timer = null;
        signal?.removeEventListener("abort", onAbort);
        if (abortConnection) {
          try { response?.destroy?.(); } catch {}
          try { request.abort(); } catch {}
        }
      };

      const finish = (value, { abortConnection = false } = {}) => {
        if (settled) return;
        settled = true;
        teardown(abortConnection);
        resolve(value);
      };

      const fail = (error) => {
        if (settled) return;
        settled = true;
        teardown(true);
        try { cleanupHook?.(error); } catch {}
        reject(error);
      };

      const onAbort = () => {
        const error = new Error("Update download was cancelled");
        error.code = "ABORT_ERR";
        fail(error);
      };

      const armTimeout = () => {
        clearTimeout(timer);
        timer = setTimeout(() => fail(new Error("Update request timed out")), idleTimeoutMs);
        timer.unref?.();
      };

      signal?.addEventListener("abort", onAbort, { once: true });

      let redirects = 0;
      request.on("error", fail);
      request.on("abort", () => fail(new Error("Update download was aborted")));
      request.on("redirect", (_status, _method, destination) => {
        try {
          if (++redirects > MAX_REDIRECTS) throw new Error("Too many redirects while downloading update");
          validateUrl(destination);
          armTimeout();
          request.followRedirect();
        } catch (error) {
          fail(error);
        }
      });

      request.once("response", (incoming) => {
        if (settled) return;
        response = incoming;
        armTimeout();
        incoming.on("error", fail);
        incoming.on("aborted", () => fail(new Error("Update download was interrupted")));
        try {
          handleResponse({
            response: incoming,
            armTimeout,
            finish,
            fail,
            onCleanup(fn) { cleanupHook = fn; },
          });
        } catch (error) {
          fail(error);
        }
      });

      armTimeout();
      request.end();
    });
  }

  function readBufferedBody(response, { maxBytes, armTimeout, fail, onComplete }) {
    const parts = [];
    let bytes = 0;
    response.once("end", () => {
      try {
        onComplete(Buffer.concat(parts));
      } catch (error) {
        fail(error);
      }
    });
    response.on("data", (chunk) => {
      armTimeout();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > maxBytes) {
        fail(new Error("Update metadata exceeded its size limit"));
        return;
      }
      parts.push(buf);
    });
  }

  return {
    fetchReleaseJson(url, etag = null) {
      const extraHeaders = etag ? { "If-None-Match": etag } : {};
      return runRequest(url, {
        extraHeaders,
        handleResponse({ response, armTimeout, finish, fail }) {
          if (response.statusCode === 304) {
            finish({ notModified: true, etag: headerValue(response.headers, "etag") || etag }, { abortConnection: true });
            return;
          }
          if (response.statusCode !== 200) {
            fail(makeHttpError(url, response));
            return;
          }
          readBufferedBody(response, {
            maxBytes: 2 * 1024 * 1024,
            armTimeout,
            fail,
            onComplete(buffer) {
              finish({
                notModified: false,
                etag: headerValue(response.headers, "etag") || null,
                release: JSON.parse(buffer.toString("utf8")),
              });
            },
          });
        },
      });
    },

    downloadText(url, { maxBytes = 2 * 1024 * 1024, signal = null } = {}) {
      return runRequest(url, {
        signal,
        handleResponse({ response, armTimeout, finish, fail }) {
          if (response.statusCode !== 200) {
            fail(makeHttpError(url, response));
            return;
          }
          readBufferedBody(response, {
            maxBytes,
            armTimeout,
            fail,
            onComplete(buffer) {
              finish(buffer.toString("utf8"));
            },
          });
        },
      });
    },

    downloadFile(url, destination, { expectedBytes = null, onProgress = null, signal = null } = {}) {
      return runRequest(url, {
        signal,
        handleResponse({ response, armTimeout, finish, fail, onCleanup }) {
          if (response.statusCode !== 200) {
            fail(makeHttpError(url, response));
            return;
          }
          const lengthHeader = Number(headerValue(response.headers, "content-length"));
          const totalBytes = Number.isFinite(lengthHeader) && lengthHeader > 0
            ? lengthHeader
            : Number.isFinite(expectedBytes) && expectedBytes > 0 ? expectedBytes : null;
          const stream = fs.createWriteStream(destination, { flags: "wx", mode: 0o600 });
          let downloadedBytes = 0;
          let lastReportAt = 0;
          let streamFailed = false;

          onCleanup(() => {
            streamFailed = true;
            try { stream.destroy(); } catch {}
            try { fs.rmSync(destination, { force: true }); } catch {}
          });

          stream.on("error", (error) => {
            streamFailed = true;
            fail(error);
          });

          response.once("end", () => {
            if (streamFailed) return;
            stream.once("finish", () => {
              onProgress?.({ downloadedBytes, totalBytes: totalBytes ?? downloadedBytes });
              finish();
            });
            stream.end();
          });

          response.on("data", (chunk) => {
            if (streamFailed) return;
            armTimeout();
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const ok = stream.write(buf);
            if (!ok && typeof response.pause === "function") {
              response.pause();
              stream.once("drain", () => {
                if (!streamFailed) {
                  armTimeout();
                  response.resume?.();
                }
              });
            }
            downloadedBytes += buf.length;
            const now = Date.now();
            if (onProgress && (now - lastReportAt >= 120 || (totalBytes && downloadedBytes >= totalBytes))) {
              lastReportAt = now;
              onProgress({ downloadedBytes, totalBytes });
            }
          });
        },
      });
    },
  };
}

function sha256File(filePath, { signal = null } = {}) {
  if (signal?.aborted) {
    const aborted = new Error("Update verification was cancelled");
    aborted.code = "ABORT_ERR";
    return Promise.reject(aborted);
  }
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    let settled = false;
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      stream.destroy();
      const error = new Error("Update verification was cancelled");
      error.code = "ABORT_ERR";
      reject(error);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    stream.once("end", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(hash.digest("hex"));
    });
  });
}

function runCommandAsync(command, args, { input = null, timeoutMs = 120_000, maxBuffer = 2 * 1024 * 1024, signal = null } = {}) {
  if (signal?.aborted) {
    const aborted = new Error("Update preparation was cancelled");
    aborted.code = "ABORT_ERR";
    return Promise.reject(aborted);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const killChild = () => {
      try { child.kill("SIGTERM"); } catch {}
      setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 1500).unref?.();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      const error = new Error("Update preparation was cancelled");
      error.code = "ABORT_ERR";
      reject(error);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      reject(new Error(`${path.basename(command)} timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk) => {
      if (stdout.length < maxBuffer) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < maxBuffer) stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.once("close", (status) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ status, stdout, stderr });
    });
    if (input !== null && child.stdin) {
      child.stdin.end(input);
    }
  });
}

async function extractMacDmg(dmgPath, mountRoot, stagedAppPath, { signal = null } = {}) {
  fs.mkdirSync(mountRoot, { recursive: true, mode: 0o700 });
  let volume = null;
  try {
    const attached = await runCommandAsync(
      "/usr/bin/hdiutil",
      ["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountrandom", mountRoot, "-plist", dmgPath],
      { timeoutMs: 120_000, signal },
    );
    if (attached.status !== 0) throw new Error(`Could not open the macOS update disk image: ${attached.stderr.trim()}`);
    const parsedPlist = await runCommandAsync(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", "-"],
      { input: attached.stdout, timeoutMs: 15_000, signal },
    );
    if (parsedPlist.status !== 0) {
      throw new Error("Could not read mounted disk image metadata");
    }
    const entities = JSON.parse(parsedPlist.stdout)["system-entities"] ?? [];
    volume = entities.map((entity) => entity["mount-point"]).find(Boolean) ?? null;
    if (!volume) throw new Error("Update disk image did not expose a mount point");

    const sourceApp = path.join(volume, "Octopus.app");
    const sourceExecutable = path.join(sourceApp, "Contents", "MacOS", "Octopus");
    if (!fs.existsSync(sourceExecutable) || !fs.statSync(sourceExecutable).isFile()) {
      throw new Error("The update disk image does not contain Octopus.app");
    }
    const verify = await runCommandAsync(
      "/usr/bin/codesign",
      ["--verify", "--deep", "--strict", sourceApp],
      { timeoutMs: 120_000, signal },
    );
    if (verify.status !== 0) {
      throw new Error(`Downloaded Octopus.app failed signature verification: ${verify.stderr.trim()}`);
    }
    fs.mkdirSync(path.dirname(stagedAppPath), { recursive: true, mode: 0o700 });
    const copied = await runCommandAsync(
      "/usr/bin/ditto",
      [sourceApp, stagedAppPath],
      { timeoutMs: 300_000, signal },
    );
    if (copied.status !== 0) throw new Error(`Could not stage Octopus.app: ${copied.stderr.trim()}`);
    const stagedExecutable = path.join(stagedAppPath, "Contents", "MacOS", "Octopus");
    if (!fs.existsSync(stagedExecutable) || !fs.statSync(stagedExecutable).isFile()) {
      throw new Error("Staged Octopus.app is incomplete");
    }
    return stagedAppPath;
  } finally {
    if (volume) {
      const detached = await runCommandAsync("/usr/bin/hdiutil", ["detach", "-quiet", volume], { timeoutMs: 30_000 }).catch(() => ({ status: 1 }));
      if (detached.status !== 0) {
        await runCommandAsync("/usr/bin/hdiutil", ["detach", "-quiet", "-force", volume], { timeoutMs: 30_000 }).catch(() => undefined);
      }
    }
    fs.rmSync(mountRoot, { recursive: true, force: true });
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildMacUpdateWorkerScript({
  version,
  parentPid,
  runtimePid,
  sourceApp,
  targetApp,
  tempRoot,
  logPath,
  homeLock,
  archiveHomeDest = "",
  recordPath = "",
  recordStage = "",
}, { ditto = "/usr/bin/ditto", open = "/usr/bin/open" } = {}) {
  const { command, args } = runtimeLockCommand();
  return [
    "#!/bin/sh",
    "set -eu",
    `VERSION=${shellQuote(version)}`,
    `PARENT_PID=${shellQuote(String(parentPid))}`,
    `RUNTIME_PID=${shellQuote(runtimePid ? String(runtimePid) : "")}`,
    `SOURCE_APP=${shellQuote(sourceApp)}`,
    `TARGET_APP=${shellQuote(targetApp)}`,
    `TEMP_ROOT=${shellQuote(tempRoot)}`,
    `LOG_PATH=${shellQuote(logPath)}`,
    `HOME_PATH=${shellQuote(homeLock.home)}`,
    `HOME_ID=${shellQuote(homeLock.homeId)}`,
    `STATE_ID=${shellQuote(homeLock.stateId)}`,
    `LOCK_ID=${shellQuote(homeLock.lockId)}`,
    `ARCHIVE_SRC=${shellQuote(archiveHomeDest ? homeLock.home : "")}`,
    `ARCHIVE_DST=${shellQuote(archiveHomeDest)}`,
    `RECORD=${shellQuote(recordPath)}`,
    `RECORD_STAGE=${shellQuote(recordStage)}`,
    `DITTO=${shellQuote(ditto)}`,
    `OPEN=${shellQuote(open)}`,
    'TARGET_DIR="$(dirname -- "$TARGET_APP")"',
    'TARGET_NAME="$(basename -- "$TARGET_APP")"',
    'SWAP_DIR=""',
    'PREV_APP=""',
    "ARCHIVING=0",
    "PUBLISHING=0",
    "PARENT_EXITED=0",
    "",
    'mkdir -p "$(dirname -- "$LOG_PATH")" 2>/dev/null || true',
    'log() { printf "%s %s\\n" "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$*" >> "$LOG_PATH" 2>/dev/null || true; }',
    "wait_pid() {",
    '  pid="$1"',
    '  limit="$2"',
    '  [ -n "$pid" ] || return 0',
    '  i=0',
    '  while kill -0 "$pid" 2>/dev/null; do',
    '    i=$((i + 1))',
    '    if [ "$i" -ge "$limit" ]; then return 1; fi',
    "    sleep 0.25",
    "  done",
    "  return 0",
    "}",
    'exists() { [ -e "$1" ] || [ -L "$1" ]; }',
    'directory() { [ -d "$1" ] && [ ! -L "$1" ]; }',
    'move_directory() { directory "$1" && ! exists "$2" && mv "$1" "$2"; }',
    `identity() { /usr/bin/stat ${process.platform === "darwin" ? "-f" : "-c"} '%d:%i' "$1"; }`,
    "verify_home() {",
    '  directory "$1" && [ "$(identity "$1")" = "$HOME_ID" ] &&',
    '    directory "$1/state" && [ "$(identity "$1/state")" = "$STATE_ID" ] &&',
    '    [ -f "$1/state/runtime-instance.lock" ] && [ ! -L "$1/state/runtime-instance.lock" ] &&',
    '    [ "$(identity "$1/state/runtime-instance.lock")" = "$LOCK_ID" ]',
    "}",
    'relaunch() { "$OPEN" "$TARGET_APP" 3>&- >/dev/null 2>&1; }',
    "fail() {",
    '  log "update failed: $*"',
    "  exit 1",
    "}",
    "cleanup() {",
    '  if [ -n "$SWAP_DIR" ]; then rm -rf "$SWAP_DIR" || log "could not remove $SWAP_DIR"; fi',
    '  if [ -n "$RECORD_STAGE" ]; then rm -rf "$RECORD_STAGE" || log "could not remove $RECORD_STAGE"; fi',
    '  rm -rf "$TEMP_ROOT" || log "could not remove $TEMP_ROOT"',
    "}",
    "rollback() {",
    "  trap - EXIT",
    "  trap '' HUP INT TERM",
    '  if [ "$ARCHIVING" = 1 ] && exists "$ARCHIVE_DST"; then',
    '    move_directory "$ARCHIVE_DST" "$ARCHIVE_SRC" || fail "could not restore $ARCHIVE_DST to $ARCHIVE_SRC; preserved $SWAP_DIR and $RECORD_STAGE"',
    "  fi",
    '  if [ -n "$SWAP_DIR" ] && exists "$PREV_APP"; then',
    '    if ! exists "$NEXT_APP"; then',
    '      move_directory "$TARGET_APP" "$NEXT_APP" || fail "could not move failed update aside; previous app remains at $PREV_APP"',
    "    fi",
    '    move_directory "$PREV_APP" "$TARGET_APP" || fail "could not restore $PREV_APP to $TARGET_APP"',
    "  fi",
    '  if [ "$PUBLISHING" = 1 ] && ! exists "$RECORD_STAGE/next"; then',
    '    if exists "$RECORD_STAGE/previous"; then',
    '      mv -f "$RECORD_STAGE/previous" "$RECORD" || fail "could not restore $RECORD_STAGE/previous"',
    '    elif exists "$RECORD"; then',
    '      mv "$RECORD" "$RECORD_STAGE/next" || fail "could not withdraw $RECORD"',
    "    fi",
    "  fi",
    "  exec 3>&-",
    "  cleanup",
    '  if [ "$PARENT_EXITED" = 1 ] && directory "$TARGET_APP" && verify_home "$HOME_PATH"; then',
    '    relaunch || log "could not relaunch $TARGET_APP"',
    "  fi",
    "  exit 1",
    "}",
    "trap rollback EXIT",
    "trap 'fail interrupted' HUP INT TERM",
    "",
    `${command} ${args.join(" ")} || fail "could not hold the Octopus runtime lock"`,
    'log "waiting for Octopus PID $PARENT_PID before installing v$VERSION"',
    'wait_pid "$PARENT_PID" 480 || fail "Octopus process $PARENT_PID did not exit in time"',
    "PARENT_EXITED=1",
    'if [ -n "$RUNTIME_PID" ]; then',
    '  log "waiting for Octopus runtime PID $RUNTIME_PID"',
    '  wait_pid "$RUNTIME_PID" 80 || fail "runtime PID $RUNTIME_PID still active after wait"',
    "fi",
    "",
    'directory "$TARGET_APP" || fail "existing Octopus.app is missing"',
    '[ -x "$SOURCE_APP/Contents/MacOS/Octopus" ] || fail "staged Octopus.app is missing"',
    'SWAP_DIR="$(mktemp -d "$TARGET_DIR/.${TARGET_NAME}.update.XXXXXX")" || fail "could not create a staging directory"',
    'NEXT_APP="$SWAP_DIR/next"',
    'PREV_APP="$SWAP_DIR/previous"',
    'log "staging Octopus v$VERSION beside $TARGET_APP"',
    '"$DITTO" "$SOURCE_APP" "$NEXT_APP" || fail "could not stage Octopus.app"',
    '[ -x "$NEXT_APP/Contents/MacOS/Octopus" ] || fail "copied Octopus.app is incomplete"',
    '/usr/bin/xattr -dr com.apple.quarantine "$NEXT_APP" >/dev/null 2>&1 || true',
    "",
    'verify_home "$HOME_PATH" || fail "Home or runtime ownership changed during staging"',
    'if [ -n "$ARCHIVE_SRC$ARCHIVE_DST$RECORD$RECORD_STAGE" ]; then',
    '  directory "$ARCHIVE_SRC" && [ -n "$ARCHIVE_DST" ] && ! exists "$ARCHIVE_DST" || fail "Home or backup path changed before installation"',
    '  [ -n "$RECORD" ] && [ -n "$RECORD_STAGE" ] && [ -f "$RECORD_STAGE/next" ] || fail "missing previous Home record"',
    '  if exists "$RECORD"; then',
    '    [ -f "$RECORD" ] && [ ! -L "$RECORD" ] && cp -p "$RECORD" "$RECORD_STAGE/previous" || fail "could not preserve $RECORD"',
    "  fi",
    "fi",
    'move_directory "$TARGET_APP" "$PREV_APP" || fail "could not move existing Octopus.app aside"',
    'move_directory "$NEXT_APP" "$TARGET_APP" || fail "could not swap Octopus.app into place"',
    'if [ -n "$ARCHIVE_SRC" ]; then',
    '  log "archiving previous Home $ARCHIVE_SRC -> $ARCHIVE_DST"',
    '  verify_home "$ARCHIVE_SRC" || fail "Home or runtime ownership changed before archival"',
    "  ARCHIVING=1",
    '  if ! move_directory "$ARCHIVE_SRC" "$ARCHIVE_DST"; then ARCHIVING=0; fail "could not archive previous Home"; fi',
    '  verify_home "$ARCHIVE_DST" || fail "Home or runtime ownership changed during archival"',
    "  PUBLISHING=1",
    '  [ ! -d "$RECORD" ] && [ ! -L "$RECORD" ] && mv -f "$RECORD_STAGE/next" "$RECORD" || fail "could not publish $RECORD"',
    "fi",
    'relaunch || fail "could not launch the updated Octopus.app"',
    "trap - EXIT HUP INT TERM",
    "exec 3>&-",
    'log "v$VERSION installed; launched $TARGET_APP"',
    "cleanup",
    "",
  ].join("\n");
}

function defaultDependencies(createRequest) {
  const downloader = createUpdateDownloader(createRequest);
  return {
    fetchRelease: (etag) => downloader.fetchReleaseJson(RELEASE_API_URL, etag),
    downloadText: (url, options) => downloader.downloadText(url, options),
    downloadFile: (url, destination, options) => downloader.downloadFile(url, destination, options),
    sha256File,
    extractMacDmg,
    inspectHomeUpdateConflicts,
    spawnWorker(scriptPath, lockFd) {
      return new Promise((resolve, reject) => {
        const child = spawn("/bin/sh", [scriptPath], { detached: true, stdio: ["ignore", "ignore", "ignore", lockFd] });
        child.once("error", reject);
        child.once("spawn", () => resolve(child));
      });
    },
  };
}

function createClientUpdateController({
  currentVersion,
  platform = process.platform,
  arch = process.arch,
  packaged = false,
  executablePath = process.execPath,
  logsDirectory = os.tmpdir(),
  resolveHome,
  previousHomeRecordPath,
  runClientDoctor,
  stopRuntime = stopRuntimeCleanly,
  requestQuitForUpdate,
  createRequest,
  publish,
  logger,
  retryDelaysMs = UPDATE_CHECK_RETRY_DELAYS_MS,
  recheckIntervalMs = BACKGROUND_RECHECK_INTERVAL_MS,
  dependencies = {},
}) {
  const requestFactory = createRequest || ((options) => require("electron").net.request(options));
  const deps = { ...defaultDependencies(requestFactory), ...dependencies };
  const supportedAsset = releaseAssetName(currentVersion, platform, arch);
  const enabled = Boolean(packaged && supportedAsset);
  let state = enabled
    ? { status: "idle", currentVersion, releasePageUrl: RELEASES_PAGE_URL }
    : { status: "disabled", currentVersion, releasePageUrl: RELEASES_PAGE_URL };
  let checked = false;
  let failedChecks = 0;
  let lastEtag = null;
  let candidate = null;
  let checkPending = null;
  let retryTimer = null;
  let recheckTimer = null;
  let downloadAbort = null;
  let stagedInstall = null;
  let activeWorker = null;
  let disposed = false;

  const transition = (next) => {
    state = { currentVersion, releasePageUrl: candidate?.releaseUrl ?? RELEASES_PAGE_URL, ...next };
    publish?.(state);
    return state;
  };

  function clearTimers() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (recheckTimer) {
      clearTimeout(recheckTimer);
      recheckTimer = null;
    }
  }

  function scheduleRecheck() {
    clearTimers();
    if (disposed || !enabled || !Number.isFinite(recheckIntervalMs) || recheckIntervalMs <= 0) return;
    recheckTimer = setTimeout(() => {
      if (disposed) return;
      if (state.status === "up-to-date" || state.status === "idle") void checkNow({ background: true });
    }, recheckIntervalMs);
    recheckTimer.unref?.();
  }

  function cleanupStaged() {
    if (stagedInstall?.tempRoot) {
      try { fs.rmSync(stagedInstall.tempRoot, { recursive: true, force: true }); } catch {}
    }
    stagedInstall = null;
  }

  async function checkOnce() {
    if (disposed || state.status === "disabled" || checked) return state;
    checked = true;
    return checkNow({ background: true });
  }

  function checkNow({ background = false } = {}) {
    if (disposed) return Promise.resolve(state);
    if (checkPending) return checkPending;
    if (
      ["disabled", "downloading", "verifying", "extracting", "checking_compatibility", "conflict_warning", "installing"].includes(state.status)
      || (state.status === "error" && state.retryAt > Date.now() && background)
    ) {
      return Promise.resolve(state);
    }
    clearTimers();
    checked = true;
    checkPending = performCheck({ background }).finally(() => {
      checkPending = null;
    });
    return checkPending;
  }

  async function performCheck({ background }) {
    const previousState = state;
    if (!background) transition({ status: "checking" });
    try {
      const fetched = await deps.fetchRelease(lastEtag);
      if (fetched?.notModified) {
        if (!lastEtag) throw new Error("GitHub returned an update response without a previous release.");
        failedChecks = 0;
        if (candidate && compareVersions(candidate.version, currentVersion) > 0) {
          return transition({
            status: "available",
            version: candidate.version,
            releaseUrl: candidate.releaseUrl,
            assetBytes: candidate.assetBytes,
            publishedAt: candidate.publishedAt,
          });
        }
        const next = transition({ status: "up-to-date" });
        scheduleRecheck();
        return next;
      }
      const release = fetched?.release ?? fetched;
      lastEtag = null;
      if (release?.draft === true || release?.prerelease === true) {
        candidate = null;
        failedChecks = 0;
        lastEtag = fetched?.etag ?? null;
        const next = transition({ status: "up-to-date" });
        scheduleRecheck();
        return next;
      }
      const version = releaseVersion(release?.tag_name);
      if (compareVersions(version, currentVersion) <= 0) {
        candidate = null;
        failedChecks = 0;
        lastEtag = fetched?.etag ?? null;
        const next = transition({ status: "up-to-date" });
        scheduleRecheck();
        return next;
      }
      const assetName = releaseAssetName(version, platform, arch);
      if (!assetName) return transition({ status: "disabled" });
      const assets = Array.isArray(release?.assets) ? release.assets : [];
      const matches = assets.filter((item) => item?.name === assetName);
      const asset = matches[0];
      const checksums = assets.find((item) => item?.name === "checksums.txt");
      if (platform === "win32") {
        if (!/^v\d+\.\d+\.\d+$/.test(release.tag_name) || matches.length !== 1 || asset.state !== "uploaded"
            || !Number.isSafeInteger(asset.size) || asset.size <= 0 || !asset.browser_download_url) {
          throw new Error(`Release v${version} has no verified listing for ${assetName}.`);
        }
      } else if (!asset?.browser_download_url || !checksums?.browser_download_url) {
        throw new Error(`Release v${version} is missing ${assetName} or checksums.txt`);
      }
      candidate = {
        version,
        assetName,
        assetUrl: validateReleaseAssetUrl(asset.browser_download_url, version, assetName),
        checksumsUrl: platform === "win32" ? null : validateReleaseAssetUrl(checksums.browser_download_url, version, "checksums.txt"),
        assetBytes: Number.isFinite(asset.size) && asset.size > 0 ? asset.size : null,
        releaseUrl: releasePageUrlForVersion(version),
        publishedAt: typeof release.published_at === "string" ? release.published_at : null,
        body: typeof release.body === "string" ? release.body : "",
      };
      failedChecks = 0;
      lastEtag = fetched?.etag ?? null;
      logger?.("info", "updater.available", { currentVersion, version, platform, arch });
      return transition({
        status: "available",
        version: candidate.version,
        releaseUrl: candidate.releaseUrl,
        assetBytes: candidate.assetBytes,
        publishedAt: candidate.publishedAt,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const retryAt = Number.isSafeInteger(error?.retryAt) && error.retryAt > Date.now()
        ? error.retryAt
        : undefined;
      const delay = retryDelaysMs[failedChecks];
      const retryInMs = delay === undefined ? undefined : Math.max(delay, (retryAt ?? 0) - Date.now());
      failedChecks += 1;
      logger?.("warning", "updater.check_failed", {
        message,
        ...(retryInMs !== undefined ? { retryInMs } : {}),
      });
      if (background && previousState.status === "available" && candidate) {
        return transition(previousState);
      }
      const failed = transition({
        status: "error",
        phase: "check",
        message,
        ...(retryAt ? { retryAt } : {}),
      });
      if (!disposed && retryInMs !== undefined) {
        retryTimer = setTimeout(() => {
          if (!disposed && state === failed) void checkNow({ background: true });
        }, retryInMs);
        retryTimer.unref?.();
      }
      return failed;
    }
  }

  async function finalizeInstall({ staged, archiveHome }) {
    const currentHome = typeof resolveHome === "function" ? resolveHome() : "";
    if (currentHome !== staged.currentHome) throw new Error("The selected Home changed. Check the update again.");
    const archiveDest = archiveHome ? staged.proposedArchivePath : "";
    if (archiveHome && (!currentHome || !archiveDest || !previousHomeRecordPath)) {
      throw new Error("Cannot install the update without a destination and a record for the previous Home.");
    }
    if (archiveHome) checkHomeArchive(currentHome, archiveDest, staged.sourceStat);
    else checkHomeDirectory(currentHome, staged.sourceStat);

    const installing = transition({
      status: "installing",
      version: staged.version,
      releaseUrl: staged.releaseUrl,
      percent: 96,
      label: `Installing Octopus v${staged.version}`,
      detail: archiveHome
        ? `Saving your previous Home to ${archiveDest} and restarting Octopus…`
        : "Stopping runtime, replacing Octopus.app, and restarting…",
    });

    let runtimePid = null;
    if (currentHome) {
      const stopped = await stopRuntime(currentHome);
      if (disposed || state !== installing) {
        fs.rmSync(staged.tempRoot, { recursive: true, force: true });
        return state;
      }
      if (!stopped?.stopped) {
        throw new Error("The Octopus runtime did not stop. Stop it before installing this update.");
      }
      if (resolveHome() !== currentHome) throw new Error("The selected Home changed. Check the update again.");
      const livePid = readLiveRuntimePid(currentHome);
      if (livePid) throw new Error(`Octopus runtime (PID ${livePid}) is still running. Stop it before installing this update.`);
      runtimePid = stopped.pid;
    }
    let recordStage = "";
    let child;
    const homeLock = acquireHomeUpdateLock(currentHome, staged.sourceStat);
    try {
      if (archiveHome) {
        checkHomeArchive(currentHome, archiveDest, staged.sourceStat);
        const recordDir = path.dirname(previousHomeRecordPath);
        fs.mkdirSync(recordDir, { recursive: true, mode: 0o700 });
        recordStage = fs.mkdtempSync(path.join(recordDir, ".previous-home-"));
        writePreviousHomeRecord(path.join(recordStage, "next"), {
          previousHome: archiveDest,
          currentHome,
          fromVersion: currentVersion,
          toVersion: staged.version,
          reasons: staged.conflictReasons ?? [],
        });
      }
      const workerScript = buildMacUpdateWorkerScript({
        version: staged.version,
        parentPid: process.pid,
        runtimePid,
        sourceApp: staged.stagedAppPath,
        targetApp: staged.targetApp,
        tempRoot: staged.tempRoot,
        logPath: path.join(logsDirectory, "octopus-update.log"),
        homeLock,
        archiveHomeDest: archiveDest,
        recordPath: archiveHome ? previousHomeRecordPath : "",
        recordStage,
      });
      const workerPath = path.join(staged.tempRoot, "update-worker.sh");
      fs.writeFileSync(workerPath, workerScript, { mode: 0o700 });
      homeLock.verify();
      child = await deps.spawnWorker(workerPath, homeLock.fd);
      if (!Number.isInteger(child?.pid) || child.pid <= 0) {
        throw new Error("Could not start the macOS update worker.");
      }
      if (disposed || state !== installing) {
        cancelWorker({ child, tempRoot: staged.tempRoot, recordStage });
        return state;
      }
    } catch (error) {
      if (recordStage) fs.rmSync(recordStage, { recursive: true, force: true });
      throw error;
    } finally {
      fs.closeSync(homeLock.fd);
    }
    const worker = { child, tempRoot: staged.tempRoot, recordStage };
    activeWorker = worker;
    try {
      child.unref?.();
      logger?.("info", "updater.worker_started", {
        pid: child.pid,
        version: staged.version,
        archiveHome: Boolean(archiveHome),
      });
      transition({
        status: "installing",
        version: staged.version,
        releaseUrl: staged.releaseUrl,
        percent: 100,
        label: `Restarting into Octopus v${staged.version}`,
        detail: "Finishing installation…",
      });
      requestQuitForUpdate?.();
    } catch (error) {
      if (activeWorker === worker) {
        cancelWorker(worker);
        activeWorker = null;
      }
      throw error;
    }
    if (activeWorker !== worker) return state;
    stagedInstall = null;
    return { installing: true, version: staged.version, archivedHomePath: archiveHome ? archiveDest : null };
  }

  async function startUpdate() {
    if (platform === "win32") throw new Error("Open the release page and run the Windows installer after quitting Octopus.");
    if (disposed || !enabled) throw new Error("In-app installation is only available in packaged macOS builds.");
    if (!candidate) throw new Error("No Octopus update is currently available.");
    if (checkPending || ["downloading", "verifying", "extracting", "checking_compatibility", "conflict_warning", "installing"].includes(state.status)) {
      throw new Error("An update is already in progress.");
    }
    const available = candidate;
    const targetApp = assertWritableMacApplication(macApplicationPath(executablePath));
    cleanupStaged();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "octopus-update-"));
    const abortController = new AbortController();
    downloadAbort = abortController;
    const isCurrent = () => !disposed && downloadAbort === abortController && !abortController.signal.aborted;
    function requireCurrent() {
      if (!isCurrent()) throw new Error("The update has been cancelled.");
    }
    try {
      transition({
        status: "downloading",
        version: available.version,
        releaseUrl: available.releaseUrl,
        percent: 5,
        downloadedBytes: 0,
        totalBytes: available.assetBytes,
        label: `Updating to Octopus v${available.version}`,
        detail: "Downloading release checksums…",
      });
      const checksums = await deps.downloadText(available.checksumsUrl, { signal: abortController.signal });
      requireCurrent();
      const expected = expectedChecksum(checksums, available.assetName);
      const dmgPath = path.join(tempRoot, available.assetName);

      await deps.downloadFile(available.assetUrl, dmgPath, {
        expectedBytes: available.assetBytes,
        signal: abortController.signal,
        onProgress: ({ downloadedBytes, totalBytes }) => {
          if (!isCurrent() || state.status !== "downloading") return;
          const ratio = totalBytes && totalBytes > 0 ? Math.min(1, downloadedBytes / totalBytes) : 0;
          transition({
            status: "downloading",
            version: available.version,
            releaseUrl: available.releaseUrl,
            percent: Math.round(10 + ratio * 62),
            downloadedBytes,
            totalBytes,
            label: `Downloading Octopus v${available.version}`,
            detail: totalBytes
              ? `${formatBytes(downloadedBytes)} of ${formatBytes(totalBytes)}`
              : `${formatBytes(downloadedBytes)} downloaded`,
          });
        },
      });

      requireCurrent();
      transition({
        status: "verifying",
        version: available.version,
        releaseUrl: available.releaseUrl,
        percent: 76,
        label: `Verifying Octopus v${available.version}`,
        detail: "Checking SHA-256 against the release manifest…",
      });
      const actual = await deps.sha256File(dmgPath, { signal: abortController.signal });
      requireCurrent();
      if (actual !== expected) {
        throw new Error(`SHA-256 verification failed for ${available.assetName}`);
      }

      transition({
        status: "extracting",
        version: available.version,
        releaseUrl: available.releaseUrl,
        percent: 84,
        label: `Preparing Octopus v${available.version}`,
        detail: "Verifying signature and staging the new application bundle…",
      });
      const stagedAppPath = path.join(tempRoot, "stage", "Octopus.app");
      await deps.extractMacDmg(dmgPath, path.join(tempRoot, "mount"), stagedAppPath, { signal: abortController.signal });
      requireCurrent();
      fs.rmSync(dmgPath, { force: true });

      transition({
        status: "checking_compatibility",
        version: available.version,
        releaseUrl: available.releaseUrl,
        percent: 91,
        label: "Checking Home compatibility",
        detail: "Verifying your current Home against the new release…",
      });

      const currentHome = typeof resolveHome === "function" ? resolveHome() : "";
      const sourceStat = checkHomeDirectory(currentHome);
      const conflict = await deps.inspectHomeUpdateConflicts({
        currentHome,
        stagedAppPath,
        releaseBody: available.body,
        runClientDoctor,
      });
      requireCurrent();
      if (conflict.hasConflict) checkHomeArchive(currentHome, conflict.proposedArchivePath, sourceStat);

      const staged = {
        version: available.version,
        releaseUrl: available.releaseUrl,
        tempRoot,
        stagedAppPath,
        targetApp,
        currentHome,
        sourceStat,
        proposedArchivePath: conflict.proposedArchivePath,
        conflictReasons: conflict.reasons,
      };

      if (conflict.hasConflict) {
        stagedInstall = staged;
        return transition({
          status: "conflict_warning",
          version: available.version,
          releaseUrl: available.releaseUrl,
          percent: 92,
          currentHome,
          proposedArchivePath: conflict.proposedArchivePath,
          conflictReasons: conflict.reasons,
          label: "Update conflicts with your current Home",
          detail: "Continuing installs the new release, preserves your previous Home intact at the path below, and starts fresh setup.",
        });
      }

      return await finalizeInstall({ staged, archiveHome: false });
    } catch (error) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      if (disposed || downloadAbort !== abortController) return state;
      if (error?.code === "ABORT_ERR" || abortController.signal.aborted) {
        return transition({
          status: "available",
          version: available.version,
          releaseUrl: available.releaseUrl,
          assetBytes: available.assetBytes,
          publishedAt: available.publishedAt,
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      logger?.("error", "updater.install_failed", { version: available.version, message });
      transition({
        status: "error",
        phase: "install",
        version: available.version,
        releaseUrl: available.releaseUrl,
        message,
      });
      throw error;
    } finally {
      if (downloadAbort === abortController) downloadAbort = null;
    }
  }

  async function confirmConflictAndContinue() {
    if (!stagedInstall || state.status !== "conflict_warning") {
      throw new Error("No staged update is awaiting conflict confirmation.");
    }
    const staged = stagedInstall;
    try {
      return await finalizeInstall({ staged, archiveHome: true });
    } catch (error) {
      if (disposed || stagedInstall !== staged) return state;
      cleanupStaged();
      const message = error instanceof Error ? error.message : String(error);
      logger?.("error", "updater.conflict_install_failed", { version: staged.version, message });
      transition({
        status: "error",
        phase: "install",
        version: staged.version,
        releaseUrl: staged.releaseUrl,
        message,
      });
      throw error;
    }
  }

  function cancelWorker({ child, tempRoot, recordStage }) {
    child.kill();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    if (recordStage) fs.rmSync(recordStage, { recursive: true, force: true });
  }

  function cancelUpdate() {
    if (downloadAbort) {
      downloadAbort.abort();
      downloadAbort = null;
    }
    if (activeWorker) {
      cancelWorker(activeWorker);
      activeWorker = null;
    }
    cleanupStaged();
    if (candidate) {
      return transition({
        status: "available",
        version: candidate.version,
        releaseUrl: candidate.releaseUrl,
        assetBytes: candidate.assetBytes,
        publishedAt: candidate.publishedAt,
      });
    }
    return transition({ status: enabled ? "idle" : "disabled" });
  }

  function dispose() {
    disposed = true;
    clearTimers();
    if (downloadAbort) {
      downloadAbort.abort();
      downloadAbort = null;
    }
    cleanupStaged();
  }

  return {
    getState: () => state,
    checkOnce,
    checkNow,
    startUpdate,
    confirmConflictAndContinue,
    cancelUpdate,
    dispose,
  };
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

module.exports = {
  BACKGROUND_RECHECK_INTERVAL_MS,
  RELEASES_PAGE_URL,
  RELEASE_API_URL,
  REPOSITORY,
  UPDATE_CHECK_RETRY_DELAYS_MS,
  assertWritableMacApplication,
  buildMacUpdateWorkerScript,
  compareVersions,
  createClientUpdateController,
  createUpdateDownloader,
  expectedChecksum,
  extractMacDmg,
  formatBytes,
  macApplicationPath,
  parseVersion,
  releaseAssetName,
  releasePageUrlForVersion,
  releaseVersion,
  sha256File,
  validateReleaseAssetUrl,
  validateReleasePageUrl,
};
