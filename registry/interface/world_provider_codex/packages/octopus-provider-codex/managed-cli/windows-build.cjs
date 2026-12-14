"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

const release = require("./release.json");
const target = "x86_64-pc-windows-msvc";
const port = path.join(__dirname, "windows_home.rs");
const digest = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const binary = "codex.exe";

function sourceIdentity() {
  if (!/^[0-9a-f]{40}$/.test(release.source_tag_object) || release.tag !== "rust-v" + release.version
      || !/^\d+\.\d+\.\d+$/.test(release.version)) throw new Error("Missing Codex source pin");
  return { tag_object: release.source_tag_object, windows_home_sha256: digest(port), build_sha256: digest(__filename) };
}

function verify(directory) {
  const receipt = JSON.parse(fs.readFileSync(path.join(directory, "windows-build.json"), "utf8"));
  const file = path.join(directory, binary);
  const identity = sourceIdentity();
  if (Object.keys(identity).some(key => receipt[key] !== identity[key])
      || !fs.lstatSync(file).isFile() || receipt.executable_sha256 !== digest(file)
      || receipt.executable_bytes !== fs.statSync(file).size || !receipt.executable_bytes) {
    throw new Error("Windows Codex provider does not match its source and build receipt");
  }
  const version = execFileSync(file, ["--version"], { encoding: "utf8", windowsHide: true }).trim();
  if (version !== "codex-cli " + release.version) throw new Error("Unexpected Codex CLI build " + version);
  return receipt;
}

