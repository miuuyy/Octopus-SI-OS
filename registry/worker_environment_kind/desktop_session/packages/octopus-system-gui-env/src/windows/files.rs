use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use octopus_file_storage::windows as storage;
use serde::{Deserialize, Serialize};

use super::valid_hex;
use crate::config::{ENDPOINT, SECRET, SLOT};

const SECRET_LIMIT: u64 = 4096;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    schema_version: u32,
    host_generation: String,
    socket_path: PathBuf,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Credential {
    schema_version: u32,
    host_root_slot: String,
    host_generation: String,
    socket_path: PathBuf,
    auth_key: String,
}

pub(super) struct Connection {
    pub generation: String,
    pub endpoint: PathBuf,
    pub key: [u8; 32],
}

pub(super) fn private_dir(path: &Path) -> Result<(), String> {
    storage::verify_private_directory(path)
        .map_err(|error| format!("desktop private directory: {error}"))
}

fn read_private_file(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let file = storage::open_stable_reader(path).map_err(|error| error.to_string())?;
    storage::verify_private_file(&file).map_err(|error| error.to_string())?;
    read_bounded(file, limit)
}

fn read_host_file(path: &Path, limit: u64) -> Result<Vec<u8>, String> {
    let file = storage::open_stable_reader(path).map_err(|error| error.to_string())?;
    storage::verify_private_host_file(&file).map_err(|error| error.to_string())?;
    read_bounded(file, limit)
}

fn read_bounded(file: File, limit: u64) -> Result<Vec<u8>, String> {
    if storage::links(&file).map_err(|error| error.to_string())? != 1 {
        return Err("desktop private file has more than one link".into());
    }
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > limit {
        return Err("desktop private record exceeds its byte limit".into());
    }
    Ok(bytes)
}

fn publish(path: &Path, bytes: &[u8], replace: bool) -> Result<(), String> {
    let root = path
        .parent()
        .ok_or("desktop private record has no parent")?;
    private_dir(root)?;
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| "desktop private publication identity unavailable")?;
    let temp = root.join(format!(".desktop-{}.tmp", hex::encode(nonce)));
    let mut file = storage::create_private_file(&temp).map_err(|error| error.to_string())?;
    let write = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let result = write.and_then(|_| storage::rename(&temp, path, replace));
    if let Err(error) = result {
        let _ = storage::remove_file(&temp);
        return Err(format!("desktop private publication failed: {error}"));
    }
    octopus_file_storage::sync_directory_all(root).map_err(|error| error.to_string())
}

pub(crate) fn read_record_bounded<T: for<'de> Deserialize<'de>>(
    path: &Path,
    limit: u64,
) -> Result<T, String> {
    private_dir(
        path.parent()
            .ok_or("desktop private record has no parent")?,
    )?;
    serde_json::from_slice(&read_private_file(path, limit)?).map_err(|error| error.to_string())
}

pub(crate) fn create_record_bounded<T: Serialize>(
    path: &Path,
    value: &T,
    limit: u64,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > limit {
        return Err("desktop private record exceeds its byte limit".into());
    }
    publish(path, &bytes, false)
}

pub(super) fn connection(path: &Path) -> Result<Connection, String> {
    let bytes = read_private_file(path, SECRET_LIMIT)?;
    let record: Credential =
        serde_json::from_slice(&bytes).map_err(|_| "malformed Windows desktop credential")?;
    if record.schema_version != 1
        || record.host_root_slot != SLOT
        || !valid_hex(&record.host_generation, 16)
        || storage::normalize(&record.socket_path).map_err(|error| error.to_string())?
            != record.socket_path
        || record.socket_path.file_name() != Some(std::ffi::OsStr::new(ENDPOINT))
    {
        return Err("Windows desktop credential has an invalid private endpoint".into());
    }
    let key = STANDARD
        .decode(&record.auth_key)
        .map_err(|_| "invalid desktop host key")?
        .try_into()
        .map_err(|_| "invalid desktop host key length")?;
    Ok(Connection {
        generation: record.host_generation,
        endpoint: record.socket_path,
        key,
    })
}

