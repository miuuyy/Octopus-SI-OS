use std::fs::File;
use std::io;
use std::mem::size_of;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{addr_of_mut, null_mut};

use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, ERROR_SUCCESS, LocalFree};
use windows_sys::Win32::Security::Authorization::*;
use windows_sys::Win32::Security::*;
use windows_sys::Win32::System::SystemServices::ACCESS_ALLOWED_ACE_TYPE;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

struct LocalAllocation(*mut std::ffi::c_void);
impl Drop for LocalAllocation {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}

struct User {
    token_user: Box<[usize]>,
    app_container: Box<[usize]>,
}
impl User {
    fn current() -> io::Result<Self> {
        let mut handle = null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut handle) } == 0 {
            return Err(token_error("OpenProcessToken"));
        }
        let token = unsafe { OwnedHandle::from_raw_handle(handle) };
        let token_user = Self::query(&token, TokenUser, size_of::<TOKEN_USER>())
            .map_err(|e| io::Error::new(e.kind(), format!("TokenUser: {e}")))?;
        let app_container = Self::query(
            &token,
            TokenAppContainerSid,
            size_of::<TOKEN_APPCONTAINER_INFORMATION>(),
        )
        .map_err(|e| io::Error::new(e.kind(), format!("TokenAppContainerSid: {e}")))?;
        Ok(Self {
            token_user,
            app_container,
        })
    }

    fn query(
        token: &OwnedHandle,
        kind: TOKEN_INFORMATION_CLASS,
        minimum: usize,
    ) -> io::Result<Box<[usize]>> {
        let mut len = 0;
        let result =
            unsafe { GetTokenInformation(token.as_raw_handle(), kind, null_mut(), 0, &mut len) };
        if result != 0
            || len < minimum as u32
            || io::Error::last_os_error().raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32)
        {
            return Err(io::Error::last_os_error());
        }
        let mut data = vec![0usize; (len as usize).div_ceil(size_of::<usize>())].into_boxed_slice();
        if unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                kind,
                data.as_mut_ptr().cast(),
                len,
                &mut len,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(data)
    }

    fn sid(&self) -> PSID {
        unsafe { (*self.token_user.as_ptr().cast::<TOKEN_USER>()).User.Sid }
    }

    fn package(&self) -> Option<PSID> {
        let sid = unsafe {
            (*self
                .app_container
                .as_ptr()
                .cast::<TOKEN_APPCONTAINER_INFORMATION>())
            .TokenAppContainer
        };
        (!sid.is_null()).then_some(sid)
    }

    fn text(sid: PSID) -> io::Result<String> {
        let mut ptr = null_mut();
        if unsafe { ConvertSidToStringSidW(sid, &mut ptr) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let _allocation = LocalAllocation(ptr.cast());
        let mut size = 0;
        while unsafe { *ptr.add(size) } != 0 {
            size += 1;
        }
        String::from_utf16(unsafe { std::slice::from_raw_parts(ptr, size) })
            .map_err(|_| super::invalid("invalid SID string"))
    }
}

pub(crate) fn restricted() -> io::Result<bool> {
    let mut handle = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut handle) } == 0 {
        return Err(token_error("OpenProcessToken"));
    }
    let token = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut value = 0u32;
    let mut size = 0;
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenIsAppContainer,
            (&raw mut value).cast(),
            size_of::<u32>() as u32,
            &mut size,
        )
    } == 0
    {
        return Err(token_error("TokenIsAppContainer"));
    }
    if size as usize != size_of::<u32>() {
        return Err(super::invalid("invalid AppContainer token length"));
    }
    Ok(value != 0)
}

fn token_error(action: &str) -> io::Error {
    let error = io::Error::last_os_error();
    io::Error::new(
        error.kind(),
        format!("{action} failed while resolving storage identity: {error}"),
    )
}

pub struct PrivateSecurity {
    user: User,
    storage: LocalAllocation,
    attributes: SECURITY_ATTRIBUTES,
}

impl PrivateSecurity {
    pub fn new() -> io::Result<Self> {
        Self::build(None)
    }

