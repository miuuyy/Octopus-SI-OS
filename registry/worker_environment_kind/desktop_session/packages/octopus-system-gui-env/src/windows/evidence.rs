use std::collections::BTreeSet;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use octopus_interfaces::InterfaceInvocationEnvelope;
use octopus_tool_handlers::ToolResultError;
use serde_json::{json, Value};

use super::{approval::Continuation, transport::uncertain, valid_hex, MAX_SEQUENCE};
use crate::DesktopOperation;

fn malformed() -> ToolResultError {
    ToolResultError::new(
        "invalid_desktop_evidence",
        "The Windows client returned incomplete or inconsistent desktop evidence.",
    )
}

fn hex_id(value: &Value, size: usize) -> bool {
    value.as_str().is_some_and(|value| valid_hex(value, size))
}

fn integer(value: &Value, min: u64, max: u64) -> bool {
    value
        .as_u64()
        .is_some_and(|number| (min..=max).contains(&number))
}

fn only(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|object| object.keys().all(|key| keys.contains(&key.as_str())))
}

fn caption(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|text| text.len() <= 16384 && !text.contains('\0'))
}

fn inventory(value: &Value) -> bool {
    let mut apps = BTreeSet::new();
    let mut windows = BTreeSet::new();
    only(value, &["apps"])
        && value["apps"].as_array().is_some_and(|entries| {
            entries.iter().all(|entry| {
                only(entry, &["app_id", "name", "windows", "can_launch"])
                    && hex_id(&entry["app_id"], 32)
                    && apps.insert(entry["app_id"].as_str())
                    && caption(&entry["name"])
                    && entry["can_launch"].is_boolean()
                    && entry["windows"].as_array().is_some_and(|items| {
                        items.iter().all(|item| {
                            only(item, &["window_id", "title"])
                                && integer(&item["window_id"], 1, MAX_SEQUENCE)
                                && windows.insert(item["window_id"].as_u64())
                                && caption(&item["title"])
                        })
                    })
            })
        })
}

fn elements(value: &Value) -> bool {
    let mut seen = BTreeSet::new();
    value.as_array().is_some_and(|items| {
        items.len() <= 250
            && items.iter().all(|item| {
                only(
                    item,
                    &[
                        "index", "role", "label", "depth", "enabled", "actions", "frame",
                    ],
                ) && integer(&item["index"], 0, 65535)
                    && seen.insert(item["index"].as_u64())
                    && integer(&item["depth"], 0, 100)
                    && item["enabled"].is_boolean()
                    && caption(&item["role"])
                    && caption(&item["label"])
                    && item["actions"].as_array().is_some_and(|actions| {
                        actions.iter().all(|action| {
                            matches!(
                                action.as_str(),
                                Some(
                                    "invoke"
                                        | "select"
                                        | "toggle"
                                        | "expand"
                                        | "set_value"
                                        | "text"
                                        | "scroll"
                                )
                            )
                        })
                    })
                    && item.get("frame").is_none_or(|frame| {
                        only(frame, &["x", "y", "w", "h"])
                            && frame["x"].is_number()
                            && frame["y"].is_number()
                            && frame["w"].as_f64().is_some_and(|width| width > 0.0)
                            && frame["h"].as_f64().is_some_and(|height| height > 0.0)
                    })
            })
    })
}

fn png(encoded: &str, width: u32, height: u32) -> Result<Vec<u8>, ToolResultError> {
    const LIMIT: usize = 5 * 1024 * 1024;
    if !(1..=1600).contains(&width)
        || !(1..=1600).contains(&height)
        || encoded.len() > LIMIT.div_ceil(3) * 4
    {
        return Err(malformed());
    }
    let bytes = STANDARD.decode(encoded).map_err(|_| malformed())?;
    if bytes.len() > LIMIT
        || bytes.len() < 45
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes[16..20] != width.to_be_bytes()
        || bytes[20..24] != height.to_be_bytes()
    {
        return Err(malformed());
    }
    let image = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
        .map_err(|_| malformed())?;
    if image.width() != width || image.height() != height {
        return Err(malformed());
    }
    Ok(bytes)
}

