use super::*;

#[derive(Clone)]
pub(super) struct Link {
    before: ContentHash,
    after: ContentHash,
    result: u64,
}

pub(super) fn stamp(row: &Movement) -> Result<ContentHash, String> {
    serde_json::to_vec(row)
        .map(|bytes| ContentHash::of_bytes(&bytes))
        .map_err(|e| e.to_string())
}

pub(super) fn plain_link(
    reader: &mut impl CheckedRunEvidenceReader,
    edit: &CheckedRunTransition,
    after_hash: &str,
) -> Result<Option<Link>, String> {
    let owner = &edit.writer.owner;
    let prior = RunRecord::from_bytes(&edit.before).map_err(|e| e.to_string())?;
    let next = RunRecord::from_bytes(&edit.after).map_err(|e| e.to_string())?;
    let topology = |record: &RunRecord| -> Result<Option<BoundRunAuthoringTopology>, String> {
        record
            .interface_state
            .get(owner)
            .and_then(|s| s.get(RUN_AUTHORING_BINDING))
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()
            .map_err(|e| e.to_string())
    };
    let (Some(a), Some(b)) = (topology(&prior)?, topology(&next)?) else {
        return Ok(None);
    };
    if !capability_amendment::same_future_contract(&a, &b) {
        return Ok(None);
    }
    // Complete the same transition proof used by the general checked Run chain
    // before retaining an edge. Refusals and indeterminate writes are not links.
    input_artifacts::validate_input_transition(reader, edit)?;
    source_withdrawal::validate_evidence(reader, edit)?;
    rejected_final::validate_evidence(reader, edit)?;
    Ok(Some(Link {
        before: ContentHash::of_bytes(&edit.before),
        after: ContentHash::from_hex(after_hash).ok_or("writer lost target hash")?,
        result: edit.result.seq.0,
    }))
}

pub(super) struct Window {
    writers: Vec<CheckedRunWriter>,
    file: ledger_rows::LedgerFile,
    lower_bound: u64,
    earliest_source: u64,
    preimage: ContentHash,
    modified: Option<std::time::SystemTime>,
    next: u64,
    offset: u64,
    // None marks another writer; a mixed-writer interval uses the ordinary proof.
    rows: BTreeMap<u64, Option<ContentHash>>,
}

impl Window {
    fn refresh(
        &mut self,
        reader: &mut FileCheckedRunReader<'_>,
        provider: &InterfaceId,
    ) -> Result<bool, String> {
        let length = reader
            .reader
            .get_ref()
            .metadata()
            .map_err(|e| e.to_string())?
            .len();
        let remaining = length
            .checked_sub(self.offset)
            .ok_or("result-transit ledger shrank")?;
        reader
            .reader
            .seek(std::io::SeekFrom::Start(self.offset))
            .map_err(|e| e.to_string())?;
        let mut captured = std::io::Read::take(&mut reader.reader, remaining);
        while self.offset < length {
            let BoundedLedgerRow::Complete(row) =
                read_bounded_ledger_row(&mut captured, reader.evidence.max_control_frame_bytes)?
            else {
                return Ok(false);
            };
            let route = octopus_ledger::decode_durable_movement_route(&row, self.next as usize)
                .map_err(|e| e.to_string())?;
            if route.seq.0 != self.next {
                return Err("result-transit ledger has a sequence gap".into());
            }
            if let Some(writer) = self.writers.iter().find(|w|
                    route.kind == MovementKind::InterfaceOutbound && matches!((&route.from, &route.to), (Endpoint::Interface(a), Endpoint::Interface(b))
                        if (a == &w.source && b == &w.door) || (a == &w.door && b == &w.owner))) {
                self.rows.insert(self.next, (&writer.owner == provider).then(|| ContentHash::of_bytes(&row)));
                if self.rows.len() > 4096 { return Ok(false); }
            }
            self.next = self
                .next
                .checked_add(1)
                .ok_or("result-transit sequence overflow")?;
            self.offset += row.len() as u64;
        }
        Ok(true)
    }
}

