import type { MessageKey } from "../../i18n/catalog";
import type { Translate } from "../../i18n/I18nProvider";
import type { ChatRenderMessage, ChatToolPresentationDescriptor, ChatToolPresentationIndex } from "./types";
import catalogRows from "./toolActivityPresentationCatalog.json";

export type DynamicToolPresentationFamily = "exec" | "files" | "read" | "web" | "tool";

type ClientToolPresentationDescriptor = ChatToolPresentationDescriptor & {
  surface: "browser" | "web" | "integration" | null;
  targetKind: "file" | "artifact";
  resultTargetFields: string[];
  operationLabels: Record<string, string>;
  clientResultOperations: string[];
};

export type NativeRunOperationPresentation = {
  label: string;
  target: string;
  details: Array<[string, string]>;
};

export type DynamicToolPresentation = {
  surface: ClientToolPresentationDescriptor["surface"];
  conversationVisible: boolean;
  exactToolId: string;
  family: DynamicToolPresentationFamily;
  kind: ChatToolPresentationDescriptor["kind"];
  label: string;
  operationLabel: string;
  awaitsClientResult: boolean;
  path: string;
  pathLabel: string;
  query: string;
  target: string;
  targetKind: ClientToolPresentationDescriptor["targetKind"];
  operation: NativeRunOperationPresentation | null;
};

export type DynamicToolGlyph = "edit" | "folder" | "read" | "search" | "terminal" | "plugins" | "browserUse";

export function dynamicToolPresentation(
  message: ChatRenderMessage | undefined,
  descriptors: ChatToolPresentationIndex,
  t?: Translate,
): DynamicToolPresentation {
  const data = record(message?.eventData);
  const rawToolId = text(data.tool) || text(data.name);
  const exactToolId = rawToolId;
  const baseToolId = baseDynamicToolId(exactToolId);
  const clientDescriptor = clientToolActivityPresentation(baseToolId);
  const descriptor = descriptors[exactToolId]
    ?? descriptors[baseToolId]
    ?? clientDescriptor
    ?? genericPresentation;
  const targetKind = clientDescriptor?.targetKind ?? "file";
  const argumentsValue = record(data.arguments);
  const family = clientDescriptor?.surface === "web" ? "web" : presentationFamily(descriptor.kind);
  const pathValue = firstArgument(argumentsValue, descriptor.targetArguments)
    ?? firstArgument(record(data.body), clientDescriptor?.resultTargetFields ?? []);
  const target = presentationTarget(pathValue);
  const path = targetKind === "file" && family !== "web" ? target : "";
  const queryValue = presentationTarget(firstArgument(argumentsValue, descriptor.queryArguments));
  const query = family === "web" ? webSearchQueryLabel(queryValue) : queryValue;
  const operation = nativeRunOperationPresentation(message, t);
  const calledOperation = text(argumentsValue.method) === "tools/call"
    ? text(record(argumentsValue.params).name)
    : text(argumentsValue.method);
  return {
    surface: clientDescriptor?.surface ?? null,
    conversationVisible: descriptor.conversationVisible,
    exactToolId,
    family,
    kind: descriptor.kind,
    label: descriptor.label,
    operationLabel: clientDescriptor?.operationLabels[calledOperation] ?? "",
    awaitsClientResult: Boolean(calledOperation && clientDescriptor?.clientResultOperations.includes(calledOperation)),
    path,
    pathLabel: targetKind === "artifact" ? artifactTargetLabel(target) : presentationPathLabel(pathValue),
    query,
    target: operation?.target ?? (family === "exec"
      ? target
      : descriptor.kind === "search"
        ? query || target
        : target || query),
    targetKind,
    operation,
  };
}

export function dynamicToolOperationLabel(presentation: DynamicToolPresentation, t?: Translate): string {
  if (presentation.surface === "browser") return say(t, "chat.tool.usedBrowser", "Used the browser");
  if (presentation.operation) return presentation.operation.label;
  if (presentation.operationLabel) return presentation.operationLabel;
  const displayToolId = baseDynamicToolId(presentation.exactToolId);
  const fallback = displayToolId.split(".").filter(Boolean).at(-1) ?? displayToolId;
  if (presentation.family === "tool" && displayToolId.includes(".")) return humanize(displayToolId);
  if (presentation.label) return presentation.label;
  return fallback ? humanize(fallback) : say(t, "chat.tool.fallback", "Tool");
}

export function dynamicToolSummary(presentation: DynamicToolPresentation, t?: Translate): string {
  if (presentation.family === "web") return dynamicToolWebSummary(presentation.query, t);
  const label = dynamicToolOperationLabel(presentation, t);
  return presentation.surface === "browser" ? label : [label, presentation.target].filter(Boolean).join(" · ");
}

