import { useId } from "react";
import { OcSwitch } from "../../design-system/components";
import { Glyph } from "../IconGlyphs";
import { projectLabel, type ApplicationProject, type ApplicationProjectState, type ApplicationRecord } from "./applicationModel";

export type ApplicationAvailabilityChange = { available: boolean; selected: boolean };

export function ApplicationAvailabilityList({
  application,
  onChange,
  projects,
  rootEeId,
  savingEeId,
}: {
  application: ApplicationRecord;
  onChange: (state: ApplicationProjectState, next: ApplicationAvailabilityChange) => void;
  projects: ApplicationProject[];
  rootEeId: string;
  savingEeId: string;
}) {
  const descriptionId = useId();
  const projectById = new Map(projects.map((project) => [project.ee_id, project]));
  const states = [...application.project_states].sort((left, right) => Number(right.ee_id === rootEeId) - Number(left.ee_id === rootEeId));
  if (!states.length) return <p className="text-sm text-secondary">No Home or project availability is shown.</p>;
  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-hidden rounded-2xl border border-default bg-[var(--color-background-panel,var(--color-background-primary-soft-alpha))] px-3 sm:px-4">
        <table aria-label={`Availability of ${application.name}`} aria-describedby={descriptionId} className="w-full border-collapse text-start">
          <thead>
            <tr className="text-xs text-secondary">
              <th className="py-2 text-start font-medium" scope="col">Home or project</th>
              <th className="w-16 px-1 py-2 text-center font-medium sm:w-24" scope="col">Available</th>
              <th className="w-16 px-1 py-2 text-center font-medium sm:w-24" scope="col">By default</th>
            </tr>
          </thead>
          <tbody>
            {states.map((state) => {
              const name = projectLabel(projectById.get(state.ee_id), state.ee_id, rootEeId);
              const blocked = Boolean(savingEeId);
              return (
                <tr className="border-t border-default" key={state.ee_id}>
                  <th className="py-2 text-start font-normal" scope="row">
                    <div className="flex items-center gap-2">
                      <span aria-hidden="true" className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-token-foreground/5 text-token-text-secondary">
                        <Glyph name={state.ee_id === rootEeId ? "home" : "project"} size={14} />
                      </span>
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        <span className="block text-sm text-default">{name}</span>
                        {!state.ceiling_allowed && !state.policy_allowed ? <span className="block text-xs text-secondary">Restricted by policy</span> : null}
                      </span>
                    </div>
                  </th>
                  <td className="px-1 py-2">
                    <div className="flex justify-center">
                      <OcSwitch
                        checked={state.policy_allowed}
                        disabled={blocked || (!state.ceiling_allowed && !state.policy_allowed)}
                        label={`Available in ${name}`}
                        onCheckedChange={(available) => onChange(state, { available, selected: available && state.selected_by_default })}
                      />
                    </div>
                  </td>
                  <td className="px-1 py-2">
                    <div className="flex justify-center">
                      <OcSwitch
                        checked={state.selected_by_default}
                        disabled={blocked || !state.policy_allowed}
                        label={`Add to new tasks in ${name} by default`}
                        onCheckedChange={(selected) => onChange(state, { available: state.policy_allowed, selected })}
                      />
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="px-1 text-xs leading-4 text-secondary" id={descriptionId}>Available lets eligible Agents use this app. By default preselects it when you start a task{application.receives_events ? " if it has no receiving task" : ""}.</p>
    </div>
  );
}
