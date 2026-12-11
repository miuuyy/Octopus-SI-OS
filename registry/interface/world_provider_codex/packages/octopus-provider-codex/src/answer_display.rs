use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use octopus_appserver_proto::{ServerNotification, ThreadItem, Turn, TurnStatus};
use octopus_protocol::models::MessagePhase;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::AppServerEvent;

type TurnKey = (String, String);

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct CompletedMessage {
    id: String,
    phase: Option<MessagePhase>,
    text_digest: String,
}

type Messages = Vec<CompletedMessage>;

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(tag = "outcome", rename_all = "snake_case", deny_unknown_fields)]
enum DisplayOutcome {
    Completed {
        status: TurnStatus,
        messages: Messages,
    },
    Refused {
        reason: String,
    },
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(crate) struct AnswerDisplayReceipt {
    thread_id: String,
    turn_id: String,
    display: DisplayOutcome,
}

impl CompletedMessage {
    fn new(id: &str, text: &str, phase: &Option<MessagePhase>) -> Self {
        Self {
            id: id.to_owned(),
            phase: phase.clone(),
            text_digest: blake3::hash(text.as_bytes()).to_hex().to_string(),
        }
    }
}

fn held_message(item: &ThreadItem) -> Option<(&str, &str, &Option<MessagePhase>)> {
    let ThreadItem::AgentMessage {
        id,
        text,
        phase,
        delivery: None,
        ..
    } = item
    else {
        return None;
    };
    if text.is_empty()
        || matches!(
            phase,
            Some(MessagePhase::PartialAnswer | MessagePhase::Commentary)
        )
    {
        return None;
    }
    Some((id, text, phase))
}

fn receipt_path(root: &Path, thread: &str, turn: &str) -> PathBuf {
    let thread = blake3::hash(thread.as_bytes()).to_hex();
    let turn = blake3::hash(turn.as_bytes()).to_hex();
    root.join(format!("{thread}-{turn}.json"))
}

pub(crate) struct AnswerDisplayRecorder {
    root: PathBuf,
    turns: BTreeMap<TurnKey, Messages>,
    active: watch::Sender<BTreeSet<TurnKey>>,
}

#[derive(Clone)]
pub(crate) struct AnswerDisplayReader {
    root: PathBuf,
    active: watch::Receiver<BTreeSet<TurnKey>>,
}

impl AnswerDisplayRecorder {
    pub(crate) fn new(root: PathBuf) -> (Self, AnswerDisplayReader) {
        let (active, receiver) = watch::channel(BTreeSet::new());
        let reader = AnswerDisplayReader {
            root: root.clone(),
            active: receiver,
        };
        (
            Self {
                root,
                turns: BTreeMap::new(),
                active,
            },
            reader,
        )
    }

