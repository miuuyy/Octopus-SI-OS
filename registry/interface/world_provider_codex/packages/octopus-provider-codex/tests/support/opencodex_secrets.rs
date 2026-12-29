use super::*;

#[test]
fn opencodex_google_safety_settings_cross_the_descriptor_boundary() {
    let mut descriptor: InterfaceDescriptor = serde_json::from_str(include_str!(
        "../../../../../world_provider_gemini/interface.json"
    ))
    .unwrap();
    let declared = descriptor_config(&descriptor).unwrap().unwrap();
    let options = serde_json::to_value(&declared.options).unwrap();
    assert_eq!(options["show_thinking_summary"], serde_json::json!(true));
    let settings = options["google_safety_settings"].as_array().unwrap();
    assert_eq!(settings.len(), 5);
    assert!(settings.iter().all(|setting| setting["threshold"] == "OFF"));
    let vertex: InterfaceDescriptor = serde_json::from_str(include_str!(
        "../../../../../world_provider_vertex/interface.json"
    ))
    .unwrap();
    assert_eq!(
        descriptor_config(&vertex).unwrap().unwrap().options.show_thinking_summary,
        Some(true)
    );
    let mut non_google: InterfaceDescriptor = serde_json::from_str(include_str!(
        "../../../../../world_provider_openai/interface.json"
    ))
    .unwrap();
    non_google
        .interface_driver_config
        .as_mut()
        .unwrap()
        .private_config
        .get_mut("opencodex")
        .unwrap()["options"]["show_thinking_summary"] = serde_json::json!(true);
    assert!(descriptor_config(&non_google).unwrap_err().contains("google adapter"));
    let config = descriptor
        .interface_driver_config
        .as_mut()
        .unwrap()
        .private_config
        .get_mut("opencodex")
        .unwrap();
    config["options"]["google_safety_settings"][1] = settings[0].clone();
    assert!(descriptor_config(&descriptor).unwrap_err().contains("unique"));
}

#[test]
fn opencodex_configuration_selects_the_bridge_at_the_toml_root() {
    let root = tempfile::tempdir().unwrap();
    let descriptor: InterfaceDescriptor = serde_json::from_str(include_str!(
        "../../../../../world_provider_openrouter/interface.json"
    ))
    .unwrap();
    let declared = descriptor_config(&descriptor).unwrap().unwrap();
    let home = build_curated_opencodex_home(
        root.path(),
        "http://127.0.0.1:12345/v1",
        declared.model_catalog.as_ref(),
        declared.native_stream_max_retries,
    )
    .unwrap();
    let encoded = std::fs::read_to_string(home.join("config.toml")).unwrap();
    let config: toml::Value = toml::from_str(&encoded).unwrap();
    assert_eq!(config["model_provider"].as_str(), Some("octopus_opencodex"));
    assert!(config.get("model_context_window").is_none());
    assert!(config.get("model_auto_compact_token_limit").is_none());
    assert!(
        !config["agents"]
            .as_table()
            .unwrap()
            .contains_key("model_provider")
    );
    let provider = &config["model_providers"]["octopus_opencodex"];
    assert_eq!(
        provider["base_url"].as_str(),
        Some("http://127.0.0.1:12345/v1")
    );
    assert_eq!(provider["requires_openai_auth"].as_bool(), Some(false));
    assert_eq!(provider["request_max_retries"].as_integer(), Some(4));
    assert_eq!(provider["stream_max_retries"].as_integer(), Some(5));
    assert_eq!(config["features"]["shell_tool"].as_bool(), Some(false));
    let catalog: ModelsResponse = serde_json::from_slice(
        &std::fs::read(config["model_catalog_json"].as_str().unwrap()).unwrap(),
    )
    .unwrap();
    assert_eq!(catalog, declared.model_catalog.unwrap());
    let sonnet = catalog
        .models
        .iter()
        .find(|model| model.slug == "anthropic/claude-sonnet-5")
        .unwrap();
    assert_eq!(sonnet.context_window, Some(500000));
    assert_eq!(sonnet.max_context_window, Some(1000000));
    assert!(!sonnet.used_fallback_model_metadata);
}

