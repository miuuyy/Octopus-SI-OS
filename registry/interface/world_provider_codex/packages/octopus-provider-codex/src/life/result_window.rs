use super::*;
use octopus_ledger_index::IndexedMovementRowRange;
use std::io::{BufReader, Read, Seek, SeekFrom};

#[derive(Default)]
pub(crate) struct ResultWindow {
    // The authoritative append-only ledger, not the SQLite negative space, covers this interval.
    owner: Option<(RunId, InterfaceId)>,
    file: Option<std::fs::File>,
    length: u64,
    modified: Option<std::time::SystemTime>,
    floor: u64,
    next: u64,
    offset: u64,
    sources: std::collections::BTreeMap<u64, u64>,
    rows: std::collections::VecDeque<(IndexedMovementRowRange, ArtifactRef, Option<String>)>,
}

impl ResultWindow {
    pub fn remember_source(&mut self, seq: u64, owner: u64) {
        if seq > self.floor && seq < self.next {
            self.sources.insert(seq, owner);
        }
    }

    pub fn candidates(
        &mut self,
        ctx: &InterfaceLiftContext,
        run: &RunId,
        source: u64,
        file: &mut std::fs::File,
        length: u64,
        limit: u64,
        decoder: &DurableMovementDecoder,
        start: (u64, u64),
        labels: &BTreeSet<&str>,
    ) -> Result<Option<Vec<(IndexedMovementRowRange, ArtifactRef)>>, String> {
        let metadata = file.metadata().map_err(|e| e.to_string())?;
        let modified = metadata.modified().ok();
        #[cfg(unix)]
        let same_file = {
            use std::os::unix::fs::MetadataExt;
            self.file
                .as_ref()
                .and_then(|f| f.metadata().ok())
                .is_some_and(|m| m.dev() == metadata.dev() && m.ino() == metadata.ino())
        };
        #[cfg(windows)]
        let same_file = {
            use octopus_file_storage::windows::identity;
            let previous = self.file.as_ref().map(identity).transpose().map_err(|e| e.to_string())?;
            previous == Some(identity(file).map_err(|e| e.to_string())?)
        };
        #[cfg(not(any(unix, windows)))]
        let same_file = false;
        if !same_file
            || self.owner.as_ref() != Some(&(run.clone(), ctx.interface.clone()))
            || source < self.floor
            || length < self.length
            || (length == self.length && self.modified != modified)
        {
            *self = Self {
                owner: Some((run.clone(), ctx.interface.clone())),
                file: Some(file.try_clone().map_err(|e| e.to_string())?),
                floor: start.1,
                next: start.1,
                offset: start.0,
                ..Self::default()
            };
        }
        self.length = length;
        self.modified = modified;
        file.seek(SeekFrom::Start(self.offset))
            .map_err(|e| e.to_string())?;
        let mut reader = BufReader::new(
            file.take(
                length
                    .checked_sub(self.offset)
                    .ok_or("native receipt ledger shrank")?,
            ),
        );
        loop {
            let row = match read_bounded_arbitration_row(&mut reader, limit)? {
                ArbitrationLedgerRow::Complete(row) => row,
                ArbitrationLedgerRow::Partial(_) => return Ok(None),
                ArbitrationLedgerRow::Eof if self.offset == length => break,
                ArbitrationLedgerRow::Eof => {
                    return Err("native receipt ledger lost its captured boundary".into());
                }
            };
            let end = self
                .offset
                .checked_add(row.len() as u64)
                .ok_or("native receipt offset overflow")?;
            let line = usize::try_from(self.next).map_err(|_| "native receipt line overflow")?;
            let route = octopus_ledger::decode_durable_movement_route(&row, line)
                .map_err(|e| e.to_string())?;
            if route.seq.0 != self.next {
                return Err("native receipt ledger is not contiguous".into());
            }
            if route.kind == MovementKind::InterfaceArrival
                && route.from == Endpoint::Interface(ctx.interface.clone())
            {
                let movement = decoder.decode(&row, line).map_err(|e| e.to_string())?;
                if let Some(reference) = movement.artifact.as_ref()
                    && movement_is_artifact_admission(ctx, run, reference, &movement)
                {
                    let label = movement
                        .invocation_metadata
                        .as_ref()
                        .and_then(|m| m.invocation())
                        .and_then(|m| m.checkpoint_admission.as_ref())
                        .map(|a| &a.artifact_label)
                        .filter(|label| {
                            reference.id.as_str()
                                == format!("{label}:{}", reference.content.to_hex())
                        })
                        .cloned();
                    self.rows.push_back((
                        IndexedMovementRowRange {
                            seq: self.next,
                            start_offset: self.offset,
                            end_offset: end,
                        },
                        reference.clone(),
                        label,
                    ));
                    if self.rows.len() > 4096 {
                        self.floor = self.rows.pop_front().unwrap().0.seq;
                        self.sources.remove(&self.floor);
                    }
                }
            }
            self.next = self
                .next
                .checked_add(1)
                .ok_or("native receipt sequence overflow")?;
            self.offset = end;
        }
        if source < self.floor {
            return Ok(None);
        }
        Ok(Some(
            self.rows
                .iter()
                .filter(|(r, _, label)| {
                    r.seq > source
                        && self.sources.get(&r.seq).is_none_or(|s| *s == source)
                        && label.as_ref().is_none_or(|l| labels.contains(l.as_str()))
                })
                .map(|(r, reference, _)| (*r, reference.clone()))
                .collect(),
        ))
    }
}
