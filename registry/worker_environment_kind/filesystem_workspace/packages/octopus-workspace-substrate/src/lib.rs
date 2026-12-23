pub use octopus_exec::{ExecOutputStream, powershell_command};
pub use octopus_sandbox_base::*;

mod persistent_exec;
mod sandboxed_exec;
mod workspace_driver;
#[cfg(windows)]
pub mod windows_fs;

pub use persistent_exec::{
    PERSISTENT_PROCESS_KEEPER_FLAG, WorkspaceProcessChunk, WorkspaceProcessInfo,
    WorkspaceProcessLimits, WorkspaceProcessManager, WorkspaceProcessPoll, WorkspaceProcessStore,
    persistent_process_keeper_spec, resolve_persistent_process_program,
    run_persistent_process_keeper,
};
pub use sandboxed_exec::{run_sandboxed_in_room, sandboxed_room_process_argv};
pub use workspace_driver::{
    FAMILY_PROCESS_EXEC, WORKSPACE_ROOT_SLOT, direct_workspace_driver, gated_file_surface,
    hunk_relative_paths, workspace_target,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceOperation {
    WriteFile,
    ApplyPatch,
    ReadFile,
    ViewImage,
    ListDir,
    Grep,
    RunCommand,
    StartCommand,
    WriteStdin,
    ProcessSignal,
    ProcessTerminate,
    ProcessList,
}