#[test]
fn opencodex_reads_the_interface_local_store_for_owner_and_task_interfaces() {
    let root = tempfile::tempdir().unwrap();
    let owner = root.path().join("world_provider_openrouter");
    let scope = SecretScope::named("world_provider_openrouter").unwrap();
    let name = SecretName::new("OPENROUTER_API_KEY").unwrap();
    let store = SecretsManager::new_with_keyring_store(
        owner.clone(),
        SecretsBackendKind::Local,
        Arc::new(LocalFileKeyringStore::new(owner.join("secrets/keyring"))),
    );
    store
        .set(&scope, &name, "test-interface-private-key")
        .unwrap();
    let mut descriptor: InterfaceDescriptor = serde_json::from_str(include_str!(
        "../../../../../world_provider_openrouter/interface.json"
    ))
    .unwrap();
    let config = descriptor_config(&descriptor).unwrap().unwrap();
    let mut transport = descriptor
        .interface_driver_config
        .as_ref()
        .unwrap()
        .transport
        .clone()
        .unwrap();
    transport.auth_env_key = None;
    transport.auth_secret_ref =
        Some("secret://world_provider_openrouter/OPENROUTER_API_KEY".into());
    let (arrivals, _) = tokio::sync::mpsc::channel(1);
    let mut ctx = InterfaceLiftContext::unprivileged(
        descriptor.id.clone(),
        owner.clone(),
        None,
        owner.clone(),
        root.path().join("movements.jsonl"),
        root.path().join("blobs"),
        root.path().join("ledger-index.sqlite"),
        BTreeMap::from([("activation_secrets_home".into(), owner.clone())]),
        arrivals,
        Default::default(),
    );
    assert_eq!(
        resolve_api_key(&ctx, &descriptor, &transport, &config, &PrivateValues { owner: None })
            .unwrap()
            .as_deref(),
        Some("test-interface-private-key")
    );
    descriptor.id = octopus_descriptors::InterfaceId::new("world_provider_openrouter_task");
    ctx.root_slots.clear();
    ctx.root_slots
        .insert(PROVIDER_SECRET_OWNER_ROOT_SLOT.into(), owner.clone());
    assert_eq!(
        resolve_api_key(&ctx, &descriptor, &transport, &config, &PrivateValues { owner: None })
            .unwrap()
            .as_deref(),
        Some("test-interface-private-key")
    );
    let mut wrong_scope = transport.clone();
    wrong_scope.auth_secret_ref = Some("secret://world_provider_other/OPENROUTER_API_KEY".into());
    assert!(
        resolve_api_key(&ctx, &descriptor, &wrong_scope, &config, &PrivateValues { owner: None })
            .unwrap_err()
            .contains("scope must equal")
    );
    store.delete(&scope, &name).unwrap();
    assert!(
        resolve_api_key(&ctx, &descriptor, &transport, &config, &PrivateValues { owner: None })
            .unwrap_err()
            .contains("credential is missing")
    );
}

#[test]
fn opencodex_task_copy_reads_setup_values_from_its_credential_owner() {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let owner = root.path().join("world_provider_custom");
    #[cfg(windows)]
    octopus_file_storage::windows::create_private_directory(&owner).unwrap();
    #[cfg(unix)]
    std::fs::create_dir(&owner).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&owner, std::fs::Permissions::from_mode(0o700)).unwrap();
    let document = serde_json::json!({
        "schema_version": 1,
        "interface": "world_provider_custom",
        "values": {
            "OCTOPUS_PROVIDER_CUSTOM_API_KEY": "test-custom-key",
            "OCTOPUS_PROVIDER_CUSTOM_BASE_URL": "https://example.test/v1",
            "OCTOPUS_PROVIDER_CUSTOM_MODEL": "vendor/model-x"
        }
    });
    let environment = owner.join("environment.json");
    #[cfg(windows)]
    octopus_file_storage::windows::create_private_file(&environment).unwrap();
    std::fs::write(&environment, serde_json::to_vec(&document).unwrap()).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&environment, std::fs::Permissions::from_mode(0o600)).unwrap();
    let mut descriptor: InterfaceDescriptor = serde_json::from_str(include_str!(
        "../../../../../world_provider_custom/interface.json"
    ))
    .unwrap();
    descriptor.id = octopus_descriptors::InterfaceId::new("world_provider_custom_task");
    let config = descriptor_config(&descriptor).unwrap().unwrap();
    let transport = descriptor
        .interface_driver_config
        .as_ref()
        .unwrap()
        .transport
        .clone()
        .unwrap();
    let (arrivals, _) = tokio::sync::mpsc::channel(1);
    let task_dir = root.path().join("world_provider_custom_task");
    let ctx = InterfaceLiftContext::unprivileged(
        descriptor.id.clone(),
        task_dir.clone(),
        None,
        task_dir,
        root.path().join("movements.jsonl"),
        root.path().join("blobs"),
        root.path().join("ledger-index.sqlite"),
        BTreeMap::from([(PROVIDER_SECRET_OWNER_ROOT_SLOT.into(), owner.clone())]),
        arrivals,
        Default::default(),
    );
    let values = PrivateValues::resolve(&ctx, &descriptor, &transport, &config).unwrap();
    assert_eq!(
        resolve_model_aliases(&config, &mut vec!["custom-model".to_string()], "custom-model", &values).unwrap(),
        BTreeMap::from([("custom-model".to_string(), "vendor/model-x".to_string())])
    );
    assert_eq!(
        resolve_base_url(&transport, config.allow_private_network, &values).unwrap(),
        "https://example.test/v1"
    );
    assert_eq!(
        resolve_api_key(&ctx, &descriptor, &transport, &config, &values)
            .unwrap()
            .as_deref(),
        Some("test-custom-key")
    );
    #[cfg(windows)]
    std::fs::hard_link(&environment, root.path().join("other-owner.json")).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&environment, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert!(PrivateValues::resolve(&ctx, &descriptor, &transport, &config).is_err());
}

