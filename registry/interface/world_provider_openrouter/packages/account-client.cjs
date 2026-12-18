const { createHash, randomBytes } = require("node:crypto");
const http = require("node:http");
const { once } = require("node:events");

const API = "https://openrouter.ai/api/v1";
const KEYS = "https://openrouter.ai/keys";
const KEY = "OCTOPUS_PROVIDER_OPENROUTER_API_KEY";
const MODEL = "OCTOPUS_PROVIDER_OPENROUTER_MODEL";
const manage = { label: "Manage keys in OpenRouter", url: KEYS };
const nonce = () => randomBytes(32).toString("base64url");
const digest = (value, encoding) => createHash("sha256").update(value).digest(encoding);

function checkProvider(ctx) {
  const { transport, private_config: config } = ctx.descriptor.interface_driver_config;
  if (ctx.interfaceId !== config.opencodex?.credential_owner_interface
    || config.opencodex?.registry_entry !== "openrouter" || config.opencodex.model_env !== MODEL
    || transport?.base_url !== API || transport.base_url_env !== undefined
    || transport.auth_header !== "Authorization" || transport.auth_value_prefix !== "Bearer "
    || transport.auth_env_key !== KEY) {
    throw new Error("The installed provider does not match the OpenRouter connection settings.");
  }
}

function currentValue(ctx, name) {
  const saved = ctx.values[name];
  const external = ctx.launchEnvironment(name);
  if (saved !== undefined && external !== undefined && saved !== external) {
    throw new Error("The saved OpenRouter settings conflict with the launch environment. Remove the conflicting variable before connecting.");
  }
  return saved ?? external;
}

async function request(ctx, path, options) {
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(20_000)]);
  try {
    const response = await ctx.fetch(API + path, { ...options, redirect: "error", signal, cache: "no-store" });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: response.status };
    }
    return { status: response.status, json: await response.json() };
  } catch {
    ctx.signal.throwIfAborted();
    throw new Error(signal.aborted
      ? "OpenRouter took too long to respond. Try again."
      : "Could not get a response from OpenRouter. Check your connection and try again.");
  }
}

function validToken(value) {
  return typeof value === "string" && /^[\x21-\x7e]{1,4096}$/.test(value);
}

async function inspectKey(ctx, key) {
  if (!validToken(key)) throw new Error("Enter just the OpenRouter API key, without quotes or spaces.");
  const { status, json } = await request(ctx, "/key", { headers: { Authorization: "Bearer " + key } });
  if (status === 401 || status === 403) {
    return { state: "expired", message: "OpenRouter rejected this key. Sign in again or enter a valid API key.", manage };
  }
  const data = json?.data;
  if (status === 429) throw new Error("OpenRouter is limiting key checks. Wait a moment and try again.");
  if (status !== 200 || typeof data?.label !== "string" || !data.label.trim()) {
    throw new Error("OpenRouter could not verify the API key (HTTP " + status + "). Try again.");
  }
  if (data.is_management_key || data.is_provisioning_key) {
    throw new Error("Choose an inference API key. Management keys cannot be used for model requests.");
  }
  const details = [];
  if (Number.isFinite(data.limit_remaining)) details.push("$" + data.limit_remaining.toFixed(2) + " left on this key");
  if (data.expires_at != null) {
    const expires = Date.parse(data.expires_at);
    if (typeof data.expires_at !== "string" || !Number.isFinite(expires)) throw new Error("OpenRouter returned an invalid key expiration date.");
    if (expires <= Date.now()) return { state: "expired", message: "Your OpenRouter key has expired. Sign in again.", manage };
    details.push("Expires " + new Date(expires).toISOString().slice(0, 10) + " UTC");
  }
  return {
    state: "connected",
    account: {
      label: key.length > 12 ? "OpenRouter •••• " + key.slice(-4) : "OpenRouter",
      ...(details.length ? { detail: details.join(" · ") } : {}),
    },
    manage: { label: "Manage key in OpenRouter", url: KEYS + "/" + digest(key, "hex") },
  };
}

async function openSignIn(ctx, url) {
  ctx.signal.throwIfAborted();
  ctx.progress({ message: ctx.requestCode
    ? "Authorize Octopus in OpenRouter, then paste the one-time code here."
    : "Authorize Octopus in OpenRouter. You can set a limit before you approve." });
  try {
    await ctx.openExternal(url.href);
  } catch {
    ctx.signal.throwIfAborted();
    throw new Error("Could not open OpenRouter. Try again or use an API key.");
  }
}

