const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { localizePackCatalog } = require("../electron/localPackageLocalization.cjs");

const appRoot = path.resolve(__dirname, "..");
const readJson = (relative) => JSON.parse(fs.readFileSync(path.join(appRoot, relative), "utf8"));

function packCatalog(locale) {
  const pack = readJson("distribution/local-packages/packs/codex.json");
  const components = pack.components.map((component) => {
    const manifest = readJson(`distribution/local-packages/packages/${component.package_id}.json`);
    return {
      ...component,
      name: manifest.display.name,
      localized: manifest.display.localized ?? null,
    };
  });
  return localizePackCatalog({ ...pack, components }, locale);
}

test("a translated package shows its localized name and reason", () => {
  const catalog = packCatalog("zh-Hans");
  const cron = catalog.components.find((component) => component.package_id === "world_cron");
  assert.equal(cron.name, "触发器");
  assert.equal(cron.reason, "为普通运行提供时间与空闲触发器。");
  const watch = catalog.components.find((component) => component.package_id === "world_watch");
  assert.equal(watch.name, "世界观察");
  assert.match(watch.reason, /只读传感器模板/);
});

test("pack name, description, and translated components carry through", () => {
  const catalog = packCatalog("zh-Hans");
  assert.equal(catalog.name, "Codex 包");
  assert.match(catalog.description, /实时语音/);
});

test("untranslated components keep their canonical English fields", () => {
  const catalog = packCatalog("zh-Hans");
  const antigravity = catalog.components.find((component) => component.package_id === "world_provider_antigravity");
  assert.equal(antigravity.name, "Antigravity");
  assert.match(antigravity.reason, /Gemini 4 models/);
  assert.equal(antigravity.localized, undefined);
});

test("an unknown locale and the system default fall back to canonical English", () => {
  for (const locale of ["fr", "", "system"]) {
    const catalog = packCatalog(locale);
    assert.equal(catalog.name, "Codex Pack");
    assert.equal(catalog.components.find((component) => component.package_id === "world_cron").name, "Triggers");
  }
});
