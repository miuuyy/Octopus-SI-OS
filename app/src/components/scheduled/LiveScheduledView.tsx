import { useEffect, useRef, useState } from "react";
import { OcButton, OcDialog, OcDialogFooter, OcDialogHeader, OcEmptyState } from "../../design-system/components";
import { OcDropdown } from "../../design-system/OcDropdown";
import { useTranslate } from "../../i18n/I18nProvider";
import { OctopusLoadingState } from "../OctopusLoadingLogo";
import { formatEvidenceTime } from "./scheduleModel";
import { ScheduledDetail } from "./ScheduledDetail";
import { ScheduledDialog } from "./ScheduledDialog";
import { ScheduledLanding } from "./ScheduledLanding";
import { runTitle } from "./ScheduledRows";
import { ScheduledSidebar } from "./ScheduledSidebar";
import { useScheduledWorkspace } from "./ScheduledWorkspace";
import type { ScheduledDelivery } from "./types";

export function LiveScheduledView({ searchFocusTick, navigationInPane = false, onSelectChat }: { searchFocusTick: number; navigationInPane?: boolean; onSelectChat?: (runId: string) => void }) {
  const t = useTranslate();
  const workspace = useScheduledWorkspace();
  const { selected, selectedId, editor, loading, error, pending, canEdit, requestSearch } = workspace;
  const [navigationOpen, setNavigationOpen] = useState(false);
  const navigationRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (searchFocusTick > 0) {
      if (navigationInPane) setNavigationOpen(true);
      requestSearch();
    }
  }, [searchFocusTick, requestSearch, navigationInPane]);

  return (
    <section aria-label={t("scheduled.liveView.triggers")} className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-scheduled-content="">
      {navigationInPane ? <div className="flex flex-none items-center px-3 py-2">
        <OcButton buttonRef={navigationRef} leadingIcon="scheduled" onClick={() => setNavigationOpen(!navigationOpen)} trailingIcon="chevronDown" variant="ghost">{t("scheduled.liveView.triggers")}</OcButton>
        <OcDropdown anchorRef={navigationRef} aria-label={t("scheduled.liveView.triggers")} className="flex h-[min(560px,calc(100vh-80px))] flex-col py-3" onOpenChange={setNavigationOpen} open={navigationOpen} role="dialog" style={{ width: 340 }} surface="opaque">
          <ScheduledSidebar onNavigate={() => setNavigationOpen(false)} onSelectChat={onSelectChat} />
        </OcDropdown>
      </div> : null}
      {error ? (
        <OcEmptyState
          action={<OcButton onClick={() => void workspace.reload()} size="sm" variant="secondary">{t("scheduled.liveView.tryAgain")}</OcButton>}
          detail={error}
          glyph="warning"
          title={t("scheduled.liveView.loadError")}
          tone="danger"
        />
      ) : selected ? (
        <ScheduledDetail
          canEdit={canEdit}
          onSelectChat={onSelectChat}
          key={selected.interfaceId}
          onDelete={() => workspace.requestDelete(selected)}
          onEdit={() => workspace.startEdit(selected)}
          onToggle={() => workspace.toggleTask(selected)}
          pending={pending}
          scopeOptions={workspace.scopeOptions}
          task={selected}
        />
      ) : loading ? (
        <OctopusLoadingState className="flex min-h-0 flex-1 items-center justify-center" label={t("scheduled.liveView.loadingTriggers")} />
      ) : selectedId ? (
        <OcEmptyState
          action={<OcButton onClick={() => workspace.selectTask("")} size="sm" variant="secondary">{t("scheduled.liveView.backToTriggers")}</OcButton>}
          detail={t("scheduled.liveView.triggerUnavailableDetail")}
          glyph="scheduled"
          title={t("scheduled.liveView.triggerUnavailableTitle")}
        />
      ) : (
        <ScheduledLanding disabledReason={workspace.createUnavailableReason} onCreate={workspace.startCreate} templates={workspace.templates} timeDisabledReason={workspace.timeSuggestionUnavailableReason} />
      )}
      {editor ? (
        <ScheduledDialog
          draft={editor.draft}
          error={workspace.editorError}
          key={`${editor.mode.kind}:${editor.revision}`}
          mode={editor.mode}
          onCancel={workspace.cancelEdit}
          onSave={workspace.save}
          pending={pending}
          scopeOptions={workspace.scopeOptions}
          templates={workspace.templates}
        />
      ) : null}
      <OcDialog ariaLabelledBy="scheduled-delete-title" busy={pending} onClose={workspace.cancelDelete} open={workspace.deleteCandidate !== null} panelClassName="max-w-md">
        <OcDialogHeader closeDisabled={pending} description={t("scheduled.liveView.deleteDialogDescription")} onClose={workspace.cancelDelete} title={t("scheduled.liveView.deleteDialogTitle", { name: workspace.deleteCandidate?.displayName ?? t("scheduled.liveView.triggerNoun") })} titleId="scheduled-delete-title" />
        <OcDialogFooter>
          <OcButton disabled={pending} onClick={workspace.cancelDelete} variant="ghost">{t("scheduled.liveView.cancel")}</OcButton>
          <OcButton disabled={!canEdit || pending} onClick={workspace.confirmDelete} tone="danger" variant="primary">{pending ? t("scheduled.liveView.deleting") : t("scheduled.liveView.deleteTrigger")}</OcButton>
        </OcDialogFooter>
      </OcDialog>
      <UndoDialog canEdit={canEdit} delivery={workspace.undoCandidate} onCancel={workspace.cancelUndo} onConfirm={workspace.confirmUndo} pending={pending} />
    </section>
  );
}

