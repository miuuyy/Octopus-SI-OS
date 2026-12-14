use super::*;

#[test]
fn managed_cli_import_resolves_the_declared_owner_and_checks_exact_bytes() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("interface");
    let owner = root.join("world_provider_codex/packages/bin");
    std::fs::create_dir_all(&owner).unwrap();
    std::fs::create_dir_all(root.join("world_provider_chatgpt/packages/bin")).unwrap();
    let binary = owner.join(BINARY);
    let bytes = b"managed provider executable";
    std::fs::write(&binary, bytes).unwrap();
    for name in RELEASE.legal.keys() {
        let upstream = Path::new(env!("CARGO_MANIFEST_DIR")).join("managed-cli/upstream");
        std::fs::copy(upstream.join(name), owner.join(name)).unwrap();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let helper_name = format!("codex-code-mode-host{}", std::env::consts::EXE_SUFFIX);
    let helper = owner.join(&helper_name);
    std::fs::copy(&binary, &helper).unwrap();
    let platform = platform_release().unwrap();
    let receipt = ManagedCliReceipt {
        windows_source: windows_source(),
        schema_version: 2,
        version: RELEASE.version.clone(),
        release_url: format!(
            "https://github.com/openai/codex/releases/tag/{}",
            RELEASE.tag
        ),
        archive_sha256: platform.archive_sha256.clone(),
        executable: BINARY.into(),
        executable_sha256: hex::encode(Sha256::digest(bytes)),
        executable_bytes: bytes.len() as u64,
        schema_baseline: RELEASE.tag.clone(),
        schemas: RELEASE.schemas.clone(),
        legal: RELEASE
            .legal
            .iter()
            .map(|(name, item)| (name.clone(), item.sha256.clone()))
            .collect(),
        companions: BTreeMap::from([(
            "codex-code-mode-host".into(),
            ManagedCliCompanion {
                archive_sha256: platform.companions["codex-code-mode-host"]
                    .archive_sha256
                    .clone(),
                executable: helper_name,
                executable_sha256: hex::encode(Sha256::digest(bytes)),
                executable_bytes: bytes.len() as u64,
                signing: None,
            },
        )]),
        signing: None,
    };
    let publish = |receipt: &ManagedCliReceipt| {
        std::fs::write(
            owner.join(MANAGED_CLI_RECEIPT),
            serde_json::to_vec(receipt).unwrap(),
        )
        .unwrap();
    };
    publish(&receipt);
    let import = ManagedCliImport {
        executable: format!("interface://world_provider_codex/packages/bin/{BINARY}"),
    };
    assert_eq!(
        import.resolve_in(&root).unwrap(),
        std::fs::canonicalize(&binary).unwrap()
    );
    let mut stale = receipt.clone();
    stale.version = "0.166.0".into();
    stale.release_url = "https://github.com/openai/codex/releases/tag/rust-v0.166.0".into();
    stale.schema_baseline = "rust-v0.166.0".into();
    let mut altered = receipt.clone();
    altered
        .schemas
        .insert("ClientRequest.json".into(), "b".repeat(64));
    let mut foreign = receipt.clone();
    foreign
        .companions
        .get_mut("codex-code-mode-host")
        .unwrap()
        .archive_sha256 = "c".repeat(64);
    for invalid in [stale, altered, foreign] {
        publish(&invalid);
        assert!(import.resolve_in(&root).is_err());
    }
    publish(&receipt);
    for reference in [
        "owner://packages/bin/codex",
        "interface://world_provider_codex/../outside/codex",
        "interface://world_provider_chatgpt/packages/bin/codex",
    ] {
        assert!(
            ManagedCliImport {
                executable: reference.into()
            }
            .resolve_in(&root)
            .is_err()
        );
    }
    std::fs::remove_file(&helper).unwrap();
    assert!(import.resolve_in(&root).is_err());
    std::fs::copy(&binary, &helper).unwrap();
    std::fs::write(&helper, b"corrupted companion").unwrap();
    assert!(import.resolve_in(&root).is_err());
    std::fs::copy(&binary, &helper).unwrap();
    std::fs::write(&binary, b"corrupted provider executable").unwrap();
    assert!(import.resolve_in(&root).is_err());
}