#[test]
fn opencodex_claude_cli_keeps_its_sign_in_inside_the_cli() {
    let descriptor: InterfaceDescriptor = serde_json::from_str(include_str!(
        "../../../../../world_provider_claude_cli/interface.json"
    ))
    .unwrap();
    let declared = descriptor_config(&descriptor).unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(&declared.adapter).unwrap(),
        "claude-cli"
    );
    assert_eq!(declared.bridge_env_names, ["HOME", "USER", "PATH", "LANG"]);
    let transport = descriptor
        .interface_driver_config
        .as_ref()
        .unwrap()
        .transport
        .as_ref()
        .unwrap();
    assert!(transport.auth_env_key.is_none() && transport.auth_secret_ref.is_none());
}

#[test]
fn opencodex_account_roots_stay_in_the_selected_home() {
    let root = tempfile::tempdir().unwrap();
    let mut descriptor: InterfaceDescriptor = serde_json::from_str(include_str!(
        "../../../../../world_provider_antigravity/interface.json"
    ))
    .unwrap();
    let config = descriptor_config(&descriptor).unwrap().unwrap();
    let owner = root
        .path()
        .join("interfaces")
        .join(&config.credential_owner_interface);
    let directory = owner.join("opencodex-account");
    std::fs::create_dir_all(&directory).unwrap();
    let expected = directory.canonicalize().unwrap();
    #[cfg(windows)]
    let expected = octopus_file_storage::windows::normalize(&expected).unwrap();
    let (arrivals, _) = tokio::sync::mpsc::channel(1);
    let mut ctx = InterfaceLiftContext::unprivileged(
        descriptor.id.clone(),
        owner.clone(),
        None,
        owner.clone(),
        root.path().join("movements"),
        root.path().join("blobs"),
        root.path().join("index"),
        BTreeMap::new(),
        arrivals,
        Default::default(),
    );
    assert_eq!(
        resolve_account(&ctx, &descriptor, &config)
            .unwrap()
            .unwrap()
            .directory,
        expected
    );
    descriptor.id = octopus_descriptors::InterfaceId::new("account_task");
    ctx.interface = descriptor.id.clone();
    ctx.var_dir = root.path().join("interfaces/account_task");
    ctx.root_slots.clear();
    assert!(
        resolve_account(&ctx, &descriptor, &config)
            .err()
            .unwrap()
            .contains("unbound root slot")
    );
    ctx.root_slots
        .insert(PROVIDER_ACCOUNT_ROOT_SLOT.into(), directory.clone());
    assert_eq!(
        resolve_account(&ctx, &descriptor, &config)
            .unwrap()
            .unwrap()
            .directory,
        expected
    );
    let other = root
        .path()
        .join("other/interfaces")
        .join(&config.credential_owner_interface)
        .join("opencodex-account");
    std::fs::create_dir_all(&other).unwrap();
    ctx.root_slots
        .insert(PROVIDER_ACCOUNT_ROOT_SLOT.into(), other);
    assert!(
        resolve_account(&ctx, &descriptor, &config)
            .err()
            .unwrap()
            .contains("selected Home")
    );
    ctx.root_slots
        .insert(PROVIDER_ACCOUNT_ROOT_SLOT.into(), directory.clone());
    std::fs::remove_dir(&directory).unwrap();
    assert!(
        resolve_account(&ctx, &descriptor, &config)
            .err()
            .unwrap()
            .contains("connect the provider first")
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&owner, &directory).unwrap();
        assert!(
            resolve_account(&ctx, &descriptor, &config)
                .err()
                .unwrap()
                .contains("regular owned directory")
        );
    }
    let driver = descriptor.interface_driver_config.as_mut().unwrap();
    driver.transport.as_mut().unwrap().auth_env_key =
        Some("OCTOPUS_MACHINE_CODEX_AUTH_FILE".into());
    assert!(
        descriptor_config(&descriptor)
            .err()
            .unwrap()
            .contains("only from its owned account store")
    );
}

