use super::{invalid, names, normalize, open_directory, open_regular, security};
use crate::publication::{
    self, COORDINATION_DIRECTORY, DigestAlgorithm, DirectoryMove, PublicationOutcome,
    PublicationReceipt, ReadGuard, WriteGuard,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::{Mutex, OnceLock};
use windows_sys::Win32::Foundation::{
    DUPLICATE_SAME_ACCESS, DuplicateHandle, HANDLE, HANDLE_FLAG_INHERIT, SetHandleInformation,
};
use windows_sys::Win32::Storage::FileSystem::{FILE_TYPE_PIPE, GetFileType};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::GetCurrentProcess;

const INHERITED: &str = "OCTOPUS_PRIVATE_PUBLICATION_TRANSPORT";
const HEADER_LIMIT: usize = 256 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq, Ord, PartialOrd)]
#[serde(deny_unknown_fields)]
pub struct AuthorizedFile {
    pub path: PathBuf,
    pub operation_id: String,
    pub max_bytes: u64,
    pub remove: bool,
    pub expected_after: Option<String>,
    pub expected_before: Option<String>,
    pub require_absent: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub directory_destination: Option<PathBuf>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
enum Request {
    Probe {
        path: PathBuf,
    },
    Preimage {
        path: PathBuf,
        limit: u64,
    },
    Begin {
        path: PathBuf,
        operation: String,
        create: bool,
        membership: bool,
    },
    Reconcile {
        operation: String,
    },
    Commit {
        operation: String,
        before: Option<String>,
        size: Option<u64>,
    },
    Close {
        operation: String,
    },
    RemoveEmpty {
        path: PathBuf,
        operation: String,
        destination: PathBuf,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
enum Response {
    Ok,
    Bytes(Option<u64>),
    Receipt(Option<PublicationReceipt>),
    Refused(String),
    Failed(String),
}

fn denied(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, message)
}

fn checked(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

struct Channel {
    input: File,
    output: File,
}

fn pipe() -> io::Result<(File, File)> {
    let mut read = null_mut();
    let mut write = null_mut();
    checked(unsafe { CreatePipe(&mut read, &mut write, null(), 0) })?;
    Ok(unsafe { (File::from_raw_handle(read), File::from_raw_handle(write)) })
}

fn inherited(value: &str) -> io::Result<File> {
    let raw = value.parse::<usize>().map_err(io::Error::other)? as HANDLE;
    if unsafe { GetFileType(raw) } != FILE_TYPE_PIPE {
        return Err(invalid("publication endpoint is not a pipe"));
    }
    checked(unsafe { SetHandleInformation(raw, HANDLE_FLAG_INHERIT, 0) })?;
    let process = unsafe { GetCurrentProcess() };
    let mut copy = null_mut();
    checked(unsafe {
        DuplicateHandle(
            process,
            raw,
            process,
            &mut copy,
            0,
            0,
            DUPLICATE_SAME_ACCESS,
        )
    })?;
    Ok(unsafe { File::from_raw_handle(copy) })
}

fn read_exact_bytes(reader: impl Read, size: u64) -> io::Result<Vec<u8>> {
    let mut result = Vec::new();
    reader.take(size).read_to_end(&mut result)?;
    if result.len() as u64 != size {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(result)
}

impl Channel {
    fn send<T: Serialize>(&mut self, message: &T) -> io::Result<()> {
        let json = serde_json::to_vec(message).map_err(io::Error::other)?;
        if json.len() > HEADER_LIMIT {
            return Err(invalid("publication header exceeds its bound"));
        }
        self.output.write_all(&(json.len() as u32).to_le_bytes())?;
        self.output.write_all(&json)
    }

    fn receive<T: serde::de::DeserializeOwned>(&mut self) -> io::Result<T> {
        let mut len = [0; 4];
        self.input.read_exact(&mut len)?;
        let len = u32::from_le_bytes(len);
        if len as usize > HEADER_LIMIT {
            return Err(invalid("publication header exceeds its bound"));
        }
        let data = read_exact_bytes(&self.input, len.into())?;
        serde_json::from_slice(&data).map_err(io::Error::other)
    }

    fn reply(&mut self) -> io::Result<Response> {
        match self.receive()? {
            Response::Refused(message) => Err(denied(&message)),
            Response::Failed(message) => Err(io::Error::other(message)),
            reply => Ok(reply),
        }
    }

    fn accept(&mut self, request: &Request) -> io::Result<()> {
        self.send(request)?;
        if matches!(self.reply()?, Response::Ok) {
            Ok(())
        } else {
            Err(invalid("unexpected publication acknowledgement"))
        }
    }
}

pub struct Endpoint {
    parent: Channel,
    child: Channel,
    session: Session,
}

impl Endpoint {
    pub fn new(authorized: Vec<AuthorizedFile>) -> io::Result<Self> {
        if security::restricted()? {
            return Err(denied("publication must be hosted by the authority owner"));
        }
        let session = Session::new(authorized)?;
        let (request_reader, request_writer) = pipe()?;
        let (reply_reader, reply_writer) = pipe()?;
        Ok(Self {
            parent: Channel {
                input: request_reader,
                output: reply_writer,
            },
            child: Channel {
                input: reply_reader,
                output: request_writer,
            },
            session,
        })
    }

    pub fn inherit(&self, handles: &mut Vec<HANDLE>) -> io::Result<()> {
        let input = self.child.input.as_raw_handle();
        let output = self.child.output.as_raw_handle();
        for handle in [input, output] {
            checked(unsafe {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)
            })?;
            handles.push(handle);
        }
        unsafe { std::env::set_var(INHERITED, format!("{}:{}", input as usize, output as usize)) };
        Ok(())
    }

    pub fn start(self) -> io::Result<()> {
        let Self {
            parent: mut channel,
            child,
            mut session,
        } = self;
        drop(child);
        unsafe { std::env::remove_var(INHERITED) };
        std::thread::Builder::new()
            .name("octopus-publication".into())
            .spawn(move || {
                while let Ok(request) = channel.receive::<Request>() {
                    if let Err(error) = session.process(request, &mut channel) {
                        let response = if error.kind() == io::ErrorKind::PermissionDenied {
                            Response::Refused(error.to_string())
                        } else {
                            Response::Failed(error.to_string())
                        };
                        if channel.send(&response).is_err() {
                            break;
                        }
                    }
                }
            })?;
        Ok(())
    }
}

struct Active {
    operation: String,
    guard: WriteGuard,
    create: bool,
}

struct Session {
    grants: BTreeMap<String, AuthorizedFile>,
    active: Option<Active>,
}

fn exact(path: &Path) -> io::Result<PathBuf> {
    let key = normalize(path)?;
    if key.file_name().is_none()
        || key.components().any(|part| {
            part.as_os_str()
                .eq_ignore_ascii_case(COORDINATION_DIRECTORY)
        })
        || key
            .file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case("publication.lock"))
            && key
                .parent()
                .and_then(Path::file_name)
                .is_some_and(|n| n.eq_ignore_ascii_case("state"))
    {
        return Err(denied("publication target is reserved"));
    }
    Ok(key)
}

fn check_existing_name(path: &Path) -> io::Result<()> {
    for existing in path.ancestors() {
        let file = match super::inspect(existing) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        if existing != path && !file.metadata()?.is_dir() {
            return Err(invalid("publication ancestor is not a directory"));
        }
        if super::final_path(&file)? != existing {
            return Err(denied("publication path aliases another name"));
        }
        return Ok(());
    }
    Err(denied("publication path has no local ancestor"))
}

fn canonical_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn bounded(limit: u64) -> io::Result<u64> {
    if limit == 0 || limit > u64::from(u32::MAX) {
        return Err(invalid("invalid publication byte limit"));
    }
    Ok(limit)
}

impl Session {
    fn new(authorized: Vec<AuthorizedFile>) -> io::Result<Self> {
        if authorized.is_empty() {
            return Err(denied("publication requires exact paths"));
        }
        let mut grants = BTreeMap::new();
        let mut paths = BTreeSet::new();
        for mut grant in authorized {
            grant.path = exact(&grant.path)?;
            check_existing_name(&grant.path)?;
            if !paths.insert(grant.path.as_os_str().to_string_lossy().to_uppercase()) {
                return Err(denied("repeated or aliased publication path"));
            }
            if let Some(dest) = &mut grant.directory_destination {
                *dest = exact(dest)?;
                check_existing_name(dest)?;
                if !paths.insert(dest.as_os_str().to_string_lossy().to_uppercase())
                    || !paths.insert(
                        dest.with_extension("json")
                            .as_os_str()
                            .to_string_lossy()
                            .to_uppercase(),
                    )
                {
                    return Err(denied("publication evidence overlaps another target"));
                }
                if !grant.remove || dest.starts_with(&grant.path) || grant.path.starts_with(&*dest)
                {
                    return Err(denied("invalid tombstone destination"));
                }
            }
            bounded(grant.max_bytes)?;
            if (grant.remove
                && (grant.expected_after.is_some()
                    || grant.require_absent
                    || grant.expected_before.is_some() == grant.directory_destination.is_some()))
                || (grant.require_absent && grant.expected_before.is_some())
                || [
                    grant.expected_after.as_deref(),
                    grant.expected_before.as_deref(),
                ]
                .into_iter()
                .flatten()
                .any(|hash| !canonical_hash(hash))
            {
                return Err(denied("invalid publication content restrictions"));
            }
            let operation = grant.operation_id.clone();
            if operation.is_empty()
                || operation.len() > 256
                || operation.chars().any(char::is_control)
                || grants.insert(operation, grant).is_some()
            {
                return Err(denied("invalid or repeated publication operation"));
            }
        }
        Ok(Self {
            grants,
            active: None,
        })
    }

