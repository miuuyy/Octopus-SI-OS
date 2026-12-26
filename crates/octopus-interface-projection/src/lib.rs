#![deny(clippy::print_stdout, clippy::print_stderr)]

pub mod interface_activation;
pub use interface_activation::{
    InterfaceActivation, InterfaceActivationFile, LoadedInterfaceActivationFile,
    load_interface_activation_file_for_interface, load_interface_activation_file_in_dir,
};

pub mod interface_affordance_projection;
pub use interface_affordance_projection::{
    InterfaceAffordanceProjectionError, InterfaceToolAffordance, InterfaceToolAffordanceList,
    InterfaceToolDescriptionView, InterfaceToolOwnerMap, admissible_interface_tools,
    project_interface_tool_affordances,
};

pub mod metadata_projection;
pub use metadata_projection::interface_metadata_projection_body;

pub mod binding_projection;
pub use binding_projection::{
    AttachedInterfaceBinding, attached_bindings_from_grant, interface_map,
};
