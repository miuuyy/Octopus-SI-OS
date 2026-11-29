#!/usr/bin/env node
const { runWatchStream } = require("../cli/watch-stream.cjs");

runWatchStream(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
