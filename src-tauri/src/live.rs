//! The server-sent event streams of the optional indexers (one per network), read here because the webview may
//! not open connections itself. What it says is passed on as it comes; order, gaps and falling back
//! to polling are handled in src/lib/live.ts.

use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::ipc::Channel;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Msg {
    Open,
    Event { id: String, name: String, data: String },
    /// The stream ended: refused with a status, cut off, or silent for too long.
    Closed { status: u16, error: String },
}

/// The server sends something at least every 20 s, so a connection quiet for longer is dead (after sleep, say).
const SILENCE: Duration = Duration::from_secs(45);
/// An event larger than this is not one of ours.
const MAX_EVENT: usize = 8 * 1024 * 1024;

/// Splits the bytes of a text/event-stream into events.
#[derive(Default)]
struct Parser {
    line: Vec<u8>,
    size: usize,
    id: String,
    name: String,
    data: Vec<String>,
}

impl Parser {
    fn feed(&mut self, bytes: &[u8], out: &mut Vec<Msg>) -> Result<(), String> {
        for &b in bytes {
            if b != b'\n' {
                self.line.push(b);
                self.size += 1;
                if self.size > MAX_EVENT {
                    return Err("An event is too large".into());
                }
                continue;
            }
            if self.line.last() == Some(&b'\r') {
                self.line.pop();
            }
            let line = std::mem::take(&mut self.line);
            if line.is_empty() {
                self.size = 0;
                let name = std::mem::take(&mut self.name);
                let data = std::mem::take(&mut self.data);
                if !data.is_empty() {
                    out.push(Msg::Event { id: self.id.clone(), name, data: data.join("\n") });
                }
                continue;
            }
            let line = String::from_utf8(line).map_err(|_| "The stream is not text".to_string())?;
            let (field, value) = line.split_once(':').unwrap_or((&line, ""));
            let value = value.strip_prefix(' ').unwrap_or(value);
            match field {
                "id" => self.id = value.into(),
                "event" => self.name = value.into(),
                "data" => self.data.push(value.into()),
                _ => {} // comments (heartbeats) and retry
            }
        }
        Ok(())
    }
}

/// Reads the stream until it ends; `send` returns false when nobody listens any more.
async fn read(url: &str, silence: Duration, send: impl Fn(Msg) -> bool) -> (u16, String) {
    let client = match reqwest::Client::builder().connect_timeout(Duration::from_secs(5)).read_timeout(silence).user_agent("ark-wallet-desktop/0.1").build() {
        Ok(c) => c,
        Err(e) => return (0, e.to_string()),
    };
    // no compression: a proxy that packs the stream would hold events back
    let req = client.get(url).header("accept", "text/event-stream").header("accept-encoding", "identity");
    let mut resp = match req.send().await {
        Ok(r) => r,
        Err(e) => return (0, crate::net_err(e)),
    };
    let status = resp.status().as_u16();
    let is_stream = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|v| v.starts_with("text/event-stream"));
    if status != 200 || !is_stream {
        return (status, "Not an event stream".into());
    }
    if !send(Msg::Open) {
        return (status, String::new());
    }
    let mut parser = Parser::default();
    loop {
        match resp.chunk().await {
            Ok(Some(bytes)) => {
                let mut out = Vec::new();
                let fed = parser.feed(&bytes, &mut out);
                for m in out {
                    if !send(m) {
                        return (status, String::new());
                    }
                }
                if let Err(e) = fed {
                    return (status, e);
                }
            }
            Ok(None) => return (status, "The stream ended".into()),
            Err(e) => return (status, crate::net_err(e)),
        }
    }
}

type Task = tauri::async_runtime::JoinHandle<()>;
/// by network
static TASKS: Mutex<BTreeMap<String, Task>> = Mutex::new(BTreeMap::new());

fn replace(net: &str, next: Option<Task>) {
    let mut tasks = TASKS.lock().unwrap_or_else(|e| e.into_inner());
    let old = match next {
        Some(t) => tasks.insert(net.into(), t),
        None => tasks.remove(net),
    };
    if let Some(t) = old {
        t.abort();
    }
}