    pub(super) fn for_child(parent: &File) -> io::Result<Self> {
        Self::build(Some(parent))
    }

    fn build(parent: Option<&File>) -> io::Result<Self> {
        let user = User::current()?;
        let sid = User::text(user.sid())?;
        let acl = match (parent, user.package()) {
            (Some(parent), Some(_)) => {
                verify_private_directory_handle(parent)?;
                // An explicit DACL on NtCreateFile can prevent inheritance of the
                // current launch's grant. Inherit the verified private parent's ACL.
                // create_private_child checks the resulting handle before returning.
                String::new()
            }
            (None, Some(package)) => {
                format!("D:P(A;;GA;;;{sid})(A;;GRGW;;;{})", User::text(package)?)
            }
            _ => format!("D:P(A;OICI;GA;;;{sid})"),
        };
        let sddl: Vec<u16> = format!("O:{sid}{acl}\0").encode_utf16().collect();
        let mut descriptor = null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut descriptor,
                null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        Ok(Self {
            user,
            storage: LocalAllocation(descriptor),
            attributes,
        })
    }

    pub fn user_sid(&self) -> PSID {
        self.user.sid()
    }
    pub fn attributes(&self) -> *const SECURITY_ATTRIBUTES {
        &self.attributes
    }
    pub(super) fn descriptor(&self) -> *const SECURITY_DESCRIPTOR {
        self.storage.0.cast()
    }
}

pub fn verify_private_directory(path: &Path) -> io::Result<()> {
    verify_private_directory_handle(&super::open_directory(path)?)
}

pub fn verify_private_directory_handle(file: &File) -> io::Result<()> {
    verify_private(file, true, Scope::Private)
}

type RunningCheck = fn(&str, &File, u32, bool) -> io::Result<bool>;

pub fn verify_running_directory(directory: &File, registered: RunningCheck) -> io::Result<()> {
    if restricted()? {
        return verify_private_directory_handle(directory);
    }
    let _lock = lock_acl_changes()?;
    verify_private(directory, true, Scope::Running(directory, registered))
}

pub fn with_running_file<T>(
    directory: &File,
    name: &std::ffi::OsStr,
    registered: RunningCheck,
    read: impl FnOnce(&mut File) -> io::Result<T>,
) -> io::Result<T> {
    let sandboxed = restricted()?;
    let _lock = if sandboxed { None } else { Some(lock_acl_changes()?) };
    let scope = if sandboxed {
        Scope::Private
    } else {
        Scope::Running(directory, registered)
    };
    verify_private(directory, true, scope)?;
    let mut file = super::open_child(directory, name, false)?;
    verify_private(&file, false, scope)?;
    read(&mut file)
}

pub fn verify_private_host_directory(path: &Path) -> io::Result<()> {
    verify_private(&super::open_directory(path)?, true, Scope::Host)
}

pub fn verify_private_host_file(file: &File) -> io::Result<()> {
    verify_private(file, false, Scope::Host)
}

pub fn private_directory_blocks_inheritance(file: &File) -> io::Result<bool> {
    if !FileAcl::read(file)?.protected {
        return Ok(false);
    }
    verify_private_directory_handle(file)?;
    Ok(true)
}

pub fn verify_private_file(file: &File) -> io::Result<()> {
    verify_private(file, false, Scope::Private)
}

pub(super) fn verify_lock(file: &File) -> io::Result<()> {
    verify_private(file, false, Scope::Coordinator)
}

fn read_only_package(sid: PSID, mask: u32, directory: bool) -> bool {
    use windows_sys::Win32::Storage::FileSystem::{FILE_GENERIC_READ, FILE_TRAVERSE};
    let permitted = FILE_GENERIC_READ | if directory { FILE_TRAVERSE } else { 0 };
    mask & !permitted == 0 && package_sid(sid)
}

fn package_sid(sid: PSID) -> bool {
    unsafe {
        IsValidSid(sid) != 0
            && (*GetSidIdentifierAuthority(sid)).Value == [0, 0, 0, 0, 0, 15]
            && *GetSidSubAuthorityCount(sid) == 8
            && *GetSidSubAuthority(sid, 0) == 2
    }
}