pub fn prepare_private_desktop_host(
    roots: &BTreeMap<String, PathBuf>,
) -> Result<BTreeMap<String, PathBuf>, String> {
    let interface = roots
        .get("activation_secrets_home")
        .ok_or("desktop door has no private interface root")?;
    private_dir(interface)?;
    let target = interface.join(SECRET);
    let directory = interface.join("secrets");
    let Some(host) = roots.get(SLOT) else {
        clear_credential(&directory, &target)?;
        return Ok(roots.clone());
    };
    storage::verify_private_host_directory(host).map_err(|error| error.to_string())?;
    let manifest_path = host.join("host.json");
    if !manifest_path
        .try_exists()
        .map_err(|error| error.to_string())?
    {
        clear_credential(&directory, &target)?;
        return Ok(roots.clone());
    }
    let manifest_bytes = read_host_file(&manifest_path, SECRET_LIMIT)?;
    let manifest: Manifest =
        serde_json::from_slice(&manifest_bytes).map_err(|_| "malformed desktop host manifest")?;
    let key = read_host_file(&host.join("auth.key"), 32)?;
    let endpoint = storage::normalize(host)
        .map_err(|error| error.to_string())?
        .join(ENDPOINT);
    if key.len() != 32
        || manifest.schema_version != 1
        || !valid_hex(&manifest.host_generation, 16)
        || manifest.socket_path.as_os_str() != endpoint.as_os_str()
        || read_host_file(&manifest_path, SECRET_LIMIT)? != manifest_bytes
    {
        return Err("Windows desktop host publication changed or has an invalid identity".into());
    }
    let bytes = serde_json::to_vec(&Credential {
        schema_version: 1,
        host_root_slot: SLOT.into(),
        host_generation: manifest.host_generation,
        socket_path: endpoint,
        auth_key: STANDARD.encode(key),
    })
    .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > SECRET_LIMIT {
        return Err("desktop private credential exceeds its bound".into());
    }
    match storage::create_private_directory(&directory) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => private_dir(&directory)?,
        Err(error) => return Err(error.to_string()),
    }
    if !target.try_exists().map_err(|error| error.to_string())?
        || read_private_file(&target, SECRET_LIMIT)? != bytes
    {
        publish(&target, &bytes, true)?;
    }
    Ok(roots.clone())
}

fn clear_credential(directory: &Path, target: &Path) -> Result<(), String> {
    if target.try_exists().map_err(|error| error.to_string())? {
        private_dir(directory)?;
        read_private_file(target, SECRET_LIMIT)?;
        storage::remove_file(target).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[test]
fn desktop_credential_uses_only_its_exact_file_grant() {
    use octopus_descriptors::ProcessAuthoritySpec;
    use octopus_interface_transport::process_authority::ProcessAuthoritySpecExecution;
    use std::{env, fs};

    const INPUT: &str = "OCTOPUS_TEST_DESKTOP_CREDENTIAL";
    if let Some(input) = env::var_os(INPUT) {
        let path = PathBuf::from(input);
        let parent = path.parent().unwrap();
        let denied = io::ErrorKind::PermissionDenied;
        assert_eq!(storage::open_directory(parent).unwrap_err().kind(), denied);
        let other = storage::open_regular(&parent.join("other"));
        assert_eq!(other.unwrap_err().kind(), denied);
        let writer = fs::OpenOptions::new().write(true).open(&path);
        assert_eq!(writer.unwrap_err().kind(), denied);
        assert!(read_record_bounded::<Credential>(&path, SECRET_LIMIT).is_err());
        let client = connection(&path).unwrap();
        assert_eq!(client.key, [17; 32]);
        assert_eq!(client.endpoint, parent.join(ENDPOINT));
        let contact = env::current_dir().unwrap().join(super::CONTACT);
        create_record_bounded(&contact, &client.generation, SECRET_LIMIT).unwrap();
        return;
    }

    let temp = tempfile::tempdir().unwrap();
    let root = storage::normalize(&temp.path().canonicalize().unwrap()).unwrap();
    let work = root.join("state");
    let private = root.join("private");
    let path = private.join(SECRET);
    let parent = path.parent().unwrap();
    for dir in [work.as_path(), private.as_path(), parent] {
        storage::create_private_directory(dir).unwrap();
    }
    storage::create_private_file(&parent.join("other")).unwrap();
    let record = Credential {
        schema_version: 1,
        host_root_slot: SLOT.into(),
        host_generation: "12".repeat(16),
        socket_path: parent.join(ENDPOINT),
        auth_key: STANDARD.encode([17u8; 32]),
    };
    serde_json::to_writer(storage::create_private_file(&path).unwrap(), &record).unwrap();
    let probe = root.join("probe.exe");
    fs::copy(env::current_exe().unwrap(), &probe).unwrap();
    let spec = ProcessAuthoritySpec {
        allow_local_ipc: true,
        ..Default::default()
    };
    let slots = BTreeMap::new();
    let vars = BTreeMap::new();
    let authority = spec
        .resolve(&root, &slots, &vars, [], [work.clone()], [], [path.clone()])
        .unwrap()
        .authority;
    let name = "windows::files::desktop_credential_uses_only_its_exact_file_grant";
    let args = ["--exact".into(), name.into(), "--nocapture".into()];
    let child = authority
        .prepare(probe.to_str().unwrap(), &args, &work, None, &root)
        .unwrap();
    let result = child
        .command()
        .current_dir(&work)
        .env_clear()
        .envs(&child.environment)
        .env(INPUT, &path)
        .output()
        .unwrap();
    assert!(result.status.success(), "{result:?}");
    let saved: String = read_record_bounded(&work.join(super::CONTACT), SECRET_LIMIT).unwrap();
    assert_eq!(saved, record.host_generation);
    storage::verify_private_file(&storage::open_regular(&path).unwrap()).unwrap();
}
