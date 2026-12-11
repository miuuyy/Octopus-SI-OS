#[cfg(windows)]
fn main() {
    match octopus_verifiers::windows_process::run(
        octopus_process_session_tool_runtime::verify_windows_delegate,
    ) {
        Ok(exit_code) => std::process::exit(exit_code as i32),
        Err(error) => {
            eprintln!("Windows process authority: {error}");
            std::process::exit(1)
        }
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("This process authority requires Windows.");
    std::process::exit(1);
}
