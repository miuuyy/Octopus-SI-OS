import { OcSwitch } from "../../design-system/components";
import { Glyph } from "../IconGlyphs";
import { projectLabel, type ApplicationProject, type ApplicationProjectState, type ApplicationRecord } from "./applicationModel";

export type ApplicationAvailabilityChange = { available: boolean; selected: boolean };

export function ApplicationAvailabilityList({
  application,
  onChange,
  projects,
  readOnly = false,
  rootEeId,
  savingEeId,
}: {
  application: ApplicationRecord;
  onChange: (state: ApplicationProjectState, next: ApplicationAvailabilityChange) => void;
  projects: ApplicationProject[];
  readOnly?: boolean;
  rootEeId: string;
  savingEeId: string;
}) {
  const projectById = new Map(projects.map((project) => [project.ee_id, project]));
  const states = [...application.project_states]
    .sort((left, right) => Number(right.ee_id === rootEeId) - Number(left.ee_id === rootEeId))
    .map((state) => ({ state, name: projectLabel(projectById.get(state.ee_id), state.ee_id, rootEeId) }));
  if (!states.length) return <p className="text-sm text-secondary">No Home or project availability is shown.</p>;
  const blocked = readOnly || Boolean(savingEeId);
  return (
    <div className="flex flex-col gap-3">
      <p className="px-1 text-sm text-secondary">This policy applies to existing and new tasks. An Agent’s settings determine which available apps its drafts start with.</p>
      <ul aria-label={`Availability of ${application.name}`} className="divide-y divide-token-border rounded-2xl border border-default bg-[var(--color-background-panel,var(--color-background-primary-soft-alpha))] px-3 sm:px-4">
        {states.map(({ state, name }) => (
          <li className="flex items-center gap-2 py-2" key={state.ee_id}>
            <span aria-hidden="true" className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-token-foreground/5 text-token-text-secondary">
              <Glyph name={state.ee_id === rootEeId ? "home" : "project"} size={14} />
            </span>
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <span className="block text-sm text-default">{name}</span>
              {!state.ceiling_allowed && !state.policy_allowed ? <span className="block text-xs text-secondary">Restricted by policy</span> : null}
            </span>
            <span aria-hidden="true" className="text-xs text-secondary">Available</span>
            <OcSwitch
              checked={state.policy_allowed}
              disabled={blocked || (!state.ceiling_allowed && !state.policy_allowed)}
              label={`Available in ${name}`}
              onCheckedChange={(available) => onChange(state, { available, selected: available && state.selected_by_default })}
            />
          </li>
        ))}
      </ul>
      <details className="rounded-xl border border-default px-3 text-sm">
        <summary className="cursor-interaction py-3 font-medium text-default">CLI Agent defaults</summary>
        <div className="flex flex-col gap-2 pb-3">
          <p className="text-xs leading-4 text-secondary">Adds the app to an Agent created with <code>octopus agent create</code> when you omit <code>--application</code> and project policy allows the app. The project’s Agent template can supply its own defaults.</p>
          <ul aria-label={`CLI Agent defaults for ${application.name}`} className="divide-y divide-token-border">
            {states.map(({ state, name }) => (
              <li className="flex items-center justify-between gap-2 py-2" key={state.ee_id}>
                <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
                <OcSwitch
                  checked={state.selected_by_default}
                  disabled={blocked || !state.policy_allowed}
                  label={`CLI Agent default in ${name}`}
                  onCheckedChange={(selected) => onChange(state, { available: state.policy_allowed, selected })}
                />
              </li>
            ))}
          </ul>
        </div>
      </details>
    </div>
  );
}