/// Opens a network's stream; its earlier one is closed, so there is never more than one each.
#[tauri::command]
pub fn live_open(net: String, url: String, on: Channel<Msg>) -> Result<(), String> {
    crate::check_url(&url)?;
    replace(&net, None);
    replace(&net, Some(tauri::async_runtime::spawn(async move {
        let (status, error) = read(&url, SILENCE, |m| on.send(m).is_ok()).await;
        let _ = on.send(Msg::Closed { status, error });
    })));
    Ok(())
}

#[tauri::command]
pub fn live_close(net: String) {
    replace(&net, None);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::Arc;

    fn event(id: &str, name: &str, data: &str) -> Msg {
        Msg::Event { id: id.into(), name: name.into(), data: data.into() }
    }

    #[test]
    fn events_survive_any_split() {
        let text = "retry: 2000\n\nid: r-1\nevent: block\ndata: {\"a\":\"Ѧ\"}\n\n: \n\nid: r-2\r\nevent: votes\r\ndata: 1\r\ndata: 2\r\n\r\n".as_bytes();
        let want = vec![event("r-1", "block", "{\"a\":\"Ѧ\"}"), event("r-2", "votes", "1\n2")];
        for n in 1..text.len() {
            let (mut p, mut out) = (Parser::default(), Vec::new());
            for c in text.chunks(n) {
                p.feed(c, &mut out).unwrap();
            }
            assert_eq!(out, want, "chunks of {n}");
        }
    }

    #[test]
    fn a_huge_event_is_refused() {
        let mut p = Parser::default();
        assert!(p.feed(&vec![b'x'; MAX_EVENT + 1], &mut Vec::new()).is_err());
    }

    /// Answers one request with `head` + `body`, then keeps the connection open for `hold`.
    fn serve(head: &'static str, body: &'static str, hold: Duration) -> String {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/stream", l.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let _ = s.read(&mut [0; 2048]);
            let _ = s.write_all(format!("HTTP/1.1 {head}\r\nconnection: close\r\n\r\n{body}").as_bytes());
            std::thread::sleep(hold);
        });
        url
    }

    fn run(url: &str, silence: Duration) -> (Vec<Msg>, u16) {
        let got = Arc::new(Mutex::new(Vec::new()));
        let g = got.clone();
        let (status, _) = tauri::async_runtime::block_on(read(url, silence, move |m| {
            g.lock().unwrap().push(m);
            true
        }));
        let list = got.lock().unwrap().clone();
        (list, status)
    }

    #[test]
    fn a_stream_is_passed_on_and_its_end_seen() {
        let url = serve("200 OK\r\ncontent-type: text/event-stream", "id: r-1\nevent: block\ndata: {}\n\n", Duration::ZERO);
        assert_eq!(run(&url, SILENCE), (vec![Msg::Open, event("r-1", "block", "{}")], 200));
    }

    #[test]
    fn a_refused_stream_gives_its_status() {
        let url = serve("503 Service Unavailable\r\ncontent-type: application/json", "{}", Duration::ZERO);
        assert_eq!(run(&url, SILENCE), (vec![], 503));
    }

    #[test]
    fn a_page_that_is_no_stream_is_refused() {
        let url = serve("200 OK\r\ncontent-type: text/html", "<html>", Duration::ZERO);
        assert_eq!(run(&url, SILENCE).0, vec![]);
    }

    #[test]
    fn a_silent_stream_ends() {
        let url = serve("200 OK\r\ncontent-type: text/event-stream", ": \n\n", Duration::from_secs(5));
        let t = std::time::Instant::now();
        assert_eq!(run(&url, Duration::from_millis(400)).0, vec![Msg::Open]);
        assert!(t.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn nobody_there() {
        assert_eq!(run("http://127.0.0.1:9/", SILENCE), (vec![], 0));
    }
}