export function dynamicToolGlyph(presentation: DynamicToolPresentation): DynamicToolGlyph {
  if (presentation.surface === "browser") return "browserUse";
  if (presentation.family === "exec") return "terminal";
  if (presentation.family === "files") return "edit";
  if (presentation.family === "web") return "search";
  if (presentation.family === "read") {
    if (presentation.kind === "search") return "search";
    if (presentation.kind === "list") return "folder";
    return "read";
  }
  return "plugins";
}

export function dynamicToolReadLabel(presentation: DynamicToolPresentation, active: boolean): string {
  const path = presentation.path;
  const artifacts = presentation.targetKind === "artifact";
  const objects = artifacts ? "artifacts" : "files";
  if (presentation.kind === "list") {
    return path
      ? `${active ? "Listing" : "Listed"} files in ${path}`
      : `${active ? "Listing" : "Listed"} ${objects}`;
  }
  if (presentation.kind === "search") {
    if (presentation.query) {
      return `${active ? "Searching" : "Searched"}${artifacts ? " artifacts" : ""} for ${presentation.query}${path ? ` in ${path}` : ""}`;
    }
    if (!active) return `Searched for ${objects}`;
    return presentation.pathLabel
      ? `Searching files in ${presentation.pathLabel} folder`
      : `Searching ${objects}`;
  }
  return [active ? "Reading" : "Read", artifacts ? "artifact" : "", presentation.pathLabel || (artifacts ? "(target unavailable)" : "files")].filter(Boolean).join(" ");
}