#[test]
fn opencodex_interfaces_refuse_codex_hosted_web_search() {
    let mut descriptor: InterfaceDescriptor = serde_json::from_str(include_str!(
        "../../../../../world_provider_antigravity/interface.json"
    ))
    .unwrap();
    assert!(descriptor_config(&descriptor).unwrap().is_some());
    descriptor
        .interface_driver_config
        .as_mut()
        .unwrap()
        .private_config
        .insert("web_search".to_string(), serde_json::json!("live"));
    assert!(
        descriptor_config(&descriptor)
            .unwrap_err()
            .contains("serves no hosted search backend")
    );
}

#[test]
fn opencodex_vertex_authenticates_only_with_its_declared_credentials_file() {
    let mut descriptor: InterfaceDescriptor = serde_json::from_str(include_str!(
        "../../../../../world_provider_vertex/interface.json"
    ))
    .unwrap();
    let vertex = descriptor_config(&descriptor).unwrap().unwrap().vertex.unwrap();
    assert_eq!(
        (vertex.location.as_str(), vertex.project_env.as_str(), vertex.credentials_file_env.as_str()),
        ("us", "OCTOPUS_PROVIDER_VERTEX_PROJECT", "OCTOPUS_PROVIDER_VERTEX_CREDENTIALS_FILE")
    );
    let transport = descriptor
        .interface_driver_config
        .as_mut()
        .unwrap()
        .transport
        .as_mut()
        .unwrap();
    transport.auth_env_key = Some("OCTOPUS_PROVIDER_VERTEX_API_KEY".to_string());
    assert!(descriptor_config(&descriptor)
        .unwrap_err()
        .contains("cannot be combined"));
}

#[test]
fn opencode_go_static_and_setup_alias_are_independent() {
    let descriptor: InterfaceDescriptor = serde_json::from_str(include_str!(
        "../../../../../world_provider_opencode_go/interface.json"
    )).unwrap();
    let mut config = descriptor_config(&descriptor).unwrap().unwrap();
    assert_eq!(config.model_env.as_deref(), Some("OCTOPUS_PROVIDER_OPENCODE_GO_MODEL"));
    let key = "OCTOPUS_TEST_GO_SYNTHETIC_ALIAS";
    config.model_env = Some(key.into());
    let alias = "opencode-go-model";
    let all = ["hy4-flash", "glm-5.3-flash", "glm-5.3", "kimi-k3.1-pro", alias].map(String::from);
    let missing = PrivateValues { owner: Some(BTreeMap::new()) };
    let set = PrivateValues { owner: Some(BTreeMap::from([(key.into(), "custom-test".into())])) };
    for selected in &all[..4] {
        for values in [&missing, &set] {
            let mut models = all.to_vec();
            assert!(resolve_model_aliases(&config, &mut models, selected, values).unwrap().is_empty());
            assert_eq!(models, all[..4]);
        }
    }
    assert!(resolve_model_aliases(&config, &mut all.to_vec(), alias, &missing).is_err());
    let aliases = resolve_model_aliases(&config, &mut all.to_vec(), alias, &set).unwrap();
    assert_eq!(aliases, BTreeMap::from([(alias.into(), "custom-test".into())]));
    let efforts = declared_model_efforts(&config, &all, &aliases);
    assert_eq!(efforts["glm-5.3"], ["low", "high", "max"]);
    assert!(!efforts.contains_key(alias) && !efforts.contains_key("glm-5.4"));
}
