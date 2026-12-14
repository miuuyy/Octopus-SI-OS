use std::collections::{BTreeMap, BTreeSet};

use octopus_run_record::RunRecord;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{MAX_LIST_RUNS_BYTES, ObservedRuns};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ListRunsRequest {
    pub page: Option<RunPage>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RunPage {
    #[serde(skip_serializing_if = "Option::is_none")]
    after_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ee_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    after_seq: Option<u64>,
}

impl ListRunsRequest {
    pub(super) fn exact_run(&self) -> Option<&str> {
        self.page.as_ref()?.run_id.as_deref()
    }

    pub(crate) fn parse(arguments: &Value) -> Result<Self, String> {
        let request: Self = serde_json::from_value(arguments.clone()).map_err(|e| e.to_string())?;
        if let Some(page) = &request.page {
            for id in [&page.after_run_id, &page.run_id, &page.ee_id]
                .into_iter()
                .flatten()
            {
                if id.trim().is_empty() || id.trim() != id {
                    return Err("list_runs requires exact, nonempty identifiers".into());
                }
            }
            if page.run_id.is_some() && page.after_run_id.is_some() {
                return Err("list_runs cannot combine run_id with after_run_id".into());
            }
            if page.phase.as_deref().is_some_and(|phase| {
                !matches!(
                    phase,
                    "not_started"
                        | "turn_open"
                        | "awaiting_tool_result"
                        | "error"
                        | "idle"
                        | "unreadable"
                )
            }) {
                return Err("unknown list_runs activity phase".into());
            }
        }
        Ok(request)
    }
}

pub(super) struct PageWindow {
    total: usize,
    has_more: bool,
}

struct Entry<'a> {
    row: &'a Value,
    interfaces: Vec<&'a str>,
}

impl Entry<'_> {
    fn value(&self) -> Value {
        let mut row = self.row.clone();
        let fields = row.as_object_mut().expect("run observation is an object");
        fields.remove("interface_id");
        fields.insert("peer_interfaces".into(), json!(self.interfaces));
        super::bound_inline_list(fields, "peer_interfaces");
        row
    }
}

impl RunPage {
    pub(super) fn select(
        &self,
        ids: &mut BTreeSet<String>,
        records: &BTreeMap<String, RunRecord>,
    ) -> Option<PageWindow> {
        if let Some(ee) = &self.ee_id {
            ids.retain(|id| records.get(id).is_some_and(|record| record.ee.as_str() == ee));
        }
        if self.phase.is_some() || self.after_seq.is_some() {
            return None;
        }
        let mut window = PageWindow {
            total: ids.len(),
            has_more: false,
        };
        let mut minimum_bytes = 0;
        ids.retain(|id| {
            if self.after_run_id.as_ref().is_some_and(|cursor| id <= cursor) {
                return false;
            }
            if minimum_bytes >= MAX_LIST_RUNS_BYTES {
                window.has_more = true;
                return false;
            }
            minimum_bytes += br#"{"run_id":"","peer_interfaces":[],"activity":{}}"#.len() + id.len();
            if let Some(record) = records.get(id) {
                minimum_bytes += br#","ee_id":"","worker_interface_id":"","recorded_status":"""#.len()
                    + record.ee.as_str().len() + record.worker.as_str().len();
            }
            true
        });
        Some(window)
    }

    fn matches(&self, id: &str, row: &Value) -> bool {
        self.run_id.as_deref().is_none_or(|wanted| wanted == id)
            && self.ee_id.as_deref().is_none_or(|ee| row["ee_id"] == ee)
            && self
                .phase
                .as_deref()
                .is_none_or(|phase| row["activity"]["phase"] == phase)
            && self.after_seq.is_none_or(|seq| {
                row["activity"]["last_movement_seq"]
                    .as_u64()
                    .is_some_and(|last| last > seq)
            })
    }

    pub(crate) fn render(
        &self,
        source_run_id: &str,
        receive_interface_id: &str,
        observed: &ObservedRuns,
    ) -> Result<Value, String> {
        if self.after_seq.is_some() && observed.next_movement_seq.is_none() {
            return Err("list_runs cannot filter movements while the ledger is unreadable".into());
        }
        let mut runs = BTreeMap::new();
        for row in observed
            .declared_peer_runs
            .iter()
            .chain(observed.other_runs.iter().flatten())
        {
            let id = row["run_id"]
                .as_str()
                .ok_or("run observation lacks a run id")?;
            if id == source_run_id || !self.matches(id, row) {
                continue;
            }
            let entry = runs.entry(id).or_insert_with(|| Entry {
                row,
                interfaces: Vec::new(),
            });
            if let Some(interface) = row["interface_id"].as_str() {
                entry.interfaces.push(interface);
            }
        }

        let mut result = json!({
            "source_run_id": source_run_id,
            "receive_interface_id": receive_interface_id,
            "includes_other_runs": observed.other_runs.is_some(),
            "matching_runs_total": observed.page_window.as_ref().map_or(runs.len(), |page| page.total),
            "runs": [],
            "next_page": null,
        });
        observed.add_coverage(&mut result);
        let mut rows = runs
            .into_iter()
            .filter(|(id, _)| self.after_run_id.as_deref().is_none_or(|after| *id > after))
            .peekable();
        let mut size = json_size(&result)? - json_size(&Value::Null)?;
        while let Some((id, entry)) = rows.next() {
            let next = if rows.peek().is_some() || observed.page_window.as_ref().is_some_and(|page| page.has_more) {
                json!(Self {
                    after_run_id: Some(id.to_owned()),
                    ..self.clone()
                })
            } else {
                Value::Null
            };
            let values = result["runs"].as_array_mut().expect("runs is an array");
            let row = entry.value();
            let next_size = size + json_size(&row)? + usize::from(!values.is_empty());
            if next_size + json_size(&next)? > MAX_LIST_RUNS_BYTES {
                if values.is_empty() {
                    return Err(format!(
                        "list_runs observation for run '{id}' exceeds the {MAX_LIST_RUNS_BYTES}-byte page limit"
                    ));
                }
                break;
            }
            values.push(row);
            size = next_size;
            result["next_page"] = next;
        }
        bounded_response(result)
    }
}

fn json_size(value: &Value) -> Result<usize, String> {
    serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .map_err(|error| error.to_string())
}

pub(crate) fn bounded_response(value: Value) -> Result<Value, String> {
    if json_size(&value)? > MAX_LIST_RUNS_BYTES {
        return Err(format!(
            "list_runs response exceeds the {MAX_LIST_RUNS_BYTES}-byte limit"
        ));
    }
    Ok(value)
}