export function nativeRunOperationPresentation(message: ChatRenderMessage | undefined, t?: Translate): NativeRunOperationPresentation | null {
  const data = record(message?.eventData);
  if (data.namespace !== "formed_interfaces") return null;
  const argumentsValue = record(data.arguments);
  const body = record(data.body);
  const status = text(data.status) || text(data.lifecycle);
  const active = status === "started";
  const failed = message?.error === true || status === "failed" || data.ok === false || body.ok === false;
  const error = [...new Set([
    text(record(data.error).message) || text(data.error),
    text(record(body.error).message) || text(body.error),
  ].filter(Boolean))].join("\n");
  const peers = message?.relatedRuns?.map((run) => run.title).join(", ") || "";
  const say = (key: MessageKey, english: string) => t ? t(key) : english;
  if (data.tool === "create_run") {
    const created = record(body.created);
    return { label: active ? say("chat.tool.creatingTask", "Creating task") : failed ? say("chat.tool.taskCreateFailed", "Task creation failed") : say("chat.tool.createdTask", "Created task"),
      target: peers || text(created.run_id),
      details: [[say("chat.tool.detailTask", "Task"), peers || text(created.run_id)], [say("chat.tool.detailMessage", "Message"), text(argumentsValue.text)], [say("chat.tool.detailError", "Error"), error]] };
  }
  if (data.tool === "list_runs") {
    const peerSummaries = [
      ...(Array.isArray(body.declared_peer_runs) ? body.declared_peer_runs : []),
      ...(Array.isArray(body.other_runs) ? body.other_runs : []),
    ]
      .map((entry) => {
        const item = record(entry);
        const name = text(item.title) || text(item.run_id);
        const phase = text(record(item.activity).phase);
        return name ? (phase ? `${name} (${humanize(phase)})` : name) : "";
      })
      .filter(Boolean)
      .slice(0, 8)
      .join("\n");
    return { label: active ? say("chat.tool.checkingTasks", "Checking connected tasks") : failed ? say("chat.tool.taskLookupFailed", "Task lookup failed") : say("chat.tool.checkedTasks", "Checked connected tasks"),
      target: peers,
      details: [[say("chat.tool.detailTasks", "Tasks"), peerSummaries || peers], [say("chat.tool.detailInterfaces", "Interfaces"), stringArray(body.declared_peer_interfaces).join("\n")], [say("chat.tool.detailError", "Error"), error]] };
  }
  if (["followup_task", "send_message", "interrupt_run"].includes(text(data.tool))) {
    const target = text(argumentsValue.interface) || text(body.interface);
    const interrupt = data.tool === "interrupt_run";
    return { label: active ? (interrupt ? say("chat.tool.requestingStop", "Requesting stop") : say("chat.tool.sendingMessage", "Sending message"))
      : failed ? (interrupt ? say("chat.tool.stopFailed", "Stop request failed") : say("chat.tool.messageFailed", "Message failed"))
      : body.admitted === true ? (interrupt ? say("chat.tool.requestedStop", "Requested stop") : say("chat.tool.sentMessage", "Sent message")) : say("chat.tool.deliveryUnconfirmed", "Message delivery unconfirmed"),
      target: peers || target,
      details: [[say("chat.tool.detailTo", "To"), peers || target], [say("chat.tool.detailInterface", "Interface"), target], [say("chat.tool.detailMessage", "Message"), text(argumentsValue.text)],
        [say("chat.tool.detailDelivery", "Delivery"), body.admitted === true ? say("chat.tool.accepted", "Accepted") : body.admitted === false ? say("chat.tool.refused", "Refused") : say("chat.tool.unconfirmed", "Unconfirmed")], [say("chat.tool.detailError", "Error"), error]] };
  }
  if (data.tool === "wait_for_runs") {
    return { label: active ? say("chat.tool.waitingForReplies", "Waiting for replies") : failed ? say("chat.tool.waitFailed", "Wait failed") : say("chat.tool.waitedForReplies", "Waited for replies"), target: peers,
      details: [[say("chat.tool.detailFrom", "From"), peers], [say("chat.tool.detailResult", "Result"), body.timed_out === true ? say("chat.tool.noRepliesBeforeTimeout", "No replies before timeout")
        : Array.isArray(body.notifications) ? (t ? t("chat.tool.repliesReceived", { count: body.notifications.length }) : `${body.notifications.length} replies received`) : ""], [say("chat.tool.detailError", "Error"), error]] };
  }
  if (data.tool === "run_list") {
    const run = record(body.source_run);
    const target = text(run.run_id);
    return {
      label: active ? say("chat.tool.inspectingRun", "Inspecting run") : failed ? say("chat.tool.runInspectFailed", "Run inspection failed") : target ? say("chat.tool.inspectedRun", "Inspected run") : say("chat.tool.inspectRun", "Inspect run"),
      target,
      details: [
        [say("chat.tool.detailRun", "Run"), target],
        [say("chat.tool.detailRecordedStatus", "Recorded status"), humanize(text(run.recorded_status))],
        [say("chat.tool.detailProviderActivity", "Provider activity"), humanize(text(run.provider_activity))],
        [say("chat.tool.detailPeerInterfaces", "Peer interfaces"), stringArray(body.declared_peer_interfaces).join("\n")],
        [say("chat.tool.detailError", "Error"), error],
      ],
    };
  }
  if (data.tool === "run_continue") {
    const target = text(argumentsValue.interface) || text(body.interface);
    return {
      label: active ? say("chat.tool.requestingContinuation", "Requesting run continuation") : failed ? say("chat.tool.continuationFailed", "Continuation request failed")
        : body.admitted === true ? say("chat.tool.requestedContinuation", "Requested run continuation") : say("chat.tool.continuationRequest", "Run continuation request"),
      target,
      details: [
        [say("chat.tool.detailInterface", "Interface"), target],
        [say("chat.tool.detailMessage", "Message"), text(argumentsValue.text)],
        [say("chat.tool.detailAdmission", "Admission"), body.admitted === true ? say("chat.tool.accepted", "Accepted") : body.admitted === false ? say("chat.tool.refused", "Refused") : ""],
        [say("chat.tool.detailRecipientAction", "Recipient action"), body.recipient_action_confirmed === true ? say("chat.tool.confirmed", "Confirmed") : body.recipient_action_confirmed === false ? say("chat.tool.notConfirmed", "Not confirmed") : ""],
        [say("chat.tool.detailWork", "Work"), body.work_completed === true ? say("chat.tool.completed", "Completed") : body.work_completed === false ? say("chat.tool.notCompleted", "Not completed") : ""],
        [say("chat.tool.detailError", "Error"), error],
      ],
    };
  }
  return null;
}

export function webSearchActivityLabel(detail: string, active: boolean): string {
  return `${active ? "Searching the web" : "Searched the web"}${detail ? ` for ${detail}` : ""}`;
}

/** The web-search half of a dynamic tool summary, localized when a translator is supplied. */
function dynamicToolWebSummary(detail: string, t?: Translate): string {
  if (!t) return webSearchActivityLabel(detail, false);
  return detail ? t("chat.tool.searchedWebFor", { detail }) : t("chat.tool.searchedWeb");
}

function say(t: Translate | undefined, key: MessageKey, english: string): string {
  return t ? t(key) : english;
}

