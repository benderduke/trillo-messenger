//! Le connessioni WebSocket: una per finestra del messenger o scheda di riunione.
use crate::core::{Core, Out, Tx, MAX_WS_PAYLOAD};
use crate::App;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::response::Response;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

const PING_EVERY: Duration = Duration::from_secs(30);

enum Role {
    Messenger(String),
    /// Riunioni: l'accesso e' facoltativo (ospiti senza account).
    Meeting(Option<String>),
}

pub async fn upgrade(
    State(app): State<Arc<App>>,
    Query(q): Query<HashMap<String, String>>,
    up: WebSocketUpgrade,
) -> Response {
    up.max_message_size(MAX_WS_PAYLOAD).max_frame_size(MAX_WS_PAYLOAD).on_upgrade(move |ws| async move {
        let user = q.get("token").and_then(|t| app.with(|c| c.session_user(t)));
        let role = if q.get("meet").is_some_and(|m| m == "1") {
            Role::Meeting(user)
        } else if let Some(user) = user {
            Role::Messenger(user)
        } else {
            return refuse(ws).await;
        };
        serve(app, ws, role).await;
    })
}

async fn refuse(mut ws: WebSocket) {
    let _ = ws.send(Message::Text(json!({ "t": "auth-failed" }).to_string().into())).await;
    let _ = ws.send(Message::Close(Some(CloseFrame { code: 4001, reason: "auth".into() }))).await;
    // si aspetta che il client chiuda a sua volta, ma non all'infinito
    let _ = tokio::time::timeout(Duration::from_secs(5), async { while let Some(Ok(_)) = ws.recv().await {} }).await;
}

async fn serve(app: Arc<App>, ws: WebSocket, role: Role) {
    let id = app.next_conn.fetch_add(1, Ordering::Relaxed);
    let (mut sink, mut stream) = ws.split();
    let (sender, mut outbox) = mpsc::unbounded_channel();
    let tx = Tx(sender);
    let writer = tokio::spawn(async move {
        while let Some(out) = outbox.recv().await {
            let msg = match out {
                Out::Text(t) => Message::Text(t),
                Out::Ping => Message::Ping(Default::default()),
            };
            if sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    match &role {
        Role::Messenger(me) => app.with(|c| c.connect(id, me, tx.clone())),
        Role::Meeting(user) => tx.send(&json!({ "t": "meet-hello", "user": user })),
    }

    let mut alive = true;
    let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
    loop {
        tokio::select! {
            _ = ping.tick() => {
                if !std::mem::replace(&mut alive, false) {
                    break; // nessun segno di vita dall'ultimo ping
                }
                let _ = tx.0.send(Out::Ping);
            }
            msg = stream.next() => {
                alive = true;
                let parsed = match msg {
                    Some(Ok(Message::Text(t))) => serde_json::from_str::<Value>(&t),
                    Some(Ok(Message::Binary(b))) => serde_json::from_slice(&b),
                    // dopo un Close si legge ancora una volta: cosi' parte la nostra conferma
                    Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Close(_))) => continue,
                    Some(Err(_)) | None => break,
                };
                let Ok(m) = parsed else { continue };
                app.with(|c: &mut Core| match &role {
                    Role::Messenger(me) => c.handle(id, me, &m),
                    Role::Meeting(user) => c.meet.handle(id, user.as_deref(), &tx, &m),
                });
            }
        }
    }

    app.with(|c| match &role {
        Role::Messenger(me) => c.disconnect(id, me),
        Role::Meeting(_) => c.meet.leave(id),
    });
    writer.abort();
}
