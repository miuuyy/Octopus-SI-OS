"use strict";

function localizedText(value, locale) {
  if (!locale || !value || typeof value !== "object") return undefined;
  const entry = value[locale];
  return entry && typeof entry === "object" ? entry : undefined;
}

function localizePackCatalog(pack, locale) {
  const packText = localizedText(pack.localized, locale);
  if (!packText) return pack;
  const components = Array.isArray(pack.components)
    ? pack.components.map((component) => {
      const name = localizedText(component.localized, locale)?.name;
      const reason = packText.components?.[component.package_id]?.reason;
      const next = { ...component };
      if (name) next.name = name;
      if (reason) next.reason = reason;
      delete next.localized;
      return next;
    })
    : pack.components;
  return {
    ...pack,
    ...(packText.name ? { name: packText.name } : {}),
    ...(packText.description ? { description: packText.description } : {}),
    components,
  };
}

module.exports = { localizedText, localizePackCatalog };
