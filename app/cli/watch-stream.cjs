const { parseArgs } = require("node:util");

const HELP = `Octopus Watcher

  octopus watch-stream --home <Home> [--host <address>] [--port <port>]
  octopus watch-stream --ledger <ledger-directory> [--key <key>]

Share a read-only view with the Watcher profile in the Octopus desktop app.
The default address is 127.0.0.1:8790. Use an SSH tunnel to reach this
address from another machine. To listen on a LAN or VPN address, use --host.
An off-device listener generates an access key unless --key or --no-key is
specified. --name sets the display name. Stop the server with Ctrl-C.
`;

async function runWatchStream(args, io = process) {
  const { values } = parseArgs({ args, options: {
    help: { type: "boolean", short: "h" }, home: { type: "string" }, ledger: { type: "string" },
    host: { type: "string", default: "127.0.0.1" }, port: { type: "string", default: "8790" },
    key: { type: "string" }, "no-key": { type: "boolean" }, name: { type: "string" },
  } });
  return serveWatchStream(values, io);
}

async function serveWatchStream(values, io = process) {
  if (values.help) { io.stdout.write(HELP); return 0; }
  const { createWatchStreamerServer } = require("../electron/watchStreamer.cjs");
  if (values.home && values.ledger) throw new Error("Choose either --home or --ledger.");
  const home = values.home || (!values.ledger && process.env.OCTOPUS_HOME);
  if (!home && !values.ledger) throw new Error("Select a Home with --home or a ledger directory with --ledger.");
  if (values.key !== undefined && (values["no-key"] || !values.key.trim())) throw new Error("Choose a nonempty --key or use --no-key.");
  const port = values.port ?? "8790";
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error("The port must be between 0 and 65535.");
  const server = createWatchStreamerServer({
    home, ledger: values.ledger, host: values.host, port: Number(port), name: values.name,
    accessKey: values["no-key"] ? "" : values.key,
  });
  const started = await server.start();
  const rawHost = started.host === "0.0.0.0" && started.lanAddresses.length ? started.lanAddresses[0] : started.host;
  const address = rawHost.includes(":") ? `[${rawHost}]` : rawHost;
  io.stdout.write(`Watching ${started.info.sourceLabel} (${started.info.mode}) at http://${address}:${started.port}\n`);
  io.stdout.write(`${started.info.movementsCount} movements, ${started.info.runsCount} runs\n`);
  if (started.accessKey) io.stdout.write(`Access key: ${started.accessKey}\n`);
  await new Promise((resolve, reject) => {
    const stop = () => {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      server.close().then(resolve, reject);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

module.exports = { HELP, runWatchStream, serveWatchStream };
