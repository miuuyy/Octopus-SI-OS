"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

function buildWindowsDesktop(outputPath, { compiler = "cl.exe" } = {}) {
  const destination = path.resolve(outputPath);
  const msvc = compiler === "cl.exe";
  if (!msvc && compiler !== "x86_64-w64-mingw32-g++") throw new Error("Unsupported Windows target compiler");
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const directory = fs.mkdtempSync(path.join(path.dirname(destination), ".desktop-target-"));
  try {
    const source = path.join(__dirname, "target.cpp");
    const libs = ["user32", "advapi32", "dwmapi", "wtsapi32", "ole32", "oleaut32", "uuid"];
    const args = msvc
      ? ["/nologo", "/W4", "/WX", "/utf-8", "/O2", "/MT", "/EHsc", "/std:c++17", source,
         "/Fe:target.exe", "/link", "/DYNAMICBASE", "/NXCOMPAT", ...libs.map(name => name + ".lib")]
      : ["-std=c++17", "-Wall", "-Wextra", "-Werror", "-O2", "-static", "-s", "-municode",
         source, "-o", "target.exe", ...libs.map(name => "-l" + name)];
    const result = spawnSync(compiler, args, { cwd: directory, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`Windows target build failed (${result.status ?? result.signal})`);
    const binary = path.join(directory, "target.exe");
    const bytes = fs.readFileSync(binary);
    const header = bytes.readUInt32LE(0x3c);
    if (bytes.readUInt16LE(0) !== 0x5a4d || bytes.readUInt32LE(header) !== 0x4550 || bytes.readUInt16LE(header + 4) !== 0x8664) {
      throw new Error("The Windows desktop target must be an x64 executable");
    }
    fs.renameSync(binary, destination);
    return destination;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

module.exports = { buildWindowsDesktop };
