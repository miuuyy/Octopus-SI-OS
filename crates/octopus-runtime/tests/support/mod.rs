use std::path::Path;
use std::sync::Arc;

use octopus_ledger::{GrantProjection, VerifierPackagePin};
use octopus_run_record::GrantEpoch;
use octopus_runtime::*;
use serde_json::json;

pub const INTERFACES: [&str; 2] = ["world_test", "world_client"];

struct FixtureGrant {
    allowed_interfaces: CapSet<InterfaceId>,
    mark_outcomes: CapSet<MarkId>,
}

impl RunGrantResolver for FixtureGrant {
    fn resolve_run_grant(&self, query: RunGrantQuery<'_>) -> Result<RunGrantResolution, String> {
        let grant = form_policy(
            ContextGrant {
                interfaces: CapSet::from_allowed(INTERFACES.map(InterfaceId::new)),
                mark_outcomes: self.mark_outcomes.clone(),
                ..Default::default()
            },
            &[PolicyLayer {
                interfaces: Some(self.allowed_interfaces.clone()),
                ..Default::default()
            }],
            &[PolicyLayer {
                interfaces: Some(CapSet::from_allowed(
                    query.authored_interfaces.iter().cloned(),
                )),
                ..Default::default()
            }],
            FormationPin::default(),
        );
        let projection = GrantProjection::from_formed(&grant);
        RunGrantResolution::new(grant, projection)
    }
}

struct FixtureVerifier;

impl VerifiedArtifactAdmission for FixtureVerifier {
    fn prepare_required_verified_artifact(
        &self,
        required: &RequiredVerifiedArtifact,
        input: VerificationInput,
    ) -> Result<Box<dyn PreparedVerification>, VerifiedArtifactError> {
        assert_eq!(required.artifact_label, input.artifact_label);
        Ok(Box::new(ReadyVerification::passed(
            Mark::passed_with_class(
                required.mark.clone(),
                input.checkpoint,
                input.run,
                input.epoch,
                MarkClass::Success,
                input.artifact,
                required.verifier.clone(),
                VerifierPackagePin {
                    descriptor_content: ContentHash::of_bytes(b"fixture verifier descriptor"),
                    script_content: ContentHash::of_bytes(b"fixture verifier script"),
                },
                json!({"passed": true}),
            ),
        )))
    }
}

pub fn fixture_runtime(
    dir: &Path,
    allowed_interfaces: &[&str],
    mark_outcomes: impl IntoIterator<Item = MarkId>,
) -> Runtime {
    let catalog = RuntimeInterfaceCatalog::from_classes(INTERFACES.map(|name| {
        (
            InterfaceId::new(name),
            InterfaceClass::new(
                InterfaceType::World,
                InterfaceRuntimeDisposition::ExternalReader,
            )
            .unwrap(),
        )
    }));
    let runtime = Runtime::open(RuntimeServices {
        interface_catalog: Arc::new(catalog),
    })
    .unwrap();
    runtime.set_run_records_dir(dir.to_path_buf());
    runtime.set_run_grant_resolver(Arc::new(FixtureGrant {
        allowed_interfaces: CapSet::from_allowed(
            allowed_interfaces
                .iter()
                .map(|name| InterfaceId::new(*name)),
        ),
        mark_outcomes: CapSet::from_allowed(mark_outcomes),
    }));
    runtime.set_verified_artifact_admission(Arc::new(FixtureVerifier));
    runtime
}

pub fn arrival(label: &str) -> InterfaceArtifactAdmission {
    InterfaceArtifactAdmission {
        run: RunId::new("r1"),
        checkpoint: Some(CheckpointId::new("c1")),
        epoch: GrantEpoch(0),
        interface: InterfaceId::new("world_test"),
        artifact: ArtifactRef {
            id: ArtifactId::new(label),
            content: ContentHash::of_bytes(label.as_bytes()),
        },
        artifact_label: label.into(),
        run_record_hash: None,
    }
}

pub fn proof_rows(observation: &Observation, label: &str, seq: u64, trace: &str) -> [Movement; 2] {
    let runtime = observation.invocation_metadata.runtime.as_ref().unwrap();
    let mark = &observation.admitted_mark_outcomes[0];
    let arrival = Movement {
        seq: Seq(seq),
        lamport: Lamport(seq + 1),
        recorded_at_unix_ms: seq + 1,
        trace: TraceId(trace.into()),
        kind: MovementKind::InterfaceArrival,
        from: Endpoint::Interface(runtime.interface.clone()),
        to: Endpoint::Interface(runtime.worker.clone()),
        artifact: Some(arrival(label).artifact),
        invocation_metadata: Some(observation.invocation_metadata.clone().into()),
    };
    let mark = Movement {
        seq: Seq(seq + 1),
        lamport: Lamport(seq + 2),
        recorded_at_unix_ms: seq + 2,
        kind: MovementKind::MarkOutcomeAdmitted(mark.name.clone()),
        invocation_metadata: Some(mark.clone().into()),
        ..arrival.clone()
    };
    [arrival, mark]
}
