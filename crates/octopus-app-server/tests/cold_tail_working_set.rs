//! A separate one-test binary so no other test's allocations enter this measurement.
use octopus_app_server::recover_durable_checkpoint_outbound_tail;
use octopus_descriptors::{ArtifactId, CheckpointId, EeId, InterfaceId};
use octopus_interfaces::{
    CheckpointAdmissionMetadata, CheckpointBindingPolicySnapshot, GrantProjection,
    InvocationMetadata, RuntimeInvocationMetadata,
};
use octopus_ledger::{
    ArtifactRef, ContentHash, Endpoint, InMemoryLog, Lamport, Movement, MovementKind, Seq, TraceId,
};
use octopus_runtime::{AuthoredInterfaceBinding, RunId};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

struct CountingAllocator;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
#[global_allocator]
static ALLOC: CountingAllocator = CountingAllocator;

// SAFETY: every allocation and deallocation is forwarded unchanged to System.
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(layout) };
        if !p.is_null() {
            PEAK.fetch_max(
                LIVE.fetch_add(layout.size(), Relaxed) + layout.size(),
                Relaxed,
            );
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(p, layout) };
    }
}

#[test]
fn cold_tail_does_not_duplicate_the_already_projected_grant_corpus() {
    const ROWS: usize = 512;
    const FIELD: usize = 8 * 1024;
    let source = InterfaceId::new("source");
    let worker = InterfaceId::new("worker");
    let target = InterfaceId::new("target");
    let rows = (0..ROWS)
        .map(|i| {
            let routes = if i + 1 == ROWS {
                vec![target.clone()]
            } else {
                Vec::new()
            };
            let metadata = InvocationMetadata::new(GrantProjection {
                tools: vec!["x".repeat(FIELD)],
                interfaces: routes.iter().map(|id| id.as_str().to_owned()).collect(),
                ..Default::default()
            })
            .with_runtime(RuntimeInvocationMetadata {
                run: RunId::new("run"),
                ee: EeId::new("ee"),
                worker: worker.clone(),
                checkpoint: CheckpointId::new("route"),
                interface: source.clone(),
                epoch: 0,
                run_record_hash: None,
            })
            .with_outbound_interface_bindings(routes.clone())
            .with_checkpoint_binding_policy(CheckpointBindingPolicySnapshot {
                inbound: AuthoredInterfaceBinding::all(source.clone()),
                outbound: routes
                    .into_iter()
                    .map(AuthoredInterfaceBinding::all)
                    .collect(),
            })
            .with_checkpoint_admission(CheckpointAdmissionMetadata {
                artifact_label: "result".into(),
                required_artifact_labels: vec![],
                complete: true,
            });
            Movement {
                seq: Seq(i as u64),
                lamport: Lamport(i as u64 + 1),
                recorded_at_unix_ms: 0,
                trace: TraceId("tail".into()),
                kind: MovementKind::InterfaceArrival,
                from: Endpoint::Interface(source.clone()),
                to: Endpoint::Interface(worker.clone()),
                artifact: Some(ArtifactRef {
                    id: ArtifactId::new(format!("result:{i}")),
                    content: ContentHash::of_bytes(&i.to_le_bytes()),
                }),
                invocation_metadata: Some(metadata.into()),
            }
        })
        .collect::<Vec<_>>();
    let mut sink = InMemoryLog::new();
    let before = LIVE.load(Relaxed);
    PEAK.store(before, Relaxed);
    let out = recover_durable_checkpoint_outbound_tail(&mut sink, &rows).unwrap();
    let peak = PEAK.load(Relaxed) - before;
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].to, Endpoint::Interface(target));
    assert_eq!(out[0].artifact, rows.last().unwrap().artifact);
    eprintln!("additional recovery peak: {peak} B");
    // A generous ceiling below even one extra copy of the input strings;
    // allows for grouping/mark indexes, cloned keys and the real missing row.
    assert!(
        peak < ROWS * FIELD / 2,
        "recovery requested {peak} extra bytes"
    );
}
