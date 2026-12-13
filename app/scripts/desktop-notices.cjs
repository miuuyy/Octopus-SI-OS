const fs = require("node:fs");
const path = require("node:path");

const repo = path.resolve(__dirname, "../..");
const codex = "registry/interface/world_provider_codex/packages/octopus-provider-codex/managed-cli/upstream";
const cua = "registry/worker_environment_kind/desktop_session/packages/octopus-system-gui-env/native/windows/licenses";
const noticeFiles = ["LICENSE", "THIRD_PARTY_NOTICES.txt"];

function writeDesktopNotices(destination) {
  const inventory = JSON.parse(fs.readFileSync(path.join(repo, "app/src/generated/client-licenses.json"), "utf8"));
  if (inventory.version !== 1 || !Array.isArray(inventory.entries) || !inventory.entries.length) {
    throw new Error("Missing desktop dependency notices");
  }
  const notices = [
    "Octopus OS desktop dependencies and assets\n\nAdditional runtime licenses are distributed with their respective components.",
    ...inventory.entries.map(({ name, version, license, notice }) => {
      if (!name || !version || !license || !notice?.trim()) throw new Error(`Incomplete notice for ${name}@${version}`);
      return `${name} ${version} (${license})\n\n${notice}`;
    }),
  ];
  for (const [title, folder, files] of [
    ["OpenAI Codex\nOctopus modifies CODEX_HOME and thread history path resolution in the Windows x64 provider build for AppContainer.", codex, ["NOTICE", "LICENSE"]],
    ["Cua Driver (Windows)", cua, ["Cua-Driver.md", "Cua-Driver-Notices.md"]],
  ]) {
    const texts = files.map(file => fs.readFileSync(path.join(repo, folder, file), "utf8").trim());
    if (texts.some(text => !text)) throw new Error(`Empty notice for ${title}`);
    notices.push([title, ...texts].join("\n\n"));
  }
  fs.copyFileSync(path.join(repo, "LICENSE"), path.join(destination, "LICENSE"), fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(path.join(destination, "THIRD_PARTY_NOTICES.txt"), notices.join("\n\n-----\n\n") + "\n", { flag: "wx" });
}

module.exports = { noticeFiles, writeDesktopNotices };
