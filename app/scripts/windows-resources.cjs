const fs = require("node:fs");
const path = require("node:path");
const { isPackagedExecutable } = require("./runtime-package.cjs");

function windowsIcon(icns) {
  if (icns.toString("ascii", 0, 4) !== "icns" || icns.readUInt32BE(4) !== icns.length) {
    throw new Error("The Octopus application icon is not a complete ICNS file.");
  }
  const sizes = [32, 64, 128, 256];
  const images = new Map();
  for (let offset = 8; offset < icns.length;) {
    const length = icns.readUInt32BE(offset + 4);
    if (length < 8 || offset + length > icns.length) throw new Error("Invalid ICNS entry length");
    const bytes = icns.subarray(offset + 8, offset + length);
    offset += length;
    if (bytes.length < 26 || bytes.readUInt32BE(0) !== 0x89504e47) continue;
    const size = bytes.readUInt32BE(16);
    if (sizes.includes(size) && bytes.readUInt32BE(20) === size && bytes[24] === 8 && bytes[25] === 6) {
      images.set(size, bytes);
    }
  }
  const directory = Buffer.alloc(6 + 16 * sizes.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(sizes.length, 4);
  let offset = directory.length;
  const items = sizes.map((size, index) => {
    const image = images.get(size);
    if (!image) throw new Error(`Missing ${size}x${size} RGBA application icon`);
    const at = 6 + 16 * index;
    directory[at] = directory[at + 1] = size % 256;
    directory.writeUInt16LE(1, at + 4);
    directory.writeUInt16LE(32, at + 6);
    directory.writeUInt32LE(image.length, at + 8);
    directory.writeUInt32LE(offset, at + 12);
    offset += image.length;
    return image;
  });
  return Buffer.concat([directory, ...items]);
}

function publishExecutable(directory, version, icnsPath) {
  const { Data, Resource, NtExecutable, NtExecutableResource } = require("resedit");
  const source = path.join(directory, "electron.exe");
  const target = path.join(directory, "Octopus.exe");
  const icon = windowsIcon(fs.readFileSync(icnsPath));
  const executable = NtExecutable.from(fs.readFileSync(source));
  const resources = NtExecutableResource.from(executable);
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries);
  const versions = Resource.VersionInfo.fromEntries(resources.entries);
  if (!groups.length || !versions.length) throw new Error("Electron has no icon or version resource");
  const icons = Data.IconFile.from(icon).icons.map((item) => item.data);
  for (const { id, lang } of groups) {
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, id, lang, icons);
  }
  for (const info of versions) {
    for (const translation of info.getAllLanguagesForStringValues()) {
      info.setFileVersion(version, translation.lang);
      info.setProductVersion(version, translation.lang);
      info.setStringValues(translation, {
        CompanyName: "Octopus", FileDescription: "Octopus", InternalName: "Octopus.exe",
        OriginalFilename: "Octopus.exe", ProductName: "Octopus",
      });
      info.removeStringValue(translation, "SquirrelAwareVersion");
    }
    info.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(executable);
  fs.writeFileSync(target, Buffer.from(executable.generate()), { flag: "wx" });
  if (!isPackagedExecutable(target, "win32")) throw new Error("The branded Electron executable is not a Windows x64 application");
  fs.writeFileSync(path.join(directory, "resources", "octopus.ico"), icon, { flag: "wx" });
  fs.unlinkSync(source);
  return target;
}

module.exports = { publishExecutable, windowsIcon };