function finishPage(denied) {
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>OpenRouter · Octopus</title>
<style>
  :root { color-scheme:light dark; font:16px/1.5 system-ui,sans-serif }
  body { margin:0; min-height:100vh; display:grid; place-items:center }
  main { max-width:28rem; padding:2rem; text-align:center }
  small { font-weight:600; letter-spacing:.04em }
  h1 { line-height:1.2; letter-spacing:-.03em; margin:.6em 0 }
  p { opacity:.75 }
</style>
<main><small>Octopus / OpenRouter</small>
<h1>${denied ? "Access declined" : "Return to Octopus"}</h1>
<p>${denied ? "No settings were changed." : "Octopus received the code and will confirm your connection in the app."} You can close this tab.</p></main></html>`;
}

async function browserCode(ctx, url) {
  const state = nonce();
  const path = "/openrouter/" + nonce();
  const server = http.createServer({ maxHeaderSize: 16_384, requestTimeout: 10_000 });
  server.setTimeout(10_000, socket => socket.destroy());
  const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(10 * 60_000)]);
  signal.throwIfAborted();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    signal.throwIfAborted();
    const host = "127.0.0.1:" + server.address().port;
    const callback = "http://" + host + path;
    url.searchParams.set("callback_url", callback);
    url.searchParams.set("state", state);
    let received = false;
    return await new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      server.once("error", reject);
      server.on("request", (req, res) => {
        const reply = (status, message) => {
          res.writeHead(status, {
            "Content-Type": status === 200 ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            Connection: "close",
          });
          res.end(message);
        };
        if (received || req.method !== "GET" || req.headers.host !== host || !req.url.startsWith(path + "?")) {
          return reply(404, "Not found.");
        }
        const query = new URLSearchParams(req.url.slice(path.length + 1));
        const codes = query.getAll("code");
        const states = query.getAll("state");
        const denied = query.has("error") && !codes.length;
        if (!(denied && !states.length) && (states.length !== 1 || states[0] !== state)) {
          return reply(400, "This link does not match the current Octopus sign-in.");
        }
        if (!denied && (query.has("error") || codes.length !== 1 || !validToken(codes[0]))) {
          return reply(400, "Invalid sign-in response. Return to Octopus and try again.");
        }
        received = true;
        reply(200, finishPage(denied));
        resolve(denied ? null : codes[0]);
      });
      openSignIn(ctx, url).catch(reject);
    });
  } catch {
    ctx.signal.throwIfAborted();
    throw new Error(signal.aborted
      ? "OpenRouter sign-in timed out. Start again to get a new link."
      : "Could not start browser sign-in on this computer. Try again or use an API key.");
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function authorize(ctx) {
  const verifier = nonce();
  const url = new URL("https://openrouter.ai/auth");
  url.searchParams.set("code_challenge", digest(verifier, "base64url"));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("key_label", "Octopus");
  let code;
  if (ctx.requestCode) {
    await openSignIn(ctx, url);
    code = await ctx.requestCode();
  } else {
    code = await browserCode(ctx, url);
  }
  if (!code) throw new Error("OpenRouter sign-in was not approved. No settings changed.");
  if (!validToken(code)) throw new Error("Paste the one-time code from OpenRouter.");
  ctx.progress({ message: "Finishing OpenRouter sign-in…" });
  const { status, json } = await request(ctx, "/auth/keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
  });
  if (status !== 200 || !validToken(json?.key)) {
    throw new Error("OpenRouter could not exchange the sign-in code (HTTP " + status + "). Start sign-in again for a new code.");
  }
  return json.key;
}

async function probe(ctx) {
  checkProvider(ctx);
  const key = currentValue(ctx, KEY);
  if (!key) return { state: "not_connected", manage };
  return inspectKey(ctx, key);
}

async function connect(ctx) {
  checkProvider(ctx);
  const model = ctx.input[MODEL];
  if (model !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(model)
    || model.split("/").some(part => !part || part === "." || part === ".."))) {
    throw new Error("Enter an OpenRouter model ID such as vendor/model-id.");
  }
  const entered = ctx.input[KEY]?.trim().replace(/^Bearer +/i, "");
  const saved = currentValue(ctx, KEY);
  currentValue(ctx, MODEL);
  const useKey = ctx.authMethod === "api_key" || entered !== undefined;
  const candidate = useKey ? entered ?? saved : undefined;
  if (useKey && !candidate) throw new Error("Enter an OpenRouter API key.");
  if (ctx.authMethod === "browser" && entered !== undefined) throw new Error("Choose one OpenRouter sign-in method.");
  const externalKey = ctx.launchEnvironment(KEY);
  const externalModel = ctx.launchEnvironment(MODEL);
  if ((externalKey !== undefined && externalKey !== candidate)
    || (externalModel !== undefined && model !== undefined && externalModel !== model)) {
    throw new Error("OpenRouter settings are supplied by your launch environment. Remove them there before changing them in Octopus.");
  }
  const key = useKey ? candidate : await authorize(ctx);
  ctx.progress({ message: "Checking your OpenRouter key…" });
  const state = await inspectKey(ctx, key);
  if (state.state !== "connected") return state;
  ctx.signal.throwIfAborted();
  await ctx.saveValues({ [KEY]: key, ...(model === undefined ? {} : { [MODEL]: model }) });
  return state;
}

async function disconnect(ctx) {
  checkProvider(ctx);
  if (ctx.values[KEY] !== undefined) await ctx.saveValues({ [KEY]: null });
  if (ctx.launchEnvironment(KEY)) {
    return { state: "error", message: "The launch environment still supplies the OpenRouter key. Remove it there to disconnect.", manage };
  }
  return { state: "not_connected", manage };
}

module.exports = { schemaVersion: 1, probe, connect, disconnect };
