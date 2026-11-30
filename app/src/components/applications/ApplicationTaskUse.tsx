import { useRef, useState } from "react";
import type { ChatRun } from "../../chatRuns";
import { OcButton, OcCard, OcFieldRow, OcMenuItem } from "../../design-system/components";
import { OcDropdown } from "../../design-system/OcDropdown";
import { Glyph } from "../IconGlyphs";
import { projectLabel, type ApplicationProject, type ApplicationRecord, type ApplicationTaskDestination, type ApplicationTaskTargets } from "./applicationModel";

export type ApplicationTaskRun = Pick<ChatRun, "runId" | "title" | "archived" | "clientSurfaceRole" | "eeId">;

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
  const receivingIds = application.receiving_run_ids ?? [];
  const receivingSet = new Set(receivingIds);
  const otherRunIds = application.connected_run_ids.filter((id) => !receivingSet.has(id));
  const incompleteCount = application.partially_connected_run_ids?.length ?? 0;
  const destinations = targets?.destinations ?? [];
  const singleDestination = destinations.length === 1 ? destinations[0] : null;
  const reason = unavailableReason || (destinations.length === 0 ? targets?.unavailableReason : "");
  const chooseDestination = !reason && destinations.length && onUseApplication
    ? (destination: ApplicationTaskDestination) => onUseApplication(application.id, destination.agentId)
    : null;
  const taskListProps = { onOpenRun, projects, rootEeId, runs };

  return (
    <div className="flex flex-col gap-3">
      <OcCard>
        {application.receives_events ? (
          <div>
            <OcFieldRow
              description="Allowed incoming messages can start a turn in each task listed here, in its Octopus chat history."
              label="Incoming messages"
              leading={<Glyph className="text-secondary" name="inbox" size={17} />}
            />
            {receivingIds.length ? <ApplicationRunList ids={receivingIds} {...taskListProps} /> : application.installed ? (
              <p className="mx-4 mb-3 text-sm text-secondary">No task is set up to receive messages.</p>
            ) : null}
          </div>
        ) : null}
        {application.has_task_tools || application.category === "artifact" ? (
          <div>
            <OcFieldRow
              description={application.has_task_tools
                ? application.receives_events
                  ? "To send or reply in this channel, ask a task to use the app’s tools. Messages you type in a task go to its Octopus chat."
                  : `Ask a task that has ${application.name} to use it in your request.`
                : "Add this context to a task to make it available to its model."}
              label={application.has_task_tools ? "Use from a task" : "Context for tasks"}
              leading={<Glyph className="text-secondary" name={application.has_task_tools ? "tool" : "artifact"} size={17} />}
            />
            {otherRunIds.length ? <ApplicationRunList ids={otherRunIds} {...taskListProps} /> : !application.receives_events && application.installed ? (
              <p className="mx-4 mb-3 text-sm text-secondary">No task uses this app yet.</p>
            ) : null}
          </div>
        ) : null}
      </OcCard>
      {incompleteCount ? (
        <p className="px-1 text-sm text-secondary">{incompleteCount === 1 ? "One task has" : `${incompleteCount} tasks have`} incomplete bindings for this app.</p>
      ) : null}
      {chooseDestination ? (
        <div className="flex flex-col gap-2 px-1">
          <div className="flex flex-wrap items-center gap-2">
            <UseInNewTask destinations={destinations} onChoose={chooseDestination} />
            {singleDestination ? <p className="text-xs text-secondary">{singleDestination.agentName} · {singleDestination.projectName}</p> : null}
          </div>
          {receivingIds.length ? <p className="text-xs text-secondary">Adding another receiving task also sends it each incoming message.</p> : null}
        </div>
      ) : reason ? <p className="px-1 text-sm text-secondary">{reason}</p> : null}
    </div>
  );
}

function ApplicationRunList({ ids, onOpenRun, projects, rootEeId, runs }: {
  ids: string[];
  onOpenRun?: (runId: string, role: "home" | "task") => void;
  projects: ApplicationProject[];
  rootEeId: string;
  runs: readonly ApplicationTaskRun[];
}) {
  const runById = new Map(runs.map((run) => [run.runId, run]));
  const projectById = new Map(projects.map((project) => [project.ee_id, project]));
  return (
    <ul className="mx-4 mb-3 divide-y divide-token-border rounded-lg border border-default" aria-label="Tasks">
      {ids.map((runId) => {
        const run = runById.get(runId);
        const name = run?.clientSurfaceRole === "home" ? "Home" : run?.title || runId;
        const project = run && run.clientSurfaceRole === "task" ? projectLabel(projectById.get(run.eeId), run.eeId, rootEeId) : "";
        return (
          <li className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-2" key={runId}>
            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <div className="text-sm font-medium text-default">{name}</div>
              {project ? <div className="text-xs text-secondary">{project}{run?.archived ? " · Archived" : ""}</div> : null}
            </div>
            {run && onOpenRun ? (
              <OcButton aria-label={run.clientSurfaceRole === "home" ? "Open Home" : `Open task ${name}`} onClick={() => onOpenRun(runId, run.clientSurfaceRole)} size="sm" variant="ghost">
                {run.clientSurfaceRole === "home" ? "Open Home" : "Open task"}
              </OcButton>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function UseInNewTask({ destinations, onChoose }: {
  destinations: readonly ApplicationTaskDestination[];
  onChoose: (destination: ApplicationTaskDestination) => void;
}) {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <OcButton
        buttonRef={anchorRef}
        leadingIcon="newTask"
        onClick={() => destinations.length === 1 ? onChoose(destinations[0]) : setOpen(true)}
        size="sm"
        trailingIcon={destinations.length > 1 ? "chevronDown" : undefined}
        variant="primary"
      >
        Use in new task
      </OcButton>
      {destinations.length > 1 ? (
        <OcDropdown anchorRef={anchorRef} aria-label="Choose a project and Agent" contentWidth="menuBounded" onOpenChange={setOpen} open={open}>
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