function build(output) {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Expected Windows x64");
  const identity = sourceIdentity();
  if (fs.existsSync(output)) throw new Error("Expected a new Windows Codex output directory");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "octopus-codex-"));
  const source = path.join(work, "source");
  const env = { ...process.env };
  delete env.RUSTC_WRAPPER;
  delete env.RUSTFLAGS;
  delete env.CARGO_ENCODED_RUSTFLAGS;
  delete env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS;
  const command = (file, args, cwd = work, capture = false) => execFileSync(file, args, {
    cwd, env, windowsHide: true, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
  });
  try {
    const ref = "refs/tags/" + release.tag;
    command("git", ["init", "--quiet", source]);
    const git = args => command("git", ["-c", "core.longpaths=true", "-c", "core.autocrlf=false", ...args], source, true).trim();
    git(["fetch", "--depth=1", "--no-tags", "https://github.com/openai/codex.git", ref + ":" + ref]);
    if (git(["rev-parse", ref]) !== identity.tag_object) throw new Error("Unexpected upstream Codex tag");
    git(["checkout", "--quiet", "--detach", ref]);
    const rust = path.join(source, "codex-rs");

    const workspace = fs.readFileSync(path.join(rust, "Cargo.toml"), "utf8");
    if (!workspace.includes('[workspace.package]\nversion = "' + release.version + '"\n')) {
      throw new Error("The upstream workspace version differs from its release tag");
    }
    const lock = path.join(rust, "Cargo.lock");
    const packages = fs.readFileSync(lock, "utf8").split("[[package]]\n");
    fs.writeFileSync(lock, packages.map(entry => {
      if (/^source = /m.test(entry)) return entry;
      return entry.replace(/^version = "0\.0\.0"$/m, 'version = "' + release.version + '"');
    }).join("[[package]]\n"));
    const home = path.join(rust, "utils/home-dir/src/lib.rs");
    const input = fs.readFileSync(home, "utf8");
    const needle = "let canonical = path.canonicalize().map_err(|err| {";
    if (input.split(needle).length !== 2) throw new Error("Review upstream CODEX_HOME resolution before building");
    fs.copyFileSync(port, path.join(path.dirname(home), "windows_home.rs"), fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(home, input.replace(needle, "let canonical = windows_home::canonicalize(&path, true).map_err(|err| {") + "\nmod windows_home;\n");

    const resolver = fs.readFileSync(port, "utf8") + [
      "",
      "pub(super) async fn canonicalize_async(path: impl AsRef<Path>, directory: bool) -> io::Result<PathBuf> {",
      "    let owned = path.as_ref().to_path_buf();",
      "    tokio::task::spawn_blocking(move || canonicalize(&owned, directory))",
      "        .await.map_err(io::Error::other)?",
      "}",
      "",
    ].join("\n");
    for (const unit of ["thread-store", "rollout"]) {
      const directory = path.join(rust, unit, "src");
      fs.writeFileSync(path.join(directory, "windows_home.rs"), resolver, { flag: "wx" });
      fs.appendFileSync(path.join(directory, "lib.rs"), "\nmod windows_home;\n");
    }
    const resolve = (module, calls, asynchronous) => {
      const file = path.join(rust, module + ".rs");
      const engine = asynchronous ? "tokio" : "std";
      const operation = asynchronous ? "canonicalize_async" : "canonicalize";
      let contents = fs.readFileSync(file, "utf8");
      for (const [argument, directory] of calls) {
        const from = engine + "::fs::canonicalize(" + argument + ")";
        if (contents.split(from).length !== 2) throw new Error("Review upstream path resolution in " + module);
        contents = contents.replace(from, "crate::windows_home::" + operation + "(" + argument + ", " + directory + ")");
      }
      fs.writeFileSync(file, contents);
    };
    resolve("thread-store/src/local/read_thread", [["&resolved_path", false]], false);
    resolve("thread-store/src/local/helpers", [["&root", true], ["rollout_path", false]], false);
    resolve("thread-store/src/local/history_revision", [["path", false]], true);
    resolve("thread-store/src/local/rollout_lineage", [
      ["rollout_path", false], ["store.config.codex_home.join(subdir)", true], ["&path", false],
    ], true);
    resolve("thread-store/src/local/rollout_lineage/ancestor_reads", [["path", false]], true);
    resolve("rollout/src/list", [["&path", false], ["&active_root", true], ["child_path", false]], true);

    const version = workspace.match(/^v8 = "=(\d+\.\d+\.\d+)"$/m)?.[1];
    if (!version) throw new Error("Missing pinned V8 version");
    const trusted = path.join(source, "third_party/v8/rusty_v8_" + version.replaceAll(".", "_") + "_release_manifests.sha256");
    const download = (manifest, name) => {
      const entries = fs.readFileSync(manifest, "utf8").split(/\r?\n/).filter(row => row.endsWith("  " + name) || row.endsWith(" *" + name));
      if (entries.length !== 1 || !/^[a-f0-9]{64} /.test(entries[0])) throw new Error("Missing checksum for " + name);
      const file = path.join(work, name);
      const url = "https://github.com/openai/codex/releases/download/rusty-v8-v" + version + "/" + name;
      command("curl.exe", ["-q", "-fsSL", "--retry", "3", "--proto", "=https", "-o", file, url]);
      if (digest(file) !== entries[0].slice(0, 64)) throw new Error("V8 checksum mismatch for " + name);
      return file;
    };
    const suffix = "ptrcomp_sandbox_release_" + target;
    const sums = download(trusted, "rusty_v8_" + suffix + ".sha256");
    Object.assign(env, {
      RUSTY_V8_ARCHIVE: download(sums, "rusty_v8_" + suffix + ".lib.gz"),
      RUSTY_V8_SRC_BINDING_PATH: download(sums, "src_binding_" + suffix + ".rs"),
      STABLE_GIT_COMMIT: git(["rev-parse", "HEAD"]), LIBSQLITE3_FLAGS: "SQLITE_DISABLE_INTRINSIC",
      CARGO_TARGET_DIR: path.join(work, "target"), CARGO_INCREMENTAL: "0",
      CARGO_PROFILE_RELEASE_LTO: "false", CARGO_PROFILE_RELEASE_DEBUG: "0",
      CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "32", CARGO_PROFILE_RELEASE_OPT_LEVEL: "2",
      CARGO_PROFILE_RELEASE_STRIP: "debuginfo",
    });
    command("cargo", ["build", "--locked", "--release", "--target", target, "-p", "codex-cli", "--bin", "codex"], rust);
    fs.mkdirSync(output, { recursive: true });
    const file = path.join(output, binary);
    fs.copyFileSync(path.join(env.CARGO_TARGET_DIR, target, "release", binary), file, fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(path.join(output, "windows-build.json"), JSON.stringify({
      ...identity, executable_sha256: digest(file), executable_bytes: fs.statSync(file).size,
    }) + "\n", { flag: "wx" });
    verify(output);
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

module.exports = { build, verify, sourceIdentity };

if (require.main === module) {
  if (!process.argv[3] || !["build", "verify"].includes(process.argv[2])) throw new Error("Expected build or verify and output path");
  module.exports[process.argv[2]](path.resolve(process.argv[3]));
}