fn state(
    envelope: &InterfaceInvocationEnvelope,
    arguments: &Value,
    generation: &str,
    resume: Option<&Continuation>,
    mut result: Value,
) -> Result<Value, ToolResultError> {
    if !only(
        &result,
        &[
            "app_id",
            "app",
            "name",
            "title",
            "window_id",
            "observation_id",
            "revision",
            "control_generation",
            "grant_request_id",
            "elements",
            "truncated",
            "degraded",
            "width",
            "height",
            "screenshot_id",
            "image_base64",
        ],
    ) || !only(&result["app"], &["host_generation", "app_instance_id"])
        || !result["truncated"].is_boolean()
        || !result["degraded"].is_boolean()
        || !hex_id(&result["app_id"], 32)
        || result["app_id"] != arguments["app"]["app_id"]
        || !integer(&result["window_id"], 1, MAX_SEQUENCE)
        || result["window_id"] != arguments["app"]["window_id"]
        || !caption(&result["title"])
        || !caption(&result["name"])
        || result["app"]["host_generation"] != generation
        || !hex_id(&result["app"]["app_instance_id"], 16)
        || !integer(&result["revision"], 1, MAX_SEQUENCE)
        || !integer(&result["control_generation"], 0, MAX_SEQUENCE)
        || !hex_id(&result["observation_id"], 16)
        || !elements(&result["elements"])
        || !result["grant_request_id"]
            .as_str()
            .and_then(|value| value.strip_prefix("sha256:"))
            .is_some_and(|value| valid_hex(value, 32))
        || resume.is_some_and(|resume| {
            result["grant_request_id"] != resume.request.request_id
                || resume
                    .request
                    .application
                    .instance
                    .as_ref()
                    .is_none_or(|instance| result["app"] != json!(instance.app))
        })
    {
        return Err(malformed());
    }
    let capture = arguments
        .get("include_screenshots")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !capture {
        if ["image_base64", "screenshot_id", "width", "height"]
            .iter()
            .any(|key| result.get(*key).is_some())
        {
            return Err(malformed());
        }
        return Ok(json!({"accepted":true,"evidence":result}));
    }
    if !hex_id(&result["screenshot_id"], 16)
        || !integer(&result["width"], 1, 1600)
        || !integer(&result["height"], 1, 1600)
    {
        return Err(malformed());
    }
    let Some(Value::String(encoded)) = result
        .as_object_mut()
        .and_then(|object| object.remove("image_base64"))
    else {
        return Err(malformed());
    };
    let bytes = png(
        &encoded,
        result["width"].as_u64().ok_or_else(malformed)? as u32,
        result["height"].as_u64().ok_or_else(malformed)? as u32,
    )?;
    let media = crate::capture_media(envelope, &bytes, "image/png", encoded)
        .map_err(|error| ToolResultError::new("desktop_image_artifact_failed", error))?;
    Ok(json!({"accepted":true,"evidence":result,"media":[media]}))
}

pub(super) fn project(
    envelope: &InterfaceInvocationEnvelope,
    operation: DesktopOperation,
    arguments: &Value,
    generation: &str,
    resume: Option<&Continuation>,
    result: Value,
) -> Result<Value, ToolResultError> {
    use DesktopOperation::*;
    if operation != AppState && result.get("image_base64").is_some() {
        return Err(malformed());
    }
    match operation {
        AppState => return state(envelope, arguments, generation, resume, result),
        Apps if inventory(&result) => {}
        Status | Cancel | Control
            if only(
                &result,
                &[
                    "host_generation",
                    "enabled",
                    "control_generation",
                    "control",
                ],
            ) && result["host_generation"] == generation
                && integer(&result["control_generation"], 0, MAX_SEQUENCE)
                && result["enabled"].is_boolean()
                && matches!(
                    result["control"].as_str(),
                    Some("held" | "available" | "stopped" | "busy")
                ) => {}
        Status | Cancel | Control | Apps => return Err(malformed()),
        _ => {
            let expected = match operation {
                AppClick => "click",
                AppDrag => "drag",
                AppScroll => "scroll",
                AppKey => "press_key",
                AppHotkey => "hotkey",
                AppType => "type_text",
                AppPaste => "paste",
                AppSetValue => "set_value",
                AppSecondaryAction => "secondary_action",
                AppLaunch => "launch_app",
                _ => return Err(malformed()),
            };
            if !only(&result, &["operation", "effect", "path", "verified"])
                || !result["path"].as_str().is_some_and(|path| {
                    (1..=64).contains(&path.len())
                        && path
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
                })
                || result["operation"] != expected
                || !matches!(
                    (result["verified"].as_bool(), result["effect"].as_str()),
                    (Some(true), Some("confirmed")) | (Some(false), Some("unverifiable"))
                )
            {
                return Err(uncertain());
            }
        }
    }
    Ok(json!({"accepted":true,"evidence":result}))
}
