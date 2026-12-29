import { useId, useRef, useState } from "react";
import type { ChatRun } from "../../chatRuns";
import { OcButton, OcCard, OcFieldRow, OcMenuItem } from "../../design-system/components";
import { OcDropdown } from "../../design-system/OcDropdown";
import { Glyph } from "../IconGlyphs";
import type { MessageKey } from "../../i18n/catalog";
import { useTranslate } from "../../i18n/I18nProvider";
import { projectLabel, type ApplicationMessageRoute, type ApplicationProject, type ApplicationRecord, type ApplicationTaskDestination, type ApplicationTaskTargets } from "./applicationModel";

export type ApplicationTaskRun = Pick<ChatRun, "runId" | "title" | "archived" | "clientSurfaceRole" | "eeId">;

const MESSAGE_ROUTE_STATUS: Record<ApplicationMessageRoute["status"], MessageKey> = {
  configured: "applications.taskUse.routeConfigured",
  project_blocked: "applications.taskUse.blockedByPolicy",
  project_partially_blocked: "applications.taskUse.partlyBlockedByPolicy",
  archived: "applications.taskUse.pausedWhileArchived",
};

export function ApplicationTaskUse({ application, onOpenRun, onUseApplication, projects, rootEeId, runs, targets, unavailableReason }: {
  application: ApplicationRecord;
  onOpenRun?: (runId: string, role: "home" | "task") => void;
  onUseApplication?: (applicationId: string, agentId: string) => void;
  projects: ApplicationProject[];
  rootEeId: string;
  runs: readonly ApplicationTaskRun[];
  targets?: ApplicationTaskTargets;
  unavailableReason: string;
}) {
  const t = useTranslate();
  const routeWarningId = useId();
  const routes = application.message_routes ?? [];
  const routeByRunId = new Map(routes.map((route) => [route.run_id, route]));
  const otherRunIds = application.connected_run_ids.filter((id) => !routeByRunId.has(id));
  const incompleteRunIds = new Set(application.partially_connected_run_ids);
  const otherIncompleteCount = [...incompleteRunIds].filter((id) => !routeByRunId.has(id)).length;
  const mayReceive = routes.some((route) => route.status === "configured" || route.status === "project_partially_blocked");
  const destinations = targets?.destinations ?? [];
  const singleDestination = destinations.length === 1 ? destinations[0] : null;
  const reason = unavailableReason || (destinations.length === 0 ? targets?.unavailableReason : "");
  const chooseDestination = !reason && destinations.length && onUseApplication
    ? (destination: ApplicationTaskDestination) => onUseApplication(application.id, destination.agentId)
    : null;
  const taskListProps = { onOpenRun, projects, rootEeId, runs };

  return (
    <div className="flex flex-col gap-3">
      {chooseDestination ? (
        <div className="flex flex-col gap-2 px-1">
          {mayReceive ? <p className="text-xs text-secondary" id={routeWarningId}>{t("applications.taskUse.sharedChannelWarning")}</p> : null}
          <div className="flex flex-wrap items-center gap-2">
            <UseInNewTask describedBy={mayReceive ? routeWarningId : undefined} destinations={destinations} onChoose={chooseDestination} />
            {singleDestination ? <p className="text-xs text-secondary">{singleDestination.agentName} · {singleDestination.projectName}</p> : null}
          </div>
        </div>
      ) : reason ? <p className="px-1 text-sm text-secondary">{reason}</p> : null}
      <OcCard>
        {application.receives_events ? (
          <div>
            <OcFieldRow
              description={t("applications.taskUse.incomingMessagesDescription")}
              label={t("applications.taskUse.incomingMessages")}
              leading={<Glyph className="text-secondary" name="inbox" size={17} />}
            />
            {routes.length ? (
              <ApplicationRunList ids={routes.map((route) => route.run_id)} incompleteRunIds={incompleteRunIds} routes={routeByRunId} {...taskListProps} />
            ) : application.installed ? (
              <p className="mx-4 mb-3 text-sm text-secondary">{application.message_routes ? t("applications.taskUse.noIncomingRoute") : t("applications.taskUse.incomingRoutesUnreadable")}</p>
            ) : null}
          </div>
        ) : null}
        {application.has_task_tools || application.category === "artifact" ? (
          <div>
            <OcFieldRow
              description={application.has_task_tools
                ? application.receives_events
                  ? t("applications.taskUse.replyDescription")
                  : t("applications.taskUse.askTaskDescription", { name: application.name })
                : t("applications.taskUse.contextDescription")}
              label={application.has_task_tools ? t("applications.taskUse.useFromTask") : t("applications.taskUse.contextForTasks")}
              leading={<Glyph className="text-secondary" name={application.has_task_tools ? "tool" : "artifact"} size={17} />}
            />
            {otherRunIds.length ? <ApplicationRunList ids={otherRunIds} {...taskListProps} /> : !application.receives_events && application.installed ? (
              <p className="mx-4 mb-3 text-sm text-secondary">{t("applications.taskUse.noTaskUsesApp")}</p>
            ) : null}
          </div>
        ) : null}
      </OcCard>
      {otherIncompleteCount ? (
        <p className="px-1 text-sm text-secondary">{otherIncompleteCount === 1 ? t("applications.taskUse.incompleteBindings_one") : t("applications.taskUse.incompleteBindings_other", { count: otherIncompleteCount })}</p>
      ) : null}
    </div>
  );
}