    fn grant(&self, path: &Path, operation: &str) -> io::Result<&AuthorizedFile> {
        let path = exact(path)?;
        self.grants
            .get(operation)
            .filter(|entry| entry.path == path)
            .ok_or_else(|| denied("publication is outside the exact invocation grant"))
    }

    fn allowed(&self, path: &Path) -> io::Result<&AuthorizedFile> {
        let path = exact(path)?;
        self.grants
            .values()
            .find(|entry| entry.path == path)
            .ok_or_else(|| denied("path outside the exact publication grant"))
    }

    fn preimage(&self, path: &Path, limit: u64) -> io::Result<Option<Vec<u8>>> {
        let grant = self.allowed(path)?;
        if grant.remove || grant.directory_destination.is_some() || limit > grant.max_bytes {
            return Err(denied("preimage outside the exact publication grant"));
        }
        check_existing_name(&grant.path)?;
        let guard = if self.active.as_ref().is_some_and(|active| {
            active.operation == grant.operation_id && active.guard.owns_target()
        }) {
            None
        } else {
            Some(ReadGuard::try_acquire(
                std::slice::from_ref(&grant.path),
                &[],
            )?)
        };
        let file = match open_regular(&grant.path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        if super::links(&file)? != 1 {
            return Err(denied("publication preimage has additional links"));
        }
        let size = file.metadata()?.len();
        if size > limit {
            return Err(invalid(
                "publication preimage exceeds the declared payload bound",
            ));
        }
        let version = super::change_time(&file)?;
        let data = read_exact_bytes(&file, size)?;
        if super::change_time(&file)? != version
            || file.metadata()?.len() != size
            || super::identity(&file)? != super::identity(&open_regular(&grant.path)?)?
        {
            return Err(invalid("publication preimage changed while being read"));
        }
        if let Some(guard) = guard {
            guard.verify()?;
        }
        Ok(Some(data))
    }

    fn begin(
        &mut self,
        path: &Path,
        operation: &str,
        create: bool,
        membership: bool,
    ) -> io::Result<()> {
        if self.active.is_some() {
            return Err(denied("publication already holds a target"));
        }
        let grant = self.grant(path, operation)?;
        if grant.directory_destination.is_some()
            || (grant.remove && create)
            || membership != (create || grant.remove)
            || (grant.require_absent && !create)
            || (grant.expected_before.is_some() && create)
        {
            return Err(denied(
                "publication ownership differs from the exact operation",
            ));
        }
        check_existing_name(&grant.path)?;
        let guard = if create {
            WriteGuard::acquire_creating_operation(&grant.path, operation)?
        } else {
            WriteGuard::acquire_operation(&grant.path, membership, operation)?
        };
        self.active = Some(Active {
            guard,
            operation: operation.to_owned(),
            create,
        });
        Ok(())
    }

    fn selected(&self, operation: &str) -> io::Result<(&Active, &AuthorizedFile)> {
        let active = self
            .active
            .as_ref()
            .filter(|a| a.operation == operation)
            .ok_or_else(|| denied("publication operation has no active ownership"))?;
        Ok((active, &self.grants[operation]))
    }

    fn process(&mut self, request: Request, channel: &mut Channel) -> io::Result<()> {
        match request {
            Request::Probe { path } => {
                self.allowed(&path)?;
                channel.send(&Response::Ok)
            }
            Request::Preimage { path, limit } => {
                let image = self.preimage(&path, limit)?;
                channel.send(&Response::Bytes(
                    image.as_ref().map(|data| data.len() as u64),
                ))?;
                if let Some(data) = image {
                    channel.output.write_all(&data)?;
                }
                Ok(())
            }
            Request::Begin {
                path,
                operation,
                create,
                membership,
            } => {
                self.begin(&path, &operation, create, membership)?;
                channel.send(&Response::Ok)
            }
            Request::Close { operation } => {
                self.selected(&operation)?;
                self.active = None;
                channel.send(&Response::Ok)
            }
            Request::Reconcile { operation } => {
                let (active, _) = self.selected(&operation)?;
                let receipt = active.guard.reconcile_operation(&operation)?;
                channel.send(&Response::Receipt(receipt))
            }
            Request::Commit {
                operation,
                before,
                size,
            } => {
                let (active, grant) = self.selected(&operation)?;
                if grant.remove != size.is_none()
                    || active.create != before.is_none()
                    || size.is_some_and(|n| n > grant.max_bytes)
                {
                    return Err(denied(
                        "publication does not match the authorized operation",
                    ));
                }
                if let Some(hash) = &before {
                    if !canonical_hash(hash)
                        || grant
                            .expected_before
                            .as_ref()
                            .is_some_and(|expected| expected != hash)
                    {
                        return Err(invalid("publication requires a canonical BLAKE3 preimage"));
                    }
                }
                check_existing_name(&grant.path)?;
                let receipt =
                    if let Some(len) = size {
                        channel.send(&Response::Ok)?;
                        let bytes = read_exact_bytes(&channel.input, len)?;
                        std::str::from_utf8(&bytes)
                            .map_err(|_| invalid("publication expects UTF-8 text"))?;
                        if grant.expected_after.as_ref().is_some_and(|expected| {
                            expected != blake3::hash(&bytes).to_hex().as_str()
                        }) {
                            return Err(denied("publication content differs from admitted bytes"));
                        }
                        active.guard.publish(
                            &operation,
                            before.as_deref(),
                            &bytes,
                            DigestAlgorithm::Blake3,
                        )?
                    } else {
                        active.guard.remove(
                            &operation,
                            before
                                .as_deref()
                                .ok_or_else(|| denied("missing removal preimage"))?,
                            DigestAlgorithm::Blake3,
                        )?
                    };
                channel.send(&Response::Receipt(Some(receipt)))
            }
            Request::RemoveEmpty {
                path,
                operation,
                destination,
            } => {
                if self.active.is_some() {
                    return Err(denied("another publication operation is active"));
                }
                let grant = self.grant(&path, &operation)?;
                remove_empty(grant, &destination)?;
                channel.send(&Response::Ok)
            }
        }
    }
}

fn remove_empty(grant: &AuthorizedFile, destination: &Path) -> io::Result<()> {
    let dest = exact(destination)?;
    if grant.directory_destination.as_ref() != Some(&dest) || !grant.remove {
        return Err(denied(
            "directory deletion is outside the exact publication grant",
        ));
    }
    check_existing_name(&grant.path)?;
    check_existing_name(&dest)?;
    let plan = dest.with_extension("json");
    check_existing_name(&plan)?;
    let movement: DirectoryMove = match open_regular(&plan) {
        Ok(file) => {
            if file.metadata()?.len() > grant.max_bytes {
                return Err(invalid("directory plan exceeds the payload limit"));
            }
            serde_json::from_reader(file.take(grant.max_bytes)).map_err(io::Error::other)?
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let directory = open_directory(&grant.path)?;
            if names(&directory, 2)?
                .iter()
                .any(|name| name != COORDINATION_DIRECTORY)
            {
                return Err(denied("directory contains ordinary entries"));
            }
            drop(directory);
            let expected = publication::snapshot_directory(&grant.path, DigestAlgorithm::Blake3)?;
            DirectoryMove {
                source: grant.path.clone(),
                destination: dest.clone(),
                expected,
            }
        }
        Err(e) => return Err(e),
    };
    if !movement.expected.entries.is_empty()
        || movement.source != grant.path
        || movement.destination != dest
        || movement.expected.digest_algorithm != DigestAlgorithm::Blake3
    {
        return Err(denied(
            "directory plan differs from authorized empty directory",
        ));
    }
    let json = serde_json::to_vec(&movement).map_err(io::Error::other)?;
    if json.len() as u64 > grant.max_bytes {
        return Err(invalid("directory plan exceeds the payload limit"));
    }
    let receipt = publication::publish(&plan, &grant.operation_id, None, &json)?;
    if receipt.outcome != PublicationOutcome::Applied || receipt.error.is_some() {
        return Err(invalid("could not establish directory retirement plan"));
    }
    let result =
        publication::publish_directory_moves(&grant.operation_id, std::slice::from_ref(&movement))?;
    let [proof] = result.receipts.as_slice() else {
        return Err(invalid("directory move has no exact publication receipt"));
    };
    if result.error.is_some()
        || proof.outcome != PublicationOutcome::Applied
        || proof.movement != movement
        || proof.operation_id != grant.operation_id
        || proof.index != 0
        || proof.error.is_some()
    {
        return Err(io::Error::other(
            result
                .error
                .or_else(|| proof.error.clone())
                .unwrap_or_else(|| "directory move was not applied".into()),
        ));
    }
    publication::reclaim_directory(&dest, proof, &movement.expected)
}

static CONNECTION: OnceLock<io::Result<Mutex<Channel>>> = OnceLock::new();

pub fn has_publication_broker() -> bool {
    CONNECTION.get().is_some() || std::env::var_os(INHERITED).is_some()
}

fn channel() -> io::Result<std::sync::MutexGuard<'static, Channel>> {
    CONNECTION
        .get_or_init(|| {
            if !security::restricted()? {
                return Err(denied("publication transport requires an AppContainer"));
            }
            let endpoints = std::env::var(INHERITED).map_err(io::Error::other)?;
            let (input, output) = endpoints
                .split_once(':')
                .ok_or_else(|| invalid("invalid inherited publication channel"))?;
            Ok(Mutex::new(Channel {
                input: inherited(input)?,
                output: inherited(output)?,
            }))
        })
        .as_ref()
        .map_err(|error| io::Error::new(error.kind(), error.to_string()))?
        .lock()
        .map_err(|_| invalid("publication connection was interrupted"))
}

pub fn is_delegated_publication_target(path: &Path) -> io::Result<bool> {
    if !has_publication_broker() {
        return Ok(false);
    }
    channel()?.accept(&Request::Probe { path: exact(path)? })?;
    Ok(true)
}

pub fn delegated_preimage(path: &Path, limit: u64) -> io::Result<Option<Vec<u8>>> {
    let mut connection = channel()?;
    connection.send(&Request::Preimage {
        path: exact(path)?,
        limit,
    })?;
    match connection.reply()? {
        Response::Bytes(None) => Ok(None),
        Response::Bytes(Some(size)) if size <= limit => {
            read_exact_bytes(&connection.input, size).map(Some)
        }
        _ => Err(invalid("invalid publication preimage reply")),
    }
}

pub fn delegated_remove_empty(path: &Path, operation: &str, destination: &Path) -> io::Result<()> {
    channel()?.accept(&Request::RemoveEmpty {
        path: exact(path)?,
        operation: operation.to_owned(),
        destination: exact(destination)?,
    })
}

pub(crate) struct RemoteGuard {
    path: PathBuf,
    operation: String,
}

impl RemoteGuard {
    pub(crate) fn acquire(
        path: &Path,
        operation: &str,
        create: bool,
        membership: bool,
    ) -> io::Result<Self> {
        let path = exact(path)?;
        channel()?.accept(&Request::Begin {
            path: path.clone(),
            operation: operation.to_owned(),
            create,
            membership,
        })?;
        Ok(Self {
            path,
            operation: operation.to_owned(),
        })
    }

