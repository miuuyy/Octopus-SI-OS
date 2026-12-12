"use strict";

const integer = (minimum, maximum = Number.MAX_SAFE_INTEGER) => ({ type: "integer", minimum, maximum });
const choice = (...values) => ({ type: "string", enum: values });
const object = (properties, required = Object.keys(properties)) => ({
  type: "object", properties, required, additionalProperties: false,
});
const appId = { type: "string", pattern: "^[0-9a-f]{64}$" };
const opaqueId = { type: "string", pattern: "^[0-9a-f]{32}$" };
const requestId = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" };
const windowId = integer(1, 0xffffffff);
const index = integer(0, 65535);
const pixel = integer(0, 1599);
const point = { x: pixel, y: pixel, screenshot_id: opaqueId };
const button = choice("left", "right", "middle");
const modifiers = choice("ctrl", "shift", "alt");
const key = {
  type: "string",
  pattern: "^([a-z0-9]|f([1-9]|1[0-2])|return|enter|escape|tab|delete|backspace|space|left|right|up|down|home|end|pageup|pagedown)$",
};
const value = {
  type: "string", maxLength: 4096, pattern: "^[^\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]*$",
  description: "Plain text up to 4096 UTF-8 bytes. Tabs and line breaks are supported.",
};
const text = { ...value, minLength: 1 };
const observation = {
  grant_request_id: requestId,
  app: object({ host_generation: opaqueId, app_instance_id: opaqueId }),
  observation_id: opaqueId, revision: integer(1), control_generation: integer(0), window_id: windowId,
};

function tool(description, args_schema, is_world_effect = true) {
  return { description, args_schema, is_world_effect };
}

function action(description, fields, required = Object.keys(fields)) {
  return tool(description + " Use the approved window and latest unconsumed observation after acquiring control. Observe again after any attempt.",
    object({ ...observation, ...fields }, [...Object.keys(observation), ...required]));
}

const operations = {
  status: tool("Check whether Windows Computer Use is enabled and who holds control. This does not request application access.", object({}), false),
  apps: tool("List Windows applications, their exact open window IDs and titles, and which apps can be launched. Listing does not grant access.", object({}), false),
  control: tool("Acquire input control for this task before observing a window for input, or release it when finished. Application permission is separate. Only the operator can resume after Stop.",
    object({ mode: choice("acquire", "release") })),
  cancel: tool("Cancel this room's input and invalidate outstanding observations. The operator must release Stop before input resumes.", object({})),
  app_launch: tool("Acquire control, then request permission to launch an installed application by its exact launchable inventory ID, without arguments. Refresh the inventory to select an open window.",
    object({ app_id: appId })),
  app_state: tool("Acquire control, then request permission for one open Windows application and observe its selected window. Returns fresh accessibility elements and, when requested, a window image with its own screenshot_id. Use IDs from gui.apps.",
    object({ app: object({ app_id: appId, window_id: windowId }), include_screenshots: { type: "boolean" } }, ["app"])),
  app_resume: tool("Private GUI door continuation for an exact verifier-admitted operator response. Ordinary model tool.call artifacts are refused.",
    object({ request_id: requestId })),
  app_click: action("Click one observed element by index or a point in the latest screenshot, in original pixels.",
    { element_index: index, ...point, button, count: integer(1, 3) }, ["button", "count"]),
  app_drag: action("Drag between two points inside one current screenshot, in original pixels.", {
    screenshot_id: opaqueId, from_x: pixel, from_y: pixel, to_x: pixel, to_y: pixel,
    duration_ms: integer(1, 2000), button, modifier: { type: "array", items: modifiers, minItems: 1, maxItems: 3, uniqueItems: true },
  }, ["screenshot_id", "from_x", "from_y", "to_x", "to_y"]),
  app_scroll: action("Scroll at an original screenshot point by lines or pages.", {
    ...point, direction: choice("up", "down", "left", "right"), amount: integer(1, 50), by: choice("line", "page"),
  }, [...Object.keys(point), "direction"]),
  app_key: action("Press one supported key in the selected window. Escape is reserved for the operator to stop Computer Use.",
    { key: { ...key, not: { const: "escape" } } }),
  app_hotkey: action("Press one application shortcut. Send ctrl, alt or shift modifiers followed by one key. System and clipboard shortcuts are unavailable.", {
    keys: { type: "array", minItems: 2, maxItems: 4, uniqueItems: true, items: { anyOf: [modifiers, key] },
      oneOf: [1, 2, 3].map(count => ({
        type: "array", minItems: count + 1, maxItems: count + 1,
        prefixItems: [...Array(count).fill(modifiers), key],
      })),
    },
  }),
  app_type: action("Type plain text at the current focus of the selected window.", { text }),
  app_paste: action("Insert plain text through native text input at the current focus. The clipboard is untouched.", { text }),
  app_set_value: action("Replace the value of one observed editable element that advertises set_value.", { element_index: index, value }),
  app_secondary_action: action("Expand one observed element that advertises expand.", { element_index: index, action: choice("expand") }),
};
operations.app_click.args_schema.oneOf = [
  { required: ["element_index"], not: { anyOf: Object.keys(point).map(field => ({ required: [field] })) } },
  { required: Object.keys(point), not: { required: ["element_index"] } },
];

function windowsTool(operation) {
  if (typeof operation !== "string" || !Object.hasOwn(operations, operation)) {
    throw new Error("Unsupported Windows desktop operation");
  }
  return structuredClone(operations[operation]);
}

module.exports = { windowsTool, windowsOperations: Object.freeze(Object.keys(operations)) };
