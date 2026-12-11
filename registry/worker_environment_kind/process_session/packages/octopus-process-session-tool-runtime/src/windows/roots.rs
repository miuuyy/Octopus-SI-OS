use crate::{InterfaceLiftContext, WorkerEnvironmentKindId};
use octopus_git_worktree_roots as git;

pub(super) fn trusted_door_context(
    ctx: &mut InterfaceLiftContext,
    owner: &WorkerEnvironmentKindId,
) -> Result<(), String> {
    if owner.as_str() == git::WORKER_ENVIRONMENT_KIND {
        ctx.root_slots = git::with_git_common_root(&ctx.root_slots)?;
    }
    Ok(())
}