type PeerCheck = fn(&str, &File, bool) -> bool;
static PEER_CHECK: std::sync::OnceLock<PeerCheck> = std::sync::OnceLock::new();

pub fn register_private_acl_peer_check(check: PeerCheck) -> io::Result<()> {
    if !restricted()? {
        return Err(super::invalid(
            "peer access validation requires an AppContainer",
        ));
    }
    let bound = PEER_CHECK.get_or_init(|| check);
    if !std::ptr::fn_addr_eq(*bound, check) {
        return Err(super::invalid(
            "peer access validation is already registered",
        ));
    }
    Ok(())
}

fn authorized_package(user: &User, sid: PSID, file: &File) -> io::Result<bool> {
    let Some(package) = user.package() else {
        return Ok(false);
    };
    if unsafe { EqualSid(sid, package) } != 0 {
        return Ok(true);
    }
    if !package_sid(sid) {
        return Ok(false);
    }
    let candidate = User::text(sid)?;
    Ok(
        std::env::var("OCTOPUS_WINDOWS_AUTHORITY_OWNER_SID").is_ok_and(|owner| owner == candidate)
            || PEER_CHECK
                .get()
                .is_some_and(|check| check(&candidate, file, false)),
    )
}

#[derive(Clone, Copy)]
enum Scope<'a> {
    Private,
    Coordinator,
    Host,
    Running(&'a File, RunningCheck),
}

fn verify_private(file: &File, directory: bool, scope: Scope<'_>) -> io::Result<()> {
    super::validate(file.try_clone()?, Some(directory))?;
    if !directory && super::links(file)? != 1 {
        return Err(super::invalid("private file must have one link"));
    }
    let user = User::current()?;
    let mut owner = null_mut();
    let mut acl = null_mut();
    let mut descriptor = null_mut();
    let status = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | OWNER_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut acl,
            null_mut(),
            &mut descriptor,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let _allocation = LocalAllocation(descriptor);
    if acl.is_null()
        || owner.is_null()
        || unsafe { EqualSid(owner, user.sid()) == 0 || IsValidAcl(acl) == 0 }
    {
        return Err(super::invalid(
            "private storage requires a valid access list owned by this user",
        ));
    }
    let mut owner_access = false;
    for index in 0..unsafe { (*acl).AceCount } {
        let mut ace = null_mut();
        if unsafe { GetAce(acl, u32::from(index), &mut ace) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let header = unsafe { &*ace.cast::<ACE_HEADER>() };
        if u32::from(header.AceType) != ACCESS_ALLOWED_ACE_TYPE
            || usize::from(header.AceSize) < size_of::<ACCESS_ALLOWED_ACE>()
        {
            return Err(super::invalid("unexpected access rule on private storage"));
        }
        let sid = unsafe { addr_of_mut!((*ace.cast::<ACCESS_ALLOWED_ACE>()).SidStart).cast() };
        if unsafe { EqualSid(sid, user.sid()) } != 0 {
            owner_access = true;
        } else if match scope {
            Scope::Private => authorized_package(&user, sid, file)?,
            Scope::Running(root, registered) => {
                let mask = unsafe { (*ace.cast::<ACCESS_ALLOWED_ACE>()).Mask };
                let inherited = u32::from(header.AceFlags) & INHERITED_ACE != 0;
                inherited != directory && user.package().is_none() && package_sid(sid)
                    && registered(&User::text(sid)?, root, mask, directory)?
            }
            Scope::Coordinator => {
                read_only_package(sid, unsafe { (*ace.cast::<ACCESS_ALLOWED_ACE>()).Mask }, false)
            }
            Scope::Host => {
                let mask = unsafe { (*ace.cast::<ACCESS_ALLOWED_ACE>()).Mask };
                read_only_package(sid, mask, directory)
                    && PEER_CHECK.get().is_some_and(|check| {
                        User::text(sid).is_ok_and(|peer| check(&peer, file, true))
                    })
            }
        } {
            continue;
        } else if unsafe {
            IsWellKnownSid(sid, WinLocalSystemSid) == 0
                && IsWellKnownSid(sid, WinBuiltinAdministratorsSid) == 0
        } {
            return Err(super::invalid(
                "private storage grants access to another account",
            ));
        }
    }
    if !owner_access {
        return Err(super::invalid("private storage lacks owner access"));
    }
    Ok(())
}

pub fn verify_kernel_owner(handle: &OwnedHandle, private: &PrivateSecurity) -> io::Result<()> {
    let mut owner = null_mut();
    let mut descriptor = null_mut();
    let error = unsafe {
        GetSecurityInfo(
            handle.as_raw_handle(),
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            null_mut(),
            null_mut(),
            &mut descriptor,
        )
    };
    if error != 0 {
        return Err(io::Error::from_raw_os_error(error as i32));
    }
    let own = !owner.is_null() && unsafe { EqualSid(private.user_sid(), owner) } != 0;
    unsafe {
        LocalFree(descriptor);
    }
    if !own {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "local kernel object belongs to another user",
        ));
    }
    Ok(())
}

