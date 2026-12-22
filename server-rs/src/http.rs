//! Pagine del client e API di accesso.
use crate::store::User;
use crate::util::{fake_salt, hash_auth, is_token, now_ms, random_token, safe_equal, text, valid_username};
use crate::{ws, App};
use axum::body::{to_bytes, Body};
use axum::extract::{ConnectInfo, Query, Request, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use rust_embed::RustEmbed;
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Component, Path};
use std::sync::Arc;

const MAX_BODY: usize = 64 * 1024;
const PAGE_HEADERS: [(&str, &str); 4] = [
    (
        "Content-Security-Policy",
        "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' blob: ws: wss:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    ),
    ("Referrer-Policy", "no-referrer"),
    ("X-Content-Type-Options", "nosniff"),
    ("Permissions-Policy", "camera=(self), microphone=(self)"),
];

/// Il client, dentro l'eseguibile. Con PUBLIC_DIR si legge invece da una cartella.
#[derive(RustEmbed)]
#[folder = "../public"]
struct Client;

pub fn router(app: Arc<App>) -> Router {
    Router::new().route("/ws", get(ws::upgrade)).route("/api/{*path}", any(api)).fallback(page).with_state(app)
}

// ---------------------------------------------------------------- pagine
fn mime(path: &str) -> &'static str {
    match path.rsplit_once('.').map_or("", |(_, ext)| ext) {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "json" => "application/json",
        "webmanifest" => "application/manifest+json",
        _ => "application/octet-stream",
    }
}

async fn load(dir: Option<&Path>, path: &str) -> Option<Cow<'static, [u8]>> {
    let Some(dir) = dir else { return Client::get(path).map(|f| f.data) };
    let rel = Path::new(path);
    // niente ".." o percorsi assoluti: si resta nella cartella
    if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return None;
    }
    let file = dir.join(rel);
    tokio::task::spawn_blocking(move || std::fs::read(file)).await.ok()?.ok().map(Cow::Owned)
}

async fn page(State(app): State<Arc<App>>, uri: Uri) -> Response {
    let path = percent_encoding::percent_decode_str(uri.path().trim_start_matches('/')).decode_utf8_lossy();
    let path = if path.is_empty() { "index.html" } else { &*path };
    match load(app.public_dir.as_deref(), path).await {
        Some(data) => {
            let body = match data {
                Cow::Borrowed(b) => Body::from(b),
                Cow::Owned(b) => Body::from(b),
            };
            (PAGE_HEADERS, [(header::CONTENT_TYPE, mime(path)), (header::CACHE_CONTROL, "no-cache")], body)
                .into_response()
        }
        None => (StatusCode::NOT_FOUND, PAGE_HEADERS, "Non trovato").into_response(),
    }
}

