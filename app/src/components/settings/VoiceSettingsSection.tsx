import { settingsTargetProps } from "./settingsCatalog";
import { useEffect, useMemo, useState } from "react";
import { useClientPreferences, useSetClientPreferences, type DictationProvider } from "../../clientPreferences";
import { OcButton, OcCard, OcGroup, OcSelect, OcSettingsRow, OcStatus, OcSwitch, OcTextField } from "../../design-system/components";
import type { OctopusClientAccessProfile } from "../../electron";
import { appToast, useAppErrorToast } from "../../toasts";
import { SettingsHeading } from "./SettingsHeading";
import { formatKeyboardShortcuts, useKeyboardShortcuts } from "../../keyboardShortcuts";
import { DictationRecordings } from "../chat/DictationRecordings";
import { useTranslate } from "../../i18n/I18nProvider";

export function VoiceAudioSection({ accessProfile, recordingId, onShowAllRecordings }: { accessProfile: OctopusClientAccessProfile; recordingId?: string; onShowAllRecordings?: () => void }) {
  const t = useTranslate();
  const preferences = useClientPreferences();
  const setClientPreferences = useSetClientPreferences();
  const keyboardShortcuts = useKeyboardShortcuts(accessProfile);
  const [audioInputs, setAudioInputs] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [audioOutputs, setAudioOutputs] = useState<Array<{ deviceId: string; label: string }>>([]);
  const [deviceError, setDeviceError] = useState("");
  const [deviceLoading, setDeviceLoading] = useState(true);
  const [dictionaryExpanded, setDictionaryExpanded] = useState(false);
  const [dictionaryDraft, setDictionaryDraft] = useState<{ id: string; phrase: string; replacement: string } | null>(null);
  useAppErrorToast(deviceError);

  useEffect(() => {
    let cancelled = false;
    const mediaDevices = navigator.mediaDevices;
    const refresh = async () => {
      setDeviceLoading(true);
      if (accessProfile === "lab") {
        if (!cancelled) {
          setAudioInputs([{ deviceId: "test-microphone", label: "Test microphone" }]);
          setAudioOutputs([{ deviceId: "test-speaker", label: "Test speaker" }]);
          setDeviceError("");
          setDeviceLoading(false);
        }
        return;
      }
      if (!mediaDevices?.enumerateDevices) {
        if (!cancelled) {
          setDeviceError("Audio device enumeration is unavailable in this client host.");
          setDeviceLoading(false);
        }
        return;
      }
      try {
        const devices = await mediaDevices.enumerateDevices();
        if (cancelled) return;
        setAudioInputs(settingsAudioDevices(devices.filter((device) => device.kind === "audioinput"), "Microphone"));
        setAudioOutputs(settingsAudioDevices(devices.filter((device) => device.kind === "audiooutput"), "Speaker"));
        setDeviceError("");
      } catch (failure) {
        if (!cancelled) setDeviceError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (!cancelled) setDeviceLoading(false);
      }
    };
    void refresh();
    const onDeviceChange = () => void refresh();
    mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    return () => {
      cancelled = true;
      mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
    };
  }, [accessProfile]);

  const inputOptions = useMemo(
    () => settingsAudioOptions(audioInputs, preferences.audioInputDeviceId, t("settings.voice.systemDefault")),
    [audioInputs, preferences.audioInputDeviceId, t],
  );
  const outputOptions = useMemo(
    () => settingsAudioOptions(audioOutputs, preferences.audioOutputDeviceId, t("settings.voice.systemDefault")),
    [audioOutputs, preferences.audioOutputDeviceId, t],
  );

  function beginDictionaryEntry(id = "") {
    const existing = preferences.dictationDictionary.find((entry) => entry.id === id);
    setDictionaryExpanded(true);
    setDictionaryDraft(existing
      ? { ...existing }
      : { id: "", phrase: "", replacement: "" });
  }

  function saveDictionaryEntry() {
    if (!dictionaryDraft) return;
    const phrase = dictionaryDraft.phrase.trim();
    const replacement = dictionaryDraft.replacement.trim();
    if (!phrase || !replacement) return;
    const duplicate = preferences.dictationDictionary.some((entry) => (
      entry.id !== dictionaryDraft.id && entry.phrase.toLocaleLowerCase() === phrase.toLocaleLowerCase()
    ));
    if (duplicate) return;
    const id = dictionaryDraft.id || `dict_${Date.now().toString(36)}_${crypto.getRandomValues(new Uint32Array(1))[0]?.toString(36)}`;
    const next = preferences.dictationDictionary.some((entry) => entry.id === id)
      ? preferences.dictationDictionary.map((entry) => entry.id === id ? { id, phrase, replacement } : entry)
      : [...preferences.dictationDictionary, { id, phrase, replacement }];
    setClientPreferences({ dictationDictionary: next });
    setDictionaryDraft(null);
  }

  const dictionaryDraftDuplicate = Boolean(dictionaryDraft?.phrase.trim()) && preferences.dictationDictionary.some((entry) => (
    entry.id !== dictionaryDraft?.id
      && entry.phrase.toLocaleLowerCase() === dictionaryDraft?.phrase.trim().toLocaleLowerCase()
  ));

  return (
    <section className="settings-section">
      <SettingsHeading
        description={t("settings.voice.description")}
        title={t("settings.voice.title")}
      />

      <OcGroup title={t("settings.voice.devicesGroup")} description={t("settings.voice.devicesGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("voice.microphone")}
            control={(
              <OcSelect<string>
                disabled={deviceLoading || inputOptions.length === 0}
                label={t("settings.voice.microphone")}
                onChange={(audioInputDeviceId) => setClientPreferences({ audioInputDeviceId })}
                options={inputOptions}
                value={preferences.audioInputDeviceId}
              />
            )}
            description={t("settings.voice.microphoneDescription")}
            label={t("settings.voice.microphone")}
          />
          <OcSettingsRow {...settingsTargetProps("voice.speaker")}
            control={(
              <OcSelect<string>
                disabled={deviceLoading || outputOptions.length === 0}
                label={t("settings.voice.speaker")}
                onChange={(audioOutputDeviceId) => setClientPreferences({ audioOutputDeviceId })}
                options={outputOptions}
                value={preferences.audioOutputDeviceId}
              />
            )}
            description={t("settings.voice.speakerDescription")}
            label={t("settings.voice.speaker")}
          />
          <OcSettingsRow {...settingsTargetProps("voice.agent-voice")}
            control={<OcStatus label={t("settings.voice.notDeclared")} tone="muted" />}
            description={t("settings.voice.agentVoiceDescription")}
            label={t("settings.voice.agentVoice")}
          />
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.voice.dictationGroup")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("voice.transcription-provider")}
            control={(
              <OcSelect<DictationProvider>
                label={t("settings.voice.provider")}
                onChange={(dictationProvider) => setClientPreferences({ dictationProvider })}
                options={[{ value: "codex", label: "Codex" }]}
                value={preferences.dictationProvider}
              />
            )}
            description={t("settings.voice.transcriptionProviderDescription")}
            label={t("settings.voice.transcriptionProvider")}
          />
          <OcSettingsRow {...settingsTargetProps("voice.toggle-dictation")}
            control={<ShortcutKeys keys={formatKeyboardShortcuts(keyboardShortcuts.start_dictation ?? []) || t("settings.voice.unassigned")} />}
            description={t("settings.voice.toggleDictationDescription")}
            label={t("settings.voice.toggleDictation")}
          />
          <OcSettingsRow {...settingsTargetProps("voice.global-dictation")}
            control={(
              <OcSwitch
                checked={preferences.globalQuickDictation}
                disabled={(keyboardShortcuts.start_dictation ?? []).length === 0}
                label={t("settings.voice.globalDictation")}
                onCheckedChange={(globalQuickDictation) => setClientPreferences({ globalQuickDictation })}
              />
            )}
            description={t("settings.voice.globalDictationDescription")}
            label={t("settings.voice.globalDictation")}
            meta={(keyboardShortcuts.start_dictation ?? []).length ? t("settings.voice.globalDictationUnlocked") : t("settings.voice.globalDictationAssign")}
          />
          <OcSettingsRow {...settingsTargetProps("voice.hold-dictate")}
            control={<OcStatus label={t("settings.voice.composerMic")} tone="success" />}
            description={t("settings.voice.holdToDictateDescription")}
            label={t("settings.voice.holdToDictate")}
          />
          <OcSettingsRow {...settingsTargetProps("voice.dictionary")}
            control={(
              <div className="settings-inline-actions">
                {preferences.dictationDictionary.length ? (
                  <OcStatus label={t(preferences.dictationDictionary.length === 1 ? "settings.voice.entryCount_one" : "settings.voice.entryCount_other", { count: preferences.dictationDictionary.length })} tone="neutral" />
                ) : null}
                <OcButton onClick={() => {
                  if (preferences.dictationDictionary.length && !dictionaryExpanded) {
                    setDictionaryExpanded(true);
                    return;
                  }
                  beginDictionaryEntry();
                }}>
                  {preferences.dictationDictionary.length && !dictionaryExpanded ? t("settings.voice.manage") : t("settings.voice.addEntry")}
                </OcButton>
              </div>
            )}
            description={t("settings.voice.dictionaryDescription")}
            label={t("settings.voice.dictionary")}
          />
          {dictionaryExpanded ? (
            <div className="mx-3 mb-3 grid gap-1 rounded-xl bg-token-foreground/3 p-1.5">
              {preferences.dictationDictionary.map((entry) => (
                <div className="group flex min-w-0 items-center gap-3 rounded-lg px-2 py-2 hover:bg-token-list-hover-background" key={entry.id}>
                  <button className="min-w-0 flex-1 cursor-interaction text-left" onClick={() => beginDictionaryEntry(entry.id)} type="button">
                    <span className="block truncate text-sm text-token-foreground">{entry.replacement}</span>
                    <span className="mt-0.5 block truncate text-xs text-token-description-foreground">{t("settings.voice.hearsLine", { phrase: entry.phrase })}</span>
                  </button>
                  <OcButton onClick={() => beginDictionaryEntry(entry.id)} size="sm">{t("common.edit")}</OcButton>
                  <OcButton
                    onClick={() => {
                      const previous = preferences.dictationDictionary;
                      setClientPreferences({ dictationDictionary: previous.filter((candidate) => candidate.id !== entry.id) });
                      if (dictionaryDraft?.id === entry.id) setDictionaryDraft(null);
                      appToast.info(t("settings.voice.removedToast", { phrase: entry.phrase }), 8, {
                        action: { label: t("common.undo"), onSelect: () => setClientPreferences({ dictationDictionary: previous }) },
                        dedupeKey: `dictation-dictionary-remove:${entry.id}`,
                      });
                    }}
                    size="sm"
                  >
                    {t("common.remove")}
                  </OcButton>
                </div>
              ))}
              {dictionaryDraft ? (
                <div className="grid gap-2 rounded-lg bg-token-main-surface-primary px-2.5 py-2.5">
                  <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
                    <OcTextField
                      autoFocus
                      label={t("settings.voice.dictionaryHears")}
                      maxLength={120}
                      onChange={(event) => setDictionaryDraft({ ...dictionaryDraft, phrase: event.currentTarget.value })}
                      placeholder={t("settings.voice.dictionaryHearsPlaceholder")}
                      showLabel
                      value={dictionaryDraft.phrase}
                    />
                    <OcTextField
                      label={t("settings.voice.insert")}
                      maxLength={120}
                      onChange={(event) => setDictionaryDraft({ ...dictionaryDraft, replacement: event.currentTarget.value })}
                      placeholder={t("settings.voice.insertPlaceholder")}
                      showLabel
                      value={dictionaryDraft.replacement}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className={`text-xs ${dictionaryDraftDuplicate ? "text-token-error-foreground" : "text-token-description-foreground"}`}>
                      {dictionaryDraftDuplicate ? t("settings.voice.duplicatePhrase") : t("settings.voice.matchingHint")}
                    </span>
                    <div className="settings-inline-actions">
                      <OcButton onClick={() => setDictionaryDraft(null)} size="sm">{t("common.cancel")}</OcButton>
                      <OcButton
                        disabled={!dictionaryDraft.phrase.trim() || !dictionaryDraft.replacement.trim() || dictionaryDraftDuplicate}
                        onClick={saveDictionaryEntry}
                        size="sm"
                        variant="primary"
                      >
                        {t("common.save")}
                      </OcButton>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex justify-between gap-2 px-2 py-1.5">
                  <OcButton onClick={() => beginDictionaryEntry()} size="sm">{t("settings.voice.addEntry")}</OcButton>
                  <OcButton onClick={() => setDictionaryExpanded(false)} size="sm">{t("common.done")}</OcButton>
                </div>
              )}
            </div>
          ) : null}
          {accessProfile !== "watch" ? (
            <div {...settingsTargetProps("voice.recordings")}>
              <DictationRecordings recordingId={recordingId} onShowAll={onShowAllRecordings} />
            </div>
          ) : null}
        </OcCard>
      </OcGroup>

      <OcGroup title={t("settings.voice.callsGroup")} description={t("settings.voice.callsGroupDescription")}>
        <OcCard>
          <OcSettingsRow {...settingsTargetProps("voice.floating-call")}
            control={(
              <OcSwitch
                checked={preferences.floatingCallPuck}
                label={t("settings.voice.floatingCall")}
                onCheckedChange={(floatingCallPuck) => setClientPreferences({ floatingCallPuck })}
              />
            )}
            description={t("settings.voice.floatingCallDescription")}
            label={t("settings.voice.floatingCall")}
          />
          <OcSettingsRow {...settingsTargetProps("voice.incoming-audio")}
            control={(
              <OcSelect<"ask" | "play" | "never">
                label={t("settings.voice.incomingAudio")}
                onChange={(incomingAudioArtifactBehavior) => setClientPreferences({ incomingAudioArtifactBehavior })}
                options={[
                  { value: "ask", label: t("settings.voice.incomingAsk") },
                  { value: "play", label: t("settings.voice.incomingPlay") },
                  { value: "never", label: t("settings.voice.incomingNever") },
                ]}
                value={preferences.incomingAudioArtifactBehavior}
              />
            )}
            description={t("settings.voice.incomingAudioDescription")}
            label={t("settings.voice.incomingAudio")}
          />
        </OcCard>
      </OcGroup>


    </section>
  );
}

function settingsAudioDevices(devices: MediaDeviceInfo[], fallback: string): Array<{ deviceId: string; label: string }> {
  const seen = new Set<string>();
  return devices.flatMap((device, index) => {
    if (!device.deviceId || device.deviceId === "default" || seen.has(device.deviceId)) return [];
    seen.add(device.deviceId);
    return [{ deviceId: device.deviceId, label: device.label || `${fallback} ${index + 1}` }];
  });
}

function settingsAudioOptions(devices: Array<{ deviceId: string; label: string }>, selected: string, defaultLabel: string) {
  const options: Array<{ value: string; label: string; disabled?: boolean }> = [
    { value: "default", label: defaultLabel },
    ...devices.map((device) => ({ value: device.deviceId, label: device.label })),
  ];
  if (selected && !options.some((option) => option.value === selected)) {
    options.push({ value: selected, label: `${selected} · unavailable`, disabled: true });
  }
  return options;
}

function ShortcutKeys({ keys }: { keys: string }) {
  return (
    <span className="flex min-h-8 items-center gap-1 text-sm text-token-text-secondary">
      <kbd className="inline-flex !rounded-md !border-0 !bg-current/10 !px-2 !py-1 !font-sans !text-sm !leading-none !text-current !shadow-none">
        {keys}
      </kbd>
    </span>
  );
}
