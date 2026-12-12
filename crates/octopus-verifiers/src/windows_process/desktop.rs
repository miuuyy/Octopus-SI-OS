use super::delegation::sid_string;
use super::job::checked;
use octopus_file_storage::windows::PrivateSecurity;
use std::io;
use std::mem::size_of;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{LocalFree, GENERIC_ALL};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{PSID, SECURITY_ATTRIBUTES};
use windows_sys::Win32::System::StationsAndDesktops::*;
use windows_sys::Win32::UI::WindowsAndMessaging::{CWF_CREATE_ONLY, WINSTA_ALL_ACCESS, WSF_VISIBLE};

struct Security(SECURITY_ATTRIBUTES);

impl Security {
    fn new(user: &str, package: &str, mask: u32) -> io::Result<Self> {
        let text = format!("O:{user}D:P(A;;GA;;;{user})(A;;0x{mask:x};;;{package})S:(ML;;NW;;;LW)");
        let text: Vec<_> = text.encode_utf16().chain([0]).collect();
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: null_mut(),
            bInheritHandle: 0,
        };
        checked(unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                text.as_ptr(),
                SDDL_REVISION_1,
                &mut attributes.lpSecurityDescriptor,
                null_mut(),
            )
        })
        .map_err(|e| {
            io::Error::other(format!("create private desktop security descriptor: {e}"))
        })?;
        Ok(Self(attributes))
    }
}

impl Drop for Security {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0.lpSecurityDescriptor);
        }
    }
}

pub(super) struct PrivateDesktop {
    station: HWINSTA,
    desktop: HDESK,
    full_name: Vec<u16>,
}

impl PrivateDesktop {
    pub(super) fn for_noninteractive_host(sid: PSID) -> io::Result<Option<Self>> {
        let current = unsafe { GetProcessWindowStation() };
        if current.is_null() {
            return Err(io::Error::other(format!(
                "GetProcessWindowStation: {}",
                io::Error::last_os_error()
            )));
        }
        let mut flags = USEROBJECTFLAGS::default();
        checked(unsafe {
            GetUserObjectInformationW(
                current,
                UOI_FLAGS,
                std::ptr::from_mut(&mut flags).cast(),
                size_of::<USEROBJECTFLAGS>() as u32,
                null_mut(),
            )
        })
        .map_err(|e| io::Error::other(format!("read window station visibility: {e}")))?;
        if flags.dwFlags & WSF_VISIBLE as u32 != 0 {
            return Ok(None);
        }
        let user = sid_string(PrivateSecurity::new()?.user_sid())?;
        let package = sid_string(sid)?;
        let station_security = Security::new(&user, &package, 0x20327)?;
        let desktop_security = Security::new(&user, &package, 0x201ff)?;
        let station_name = format!("Octopus.{}", uuid::Uuid::new_v4().simple());
        let full_name: Vec<_> = format!(r"{station_name}\Default")
            .encode_utf16()
            .chain([0])
            .collect();
        let station_name: Vec<_> = station_name.encode_utf16().chain([0]).collect();
        let desktop_name: Vec<_> = "Default".encode_utf16().chain([0]).collect();
        let station = unsafe {
            CreateWindowStationW(
                station_name.as_ptr(),
                CWF_CREATE_ONLY,
                WINSTA_ALL_ACCESS as u32,
                &station_security.0,
            )
        };
        if station.is_null() {
            return Err(io::Error::other(format!(
                "CreateWindowStationW: {}",
                io::Error::last_os_error()
            )));
        }
        let mut private = Self {
            station,
            desktop: null_mut(),
            full_name,
        };
        checked(unsafe { SetProcessWindowStation(station) })
            .map_err(|e| io::Error::other(format!("select private window station: {e}")))?;
        private.desktop = unsafe {
            CreateDesktopW(
                desktop_name.as_ptr(),
                null(),
                null(),
                0,
                GENERIC_ALL,
                &desktop_security.0,
            )
        };
        let creation = io::Error::last_os_error();
        checked(unsafe { SetProcessWindowStation(current) })
            .map_err(|e| io::Error::other(format!("restore launcher window station: {e}")))?;
        if private.desktop.is_null() {
            return Err(io::Error::other(format!("CreateDesktopW: {creation}")));
        }
        Ok(Some(private))
    }

    pub(super) fn name(&mut self) -> *mut u16 {
        self.full_name.as_mut_ptr()
    }
}

impl Drop for PrivateDesktop {
    fn drop(&mut self) {
        unsafe {
            if !self.desktop.is_null() {
                CloseDesktop(self.desktop);
            }
            CloseWindowStation(self.station);
        }
    }
}
