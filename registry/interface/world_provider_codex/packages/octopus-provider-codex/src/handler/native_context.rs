use super::*;
use base64::Engine as _;

const NATIVE_CONTEXT_VERSION: &str = "octopus.native-context.v1";

fn native_context_id(source: u64, name: &str) -> String {
    // Hash a framed tuple, not concatenated strings. Preserve all 256 bits
    // while keeping the Responses message ID ASCII and below 64 bytes.
    let framed = serde_json::to_vec(&(NATIVE_CONTEXT_VERSION, source, name))
        .expect("native context identity is JSON serializable");
    let digest = sha2::Sha256::digest(&framed);
    format!("msg_{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest))
}

fn is_v1_native_context_id(id: &str) -> bool {
    id.strip_prefix("msg_").is_some_and(|encoded| {
        encoded.len() == 43
            && base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(encoded)
                .is_ok_and(|bytes| bytes.len() == 32)
    })
}

fn native_context_fingerprint(
    thread: &str,
    context: &BTreeMap<String, AdditionalContextEntry>,
) -> Result<String, serde_json::Error> {
    Ok(octopus_ledger::ContentHash::of_bytes(&serde_json::to_vec(&(
        NATIVE_CONTEXT_VERSION,
        thread,
        context,
    ))?)
    .to_hex())
}

// additionalContext is a small client annotation channel: Codex truncates each
// value to 1,000 tokens. Bound history and formed policy are complete messages.
pub(crate) fn native_context_items(
    source: u64,
    context: BTreeMap<String, AdditionalContextEntry>,
) -> Vec<serde_json::Value> {
    context.into_iter().map(|(name, entry)| {
        let (role, tag) = match entry.kind {
            AdditionalContextKind::Untrusted => ("user", format!("external_{name}")),
            AdditionalContextKind::Application => ("developer", name.clone()),
        };
        serde_json::json!({
            "type":"message", "id":native_context_id(source, &name),
            "role":role, "content":[{"type":"input_text",
                "text":format!("<{tag}>\n{}\n</{tag}>", entry.value)}],
        })
    }).collect()
}

fn recorded_native_context(path: &Path, thread: &str, items: &[serde_json::Value]) -> Result<bool, InterfaceDriverError> {
    let refuse = |detail: String| InterfaceDriverError::FailedClosed(format!("native context recovery: {detail}"));
    let file = std::fs::File::open(path).map_err(|error| refuse(error.to_string()))?;
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut owner = false;
    let mut found = BTreeSet::new();
    loop {
        line.clear();
        let count = (&mut reader).take((RECOVERY_ROLLOUT_MAX_LINE_BYTES + 1) as u64)
            .read_line(&mut line).map_err(|error| refuse(error.to_string()))?;
        if count == 0 { break; }
        if count > RECOVERY_ROLLOUT_MAX_LINE_BYTES || !line.ends_with('\n') {
            return Err(refuse("oversized or incomplete rollout record".into()));
        }
        let row: serde_json::Value = serde_json::from_str(&line).map_err(|error| refuse(error.to_string()))?;
        if row["type"] == "session_meta" {
            if owner || row["payload"]["id"] != thread { return Err(refuse("rollout belongs to a different or repeated thread".into())); }
            owner = true;
        }
        if !found.is_empty() && (row["type"] == "compacted" || row["payload"]["type"] == "thread_rolled_back") {
            return Err(refuse("native history changed after context injection".into()));
        }
        if row["type"] != "response_item" { continue; }
        let actual = &row["payload"];
        if actual["id"].as_str().is_some_and(|id| id.starts_with("octopus-context-")) {
            return Err(refuse("legacy native context IDs require a fresh native thread".into()));
        }
        if let Some(expected) = items.iter().find(|item| item["id"] == actual["id"]) {
            let id = expected["id"].as_str().expect("context message id");
            if !found.insert(id.to_string()) || actual["type"] != expected["type"]
                || actual["role"] != expected["role"] || actual["content"] != expected["content"] {
                return Err(refuse(format!("context message '{id}' is duplicated or changed")));
            }
            continue;
        }
        if items.iter().any(|item| {
            item["content"] == actual["content"] && item["role"] == actual["role"]
        }) {
            // Prior turns on the same thread may have injected identical policy/bindings
            // under an earlier source sequence's valid v1 msg_ ID before this turn's items.
            let valid_prior_v1 = found.is_empty()
                && actual["type"] == "message"
                && actual["id"].as_str().is_some_and(is_v1_native_context_id);
            if !valid_prior_v1 {
                return Err(refuse("context message identity was changed".into()));
            }
        }
    }
    if !owner || (!found.is_empty() && found.len() != items.len()) {
        return Err(refuse("rollout has no exact thread identity or only part of its context".into()));
    }
    Ok(found.len() == items.len())
}

pub(crate) fn attachment_items(attached: &[(String, String)]) -> Vec<serde_json::Value> {
    attached.iter().map(|(id, text)| {
        let name = attached_context_name(id);
        serde_json::json!({
            "type":"message", "role":"developer",
            "content":[{"type":"input_text", "text":format!("<{name}>{text}</{name}>")}],
        })
    }).collect()
}

impl CodexAppServerInterfaceDriver {
    pub(crate) async fn start_attachments(&self, scope: &TransportStateScope, attached: &[(String, String)]) {
        if let Some(state) = self.transport_state.lock().await.get_mut(scope) {
            state.attachments = DeliveredAttachments::at_turn_start(attached);
        }
    }

    pub(crate) async fn refresh_attachments(
        &self,
        scope: &TransportStateScope,
        attached: Vec<(String, String)>,
    ) -> Result<(), InterfaceDriverError> {
        if !self.has_pending_request(scope).await {
            return Ok(());
        }
        let (thread_id, changed) = match self.transport_state.lock().await.get(scope) {
            Some(TransportState { thread_id: Some(thread), attachments, .. }) => (thread.clone(), attachments.changed(&attached)),
            _ => return Ok(()),
        };
        if changed.is_empty() {
            return Ok(());
        }
        let request = ClientRequest::ThreadInjectItems {
            request_id: self.mint_request_id(),
            params: ThreadInjectItemsParams { thread_id, items: attachment_items(&changed) },
        };
        self.client.lock().await.request_typed::<ThreadInjectItemsResponse>(request).await.map_err(typed_error)?;
        if let Some(state) = self.transport_state.lock().await.get_mut(scope) {
            state.attachments.deliver(changed);
        }
        Ok(())
    }

    pub(crate) async fn inject_native_context(
        &self,
        sink: &TurnSink<'_>,
        scope: &TransportStateScope,
        thread: &str,
        context: BTreeMap<String, AdditionalContextEntry>,
        recovering: bool,
    ) -> Result<(), InterfaceDriverError> {
        let fingerprint = native_context_fingerprint(thread, &context)
            .map_err(|error| InterfaceDriverError::Protocol(error.to_string()))?;
        if self.transport_state.lock().await.get(scope)
            .is_some_and(|state| state.native_context_fingerprint.as_ref() == Some(&fingerprint)) {
            return Ok(());
        }
        let items = native_context_items(sink.source_movement_seq, context);
        if items.is_empty() { return Ok(()); }
        let recorded = if recovering {
            // A fresh thread may not have had a rollout when it was acquired.
            // Injection materializes it; obtain its current native coordinate.
            let response = self.client.lock().await.request_typed::<ThreadReadResponse>(ClientRequest::ThreadRead {
                request_id: self.mint_request_id(),
                params: ThreadReadParams { thread_id: thread.into(), include_turns: false },
            }).await.map_err(typed_error)?;
            let path = (response.thread.id == thread).then_some(response.thread.path).flatten()
                .ok_or_else(|| InterfaceDriverError::FailedClosed("native context recovery has no exact rollout path".into()))?;
            recorded_native_context(&path, thread, &items)?
        } else { false };
        if !recorded {
            let request = ClientRequest::ThreadInjectItems {
                request_id: self.mint_request_id(),
                params: ThreadInjectItemsParams { thread_id: thread.into(), items },
            };
            sink.admit_app_server_dispatch(&request, None).await?;
            self.client.lock().await.request_typed::<ThreadInjectItemsResponse>(request).await.map_err(typed_error)?;
        }
        if let Some(state) = self.transport_state.lock().await.get_mut(scope) {
            state.native_context_fingerprint = Some(fingerprint);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_edited_attachment_is_due_at_the_next_checkpoint_and_again_after_compaction() {
        let bound = |text: &str| vec![("artifact-kept".to_string(), text.to_string())];
        let mut delivered = DeliveredAttachments::at_turn_start(&bound("one"));
        assert!(delivered.changed(&bound("one")).is_empty());
        assert_eq!(delivered.changed(&bound("two")), bound("two"));
        delivered.deliver(bound("two"));
        assert!(delivered.changed(&bound("two")).is_empty());
        delivered.compacted();
        assert_eq!(delivered.changed(&bound("two")), bound("two"));
    }

    #[test]
    fn legacy_fingerprint_cannot_bypass_versioned_recovery_validation() {
        let context = native_turn_context(None, Some("policy".into()), None);
        let legacy = octopus_ledger::ContentHash::of_bytes(&serde_json::to_vec(&("thread", &context)).unwrap()).to_hex();
        let current = native_context_fingerprint("thread", &context).unwrap();
        assert_ne!(legacy, current);
        assert_eq!(current, native_context_fingerprint("thread", &context).unwrap());
    }

    #[test]
    fn native_context_ids_are_bounded_ascii_and_domain_separated() {
        let names = ["short".to_string(), "octopus_checkpoint_bindings".repeat(10000),
            "arbitrary / Unicode 🐙".to_string(), "1-name".to_string()];
        let mut seen = BTreeSet::new();
        for source in [0, 1, 42, u64::MAX] {
            let context = names.iter().map(|name| (name.clone(), AdditionalContextEntry {
                kind: AdditionalContextKind::Application, value: "content".into(),
            })).collect();
            for (name, item) in names.iter().collect::<BTreeSet<_>>().iter().zip(native_context_items(source, context)) {
                let id = item["id"].as_str().unwrap();
                assert!(id.starts_with("msg_"));
                assert_eq!(id.len(), 47);
                assert!(id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
                assert!(seen.insert(id.to_string()));
                assert_eq!(id, native_context_id(source, name));
            }
        }
        assert_ne!(native_context_id(1, "23"), native_context_id(12, "3"));
    }

    #[test]
    fn native_context_preserves_roles_and_recovers_only_exact_complete_messages() {
        let history = "earlier decision\n".repeat(30_000);
        let policy = "declared permission\n".repeat(1_000);
        let items = native_context_items(42, native_turn_context(Some(history.clone()), Some(policy.clone()), None));
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["role"], "user");
        assert_eq!(items[0]["content"][0]["text"], format!("<external_octopus_bound_context>\n{history}\n</external_octopus_bound_context>"));
        assert_eq!(items[1]["role"], "developer");
        assert_eq!(items[1]["content"][0]["text"], format!("<octopus_formed_policy>\n{policy}\n</octopus_formed_policy>"));
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("rollout.jsonl");
        let write = |messages: &[serde_json::Value]| {
            let mut rows = vec![serde_json::json!({"type":"session_meta","payload":{"id":"thread"}}).to_string()];
            rows.extend(messages.iter().map(|item| serde_json::json!({"type":"response_item","payload":item}).to_string()));
            std::fs::write(&path, rows.join("\n") + "\n").unwrap();
        };
        write(&[]);
        assert!(!recorded_native_context(&path, "thread", &items).unwrap());
        write(&items);
        assert!(recorded_native_context(&path, "thread", &items).unwrap());
        assert!(recorded_native_context(&path, "other-thread", &items).is_err());
        write(&items[..1]);
        assert!(recorded_native_context(&path, "thread", &items).is_err());
        let mut changed = items.clone();
        changed[0]["content"][0]["text"] = serde_json::json!("truncated");
        write(&changed);
        assert!(recorded_native_context(&path, "thread", &items).is_err());
        let mut renamed = items.clone();
        renamed[0]["id"] = serde_json::json!("msg_altered");
        write(&renamed);
        assert!(recorded_native_context(&path, "thread", &items).is_err());
        renamed[0]["id"] = serde_json::json!("octopus-context-42-octopus_bound_context");
        write(&renamed);
        assert!(recorded_native_context(&path, "thread", &items).is_err());
        let mut duplicated = items.clone();
        duplicated.push(items[0].clone());
        write(&duplicated);
        assert!(recorded_native_context(&path, "thread", &items).is_err());
    }

    #[test]
    fn multi_turn_recovery_allows_prior_v1_context_and_rejects_tampered_or_legacy_ids() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("rollout.jsonl");
        let write = |messages: &[serde_json::Value]| {
            let mut rows = vec![serde_json::json!({"type":"session_meta","payload":{"id":"thread"}}).to_string()];
            rows.extend(messages.iter().map(|item| serde_json::json!({"type":"response_item","payload":item}).to_string()));
            std::fs::write(&path, rows.join("\n") + "\n").unwrap();
        };
        let turn1 = native_context_items(10, native_turn_context(Some("history".into()), Some("policy".into()), Some("bindings".into())));
        let turn2 = native_context_items(20, native_turn_context(None, Some("policy".into()), Some("bindings".into())));
        write(&turn1);
        assert!(!recorded_native_context(&path, "thread", &turn2).unwrap());
        let both: Vec<_> = turn1.iter().chain(turn2.iter()).cloned().collect();
        write(&both);
        assert!(recorded_native_context(&path, "thread", &turn2).unwrap());
        write(&both[..both.len() - 1]);
        assert!(recorded_native_context(&path, "thread", &turn2).is_err());
        let mut altered_in_turn = both.clone();
        altered_in_turn.last_mut().unwrap()["id"] = serde_json::json!(native_context_id(99, "octopus_formed_policy"));
        write(&altered_in_turn);
        assert!(recorded_native_context(&path, "thread", &turn2).is_err());
        let mut legacy_prior = both;
        legacy_prior[1]["id"] = serde_json::json!("octopus-context-10-octopus_formed_policy");
        write(&legacy_prior);
        assert!(recorded_native_context(&path, "thread", &turn2).is_err());
        legacy_prior[1]["id"] = serde_json::Value::Null;
        write(&legacy_prior);
        assert!(recorded_native_context(&path, "thread", &turn2).is_err());
    }
}
