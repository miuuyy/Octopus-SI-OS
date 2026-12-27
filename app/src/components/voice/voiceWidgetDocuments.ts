import type { GlyphName } from "../IconGlyphs";
import type { AdmittedClientSurfaceDocument, ClientSurfaceDocument, ClientSurfaceNode, ClientSurfaceTone } from "../../client-surfaces/types";
import { admitClientSurfaceDocument } from "../../client-surfaces/validation";
import type { Translate } from "../../i18n/I18nProvider";
import { formatMessage } from "../../i18n/catalog";

export type VoiceWidgetItem = {
  detail?: string;
  glyph?: GlyphName;
  label: string;
  state?: string;
  tone?: ClientSurfaceTone;
};

export type TaskProgressWidget = {
  completion: number;
  failed: number;
  running: number;
  scheduled: number;
  unseenDone: number;
  waiting: number;
};

export type UpcomingScheduledWidgetItem = {
  at: string;
  label: string;
};

export type InsightsWidget = {
  change: string;
  changeDetail: string;
  label: string;
  series: number[];
  value: string;
};

const WIDGET_ROW_LIMIT = 24;

export function buildVoiceWidgetDocuments(input: {
  context: VoiceWidgetItem[];
  goals: VoiceWidgetItem[];
  insights: InsightsWidget;
  memory: VoiceWidgetItem[];
  scheduled: UpcomingScheduledWidgetItem[];
  taskProgress: TaskProgressWidget;
  tools: VoiceWidgetItem[];
}, t: Translate = (key, params) => formatMessage("en", key, params)): AdmittedClientSurfaceDocument[] {
  return [
    compileWidget({
      schema: "octopus.client_surface",
      schema_version: 1,
      release_channel: "lab",
      id: "builtin.voice.live-context",
      revision: 5,
      title: t("home.widget.liveContext"),
      glyph: "layers",
      target: {
        kind: "voice.widget",
        slot: "right",
        order: 0,
        layout: {
          min_width: 184,
          preferred_width: 240,
          max_width: 420,
          min_height: 190,
          preferred_height: 230,
          max_height: 320,
          content_fit: "reflow",
        },
      },
      render: {
        kind: "native",
        density: "compact",
        root: {
          type: "stack",
          gap: "md",
          children: [
            ...widgetRows(input.context, (item) => ({
              type: "key_value",
              label: item.label,
              tone: item.tone,
              value: item.detail || "—",
            }), t),
          ],
        },
      },
    }),
    compileWidget({
      schema: "octopus.client_surface",
      schema_version: 1,
      release_channel: "lab",
      id: "builtin.voice.insights",
      revision: 4,
      title: t("home.widget.insights"),
      glyph: "insights",
      target: {
        kind: "voice.widget",
        slot: "right",
        order: 5,
        layout: {
          min_width: 240,
          preferred_width: 292,
          max_width: 420,
          min_height: 120,
          preferred_height: 148,
          max_height: 240,
          content_fit: "reflow",
        },
      },
      render: {
        kind: "native",
        density: "compact",
        root: {
          type: "row",
          gap: "md",
          align: "center",
          justify: "between",
          children: [
            {
              type: "stack",
              gap: "xs",
              children: [
                { type: "text", value: input.insights.label, role: "caption", tone: "muted" },
                { type: "text", value: input.insights.value, role: "title" },
                {
                  type: "row",
                  gap: "xs",
                  align: "center",
                  children: [
                    { type: "text", value: input.insights.change, role: "caption", tone: "positive" },
                    { type: "text", value: input.insights.changeDetail, role: "caption", tone: "muted" },
                  ],
                },
              ],
            },
            { type: "sparkline", values: input.insights.series, tone: "accent" },
          ],
        },
      },
    }),
    compileWidget({
      schema: "octopus.client_surface",
      schema_version: 1,
      release_channel: "lab",
      id: "builtin.voice.task-progress",
      revision: 3,
      title: t("home.widget.taskProgress"),
      glyph: "progress",
      header: { show_glyph: true, tone: "accent" },
      target: {
        kind: "voice.widget",
        slot: "right",
        order: 10,
        layout: {
          min_width: 230,
          preferred_width: 280,
          max_width: 360,
          min_height: 145,
          preferred_height: 180,
          max_height: 180,
          content_fit: "reflow",
        },
      },
      render: {
        kind: "native",
        density: "compact",
        root: {
          type: "stack",
          gap: "none",
          children: input.taskProgress.unseenDone + input.taskProgress.running + input.taskProgress.waiting
            + input.taskProgress.scheduled + input.taskProgress.failed === 0
            ? [{ type: "text", value: t("shell.sidebar.noTasksYet"), role: "caption", tone: "muted" }]
            : [{
            type: "donut",
            value: input.taskProgress.completion,
            label: t("home.widget.complete"),
            segments: [
              { label: t("common.done"), value: input.taskProgress.unseenDone, tone: "positive" },
              { label: t("status.running"), value: input.taskProgress.running, tone: "accent" },
              { label: t("chat.activity.waiting"), value: input.taskProgress.waiting, tone: "warning" },
              { label: t("status.failed"), value: input.taskProgress.failed, tone: "danger" },
              { label: t("home.widget.scheduled"), value: input.taskProgress.scheduled, tone: "muted" },
            ],
          }],
        },
      },
    }),
    compileWidget({
      schema: "octopus.client_surface",
      schema_version: 1,
      release_channel: "lab",
      id: "builtin.voice.upcoming-scheduled",
      revision: 2,
      title: t("home.widget.upcomingScheduled"),
      glyph: "scheduled",
      header: { show_glyph: true, tone: "accent" },
      target: {
        kind: "voice.widget",
        slot: "right",
        order: 20,
        layout: {
          min_width: 190,
          preferred_width: 260,
          max_width: 420,
          min_height: 150,
          preferred_height: 210,
          max_height: 300,
          content_fit: "reflow",
        },
      },
      render: {
        kind: "native",
        density: "compact",
        root: {
          type: "stack",
          gap: "none",
          children: input.scheduled.length
            ? input.scheduled.slice(0, 4).map((item): ClientSurfaceNode => ({
                type: "status",
                label: item.label,
                detail: item.at,
              }))
            : [{ type: "text", value: t("home.widget.noScheduledTasks"), role: "caption", tone: "muted" }],
        },
      },
    }),
    compileWidget({
      schema: "octopus.client_surface",
      schema_version: 1,
      release_channel: "lab",
      id: "builtin.voice.active-tools",
      revision: 6,
      title: t("home.widget.activeTools"),
      glyph: "plugins",
      target: {
        kind: "voice.widget",
        slot: "right",
        order: 30,
        layout: {
          min_width: 190,
          preferred_width: 260,
          max_width: 420,
          min_height: 150,
          preferred_height: 210,
          max_height: 300,
          content_fit: "reflow",
        },
      },
      render: {
        kind: "native",
        density: "compact",
        root: {
          type: "stack",
          gap: "none",
          children: [
            ...widgetRows(input.tools, (item) => ({
              type: "key_value",
              label: item.state || t("home.widget.ready"),
              tone: item.tone,
              value: item.label,
            }), t),
          ],
        },
      },
    }),
    compileWidget({
      schema: "octopus.client_surface",
      schema_version: 1,
      release_channel: "lab",
      id: "builtin.voice.current-goals",
      revision: 5,
      title: t("home.widget.currentGoals"),
      glyph: "target",
      target: {
        kind: "voice.widget",
        slot: "right",
        order: 40,
        layout: {
          min_width: 190,
          preferred_width: 280,
          max_width: 460,
          min_height: 140,
          preferred_height: 200,
          max_height: 300,
          content_fit: "reflow",
        },
      },
      render: {
        kind: "native",
        density: "compact",
        root: {
          type: "stack",
          gap: "xs",
          children: [
            ...input.goals.map((item, index): ClientSurfaceNode => ({
              type: "key_value",
              label: t("home.widget.goalNumber", { number: index + 1 }),
              tone: item.tone,
              value: item.label,
            })),
          ],
        },
      },
    }),
    compileWidget({
      schema: "octopus.client_surface",
      schema_version: 1,
      release_channel: "lab",
      id: "builtin.voice.memory",
      revision: 6,
      title: t("home.widget.memory"),
      glyph: "memory",
      target: {
        kind: "voice.widget",
        slot: "right",
        order: 50,
        layout: {
          min_width: 190,
          preferred_width: 260,
          max_width: 420,
          min_height: 150,
          preferred_height: 200,
          max_height: 280,
          content_fit: "reflow",
        },
      },
      render: {
        kind: "native",
        density: "compact",
        root: {
          type: "stack",
          gap: "xs",
          children: [
            { type: "key_value", label: t("home.widget.files"), value: { path: "sources.vault.files", fallback: memorySummary(input.memory, t), format: "number" } },
            { type: "key_value", label: t("home.widget.recent"), value: { path: "sources.vault.entries.0.path", fallback: input.memory[0]?.label || t("home.widget.nothingAvailable") } },
            { type: "key_value", label: t("home.widget.source"), value: { path: "sources.vault.name", fallback: input.memory.length ? t("home.widget.boundArtifacts") : t("home.widget.notConfigured") } },
            ...widgetRows(input.memory.slice(1), (item) => ({
              type: "key_value",
              label: item.state || t("home.widget.artifact"),
              tone: item.tone,
              value: item.label,
            }), t),
          ],
        },
      },
    }),
  ];
}

function widgetRows(items: VoiceWidgetItem[], row: (item: VoiceWidgetItem) => ClientSurfaceNode, t: Translate): ClientSurfaceNode[] {
  if (items.length <= WIDGET_ROW_LIMIT) return items.map(row);
  const shown = items.slice(0, WIDGET_ROW_LIMIT - 1);
  return [...shown.map(row), { type: "key_value", label: t("home.widget.more"), tone: "muted", value: String(items.length - shown.length) }];
}

function compileWidget(document: ClientSurfaceDocument): AdmittedClientSurfaceDocument {
  const digest = `compiled:${document.id}@${document.revision}`;
  const result = admitClientSurfaceDocument(document, digest, "compiled:voice");
  if (!result.admitted) {
    const details = result.verdict.details.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    throw new Error(`compiled voice widget ${document.id} failed admission: ${details}`);
  }
  return result.admitted;
}

function memorySummary(items: VoiceWidgetItem[], t: Translate): string {
  if (!items.length) return t("home.widget.noMemory");
  return t(items.length === 1 ? "home.widget.memorySummary_one" : "home.widget.memorySummary_other", { count: items.length });
}