function ApplicationRunList({ ids, incompleteRunIds, onOpenRun, projects, rootEeId, routes, runs }: {
  ids: string[];
  incompleteRunIds?: Set<string>;
  onOpenRun?: (runId: string, role: "home" | "task") => void;
  projects: ApplicationProject[];
  rootEeId: string;
  routes?: Map<string, ApplicationMessageRoute>;
  runs: readonly ApplicationTaskRun[];
}) {
  const t = useTranslate();
  const runById = new Map(runs.map((run) => [run.runId, run]));
  const projectById = new Map(projects.map((project) => [project.ee_id, project]));
  return (
    <ul className="mx-4 mb-3 divide-y divide-token-border rounded-lg border border-default" aria-label={routes ? t("applications.taskUse.incomingTaskRoutes") : t("applications.taskUse.tasksUsingApp")}>
      {ids.map((runId) => {
        const run = runById.get(runId);
        const route = routes?.get(runId);
        const name = run?.clientSurfaceRole === "home" ? "Home" : run?.title || runId;
        const eeId = route?.ee_id ?? run?.eeId;
        const project = eeId && run?.clientSurfaceRole !== "home" ? projectLabel(projectById.get(eeId), eeId, rootEeId) : "";
        const details = [project, route ? t(MESSAGE_ROUTE_STATUS[route.status]) : "", run?.archived && route?.status !== "archived" ? t("applications.taskUse.archived") : "", incompleteRunIds?.has(runId) ? t("applications.taskUse.incompleteAppBinding") : ""].filter(Boolean);
        return (
          <li className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2" key={runId}>
            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <div className="text-sm font-medium text-default">{name}</div>
              {details.length ? <div className="text-xs text-secondary">{details.join(" · ")}</div> : null}
            </div>
            {run && onOpenRun ? (
              <OcButton aria-label={run.clientSurfaceRole === "home" ? t("applications.taskUse.openHome") : t("applications.taskUse.openTaskAria", { name })} onClick={() => onOpenRun(runId, run.clientSurfaceRole)} size="sm" variant="ghost">
                {run.clientSurfaceRole === "home" ? t("applications.taskUse.openHome") : t("applications.taskUse.openTask")}
              </OcButton>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function UseInNewTask({ describedBy, destinations, onChoose }: {
  describedBy?: string;
  destinations: readonly ApplicationTaskDestination[];
  onChoose: (destination: ApplicationTaskDestination) => void;
}) {
  const t = useTranslate();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <OcButton
        aria-describedby={describedBy}
        buttonRef={anchorRef}
        leadingIcon="newTask"
        onClick={() => destinations.length === 1 ? onChoose(destinations[0]) : setOpen(true)}
        size="sm"
        trailingIcon={destinations.length > 1 ? "chevronDown" : undefined}
        variant="primary"
      >
        {t("applications.taskUse.useInNewTask")}
      </OcButton>
      {destinations.length > 1 ? (
        <OcDropdown anchorRef={anchorRef} aria-label={t("applications.taskUse.chooseProjectAndAgent")} contentWidth="menuBounded" onOpenChange={setOpen} open={open}>
          {destinations.map((destination) => (
            <OcMenuItem description={destination.projectName} key={`${destination.projectEeId}:${destination.agentId}`} label={destination.agentName} onClick={() => {
              setOpen(false);
              onChoose(destination);
            }} role="menuitem" />
          ))}
        </OcDropdown>
      ) : null}
    </>
  );
}