function UndoDialog({ canEdit, delivery, onCancel, onConfirm, pending }: { canEdit: boolean; delivery: ScheduledDelivery | null; onCancel: () => void; onConfirm: () => void; pending: boolean }) {
  const t = useTranslate();
  const journal = delivery?.journal ?? null;
  return (
    <OcDialog ariaLabelledBy="scheduled-undo-title" busy={pending} onClose={onCancel} open={delivery !== null} panelClassName="max-w-md">
      <OcDialogHeader closeDisabled={pending} description={t("scheduled.liveView.undoDescription")} onClose={onCancel} title={t("scheduled.liveView.undoTitle")} titleId="scheduled-undo-title" />
      {delivery && journal ? (
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-6 pb-4 text-sm" data-scheduled-journal="">
          <p className="m-0 text-token-text-secondary">{runTitle(delivery)} · {formatEvidenceTime(delivery.atMs)}</p>
          {journal.changes.length || journal.checks.length ? (
            <ul className="m-0 flex flex-col gap-2 rounded-2xl border border-default p-3 select-text">
              {journal.changes.map((change, index) => change.kind === "file" ? (
                <li className="flex min-w-0 list-none flex-col gap-0.5" key={`${change.path}:${index}`} title={change.reason}>
                  <span className="min-w-0 break-all text-default">{change.action} · {change.path}</span>
                  <span className="text-xs text-tertiary">{change.status === "applied" ? change.restorable ? t("scheduled.liveView.inPlace") : t("scheduled.liveView.inPlaceWithReason", { reason: change.unrestorableReason }) : change.status === "undone" ? t("scheduled.liveView.restored") : t("scheduled.liveView.changedSinceRun")}</span>
                </li>
              ) : (
                <li className="flex min-w-0 list-none flex-col gap-0.5" key={`other:${index}`}>
                  <span className="text-default">{change.description}</span>
                  {change.undo ? <span className="text-xs text-tertiary">{t("scheduled.liveView.undoPrefix", { undo: change.undo })}</span> : null}
                </li>
              ))}
              {journal.checks.map((check, index) => (
                <li className="flex min-w-0 list-none items-baseline justify-between gap-3" key={`check:${index}`} title={check.evidence}>
                  <span className="text-default">{check.check}</span>
                  <span className="text-xs text-tertiary">{check.result}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      <OcDialogFooter>
        <OcButton disabled={pending} onClick={onCancel} variant="ghost">{t("scheduled.liveView.cancel")}</OcButton>
        <OcButton disabled={!canEdit || pending} onClick={onConfirm} variant="primary">{pending ? t("scheduled.liveView.restoring") : t("scheduled.liveView.undoChanges")}</OcButton>
      </OcDialogFooter>
    </OcDialog>
  );
}