pub fn file_reader_name(peer: &str, path: &Path) -> io::Result<Vec<u16>> {
    use std::os::windows::ffi::OsStrExt;
    let (parent, name) = super::parent(path)?;
    let (volume, index) = super::identity(&parent)?;
    let mut digest = blake3::Hasher::new();
    digest.update(&volume.to_le_bytes());
    digest.update(&index.to_le_bytes());
    for unit in name.encode_wide() {
        digest.update(&unit.to_le_bytes());
    }
    Ok(format!(r"Local\Octopus.ProcessAuthority.FileReader.{}.{peer}", digest.finalize())
        .encode_utf16().chain([0]).collect())
}

fn registered_file_reader(peer: &str, path: &Path) -> io::Result<bool> {
    use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows_sys::Win32::Storage::FileSystem::READ_CONTROL;
    use windows_sys::Win32::System::Threading::OpenMutexW;
    let name = file_reader_name(peer, path)?;
    let raw = unsafe { OpenMutexW(READ_CONTROL, 0, name.as_ptr()) };
    if raw.is_null() {
        let error = io::Error::last_os_error();
        return match error.raw_os_error() {
            Some(code) if code == ERROR_FILE_NOT_FOUND as i32 => Ok(false),
            _ => Err(error),
        };
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    verify_kernel_owner(&handle, &PrivateSecurity::new()?)?;
    Ok(true)
}

struct ChangeLock(OwnedHandle);

pub fn lock_acl_changes() -> io::Result<impl Drop> {
    use windows_sys::Win32::Foundation::{WAIT_ABANDONED, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{CreateMutexW, INFINITE, WaitForSingleObject};
    let private = PrivateSecurity::new()?;
    let name: Vec<_> = r"Local\Octopus.ProcessAuthority.Acl"
        .encode_utf16()
        .chain([0])
        .collect();
    let raw = unsafe { CreateMutexW(private.attributes(), 0, name.as_ptr()) };
    if raw.is_null() {
        return Err(io::Error::last_os_error());
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    match unsafe { WaitForSingleObject(handle.as_raw_handle(), INFINITE) } {
        WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(ChangeLock(handle)),
        _ => Err(io::Error::last_os_error()),
    }
}

impl Drop for ChangeLock {
    fn drop(&mut self) {
        unsafe { windows_sys::Win32::System::Threading::ReleaseMutex(self.0.as_raw_handle()) };
    }
}

struct FileAcl {
    _descriptor: LocalAllocation,
    acl: *mut ACL,
    protected: bool,
}

impl FileAcl {
    fn read(file: &File) -> io::Result<Self> {
        let mut descriptor = null_mut();
        let mut acl = null_mut();
        let status = unsafe {
            GetSecurityInfo(
                file.as_raw_handle(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                &mut acl,
                null_mut(),
                &mut descriptor,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(io::Error::from_raw_os_error(status as i32));
        }
        let _descriptor = LocalAllocation(descriptor);
        if acl.is_null() || unsafe { IsValidAcl(acl) } == 0 {
            return Err(super::invalid(
                "publication object lacks a valid access list",
            ));
        }
        let mut control = 0;
        let mut revision = 0;
        if unsafe { GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            _descriptor,
            acl,
            protected: control & SE_DACL_PROTECTED != 0,
        })
    }

    fn copy_file_readers(
        &self,
        path: &Path,
        destination: *mut ACL,
        copied: &mut std::collections::BTreeSet<String>,
    ) -> io::Result<()> {
        use windows_sys::Win32::Storage::FileSystem::FILE_GENERIC_READ;
        let mut insert = u32::from(unsafe { (*destination).AceCount });
        for index in 0..insert {
            let mut row = null_mut();
            if unsafe { GetAce(destination, index, &mut row) } == 0 {
                return Err(io::Error::last_os_error());
            }
            if u32::from(unsafe { (*row.cast::<ACE_HEADER>()).AceFlags }) & INHERITED_ACE != 0 {
                insert = index;
                break;
            }
        }
        for index in 0..u32::from(unsafe { (*self.acl).AceCount }) {
            let mut row = null_mut();
            if unsafe { GetAce(self.acl, index, &mut row) } == 0 {
                return Err(io::Error::last_os_error());
            }
            let header = unsafe { &*row.cast::<ACE_HEADER>() };
            if u32::from(header.AceType) != ACCESS_ALLOWED_ACE_TYPE || header.AceFlags != 0
                || usize::from(header.AceSize) < size_of::<ACCESS_ALLOWED_ACE>()
                || unsafe { (*row.cast::<ACCESS_ALLOWED_ACE>()).Mask } != FILE_GENERIC_READ
            {
                continue;
            }
            let sid = unsafe { addr_of_mut!((*row.cast::<ACCESS_ALLOWED_ACE>()).SidStart).cast() };
            if !package_sid(sid) {
                continue;
            }
            let peer = User::text(sid)?;
            if copied.contains(&peer) || !registered_file_reader(&peer, path)? {
                continue;
            }
            if unsafe { AddAce(destination, ACL_REVISION_DS, insert, row, u32::from(header.AceSize)) } == 0 {
                return Err(io::Error::last_os_error());
            }
            copied.insert(peer);
            insert += 1;
        }
        Ok(())
    }

    fn copy_to(&mut self, destination: *mut ACL, parent: bool) -> io::Result<bool> {
        use windows_sys::Win32::System::SystemServices::ACCESS_DENIED_ACE_TYPE;
        let mut changed = false;
        for index in 0..unsafe { (*self.acl).AceCount } {
            let mut row = null_mut();
            if unsafe { GetAce(self.acl, u32::from(index), &mut row) } == 0 {
                return Err(io::Error::last_os_error());
            }
            let entry = unsafe { &mut *row.cast::<ACE_HEADER>() };
            let kind = u32::from(entry.AceType);
            let package = matches!(kind, ACCESS_ALLOWED_ACE_TYPE | ACCESS_DENIED_ACE_TYPE)
                && usize::from(entry.AceSize) >= size_of::<ACCESS_ALLOWED_ACE>()
                && package_sid(unsafe {
                    addr_of_mut!((*row.cast::<ACCESS_ALLOWED_ACE>()).SidStart).cast()
                });
            if parent {
                if !package || u32::from(entry.AceFlags) & OBJECT_INHERIT_ACE == 0 {
                    continue;
                }
                entry.AceFlags = INHERITED_ACE as u8;
                changed = true;
            } else if package
                && (kind == ACCESS_ALLOWED_ACE_TYPE
                    || u32::from(entry.AceFlags) & INHERITED_ACE != 0)
            {
                changed = true;
                continue;
            }
            if unsafe {
                AddAce(
                    destination,
                    ACL_REVISION_DS,
                    u32::MAX,
                    row,
                    u32::from(entry.AceSize),
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(changed)
    }
}

fn same_entries(expected: *const ACL, actual: *const ACL) -> io::Result<bool> {
    let count = unsafe { (*expected).AceCount };
    if count != unsafe { (*actual).AceCount } {
        return Ok(false);
    }
    for index in 0..u32::from(count) {
        let mut left = null_mut();
        let mut right = null_mut();
        if unsafe { GetAce(expected, index, &mut left) == 0 || GetAce(actual, index, &mut right) == 0 } {
            return Err(io::Error::last_os_error());
        }
        let equal = unsafe {
            let size = (*left.cast::<ACE_HEADER>()).AceSize;
            size == (*right.cast::<ACE_HEADER>()).AceSize
                && std::slice::from_raw_parts(left.cast::<u8>(), usize::from(size))
                    == std::slice::from_raw_parts(right.cast::<u8>(), usize::from(size))
        };
        if !equal {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(crate) fn install_publication_access(
    path: &Path,
    installed: &File,
    previous: Option<&File>,
) -> io::Result<()> {
    let _lock = lock_acl_changes()?;
    set_publication_access(path, path, installed, previous)
}

pub(super) fn set_publication_access(
    path: &Path,
    location: &Path,
    installed: &File,
    previous: Option<&File>,
) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::{READ_CONTROL, WRITE_DAC};
    let mut source = FileAcl::read(previous.unwrap_or(installed))
        .map_err(|e| super::operation(path, "read predecessor ACL", e))?;
    let mut buffer = vec![0u32; 16383];
    let acl = buffer.as_mut_ptr().cast::<ACL>();
    if unsafe { InitializeAcl(acl, size_of_val(buffer.as_slice()) as u32, ACL_REVISION_DS) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let protected = previous.is_some() && source.protected;
    let mut changed = source.copy_to(acl, false)?;
    let mut copied = std::collections::BTreeSet::new();
    if previous.is_some() {
        source.copy_file_readers(path, acl, &mut copied)?;
    }
    if location == path {
        FileAcl::read(installed)?.copy_file_readers(path, acl, &mut copied)?;
    }
    if !protected {
        let parent = super::walk(
            path.parent()
                .ok_or_else(|| super::invalid("publication has no parent"))?,
            READ_CONTROL,
        )?;
        changed |= FileAcl::read(&parent)
            .map_err(|e| super::operation(path, "read parent ACL", e))?
            .copy_to(acl, true)?;
    }
    if previous.is_none() && !changed && !source.protected {
        return Ok(());
    }
    if unsafe { (*acl).AceCount } == 0 {
        return Err(super::invalid("publication would lose all access grants"));
    }
    let mut size = ACL_SIZE_INFORMATION::default();
    if unsafe {
        GetAclInformation(
            acl,
            (&raw mut size).cast(),
            size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    unsafe {
        (*acl).AclSize = u16::try_from(size.AclBytesInUse)
            .map_err(|_| super::invalid("publication access list exceeds Windows limit"))?;
    }
    let handle = super::checked_access(location, installed, READ_CONTROL | WRITE_DAC, super::SHARING)?;
    let mut descriptor = SECURITY_DESCRIPTOR::default();
    let raw = std::ptr::from_mut(&mut descriptor).cast();
    let control = SE_DACL_AUTO_INHERIT_REQ | SE_DACL_AUTO_INHERITED
        | if protected { SE_DACL_PROTECTED } else { 0 };
    let success = unsafe {
        InitializeSecurityDescriptor(raw, windows_sys::Win32::System::SystemServices::SECURITY_DESCRIPTOR_REVISION) != 0
            && SetSecurityDescriptorDacl(raw, 1, acl, 0) != 0
            && SetSecurityDescriptorControl(raw, control, control) != 0
            && SetKernelObjectSecurity(handle.as_raw_handle(), DACL_SECURITY_INFORMATION, raw) != 0
    };
    if !success {
        return Err(super::operation(path, "install publication ACL", io::Error::last_os_error()));
    }
    let observed = FileAcl::read(&handle)?;
    if observed.protected != protected || !same_entries(acl, observed.acl)? {
        return Err(super::invalid("publication did not retain the exact destination access list"));
    }
    if super::identity(installed)? != super::identity(&super::open_regular(location)?)? {
        return Err(super::invalid(
            "publication changed identity during ACL installation",
        ));
    }
    Ok(())
}
