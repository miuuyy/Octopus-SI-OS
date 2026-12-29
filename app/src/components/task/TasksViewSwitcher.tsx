import { Glyph } from "../IconGlyphs";
import { MessageTooltip } from "../chat/MessageTooltip";
import { useTranslate } from "../../i18n/I18nProvider";

export type TasksView = "tasks" | "scheduled" | "archived";

export function TasksViewSwitcher({ value, onChange }: {
  value: TasksView;
  onChange: (view: TasksView) => void;
}) {
  const t = useTranslate();
  return <div className="tasks-view-switcher" role="group" aria-label={t("shell.tasksView.viewsAria")}>
    <button
      aria-pressed={value === "tasks"}
      className="tasks-view-filter"
      onClick={() => onChange("tasks")}
      type="button"
    >{t("shell.sidebar.allTasks")}</button>
    <div className="tasks-view-icon-controls">
      <MessageTooltip label={t("shell.tasksView.triggers")}>
        <button
          aria-label={t("shell.tasksView.triggers")}
          aria-pressed={value === "scheduled"}
          className="tasks-view-filter is-icon"
          onClick={() => onChange("scheduled")}
          type="button"
        ><Glyph name="scheduled" size={16} /></button>
      </MessageTooltip>
      <MessageTooltip label={t("shell.tasksView.archivedTasks")}>
        <button
          aria-label={t("shell.tasksView.archivedTasks")}
          aria-pressed={value === "archived"}
          className="tasks-view-filter is-icon"
          onClick={() => onChange("archived")}
          type="button"
        ><Glyph name="archive" size={16} /></button>
      </MessageTooltip>
    </div>
  </div>;
}
