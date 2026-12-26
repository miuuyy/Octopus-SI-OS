use super::*;
use octopus_descriptors::ArtifactId;
use octopus_interfaces::{GrantProjection, InterfaceArtifactFile, InvocationMetadata};
use octopus_ledger::ArtifactRef;
use serde_json::json;
use sha2::{Digest, Sha256};

fn invocation(root: &Path, kinds: &[String], args: &serde_json::Value) -> InterfaceInvocationEnvelope {
    let payload = serde_json::to_vec(args).unwrap();
    let content = ContentHash::of_bytes(&payload);
    InterfaceInvocationEnvelope {
        artifact: ArtifactRef { id:ArtifactId::new(format!("tool.call:{}", content.to_hex())), content },
        artifact_file:InterfaceArtifactFile::write(root.join("calls"), "tool.call", &payload).unwrap(),
        artifact_binding_payloads:vec![],
        metadata:Some(InvocationMetadata::new(GrantProjection { worker_environment_kinds:kinds.to_vec(), ..Default::default() })),
    }
}

#[test]
fn shared_publication_retains_native_order_and_original_effect_after_lost_result() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().canonicalize().unwrap();
    let kinds = vec!["system_room".into()];
    let roots = BTreeMap::from([("run_records_root".into(), root.clone())]);
    let effects = root.join("effects");
    let writer = root.join("writer.json");
    let target = root.join("target.json");
    std::fs::write(&writer, "writer before").unwrap();
    std::fs::write(&target, "target before").unwrap();
    let hash = |bytes: &[u8]| ContentHash::of_bytes(bytes).to_hex();
    let args = json!({"ordered":true,"writes":[
        {"path":writer,"content":"writer advanced","expected_before_content":"writer before","expected_before_hash":hash(b"writer before")},
        {"path":target,"content":"target after","expected_before_content":"target before","expected_before_hash":hash(b"target before")}
    ]});
    let input = invocation(&root, &kinds, &args);
    let directory = effects.join("ordered").join(input.artifact.content.to_hex());
    let apply = || execute(&input, &args, &kinds, &roots, &effects, 1 << 20);
    INTERRUPTION.with(|selected| selected.set(Some(Interruption::Published)));
    assert!(std::panic::catch_unwind(apply).is_err());
    assert!(!directory.join("0.receipt.json").exists());
    assert_eq!(std::fs::read(&writer).unwrap(), b"writer advanced");
    assert_eq!(std::fs::read(&target).unwrap(), b"target before");
    let later = publication::publish(&writer, "client-later", Some(&hex::encode(Sha256::digest(b"writer advanced"))), b"later writer").unwrap();
    assert_eq!(later.outcome, PublicationOutcome::Applied);
    assert_eq!(later.digest_algorithm, DigestAlgorithm::Sha256);
    let body = apply().unwrap();
    let first: Receipt = serde_json::from_slice(&std::fs::read(directory.join("0.receipt.json")).unwrap()).unwrap();
    let second: Receipt = serde_json::from_slice(&std::fs::read(directory.join("1.receipt.json")).unwrap()).unwrap();
    assert_eq!(first.publication.as_ref().unwrap().operation_id, publication_operation_id(&input, true, 0).unwrap());
    assert_eq!(first.publication.as_ref().unwrap().digest_algorithm, DigestAlgorithm::Blake3);
    assert_eq!(second.publication.as_ref().unwrap().operation_id, publication_operation_id(&input, true, 1).unwrap());
    assert!(body["writes"][0].get("publication").is_none());
    assert_eq!(std::fs::read(&writer).unwrap(), b"later writer");
    assert_eq!(std::fs::read(&target).unwrap(), b"target after");
    assert_eq!(apply().unwrap(), body);
    assert!(publication::ReadGuard::try_acquire(&[writer, target], &[]).is_ok());
}
