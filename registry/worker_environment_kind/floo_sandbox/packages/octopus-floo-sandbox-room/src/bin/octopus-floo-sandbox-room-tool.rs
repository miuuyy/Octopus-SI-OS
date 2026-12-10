#[tokio::main]
async fn main() {
    if let Err(error) = octopus_floo_sandbox_room::run_floo_sandbox_tool_process().await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
