import { OcDialog, OcIconButton } from "../../design-system/components";
import { appToast } from "../../toasts";
import { ArtifactPreview } from "../artifacts/ArtifactPreview";
import { openArtifactFile, type ArtifactFile } from "../artifacts/artifactFileOperations";
import type { ArtifactPreviewModel } from "../artifacts/types";
import { useTranslate } from "../../i18n/I18nProvider";
import "../artifacts/artifact-workbench.css";

export function ChatAttachmentFilePreview({ file, model, error, onClose }: {
  file: ArtifactFile; model?: ArtifactPreviewModel; error?: string; onClose: () => void;
}) {
  const t = useTranslate();
  return <OcDialog ariaLabel={t("chat.attachmentFilePreview.previewFilename", { filename: file.filename })} open onClose={onClose} panelClassName="chat-attachment-file-preview" size="editor">
    <section aria-label={t("chat.attachmentFilePreview.previewFilename", { filename: file.filename })} className="artifact-workbench is-embedded">
      <header className="artifact-workbench-header">
        <div className="artifact-workbench-identity"><h2 title={file.filename}>{file.filename}</h2></div>
        <div className="artifact-workbench-actions">
          <OcIconButton glyph="openExternal" label={t("chat.attachmentFilePreview.openFile")} onClick={() => {
            void openArtifactFile(file, "open").catch((error: unknown) => appToast.danger(error instanceof Error ? error.message : t("chat.attachmentFilePreview.fileOpenFailed")));
          }} size="xs" variant="ghost" />
          <OcIconButton glyph="close" label={t("chat.attachmentFilePreview.closePreview")} onClick={onClose} size="xs" variant="ghost" />
        </div>
      </header>
      <div className="artifact-workbench-content">{model ? <ArtifactPreview model={model} zoomPercent={100} />
        : <div className="artifact-preview-unavailable" role="alert"><strong>{t("chat.attachmentFilePreview.previewUnavailable")}</strong><span>{error}</span></div>}</div>
    </section>
  </OcDialog>;
}
