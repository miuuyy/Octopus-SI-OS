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
            return Err(io::Error::last_os_error());
        }
        let token = unsafe { OwnedHandle::from_raw_handle(handle) };
        let token_user = Self::query(&token, TokenUser, size_of::<TOKEN_USER>())?;
        let app_container = Self::query(
            &token,
            TokenAppContainerSid,
            size_of::<TOKEN_APPCONTAINER_INFORMATION>(),
        )?;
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
                format!("D:AI(A;OICI;FA;;;{sid})")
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
    verify_private(file, true, false)
}

pub fn verify_private_file(file: &File) -> io::Result<()> {
    verify_private(file, false, false)
}

pub(super) fn verify_lock(file: &File) -> io::Result<()> {
    verify_private(file, false, true)
}

fn read_only_package(sid: PSID, mask: u32) -> bool {
    use windows_sys::Win32::Storage::FileSystem::FILE_GENERIC_READ;
    mask & !FILE_GENERIC_READ == 0
        && unsafe {
            IsValidSid(sid) != 0
                && (*GetSidIdentifierAuthority(sid)).Value == [0, 0, 0, 0, 0, 15]
                && *GetSidSubAuthorityCount(sid) == 8
                && *GetSidSubAuthority(sid, 0) == 2
        }
}

fn verify_private(file: &File, directory: bool, coordinator: bool) -> io::Result<()> {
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
        } else if coordinator
            && read_only_package(sid, unsafe { (*ace.cast::<ACCESS_ALLOWED_ACE>()).Mask })
        {
            continue;
        } else if !coordinator
            && user
                .package()
                .is_some_and(|package| unsafe { EqualSid(sid, package) != 0 })
        {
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