export function webSearchActivityDetail(message: ChatRenderMessage | undefined): string {
  const data = record(message?.eventData);
  const action = record(data.action);
  let detail = "";
  if (action.kind === "search") {
    const queries = Array.isArray(action.queries) ? action.queries.map(text) : [];
    const query = text(action.query);
    const firstQuery = queries.find(Boolean) ?? "";
    detail = query ? webSearchQueryLabel(query) : `${webSearchQueryLabel(firstQuery)}${queries.length > 1 && firstQuery ? " ..." : ""}`;
  } else if (action.kind === "open_page") {
    detail = text(action.url);
  } else if (action.kind === "find_in_page") {
    const pattern = text(action.pattern);
    const url = text(action.url);
    detail = pattern && url ? `'${pattern}' in ${url}` : pattern ? `'${pattern}'` : url;
  }
  return detail || text(data.query);
}

function webSearchQueryLabel(query: string): string {
  const domains: string[] = [];
  const withoutSites = query.replace(/\bsite:([^\s]+)/giu, (match, domain: string) => {
    try {
      const hostname = new URL(`https://${domain}`).hostname.replace(/^www\./u, "");
      if (!domains.includes(hostname)) domains.push(hostname);
      return "";
    } catch {
      return match;
    }
  });
  if (!domains.length) return query;
  const terms = withoutSites.replace(/\bOR\b/gu, " ").replace(/\s+/gu, " ").trim();
  return terms ? `${terms} | ${domains.join(" · ")}` : query;
}

const genericPresentation: ClientToolPresentationDescriptor = {
  surface: null,
  conversationVisible: true,
  kind: "tool",
  label: "",
  queryArguments: [],
  targetArguments: [],
  targetKind: "file",
  resultTargetFields: [],
  operationLabels: {},
  clientResultOperations: [],
};

const clientToolPresentationCatalog = Object.freeze(Object.fromEntries(
  Object.entries(catalogRows).map(([toolId, value]) => {
    const presentation = parseClientToolActivityPresentation(value);
    if (!presentation) throw new Error(`Invalid client tool activity presentation for '${toolId}'.`);
    return [toolId, presentation];
  }),
)) as Readonly<Record<string, ClientToolPresentationDescriptor>>;

export function clientToolActivityPresentation(toolId: string): ClientToolPresentationDescriptor | null {
  return clientToolPresentationCatalog[toolId] ?? null;
}

export function baseDynamicToolId(exactToolId: string): string {
  const separator = exactToolId.indexOf("__");
  return separator > 0 ? exactToolId.slice(0, separator) : exactToolId;
}

function parseClientToolActivityPresentation(value: unknown): ClientToolPresentationDescriptor | null {
  const row = record(value);
  const kind = text(row.kind);
  if (!["command", "file_change", "list", "read", "search", "tool"].includes(kind)) return null;
  return {
    surface: row.surface === "browser" || row.surface === "web" || row.surface === "integration" ? row.surface : null,
    conversationVisible: row.conversation_visible !== false,
    kind: kind as ChatToolPresentationDescriptor["kind"],
    label: text(row.label),
    queryArguments: stringArray(row.query_arguments),
    targetArguments: stringArray(row.target_arguments),
    targetKind: row.target_kind === "artifact" ? "artifact" : "file",
    resultTargetFields: stringArray(row.result_target_fields),
    operationLabels: Object.fromEntries(Object.entries(record(row.operation_labels))
      .map(([name, label]) => [name, text(label)]).filter(([, label]) => label)),
    clientResultOperations: stringArray(row.client_result_operations),
  };
}

function presentationFamily(kind: ChatToolPresentationDescriptor["kind"]): DynamicToolPresentationFamily {
  if (kind === "command") return "exec";
  if (kind === "file_change") return "files";
  if (kind === "list" || kind === "read" || kind === "search") return "read";
  return "tool";
}

function firstArgument(argumentsValue: Record<string, unknown>, names: string[]): unknown {
  for (const name of names) {
    if (argumentsValue[name] !== undefined && argumentsValue[name] !== null) return argumentsValue[name];
  }
  return undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text).filter(Boolean) : [];
}

function humanize(value: string): string {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._-]+/g, " ")
    .trim()
    .replace(/^./, (character) => character.toUpperCase());
}

function presentationTarget(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  return value.every((item) => typeof item === "string")
    ? value.map(shellArgument).join(" ")
    : "";
}

function presentationPathLabel(value: unknown): string {
  if (typeof value === "string") return pathBasename(value);
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return "";
  return value.map(pathBasename).filter(Boolean).join(", ");
}

function artifactTargetLabel(value: string): string {
  return value.match(/^(.+):[a-f0-9]{64}$/i)?.[1] ?? value;
}

function pathBasename(value: string): string {
  const normalized = value.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return normalized.split("/").filter(Boolean).at(-1) ?? normalized;
}

function shellArgument(value: string): string {
  if (/^[A-Za-z0-9_./:=+@%,-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
