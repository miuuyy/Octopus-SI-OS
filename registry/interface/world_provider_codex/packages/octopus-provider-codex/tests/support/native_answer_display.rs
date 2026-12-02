#[cfg(unix)]
#[tokio::test]
async fn native_answer_display_survives_late_results_and_transport_restart() {
    use crate::{AppServerRequestHandle, handler::read_exact_terminal_turn};
    use std::sync::atomic::AtomicI64;

    let root = tempfile::tempdir().unwrap();
    let script = r#"
import json, sys
mode = sys.argv[1]
def send(value):
    print(json.dumps(value), flush=True)
def notify(method, **params):
    send({"method": method, "params": dict(threadId="thread", **params)})
def message(id, text):
    return dict(type="agentMessage", id=id, text=text, phase="final_answer", moderation=None)
items = [message("first", "Earlier reply"), message("last", "Final reply")]
turn = dict(id="turn", items=[], status="completed", itemsView="notLoaded")
for line in sys.stdin:
    req = json.loads(line)
    method = req["method"]
    if method == "initialize":
        result = {"userAgent":"codex/0.172.0"}
    elif method == "initialized":
        if mode in ("observe", "hide", "incomplete"):
            if mode != "incomplete":
                notify("turn/started", turn=dict(turn, status="inProgress"))
            for item in items:
                notify("item/completed", turnId="turn", item=item, completedAtMs=1)
            if mode == "hide":
                notify("turn/moderationMetadata", turnId="turn", metadata={"final_answer_moderation":{
                    "item_id":"last", "moderated":True, "display":{"mode":"hide","version":1,"replacement":{}}}})
            if mode == "incomplete":
                notify("turn/completed", turn=turn)
        continue
    elif method == "thread/read":
        result = {"thread":dict(id="thread", sessionId="session", preview="", ephemeral=False,
            modelProvider="codex", createdAt=0, updatedAt=1, status={"type":"idle"},
            cwd="/", cliVersion="0.172.0", source="cli", turns=[])}
    elif method == "thread/turns/list":
        result = {"data":[turn], "nextCursor":None}
    elif method == "thread/items/list":
        if mode == "changed":
            items[-1]["text"] = "Different reply"
        elif mode == "reordered":
            items.reverse()
        result = {"data":[dict(turnId="turn", item=i, startedAtMs=0, completedAtMs=1) for i in items],
            "nextCursor":None, "backwardsCursor":None}
    else:
        raise ValueError(method)
    send({"id":req["id"], "result":result})
    if mode == "observe" and method == "thread/items/list":
        notify("turn/completed", turn=turn)
"#;
    for (home, mode, error) in [
        ("ordinary", "observe", None),
        ("ordinary", "restart", None),
        ("ordinary", "changed", Some("differs from the observed")),
        ("ordinary", "reordered", Some("differs from the observed")),
        ("restricted", "hide", Some("marked the answer as hidden")),
        ("restricted", "restart", Some("marked the answer as hidden")),
        ("missing", "incomplete", Some("lost the display decision")),
    ] {
        let config = SpawnConfig {
            bin: "python3".into(),
            args: vec!["-u".into(), "-c".into(), script.into(), mode.into()],
            cwd: None,
            codex_home: Some(root.path().join(home)),
            initialize_params: sample_initialize_params(),
            compatibility: None,
            channel_capacity: 16,
        };
        let client = SpawnAppServerClient::connect(config).await.unwrap();
        let handle = AppServerRequestHandle::Spawn(client.request_handle());
        let proof = read_exact_terminal_turn(&handle, &AtomicI64::new(1), "thread", "turn").await;
        match error {
            Some(reason) => assert!(proof.unwrap_err().contains(reason), "{mode}"),
            None => {
                let outputs = proof.unwrap().unwrap().outputs(&[]).unwrap();
                assert_eq!(outputs[0].value["item_id"], "last");
                assert_eq!(outputs[0].value["text"], "Final reply");
            }
        }
        client.shutdown().await.unwrap();
    }
}
