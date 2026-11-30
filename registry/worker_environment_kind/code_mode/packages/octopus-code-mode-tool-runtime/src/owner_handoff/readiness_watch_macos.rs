use std::collections::BTreeMap;
use std::fs::{File, OpenOptions};
use std::io;
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::ptr;
use tokio::io::{Interest, unix::AsyncFd};

const INVALIDATED: u32 = libc::NOTE_DELETE | libc::NOTE_RENAME | libc::NOTE_REVOKE;

pub(super) struct ReadinessWatch {
    queue: AsyncFd<OwnedFd>,
    directories: BTreeMap<PathBuf, File>,
}

impl ReadinessWatch {
    pub(super) fn new() -> io::Result<Self> {
        let queue = unsafe { libc::kqueue() };
        if queue < 0 {
            return Err(io::Error::last_os_error());
        }
        let queue = unsafe { OwnedFd::from_raw_fd(queue) };
        if unsafe { libc::fcntl(queue.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            return Err(io::Error::last_os_error());
        }
        let queue = unsafe { AsyncFd::register_with_interest(queue, Interest::READABLE) }?;
        Ok(Self {
            queue,
            directories: BTreeMap::new(),
        })
    }

    pub(super) fn watch(&mut self, path: &Path) -> io::Result<()> {
        if self.directories.contains_key(path) {
            return Ok(());
        }
        let directory = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
            .open(path)?;
        let change = libc::kevent {
            ident: directory.as_raw_fd() as libc::uintptr_t,
            filter: libc::EVFILT_VNODE,
            flags: libc::EV_ADD | libc::EV_CLEAR,
            fflags: libc::NOTE_WRITE | INVALIDATED,
            data: 0,
            udata: ptr::null_mut(),
        };
        let result = unsafe {
            libc::kevent(
                self.queue.get_ref().as_raw_fd(),
                &change,
                1,
                ptr::null_mut(),
                0,
                ptr::null(),
            )
        };
        if result < 0 {
            return Err(io::Error::last_os_error());
        }
        self.directories.insert(path.to_path_buf(), directory);
        Ok(())
    }

    pub(super) fn retain(&mut self, mut pending: impl FnMut(&Path) -> bool) {
        self.directories.retain(|path, _| pending(path));
    }

    pub(super) async fn wait(&self) -> io::Result<()> {
        loop {
            let mut readable = self.queue.readable().await?;
            match readable.try_io(|queue| {
                let mut event = MaybeUninit::<libc::kevent>::uninit();
                let immediate = libc::timespec {
                    tv_sec: 0,
                    tv_nsec: 0,
                };
                let count = unsafe {
                    libc::kevent(
                        queue.get_ref().as_raw_fd(),
                        ptr::null(),
                        0,
                        event.as_mut_ptr(),
                        1,
                        &immediate,
                    )
                };
                if count < 0 {
                    return Err(io::Error::last_os_error());
                }
                if count == 0 {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                let event = unsafe { event.assume_init() };
                if event.flags & libc::EV_ERROR != 0 {
                    return Err(io::Error::from_raw_os_error(event.data as i32));
                }
                if event.fflags & INVALIDATED != 0 {
                    return Err(io::Error::other(
                        "an owner readiness directory was removed or replaced",
                    ));
                }
                Ok(())
            }) {
                Ok(Err(error)) if error.kind() == io::ErrorKind::Interrupted => continue,
                Ok(result) => return result,
                Err(_) => continue,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn observes_immutable_publication_under_seatbelt() {
        const ROOT: &str = "OCTOPUS_TEST_CODE_MODE_READINESS_DIR";
        if let Some(root) = std::env::var_os(ROOT) {
            let root = PathBuf::from(root);
            let staged = root.join(".staged");
            std::fs::write(&staged, b"{}").unwrap();
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let mut watch = ReadinessWatch::new().unwrap();
                    watch.watch(&root).unwrap();
                    for name in ["link.ready.json", "rename.ready.json"] {
                        let publish = async {
                            tokio::task::yield_now().await;
                            let ready = root.join(name);
                            if name == "link.ready.json" {
                                std::fs::hard_link(&staged, &ready).unwrap();
                            } else {
                                std::fs::rename(&staged, &ready).unwrap();
                            }
                        };
                        let (event, ()) = tokio::join!(
                            tokio::time::timeout(std::time::Duration::from_secs(2), watch.wait()),
                            publish,
                        );
                        event.unwrap().unwrap();
                    }
                });
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let test = concat!(
            module_path!(),
            "::observes_immutable_publication_under_seatbelt"
        );
        let (_, test) = test.split_once("::").unwrap();
        let output = std::process::Command::new("/usr/bin/sandbox-exec")
            .args(["-p", "(version 1) (allow default) (deny mach-lookup)"])
            .arg(std::env::current_exe().unwrap())
            .args(["--exact", test])
            .env(ROOT, root.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
        assert!(root.path().join("link.ready.json").is_file());
        assert!(root.path().join("rename.ready.json").is_file());
    }
}