// ---------------------------------------------------------------- API
type Reply = Result<Value, (StatusCode, &'static str)>;

const BAD_LOGIN: (StatusCode, &str) = (StatusCode::UNAUTHORIZED, "Nome utente o password errati");
const TAKEN: (StatusCode, &str) = (StatusCode::CONFLICT, "Nome utente già in uso");

const fn bad(e: &'static str) -> (StatusCode, &'static str) {
    (StatusCode::BAD_REQUEST, e)
}

/// L'indirizzo di chi si collega. Dietro un proxy fidato (nginx sulla stessa macchina
/// o in TRUST_PROXY) e' quello di X-Real-IP o, in mancanza, l'ultimo di X-Forwarded-For,
/// aggiunto dal proxy: i precedenti li scrive il client.
fn client_ip(peer: IpAddr, headers: &HeaderMap, trusted: &[IpAddr]) -> IpAddr {
    let peer = peer.to_canonical();
    if !peer.is_loopback() && !trusted.contains(&peer) {
        return peer;
    }
    let last = |name: &str| {
        let value = headers.get_all(name).iter().next_back()?.to_str().ok()?;
        value.rsplit(',').next()?.trim().parse::<IpAddr>().ok()
    };
    last("x-real-ip").or_else(|| last("x-forwarded-for")).map_or(peer, |ip| ip.to_canonical())
}

async fn api(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(query): Query<HashMap<String, String>>,
    req: Request,
) -> Response {
    let (status, body) = match route(&app, peer.ip(), &query, req).await {
        Ok(v) => (StatusCode::OK, v),
        Err((code, e)) => (code, json!({ "error": e })),
    };
    let head = [(header::CONTENT_TYPE, "application/json"), (header::CACHE_CONTROL, "no-store")];
    (status, PAGE_HEADERS, head, body.to_string()).into_response()
}

async fn route(app: &Arc<App>, peer: IpAddr, query: &HashMap<String, String>, req: Request) -> Reply {
    let (parts, body) = req.into_parts();
    let path = parts.uri.path();
    if parts.method == Method::GET {
        match path {
            "/api/prelogin" => {
                // Il sale con cui il client deriva la chiave di accesso. Per chi non esiste
                // ne diamo uno finto ma stabile, per non rivelare quali utenti ci sono.
                let u = query.get("username").map(|u| u.to_lowercase()).unwrap_or_default();
                let salt = app.with(|c| match c.db.users.get(&u) {
                    Some(user) => user.auth_salt.clone(),
                    None => fake_salt(c.server_secret(), &u),
                });
                return Ok(json!({ "authSalt": salt }));
            }
            "/api/config" => return Ok(json!({ "iceServers": app.ice_servers })),
            "/api/push-key" => return Ok(json!({ "key": app.vapid_public })),
            _ => {}
        }
    }
    if parts.method != Method::POST {
        return Err((StatusCode::METHOD_NOT_ALLOWED, "Metodo non consentito"));
    }
    const INVALID: (StatusCode, &str) = bad("Richiesta non valida");
    let raw = to_bytes(body, MAX_BODY).await.map_err(|_| INVALID)?;
    let raw: &[u8] = if raw.is_empty() { b"{}" } else { &raw };
    let body: Value = serde_json::from_slice(raw).ok().filter(Value::is_object).ok_or(INVALID)?;

    match path {
        "/api/register" => register(app, &body).await,
        "/api/login" => {
            let ip = client_ip(peer, &parts.headers, &app.trusted_proxies);
            login(app, ip, &body).await
        }
        "/api/pq-upgrade" => pq_upgrade(app, &body),
        "/api/logout" => {
            if let Some(token) = text(&body, "token", 100) {
                app.with(|c| {
                    c.db.sessions.shift_remove(token);
                    c.dirty = true;
                });
            }
            Ok(json!({ "ok": true }))
        }
        _ => Err((StatusCode::NOT_FOUND, "Non trovato")),
    }
}

async fn hash(app: &App, auth_key: &str, salt: &str) -> Result<String, (StatusCode, &'static str)> {
    const FAILED: (StatusCode, &str) = (StatusCode::INTERNAL_SERVER_ERROR, "Errore interno");
    let _slot = app.hash_slots.acquire().await.map_err(|_| FAILED)?;
    let (key, salt) = (auth_key.to_owned(), salt.to_owned());
    tokio::task::spawn_blocking(move || hash_auth(&key, &salt)).await.map_err(|_| FAILED)
}

fn username(body: &Value) -> String {
    body.get("username").and_then(Value::as_str).unwrap_or_default().to_lowercase()
}

/// Copia solo i campi previsti, se ci sono tutti e nei limiti.
fn pick(v: Option<&Value>, fields: &[(&str, usize)]) -> Option<Map<String, Value>> {
    let v = v?;
    fields.iter().map(|(k, max)| Some(((*k).to_owned(), json!(text(v, k, *max)?)))).collect()
}

fn enc_key(body: &Value) -> Option<Value> {
    pick(body.get("encPrivateKey"), &[("salt", 64), ("iv", 64), ("data", 4096)]).map(Value::Object)
}

/// Chiave pubblica P-256; una che contiene anche la parte privata viene rifiutata.
fn public_jwk(body: &Value) -> Option<Value> {
    let k = body.get("publicKey")?;
    if k["kty"] != "EC" || k["crv"] != "P-256" || k.get("d").is_some_and(|d| !d.is_null()) {
        return None;
    }
    let mut out = Map::from_iter([("kty".to_owned(), json!("EC")), ("crv".to_owned(), json!("P-256"))]);
    out.extend(pick(Some(k), &[("x", 64), ("y", 64)])?);
    Some(Value::Object(out))
}

/// Chiave pubblica ML-KEM-768: 1184 byte, cioe' 1579 caratteri base64url.
fn pq_key(body: &Value) -> Option<String> {
    body.get("pqPublicKey")?.as_str().filter(|k| is_token(k, 1579, 1579)).map(str::to_owned)
}

fn session_reply(app: &Arc<App>, username: &str) -> Value {
    app.with(|c| json!({ "token": c.create_session(username), "user": c.self_profile(username) }))
}

async fn register(app: &Arc<App>, body: &Value) -> Reply {
    let name = username(body);
    if !valid_username(&name) {
        return Err(bad("Nome utente: 3-32 caratteri tra a-z, 0-9, punto, trattino, underscore"));
    }
    if app.with(|c| c.db.users.contains_key(&name)) {
        return Err(TAKEN);
    }
    const MISSING: (StatusCode, &str) = bad("Dati mancanti");
    let auth_key = text(body, "authKey", 200).ok_or(MISSING)?;
    let auth_salt = text(body, "authSalt", 64).ok_or(MISSING)?.to_owned();
    let display_name = text(body, "displayName", 64).ok_or(MISSING)?.trim().to_owned();
    let public_key = public_jwk(body).ok_or(MISSING)?;
    let pq_public_key = match body.get("pqPublicKey") {
        None | Some(Value::Null) => None,
        Some(_) => Some(pq_key(body).ok_or(bad("Chiave post-quantistica non valida"))?),
    };
    let enc_private_key = enc_key(body).ok_or(bad("Chiave cifrata mancante"))?;
    let hash_salt = random_token::<16>();
    let auth_hash = hash(app, auth_key, &hash_salt).await?;
    let user = User {
        display_name,
        auth_salt,
        hash_salt,
        auth_hash,
        public_key,
        enc_private_key,
        pq_public_key,
        psm: String::new(),
        extra: Map::from_iter([("created".to_owned(), json!(now_ms()))]),
    };
    app.with(|c| {
        // qualcuno puo' aver preso il nome mentre calcolavamo l'hash
        if c.db.users.contains_key(&name) {
            return Err(TAKEN);
        }
        c.add_user(&name, user);
        Ok(())
    })?;
    Ok(session_reply(app, &name))
}

async fn login(app: &Arc<App>, ip: IpAddr, body: &Value) -> Reply {
    if app.with(|c| c.rate_limited(&ip.to_string())) {
        return Err((StatusCode::TOO_MANY_REQUESTS, "Troppi tentativi, riprova più tardi"));
    }
    let name = username(body);
    let auth_key = text(body, "authKey", 200).ok_or(BAD_LOGIN)?;
    let (salt, expected) =
        app.with(|c| c.db.users.get(&name).map(|u| (u.hash_salt.clone(), u.auth_hash.clone()))).ok_or(BAD_LOGIN)?;
    if !safe_equal(&hash(app, auth_key, &salt).await?, &expected) {
        return Err(BAD_LOGIN);
    }
    Ok(session_reply(app, &name))
}

/// Account esistente che aggiunge la chiave ML-KEM-768 (una sola volta) e il contenitore
/// della chiave privata ricifrato, che ora contiene anche il suo seme.
fn pq_upgrade(app: &Arc<App>, body: &Value) -> Reply {
    app.with(|c| {
        let me = text(body, "token", 100)
            .and_then(|t| c.session_user(t))
            .ok_or((StatusCode::UNAUTHORIZED, "Sessione non valida"))?;
        let user = &mut c.db.users[&me];
        if user.pq_public_key.is_some() {
            return Err((StatusCode::CONFLICT, "Chiave post-quantistica già presente"));
        }
        let (Some(pq), Some(ek)) = (pq_key(body), enc_key(body)) else {
            return Err(bad("Dati non validi"));
        };
        user.pq_public_key = Some(pq);
        user.enc_private_key = ek;
        c.dirty = true;
        c.broadcast_presence(&me);
        Ok(json!({ "ok": true }))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ip_dietro_il_proxy() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let headers = |h: &[(&'static str, &str)]| {
            HeaderMap::from_iter(h.iter().map(|(k, v)| (header::HeaderName::from_static(k), v.parse().unwrap())))
        };
        let xff = headers(&[("x-forwarded-for", "9.9.9.9, 1.2.3.4")]);
        // l'ultimo elemento, non quello scritto dal client
        assert_eq!(client_ip(ip("::ffff:127.0.0.1"), &xff, &[]), ip("1.2.3.4"));
        // da fuori le intestazioni non contano, salvo proxy dichiarati
        assert_eq!(client_ip(ip("8.8.8.8"), &xff, &[]), ip("8.8.8.8"));
        assert_eq!(client_ip(ip("192.168.1.9"), &xff, &[ip("192.168.1.9")]), ip("1.2.3.4"));
        assert_eq!(
            client_ip(ip("::1"), &headers(&[("x-forwarded-for", "1.2.3.4"), ("x-real-ip", "5.5.5.5")]), &[]),
            ip("5.5.5.5")
        );
        assert_eq!(client_ip(ip("127.0.0.1"), &headers(&[("x-forwarded-for", "boh")]), &[]), ip("127.0.0.1"));
    }
}
