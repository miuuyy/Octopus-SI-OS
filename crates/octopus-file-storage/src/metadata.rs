use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    unix: [u64; 7],
    #[cfg(windows)]
    windows: Option<(u64, u64, i64)>,
}

impl FileStamp {
    pub fn of(metadata: &std::fs::Metadata) -> Self {
        Self {
            len: metadata.len(),
            #[cfg(windows)]
            windows: None,
            modified: metadata.modified().ok(),
            #[cfg(unix)]
            unix: {
                use std::os::unix::fs::MetadataExt;
                [
                    metadata.dev(),
                    metadata.ino(),
                    metadata.ctime() as u64,
                    metadata.ctime_nsec() as u64,
                    metadata.mode() as u64,
                    metadata.uid() as u64,
                    metadata.gid() as u64,
                ]
            },
        }
    }

    pub fn from_file(file: &std::fs::File) -> std::io::Result<Self> {
        let stamp = Self::of(&file.metadata()?);
        #[cfg(windows)]
        let stamp = {
            let (device, index) = crate::windows::identity(file)?;
            let changed = crate::windows::change_time(file)?;
            Self {
                windows: Some((device, index, changed)),
                ..stamp
            }
        };
        Ok(stamp)
    }

    pub fn is_settled(&self, observed_before_read: SystemTime) -> bool {
        #[cfg(unix)]
        let changed = {
            let [_, _, seconds, nanos, ..] = self.unix;
            if nanos >= 1_000_000_000 {
                return false;
            }
            UNIX_EPOCH.checked_add(Duration::new(seconds, nanos as u32))
        };
        #[cfg(windows)]
        let changed = self.windows.and_then(|(_, _, ticks)| {
            let ticks = u64::try_from(ticks)
                .ok()?
                .checked_sub(116_444_736_000_000_000)?;
            UNIX_EPOCH.checked_add(Duration::new(
                ticks / 10_000_000,
                ((ticks % 10_000_000) * 100) as u32,
            ))
        });
        [self.modified, changed].into_iter().all(|time| {
            time.and_then(|time| observed_before_read.duration_since(time).ok())
                .is_some_and(|age| age >= Duration::from_secs(1))
        })
    }
}