pub(crate) fn checked_standing_result_advance(
    ctx: &InterfaceLiftContext,
    session: &ProviderHandoffSession,
    path: &Path,
    config: &RunAuthoringConfig,
    original: &RunRecord,
    before: &[u8],
    after: &[u8],
    source: u64,
) -> Result<Option<u64>, String> {
    if config.writer_run.is_none() || before == after {
        return Ok(None);
    }
    let declared = writer(config)?;
    let writers = declared_writer_closure(
        original,
        std::iter::once(declared)
            .chain(
                config
                    .checkpoints
                    .iter()
                    .filter_map(|c| c.owner_authoring.clone()),
            )
            .collect(),
    )?;
    let limits = ctx.required_host_io_limits()?;
    let evidence = CheckedRunEvidence {
        movements_path: &ctx.movements_path,
        ledger_index_path: &ctx.ledger_index_path,
        blobs_dir: &ctx.blobs_dir,
        max_control_frame_bytes: limits.max_control_frame_bytes,
        max_manifest_bytes: limits.max_manifest_bytes,
        max_payload_bytes: limits.max_payload_bytes,
    };
    let preimage = ContentHash::of_bytes(before);
    let rows = {
        let mut reader = FileCheckedRunReader::open(&evidence, None)?;
        let metadata = reader
            .reader
            .get_ref()
            .metadata()
            .map_err(|e| e.to_string())?;
        let modified = metadata.modified().ok();
        let mut cache = session
            .writer_call_generations
            .lock()
            .map_err(|_| "writer evidence lock poisoned")?;
        let slot = &mut cache.result_window;
        // Two later deliveries pinned to identical bytes may use the older (wider)
        // evidence interval. Every writer edge in it must still join the same chain.
        if slot.as_ref().is_none_or(|w| {
            w.writers != writers
                || w.file != reader.ledger
                || w.preimage != preimage
                || source < w.earliest_source
                || metadata.len() < w.offset
                || (metadata.len() == w.offset && modified != w.modified)
        }) {
            let first = concurrent_writer_evidence_start(
                &evidence, path, original, before, source, &writers,
            )?;
            reader = FileCheckedRunReader::open(&evidence, Some(first))?;
            *slot = Some(Window {
                writers,
                file: reader.ledger,
                lower_bound: first,
                earliest_source: source,
                preimage,
                modified,
                next: reader.next_seq,
                offset: reader.reader.stream_position().map_err(|e| e.to_string())?,
                rows: BTreeMap::new(),
            });
        }
        let window = slot.as_mut().expect("installed window");
        if !window.refresh(&mut reader, &config.provider_interface)? {
            *slot = None;
            return Ok(None);
        }
        window.modified = modified;
        window
            .rows
            .range((
                std::ops::Bound::Excluded(window.lower_bound),
                std::ops::Bound::Unbounded,
            ))
            .map(|(&seq, hash)| hash.map(|h| (seq, h)))
            .collect::<Option<Vec<_>>>()
    };
    let Some(rows) = rows else {
        return Ok(None);
    };
    if rows.len() < 2 || rows.len() % 2 != 0 || rows.len() > 2048 {
        return Ok(None);
    }
    with_history(ctx, &session.writer_history, config, |history| joined_tip(
        preimage,
        ContentHash::of_bytes(after),
        &rows,
        &history.result_links,
        &history.row_hashes,
    ))
}

fn joined_tip(
    mut cursor: ContentHash,
    target: ContentHash,
    rows: &[(u64, ContentHash)],
    links: &BTreeMap<u64, Link>,
    stamps: &BTreeMap<u64, ContentHash>,
) -> Option<u64> {
    if rows.is_empty() || rows.len() % 2 != 0 {
        return None;
    }
    let mut seen = BTreeSet::new();
    let mut tip = None;
    for pair in rows.chunks_exact(2) {
        let [(c, c_hash), (r, r_hash)] = pair else {
            unreachable!()
        };
        let Some(link) = links.get(c) else {
            return None;
        };
        if !seen.insert(cursor)
            || link.before != cursor
            || link.result != *r
            || stamps.get(c) != Some(c_hash)
            || stamps.get(r) != Some(r_hash)
        {
            return None;
        }
        cursor = link.after;
        tip = Some(*c);
    }
    tip.filter(|_| cursor == target && !seen.contains(&cursor))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_result_transit_requires_every_canonical_receipt_and_a_single_joined_path() {
        let hash = |i| ContentHash::of_bytes(&[i]);
        let rows: Vec<_> = (1..=4).map(|i| (i as u64, hash(i))).collect();
        let stamps = rows.iter().copied().collect();
        let mut links = BTreeMap::from([
            (
                1,
                Link {
                    before: hash(10),
                    after: hash(11),
                    result: 2,
                },
            ),
            (
                3,
                Link {
                    before: hash(11),
                    after: hash(12),
                    result: 4,
                },
            ),
        ]);
        assert_eq!(
            joined_tip(hash(10), hash(12), &rows, &links, &stamps),
            Some(3)
        );
        assert_eq!(
            joined_tip(hash(10), hash(12), &rows[2..], &links, &stamps),
            None
        );
        let mut changed = rows.clone();
        changed[1].1 = hash(99);
        assert_eq!(
            joined_tip(hash(10), hash(12), &changed, &links, &stamps),
            None
        );
        changed = rows.clone();
        changed.swap(0, 2);
        assert_eq!(
            joined_tip(hash(10), hash(12), &changed, &links, &stamps),
            None
        );
        links.get_mut(&3).unwrap().after = hash(10);
        assert_eq!(joined_tip(hash(10), hash(10), &rows, &links, &stamps), None);
    }
}
