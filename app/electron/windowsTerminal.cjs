const { EventEmitter } = require("node:events");
const { WindowsPtyAgent } = require("node-pty-windows/lib/windowsPtyAgent");
const { ConoutConnection } = require("node-pty-windows/lib/windowsConoutConnection");

const debug = false;
const useConptyDll = true;
const inheritCursor = false;

function spawn(file, args, { cols, rows, cwd, env }) {
  const environment = Object.entries(env).map(([name, value]) => `${name}=${value}`);
  const events = new EventEmitter();
  let output;
  const agent = new WindowsPtyAgent(file, args, environment, cwd, cols, rows, debug, useConptyDll, inheritCursor, {
    connectionTimeout: 5000,
    conoutConnectionFactory(pipe, bundled) {
      output = new ConoutConnection(pipe, bundled);
      return output;
    },
  });

  let closed = false;
  let stopping = false;
  let initialInput = [];
  let size;
  function finish(error) {
    if (closed) return;
    closed = true;
    output.dispose();
    agent.inSocket.destroy();
    agent.outSocket.destroy();
    events.emit("exit", { exitCode: agent.exitCode ?? null, signal: null, error: error?.message ?? null });
  }
  function stop() {
    if (closed || stopping) return;
    if (agent.exitCode === undefined) agent.kill();
    stopping = true;
    if (!agent.innerPid) queueMicrotask(() => finish());
  }
  function fail(error) {
    if (closed) return;
    if (!stopping && agent.exitCode === undefined) agent.kill();
    finish(error);
  }
  agent.onError(finish);
  agent.inSocket.on("error", fail);
  agent.outSocket.on("error", fail);
  agent.outSocket.once("close", () => finish());
  agent.outSocket.on("data", (data) => {
    if (closed || stopping) return;
    if (initialInput && agent.exitCode === undefined) {
      try {
        if (size) agent.resize(size.cols, size.rows);
        for (const input of initialInput) agent.inSocket.write(input);
      } catch (error) {
        fail(error);
        return;
      }
      initialInput = null;
    }
    events.emit("data", data);
  });

  return {
    get pid() { return agent.innerPid; },
    onData(listener) { events.on("data", listener); },
    onExit(listener) { events.once("exit", listener); },
    write(data) {
      if (closed || stopping || agent.exitCode !== undefined) throw new Error("PowerShell has exited");
      if (initialInput) initialInput.push(data);
      else agent.inSocket.write(data);
    },
    resize(cols, rows) {
      if (closed || stopping || agent.exitCode !== undefined) throw new Error("PowerShell has exited");
      if (initialInput) size = { cols, rows };
      else agent.resize(cols, rows);
    },
    kill: stop,
  };
}

module.exports = { spawn };