    fn reply(&self, connection: &mut Channel) -> io::Result<Option<PublicationReceipt>> {
        let Response::Receipt(receipt) = connection.reply()? else {
            return Err(invalid("missing publication evidence"));
        };
        if let Some(receipt) = &receipt {
            if receipt.operation_id != self.operation
                || receipt.path != self.path
                || receipt.digest_algorithm != DigestAlgorithm::Blake3
                || (receipt.outcome == PublicationOutcome::Applied) != receipt.error.is_none()
            {
                return Err(invalid(
                    "publication receipt does not match the owned target",
                ));
            }
        }
        Ok(receipt)
    }

    pub(crate) fn reconcile(
        &self,
        operation: Option<&str>,
    ) -> io::Result<Option<PublicationReceipt>> {
        if operation.is_some_and(|id| self.operation != id) {
            return Err(denied("cannot reconcile another operation"));
        }
        let mut connection = channel()?;
        connection.send(&Request::Reconcile {
            operation: self.operation.clone(),
        })?;
        self.reply(&mut connection)
    }

    pub(crate) fn commit(
        &self,
        expected: &PublicationReceipt,
        bytes: Option<&[u8]>,
    ) -> io::Result<PublicationReceipt> {
        if expected.operation_id != self.operation
            || expected.digest_algorithm != DigestAlgorithm::Blake3
            || expected.path != self.path
        {
            return Err(denied(
                "cannot change the operation under publication ownership",
            ));
        }
        let mut connection = channel()?;
        let request = Request::Commit {
            operation: self.operation.clone(),
            before: expected.before_hash.clone(),
            size: bytes.map(|bytes| bytes.len() as u64),
        };
        let mut send = || -> io::Result<PublicationReceipt> {
            if let Some(bytes) = bytes {
                connection.accept(&request)?;
                connection.output.write_all(bytes)?;
            } else {
                connection.send(&request)?;
            }
            let receipt = self
                .reply(&mut connection)?
                .ok_or_else(|| invalid("publication returned no receipt"))?;
            if receipt.before_hash != expected.before_hash
                || receipt.after_hash != expected.after_hash
                || receipt.bytes != expected.bytes
            {
                return Err(invalid("publication proof differs from requested bytes"));
            }
            Ok(receipt)
        };
        send().map_err(|error| {
            if error.kind() == io::ErrorKind::PermissionDenied {
                error
            } else {
                io::Error::new(
                    error.kind(),
                    format!(
                        "publication '{}' requires reconciliation: {error}",
                        self.operation
                    ),
                )
            }
        })
    }
}

impl Drop for RemoteGuard {
    fn drop(&mut self) {
        if let Ok(mut connection) = channel() {
            let _ = connection.accept(&Request::Close {
                operation: self.operation.clone(),
            });
        }
    }
}

#[cfg(test)]
pub(crate) fn exercise_broker(root: &Path) -> io::Result<()> {
    let root = super::final_path(&open_directory(root)?)?;
    let path = root.join("delegated").join("document.txt");
    let operation = "one exact creation".to_owned();
    let data = b"first";
    let grant = AuthorizedFile {
        path: path.clone(),
        operation_id: operation.clone(),
        max_bytes: 1024,
        remove: false,
        expected_after: Some(blake3::hash(data).to_hex().to_string()),
        expected_before: None,
        require_absent: true,
        directory_destination: None,
    };
    let open = |grant: AuthorizedFile| -> io::Result<Channel> {
        let endpoint = Endpoint::new(vec![grant])?;
        let client = Channel {
            input: endpoint.child.input.try_clone()?,
            output: endpoint.child.output.try_clone()?,
        };
        endpoint.start()?;
        Ok(client)
    };
    let mut client = open(grant.clone())?;
    let foreign = path.with_file_name("foreign.txt");
    assert!(
        client
            .accept(&Request::Probe {
                path: foreign.clone()
            })
            .is_err()
    );
    let begin = Request::Begin {
        path: path.clone(),
        operation: operation.clone(),
        create: true,
        membership: true,
    };
    client.accept(&begin)?;
    let commit = Request::Commit {
        operation: operation.clone(),
        before: None,
        size: Some(data.len() as u64),
    };
    client.accept(&commit)?;
    client.output.write_all(b"other")?;
    assert!(client.reply().is_err());
    assert!(!path.try_exists()?);
    client.accept(&commit)?;
    client.output.write_all(data)?;
    let Response::Receipt(Some(applied)) = client.reply()? else {
        return Err(invalid("missing creation receipt"));
    };
    assert_eq!(applied.outcome, PublicationOutcome::Applied);
    drop(client);
    std::fs::write(&path, b"newer")?;
    let mut replay = open(grant.clone())?;
    replay.accept(&begin)?;
    replay.send(&Request::Reconcile {
        operation: operation.clone(),
    })?;
    assert!(matches!(replay.reply()?,Response::Receipt(Some(ref original)) if original==&applied));
    replay.accept(&Request::Close { operation })?;
    let stale = "stale update".to_string();
    let mut conflict = open(AuthorizedFile {
        operation_id: stale.clone(),
        expected_before: applied.after_hash.clone(),
        require_absent: false,
        ..grant
    })?;
    conflict.accept(&Request::Begin {
        path: path.clone(),
        operation: stale.clone(),
        create: false,
        membership: false,
    })?;
    conflict.accept(&Request::Commit {
        operation: stale,
        before: applied.after_hash,
        size: Some(data.len() as u64),
    })?;
    conflict.output.write_all(data)?;
    assert!(
        matches!(conflict.reply()?,Response::Receipt(Some(receipt)) if receipt.outcome==PublicationOutcome::NotApplied)
    );
    conflict.send(&Request::Preimage {
        path: path.clone(),
        limit: 1024,
    })?;
    assert!(matches!(conflict.reply()?, Response::Bytes(Some(5))));
    assert_eq!(read_exact_bytes(&conflict.input, 5)?, b"newer");
    assert_eq!(std::fs::read(path)?, b"newer");
    assert!(!foreign.try_exists()?);
    Ok(())
}
