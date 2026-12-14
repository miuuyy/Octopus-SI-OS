use std::collections::BTreeMap;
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

fn read(path: &Path, limit: u64, host: bool) -> Result<Vec<u8>, String> {
    let file = storage::open_stable_reader(path).map_err(|error| error.to_string())?;
    if host {
        storage::verify_private_host_file(&file)
    } else {
        storage::verify_private_file(&file)
    }
    .map_err(|error| error.to_string())?;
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
    serde_json::from_slice(&read(path, limit, false)?).map_err(|error| error.to_string())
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
    let record: Credential = read_record_bounded(path, SECRET_LIMIT)?;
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
    let manifest_bytes = read(&manifest_path, SECRET_LIMIT, true)?;
    let manifest: Manifest =
        serde_json::from_slice(&manifest_bytes).map_err(|_| "malformed desktop host manifest")?;
    let key = read(&host.join("auth.key"), 32, true)?;
    let endpoint = storage::normalize(host)
        .map_err(|error| error.to_string())?
        .join(ENDPOINT);
    if key.len() != 32
        || manifest.schema_version != 1
        || !valid_hex(&manifest.host_generation, 16)
        || manifest.socket_path.as_os_str() != endpoint.as_os_str()
        || read(&manifest_path, SECRET_LIMIT, true)? != manifest_bytes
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
        || read(&target, SECRET_LIMIT, false)? != bytes
    {
        publish(&target, &bytes, true)?;
    }
    Ok(roots.clone())
}

fn clear_credential(directory: &Path, target: &Path) -> Result<(), String> {
    if target.try_exists().map_err(|error| error.to_string())? {
        private_dir(directory)?;
        read(target, SECRET_LIMIT, false)?;
        storage::remove_file(target).map_err(|error| error.to_string())?;
    }
    Ok(())
}
