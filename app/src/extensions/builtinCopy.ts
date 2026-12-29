import type { MessageKey } from "../i18n/catalog";
import type { Translate } from "../i18n/I18nProvider";
import type { ClientExtensionRecord } from "./types";

/**
 * Display-only Chinese copy for the built-in client extensions. The manifest
 * text is part of the admitted document (schema-strict, part of the contract),
 * so it stays English in the manifest and the localized words are chosen here
 * for rendering. Client-authored extensions keep the manifest text as written.
 */
const BUILTIN_EXTENSION_COPY: Record<string, { name: MessageKey; description: MessageKey }> = {
  "builtin.metrics": {
    name: "settings.extensions.builtin.metrics.name",
    description: "settings.extensions.builtin.metrics.description",
  },
  "builtin.usage": {
    name: "settings.extensions.builtin.usage.name",
    description: "settings.extensions.builtin.usage.description",
  },
  "builtin.provider-credential-repair": {
    name: "settings.extensions.builtin.providerCredentialRepair.name",
    description: "settings.extensions.builtin.providerCredentialRepair.description",
  },
  "builtin.voice.live-context": {
    name: "settings.extensions.builtin.voiceLiveContext.name",
    description: "settings.extensions.builtin.voiceLiveContext.description",
  },
  "builtin.voice.insights": {
    name: "settings.extensions.builtin.voiceInsights.name",
    description: "settings.extensions.builtin.voiceInsights.description",
  },
  "builtin.voice.task-progress": {
    name: "settings.extensions.builtin.voiceTaskProgress.name",
    description: "settings.extensions.builtin.voiceTaskProgress.description",
  },
  "builtin.voice.upcoming-scheduled": {
    name: "settings.extensions.builtin.voiceUpcomingScheduled.name",
    description: "settings.extensions.builtin.voiceUpcomingScheduled.description",
  },
  "builtin.voice.active-tools": {
    name: "settings.extensions.builtin.voiceActiveTools.name",
    description: "settings.extensions.builtin.voiceActiveTools.description",
  },
  "builtin.voice.current-goals": {
    name: "settings.extensions.builtin.voiceCurrentGoals.name",
    description: "settings.extensions.builtin.voiceCurrentGoals.description",
  },
  "builtin.voice.memory": {
    name: "settings.extensions.builtin.voiceMemory.name",
    description: "settings.extensions.builtin.voiceMemory.description",
  },
  "builtin.input.gesture-intent": {
    name: "settings.extensions.builtin.gestureIntent.name",
    description: "settings.extensions.builtin.gestureIntent.description",
  },
};

const BUILTIN_SOURCE_COPY: Record<string, { label: MessageKey; description: MessageKey }> = {
  "builtin.voice.memory/vault": {
    label: "settings.extensions.builtin.voiceMemory.source.label",
    description: "settings.extensions.builtin.voiceMemory.source.description",
  },
  "builtin.input.gesture-intent/decision_key": {
    label: "settings.extensions.builtin.gestureIntent.source.label",
    description: "settings.extensions.builtin.gestureIntent.source.description",
  },
};

/** A display copy of an extension record: same contract and identity, localized words. */
export function localizeBuiltinExtension(extension: ClientExtensionRecord, t: Translate): ClientExtensionRecord {
  const copy = BUILTIN_EXTENSION_COPY[extension.manifest.id];
  const hasSourceCopy = (extension.manifest.sources ?? []).some((source) => BUILTIN_SOURCE_COPY[`${extension.manifest.id}/${source.id}`]);
  if (!copy && !hasSourceCopy) return extension;
  const manifest = {
    ...extension.manifest,
    ...(copy ? { name: t(copy.name), description: t(copy.description) } : {}),
    ...(extension.manifest.sources
      ? {
          sources: extension.manifest.sources.map((source) => {
            const sourceCopy = BUILTIN_SOURCE_COPY[`${extension.manifest.id}/${source.id}`];
            return sourceCopy
              ? { ...source, label: t(sourceCopy.label), description: t(sourceCopy.description) }
              : source;
          }),
        }
      : {}),
  };
  return { ...extension, manifest };
}

export function localizeBuiltinExtensions(extensions: ClientExtensionRecord[], t: Translate): ClientExtensionRecord[] {
  return extensions.map((extension) => localizeBuiltinExtension(extension, t));
}