    pub(crate) fn observe(&mut self, event: &AppServerEvent) -> io::Result<()> {
        use ServerNotification::*;
        match event {
            AppServerEvent::ServerNotification(TurnStarted(n)) => {
                let key = (n.thread_id.clone(), n.turn.id.clone());
                if self.turns.contains_key(&key) {
                    return self.refuse(key, "Codex repeated the start of an open turn".into());
                }
                self.turns.insert(key.clone(), Messages::new());
                self.active.send_modify(|active| {
                    active.insert(key);
                });
            }
            AppServerEvent::ServerNotification(ItemCompleted(n)) => {
                if let Some((id, text, phase)) = held_message(&n.item)
                    && let Some(messages) = self
                        .turns
                        .get_mut(&(n.thread_id.clone(), n.turn_id.clone()))
                {
                    messages.push(CompletedMessage::new(id, text, phase));
                }
            }
            AppServerEvent::ServerNotification(TurnModerationMetadata(n)) => {
                if let Err(error) = crate::handler::require_displayable_answer(n) {
                    return self
                        .refuse((n.thread_id.clone(), n.turn_id.clone()), error.to_string());
                }
            }
            AppServerEvent::UnknownServerNotification { notification, .. }
                if matches!(
                    notification.method.as_str(),
                    "turn/started"
                        | "item/started"
                        | "item/completed"
                        | "turn/moderationMetadata"
                        | "turn/completed"
                ) =>
            {
                let params = notification.params.as_ref();
                let thread = params.and_then(|p| p["threadId"].as_str());
                let turn = params.and_then(|p| {
                    p["turnId"]
                        .as_str()
                        .or_else(|| p.pointer("/turn/id")?.as_str())
                });
                let reason = format!(
                    "Codex returned unreadable {} display evidence",
                    notification.method
                );
                if let (Some(thread), Some(turn)) = (thread, turn) {
                    return self.refuse((thread.into(), turn.into()), reason);
                }
                let affected: Vec<_> = self
                    .turns
                    .keys()
                    .filter(|(thread_id, turn_id)| {
                        thread.is_none_or(|id| id == thread_id)
                            && turn.is_none_or(|id| id == turn_id)
                    })
                    .cloned()
                    .collect();
                for key in affected {
                    self.refuse(key, reason.clone())?;
                }
            }
            AppServerEvent::ServerNotification(TurnCompleted(n)) => {
                let key = (n.thread_id.clone(), n.turn.id.clone());
                if let Some(messages) = self.turns.remove(&key) {
                    return self.finish(
                        key,
                        DisplayOutcome::Completed {
                            status: n.turn.status.clone(),
                            messages,
                        },
                    );
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn refuse(&mut self, key: TurnKey, reason: String) -> io::Result<()> {
        self.turns.remove(&key);
        self.finish(key, DisplayOutcome::Refused { reason })
    }

    fn finish(&mut self, key: TurnKey, display: DisplayOutcome) -> io::Result<()> {
        AnswerDisplayReceipt {
            thread_id: key.0.clone(),
            turn_id: key.1.clone(),
            display,
        }
        .persist(&self.root)?;
        self.active.send_modify(|open| {
            open.remove(&key);
        });
        Ok(())
    }
}

impl AnswerDisplayReceipt {
    fn persist(&self, root: &Path) -> io::Result<()> {
        std::fs::create_dir_all(root)?;
        let path = receipt_path(root, &self.thread_id, &self.turn_id);
        let mut temp = tempfile::NamedTempFile::new_in(root)?;
        serde_json::to_writer(&mut temp, self)?;
        temp.flush()?;
        temp.as_file().sync_all()?;
        match temp.persist_noclobber(&path) {
            Ok(_) => {}
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => {
                let existing: Self = serde_json::from_reader(std::fs::File::open(&path)?)?;
                if existing == *self || matches!(existing.display, DisplayOutcome::Refused { .. }) {
                    return Ok(());
                }
                if !matches!(self.display, DisplayOutcome::Refused { .. }) {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "conflicting Codex answer display receipts",
                    ));
                }
                error.file.persist(&path)?;
            }
            Err(error) => return Err(error.error),
        }
        octopus_file_storage::sync_directory_ordered(root)
    }
}

impl AnswerDisplayReader {
    pub(crate) async fn read(
        &self,
        thread: &str,
        turn: &Turn,
    ) -> Result<Option<AnswerDisplayReceipt>, String> {
        let key = (thread.to_owned(), turn.id.clone());
        let mut active = self.active.clone();
        if active.borrow().contains(&key) {
            tokio::time::timeout(
                Duration::from_secs(20),
                active.wait_for(|open| !open.contains(&key)),
            )
            .await
            .map_err(|_| {
                format!(
                    "Codex did not send terminal display evidence for turn '{}'",
                    turn.id
                )
            })?
            .map_err(|_| {
                format!(
                    "Codex disconnected before recording terminal display evidence for turn '{}'",
                    turn.id
                )
            })?;
        }
        let path = receipt_path(&self.root, thread, &turn.id);
        let file = match std::fs::File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("cannot read Codex answer display receipt: {error}")),
        };
        let receipt: AnswerDisplayReceipt = serde_json::from_reader(file)
            .map_err(|error| format!("invalid Codex answer display receipt: {error}"))?;
        if receipt.thread_id != thread
            || receipt.turn_id != turn.id
            || matches!(&receipt.display, DisplayOutcome::Completed { status, .. } if *status != turn.status)
        {
            return Err(format!(
                "Codex answer display receipt conflicts with terminal turn '{}'",
                turn.id
            ));
        }
        Ok(Some(receipt))
    }
}

pub(crate) fn require_recoverable_answer(
    turn: &Turn,
    receipt: Option<&AnswerDisplayReceipt>,
) -> Result<(), String> {
    if let Some(receipt) = receipt {
        return match &receipt.display {
            DisplayOutcome::Refused { reason } => Err(reason.clone()),
            DisplayOutcome::Completed { messages, .. } => {
                let stored: Messages = turn
                    .items
                    .iter()
                    .filter_map(held_message)
                    .map(|(id, text, phase)| CompletedMessage::new(id, text, phase))
                    .collect();
                if stored == *messages {
                    Ok(())
                } else {
                    Err(format!(
                        "Codex terminal answer differs from the observed items of turn '{}'",
                        turn.id
                    ))
                }
            }
        };
    }
    for item in &turn.items {
        if let Some((id, _, _)) = held_message(item)
            && !matches!(item, ThreadItem::AgentMessage { moderation: Some(decision), .. } if decision.display.is_some())
        {
            return Err(format!(
                "Codex transport lost the display decision for turn '{}', item '{id}'; its previous answer cannot be recovered",
                turn.id
            ));
        }
    }
    Ok(())
}
