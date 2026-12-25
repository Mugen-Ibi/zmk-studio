use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    sync::{oneshot, Mutex},
    task::JoinHandle,
    time::timeout,
};

#[derive(Default)]
pub struct Bridge {
    inner: Mutex<Option<Running>>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
}
struct Running {
    task: JoinHandle<()>,
    file: std::path::PathBuf,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    id: String,
    name: String,
    args: Value,
    deadline: u64,
}
#[derive(Deserialize)]
struct WireRequest {
    token: String,
    name: String,
    args: Value,
}
const LIMIT: u64 = 1_048_576;

#[tauri::command]
pub async fn mcp_start(app: AppHandle, state: State<'_, Bridge>) -> Result<String, String> {
    let mut guard = state.inner.lock().await;
    if let Some(r) = guard.as_ref() {
        return Ok(r.file.to_string_lossy().into_owned());
    }
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let token = uuid::Uuid::new_v4().to_string();
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join("mcp-bridge.json");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut output = options.open(&file).map_err(|e| e.to_string())?;
    std::io::Write::write_all(
        &mut output,
        json!({"port":port,"token":token}).to_string().as_bytes(),
    )
    .map_err(|e| e.to_string())?;
    let pending = state.pending.clone();
    let cancel_app = app.clone();
    let task = tokio::spawn(serve_bridge(
        listener,
        token,
        pending,
        move |request| app.emit("mcp_request", request).map_err(|e| e.to_string()),
        move |id| {
            let _ = cancel_app.emit("mcp_cancel", id);
        },
    ));
    let path = file.to_string_lossy().into_owned();
    *guard = Some(Running { task, file });
    Ok(path)
}
// One request at a time; aborting this task closes the active socket too.
async fn serve_bridge(
    listener: TcpListener,
    token: String,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>,
    emit_request: impl Fn(Request) -> Result<(), String>,
    emit_cancel: impl Fn(&str),
) {
    loop {
        let Ok((mut socket, _)) = listener.accept().await else {
            break;
        };
        let mut line = String::new();
        let read = timeout(
            Duration::from_secs(3),
            BufReader::new((&mut socket).take(LIMIT + 1)).read_line(&mut line),
        )
        .await;
        if !matches!(read,Ok(Ok(n)) if n>0 && n<=LIMIT as usize) || !line.ends_with('\n') {
            continue;
        }
        let Ok(wire) = serde_json::from_str::<WireRequest>(&line) else {
            continue;
        };
        if wire.token != token {
            continue;
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (send, receive) = oneshot::channel();
        pending.lock().await.insert(id.clone(), send);
        let deadline = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
            + 120_000;
        if emit_request(Request {
            id: id.clone(),
            name: wire.name,
            args: wire.args,
            deadline,
        })
        .is_err()
        {
            pending.lock().await.remove(&id);
            continue;
        }
        let mut disconnected = [0u8; 1];
        let result = tokio::select! {
            result=timeout(Duration::from_secs(120),receive)=>match result {Ok(Ok(v))=>v,_=>json!({"error":"Request timed out or bridge stopped. Inspect state before retrying."})},
            _=socket.read(&mut disconnected)=>json!({"error":"Client disconnected"}),
        };
        pending.lock().await.remove(&id);
        emit_cancel(&id);
        let _ = timeout(
            Duration::from_secs(3),
            socket.write_all(format!("{result}\n").as_bytes()),
        )
        .await;
    }
}
#[tauri::command]
pub async fn mcp_reply(id: String, result: Value, state: State<'_, Bridge>) -> Result<(), String> {
    if let Some(reply) = state.pending.lock().await.remove(&id) {
        let _ = reply.send(result);
    }
    Ok(())
}
#[tauri::command]
pub async fn mcp_stop(state: State<'_, Bridge>) -> Result<(), String> {
    if let Some(r) = state.inner.lock().await.take() {
        r.task.abort();
        let _ = r.task.await;
        let _ = std::fs::remove_file(r.file);
    }
    state.pending.lock().await.clear();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{net::TcpStream, sync::mpsc};

    #[tokio::test]
    async fn authenticates_bounds_requests_replies_and_cancels_on_disconnect() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let (requests, mut received) = mpsc::unbounded_channel();
        let (cancelled, mut cancellations) = mpsc::unbounded_channel();
        let task = tokio::spawn(serve_bridge(
            listener,
            "test-token".into(),
            pending.clone(),
            move |r| requests.send(r).map_err(|e| e.to_string()),
            move |id| {
                let _ = cancelled.send(id.to_owned());
            },
        ));
        // Invalid authentication and malformed input never reach the webview.
        for input in [
            "{\"token\":\"wrong\",\"name\":\"get_state\",\"args\":{}}\n",
            "not json\n",
        ] {
            let mut socket = TcpStream::connect(address).await.unwrap();
            socket.write_all(input.as_bytes()).await.unwrap();
            let mut buffer = [0; 1];
            assert_eq!(
                timeout(Duration::from_secs(2), socket.read(&mut buffer))
                    .await
                    .unwrap()
                    .unwrap(),
                0
            );
            assert!(received.try_recv().is_err());
        }
        let mut oversized = TcpStream::connect(address).await.unwrap();
        let _ = oversized.write_all(&vec![b'x'; LIMIT as usize + 1]).await;
        let mut byte = [0; 1];
        let closed = timeout(Duration::from_secs(2), oversized.read(&mut byte))
            .await
            .unwrap();
        assert!(matches!(closed, Ok(0) | Err(_)));
        assert!(received.try_recv().is_err());

        let mut socket = TcpStream::connect(address).await.unwrap();
        let input = b"{\"token\":\"test-token\",\"name\":\"get_state\",\"args\":{}}\n";
        socket.write_all(input).await.unwrap();
        let request = timeout(Duration::from_secs(2), received.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(request.name, "get_state");
        assert_eq!(request.args, json!({}));
        assert!(request.deadline > 0);
        pending
            .lock()
            .await
            .remove(&request.id)
            .unwrap()
            .send(json!({"result":{"device":"日本語"}}))
            .unwrap();
        let mut response = String::new();
        timeout(
            Duration::from_secs(2),
            BufReader::new(socket).read_line(&mut response),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&response).unwrap()["result"]["device"],
            "日本語"
        );
        assert_eq!(cancellations.recv().await.unwrap(), request.id);

        let mut disconnected = TcpStream::connect(address).await.unwrap();
        disconnected.write_all(input).await.unwrap();
        let request = timeout(Duration::from_secs(2), received.recv())
            .await
            .unwrap()
            .unwrap();
        drop(disconnected);
        assert_eq!(
            timeout(Duration::from_secs(2), cancellations.recv())
                .await
                .unwrap()
                .unwrap(),
            request.id
        );
        assert!(pending.lock().await.is_empty());
        task.abort();
        let _ = task.await;
    }
}
