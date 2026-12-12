#[cfg(feature = "execution")]
mod cell_actor;
mod protocol;
#[cfg(feature = "execution")]
mod runtime;
#[cfg(feature = "execution")]
mod service;
mod tool_name;

pub use tool_name::ToolName;

pub use protocol::*;
#[cfg(feature = "execution")]
pub use service::CodeModeService;
#[cfg(feature = "execution")]
pub use service::InProcessCodeModeSessionProvider;
#[cfg(feature = "execution")]
pub use service::NoopCodeModeSessionDelegate;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PersistentContextConfig {
    pub module_source: String,
    pub exports: Vec<String>,
    pub max_source_bytes: usize,
    pub max_output_bytes: usize,
}
