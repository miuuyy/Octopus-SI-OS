const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const ts = require("typescript");

const appRoot = path.resolve(__dirname, "..");

function loadCatalog() {
  const filename = path.join(appRoot, "src/i18n/catalog.ts");
  const output = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  Function("exports", "require", "module", output)(module.exports, require, module);
  return module.exports;
}

const catalog = loadCatalog();
const english = catalog.catalogs.en;
const chinese = catalog.catalogs["zh-Hans"];
const englishKeys = Object.keys(english).sort();
const chineseKeys = Object.keys(chinese).sort();

test("every English message has a Simplified Chinese translation", () => {
  assert.deepEqual(chineseKeys, englishKeys);
  for (const key of englishKeys) {
    assert.equal(typeof chinese[key], "string", key);
    assert.ok(chinese[key].trim().length > 0, `${key} is empty`);
  }
});

test("translations keep every interpolation placeholder of their English source", () => {
  for (const key of englishKeys) {
    const placeholders = value => [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
    assert.deepEqual(placeholders(chinese[key]), placeholders(english[key]), key);
  }
});

test("the catalog resolves the locale it is asked for and interpolates parameters", () => {
  assert.equal(catalog.resolveLocale("en", "zh-Hans-US"), "en");
  assert.equal(catalog.resolveLocale("zh-Hans", "en-US"), "zh-Hans");
  assert.equal(catalog.resolveLocale("system", "zh-Hans-US"), "zh-Hans");
  assert.equal(catalog.resolveLocale("system", "zh-Hant-TW"), "zh-Hans");
  assert.equal(catalog.resolveLocale("system", "en-GB"), "en");
  assert.equal(catalog.resolveLocale("system", undefined), "en");
  assert.equal(
    catalog.formatMessage("zh-Hans", "onboarding.password.tooShort", { min: 8 }),
    "至少需要 8 个字符。",
  );
  assert.equal(
    catalog.formatMessage("en", "onboarding.password.tooShort", { min: 8 }),
    "Use at least 8 characters.",
  );
  assert.equal(catalog.formatMessage("en", "nav.home", {}), "Home");
});

test("only the declared interface languages are accepted", () => {
  assert.deepEqual([...catalog.interfaceLanguages], ["system", "en", "zh-Hans"]);
  assert.equal(catalog.isInterfaceLanguage("system"), true);
  assert.equal(catalog.isInterfaceLanguage("zh-Hans"), true);
  assert.equal(catalog.isInterfaceLanguage("zh-Hant"), false);
  assert.equal(catalog.isInterfaceLanguage("fr"), false);
  assert.equal(catalog.isInterfaceLanguage(null), false);
});
