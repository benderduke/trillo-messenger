//! Lo stato del server e le regole del messenger. Tutto e' sincrono e sotto un solo
//! lock: ogni messaggio viene gestito per intero prima del successivo, come in Node.
use crate::meet::Meetings;
use crate::push::Job;
use crate::store::{Db, Group, Invite, Item, PushKeys, PushSub, Session, User};
use crate::util::{js_truncate, now_ms, random_token, text};
use axum::extract::ws::Utf8Bytes;
use indexmap::{IndexMap, IndexSet};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use tokio::sync::mpsc::UnboundedSender;

const HOUR: i64 = 3600 * 1000;
const DAY: i64 = 24 * HOUR;
const SESSION_TTL: i64 = 30 * DAY;
const INVITE_TTL: i64 = 7 * DAY;
const QUEUE_TTL: i64 = 14 * DAY;
const LOGIN_WINDOW: i64 = HOUR / 4;
const MAX_LOGINS: usize = 30;
const MAX_QUEUE_PER_USER: usize = 500;
pub const MAX_WS_PAYLOAD: usize = 4 * 1024 * 1024;
pub const MAX_SIGNAL: usize = 64 * 1024;
const MAX_SUBS_PER_USER: usize = 10;
const MAX_GROUP_MEMBERS: usize = 50;
const MAX_GROUPS_PER_OWNER: usize = 100;
/// Buste delle ultime N chiavi, per i messaggi ancora in coda.
const GROUP_EPOCHS_KEPT: u64 = 5;
const STATUSES: [&str; 4] = ["online", "busy", "away", "invisible"];
const PUSH_KINDS: [&str; 6] = ["msg", "nudge", "voice", "meet", "call", "video"];

pub type ConnId = u64;

pub enum Out {
    Text(Utf8Bytes),
    Ping,
}

/// Il lato di scrittura di una connessione. Se si e' chiusa, l'invio va a vuoto.
#[derive(Clone)]
pub struct Tx(pub UnboundedSender<Out>);

impl Tx {
    pub fn send(&self, v: &Value) {
        self.raw(v.to_string().into());
    }
    fn raw(&self, text: Utf8Bytes) {
        let _ = self.0.send(Out::Text(text));
    }
}

struct Sock {
    tx: Tx,
    /// La pagina non e' visibile.
    hidden: bool,
    /// App in background sul telefono (dichiarato dal client).
    bg: bool,
}

struct Live {
    socks: IndexMap<ConnId, Sock>,
    status: String,
}

#[derive(Default)]
pub struct Core {
    pub db: Db,
    /// Ci sono modifiche da salvare su disco.
    pub dirty: bool,
    /// Notifiche da spedire appena rilasciato il lock.
    pub jobs: Vec<Job>,
    pub meet: Meetings,
    online: HashMap<String, Live>,
    last_push: HashMap<String, i64>,
    attempts: HashMap<String, Vec<i64>>,
}

fn pair_key(a: &str, b: &str) -> String {
    if a < b {
        format!("{a}|{b}")
    } else {
        format!("{b}|{a}")
    }
}

/// Risposta a una richiesta: riporta indietro il suo `reqId`.
fn reply(m: &Value, mut body: Value) -> Value {
    if let Some(id) = m.get("reqId") {
        body["reqId"] = id.clone();
    }
    body
}

impl Core {
    pub fn new(db: Db) -> Self {
        let mut core = Self { db, ..Self::default() };
        core.cleanup();
        core
    }

    pub fn cleanup(&mut self) {
        let now = now_ms();
        self.db.sessions.retain(|_, s| s.expires >= now);
        self.db.invites.retain(|_, i| i.expires >= now);
        self.db.queue.retain(|_, q| {
            q.retain(|m| m.ts + QUEUE_TTL > now);
            !q.is_empty()
        });
        self.last_push.retain(|_, t| *t > now - 60_000);
        self.attempts.retain(|_, a| a.last().is_some_and(|t| *t > now - LOGIN_WINDOW));
        self.dirty = true;
    }

    // ------------------------------------------------------------ accesso
    pub fn rate_limited(&mut self, ip: &str) -> bool {
        let now = now_ms();
        let a = self.attempts.entry(ip.to_owned()).or_default();
        a.retain(|t| *t > now - LOGIN_WINDOW);
        // oltre il limite non serve ricordare altro che l'ultimo tentativo
        if a.len() > MAX_LOGINS {
            a.remove(0);
        }
        a.push(now);
        a.len() > MAX_LOGINS
    }

    pub fn create_session(&mut self, username: &str) -> String {
        let token = random_token::<32>();
        self.db
            .sessions
            .insert(token.clone(), Session { username: username.to_owned(), expires: now_ms() + SESSION_TTL });
        self.dirty = true;
        token
    }

    /// L'utente di una sessione ancora valida.
    pub fn session_user(&self, token: &str) -> Option<String> {
        let s = self.db.sessions.get(token)?;
        (s.expires >= now_ms() && self.db.users.contains_key(&s.username)).then(|| s.username.clone())
    }

    pub fn server_secret(&mut self) -> &str {
        if self.db.secret.is_none() {
            self.dirty = true;
        }
        self.db.secret.get_or_insert_with(random_token::<32>)
    }

    // ------------------------------------------------------------ profili
    pub fn self_profile(&self, u: &str) -> Value {
        let user = &self.db.users[u];
        json!({
            "username": u,
            "displayName": user.display_name,
            "publicKey": user.public_key,
            "pqPublicKey": user.pq_public_key,
            "encPrivateKey": user.enc_private_key,
            "psm": user.psm,
        })
    }

    fn self_with_status(&self, u: &str) -> Value {
        let mut me = self.self_profile(u);
        me["status"] = json!(self.online.get(u).map_or("offline", |l| &l.status));
        me
    }

    /// Tutte le finestre aperte sono in background su un telefono: niente P2P,
    /// i messaggi passano dal server con la notifica push.
    fn is_bg(&self, u: &str) -> bool {
        self.visible(u).is_some_and(|l| l.socks.values().all(|s| s.bg))
    }

    fn visible(&self, u: &str) -> Option<&Live> {
        self.online.get(u).filter(|l| l.status != "invisible")
    }

    /// Il profilo di `u` come lo vede `viewer` (con lo scambio post-quantistico tra i due).
    fn public_profile(&self, u: &str, viewer: &str) -> Value {
        let user = &self.db.users[u];
        let live = self.visible(u);
        json!({
            "username": u,
            "displayName": user.display_name,
            "publicKey": user.public_key,
            "pqPublicKey": user.pq_public_key,
            "pqCt": self.db.pq_cts.get(&format!("{u}>{viewer}")),
            "pqCtOut": self.db.pq_cts.contains_key(&format!("{viewer}>{u}")),
            "online": live.is_some(),
            "status": live.map_or("offline", |l| &l.status),
            "bg": self.is_bg(u),
            "psm": user.psm,
        })
    }

    fn are_friends(&self, a: &str, b: &str) -> bool {
        self.db.friendships.contains(&pair_key(a, b))
    }

    /// Gli amici di `u` che hanno ancora un account.
    fn friends_of(&self, u: &str) -> Vec<String> {
        self.db
            .friendships
            .iter()
            .filter_map(|p| p.split_once('|'))
            .filter_map(|(a, b)| {
                if a == u {
                    Some(b)
                } else if b == u {
                    Some(a)
                } else {
                    None
                }
            })
            .filter(|f| self.db.users.contains_key(*f))
            .map(str::to_owned)
            .collect()
    }

    // ------------------------------------------------------------ invio
    fn send_to(&self, u: &str, v: &Value) {
        self.send_others(u, None, v);
    }

    /// A tutte le finestre di `u` tranne `except`.
    fn send_others(&self, u: &str, except: Option<ConnId>, v: &Value) {
        let Some(live) = self.online.get(u) else { return };
        let text = Utf8Bytes::from(v.to_string());
        for (id, s) in &live.socks {
            if Some(*id) != except {
                s.tx.raw(text.clone());
            }
        }
    }

    pub fn broadcast_presence(&self, u: &str) {
        for f in self.friends_of(u) {
            self.send_to(&f, &json!({ "t": "presence", "friend": self.public_profile(u, &f) }));
        }
    }

    // ------------------------------------------------------------ connessioni
    pub fn connect(&mut self, id: ConnId, me: &str, tx: Tx) {
        let was_online = self.online.contains_key(me);
        let was_bg = self.is_bg(me);
        self.online
            .entry(me.to_owned())
            .or_insert_with(|| Live { socks: IndexMap::new(), status: "online".into() })
            .socks
            .insert(id, Sock { tx: tx.clone(), hidden: false, bg: false });

        let friends: Vec<Value> = self.friends_of(me).iter().map(|f| self.public_profile(f, me)).collect();
        let groups: Vec<Value> = self
            .db
            .groups
            .iter()
            .filter(|(_, g)| g.members.iter().any(|u| u == me))
            .map(|(gid, g)| self.group_view(gid, g, me))
            .collect();
        tx.send(&json!({ "t": "state", "me": self.self_with_status(me), "friends": friends, "groups": groups }));
        if let Some(q) = self.db.queue.get(me) {
            // a tutte le finestre, come in Node: i client scartano i doppioni
            self.send_to(me, &json!({ "t": "relay-batch", "items": q }));
        }
        if !was_online || was_bg {
            self.broadcast_presence(me);
        }
    }

    pub fn disconnect(&mut self, id: ConnId, me: &str) {
        let was_bg = self.is_bg(me);
        let Some(live) = self.online.get_mut(me) else { return };
        live.socks.shift_remove(&id);
        let gone = live.socks.is_empty();
        if gone {
            self.online.remove(me);
        }
        if gone || self.is_bg(me) != was_bg {
            self.broadcast_presence(me);
        }
    }

    // ------------------------------------------------------------ notifiche
    /// Prepara la notifica solo se nessuna finestra dell'utente e' visibile in questo momento.
    /// `group`: id del gruppo per i messaggi di gruppo. Il nome del gruppo e' cifrato:
    /// il service worker lo legge dall'archivio locale del destinatario.
    fn push_if_away(&mut self, to: &str, from: &str, kind: &str, group: Option<&str>) -> bool {
        if !PUSH_KINDS.contains(&kind) || self.online.get(to).is_some_and(|l| l.socks.values().any(|s| !s.hidden)) {
            return false;
        }
        let Some(subs) = self.db.push.get(to).filter(|s| !s.is_empty()) else { return false };
        let now = now_ms();
        let call = kind == "call" || kind == "video";
        let key = match group {
            Some(g) => format!("g:{g}>{to}:{kind}"),
            None => format!("{from}>{to}:{kind}"),
        };
        let last = self.last_push.entry(key).or_insert(0);
        if !call && now - *last < 2000 {
            return true;
        }
        *last = now;
        let name = self.db.users.get(from).map_or(from, |u| &u.display_name);
        let mut payload = json!({ "kind": kind, "from": from, "name": name, "ts": now });
        if let Some(g) = group {
            payload["group"] = json!(g);
            payload["to"] = json!(to);
        }
        let payload = payload.to_string();
        let urgent = call || kind == "nudge";
        // stesso argomento per i messaggi della stessa persona: la notifica nuova sostituisce la vecchia
        // (per i gruppi: dello stesso gruppo)
        let topic = (kind == "msg").then(|| {
            let (prefix, id) = group.map_or(("m-", from), |g| ("g-", g));
            let hash = Sha256::digest(id.as_bytes());
            hash[..10].iter().fold(String::from(prefix), |s, b| s + &format!("{b:02x}"))
        });
        self.jobs.extend(subs.iter().map(|sub| Job {
            to: to.to_owned(),
            sub: sub.clone(),
            payload: payload.clone(),
            ttl: if urgent { 60 } else { 24 * 3600 },
            urgent,
            topic: topic.clone(),
        }));
        true
    }

    pub fn drop_subscription(&mut self, u: &str, endpoint: &str) {
        if let Some(list) = self.db.push.get_mut(u) {
            list.retain(|s| s.endpoint != endpoint);
            if list.is_empty() {
                self.db.push.shift_remove(u);
            }
            self.dirty = true;
        }
    }

    fn subscribe(&mut self, me: &str, m: &Value) -> Option<()> {
        let sub = m.get("sub")?;
        let keys = sub.get("keys")?;
        let endpoint = text(sub, "endpoint", 1024).filter(|e| e.starts_with("https://"))?;
        let keys = PushKeys { p256dh: text(keys, "p256dh", 200)?.into(), auth: text(keys, "auth", 100)?.into() };
        // un endpoint appartiene a un solo utente (cambio account sullo stesso telefono)
        self.db.push.retain(|_, list| {
            list.retain(|s| s.endpoint != endpoint);
            !list.is_empty()
        });
        let list = self.db.push.entry(me.to_owned()).or_default();
        list.push(PushSub { endpoint: endpoint.into(), keys });
        let extra = list.len().saturating_sub(MAX_SUBS_PER_USER);
        list.drain(..extra);
        self.dirty = true;
        Some(())
    }

    // ------------------------------------------------------------ messaggi
    /// Un messaggio dal client. `None` = richiesta malformata o non permessa, ignorata.
    pub fn handle(&mut self, id: ConnId, me: &str, m: &Value) -> Option<()> {
        let tx = self.online.get(me)?.socks.get(&id)?.tx.clone();
        // destinatario di un messaggio diretto, solo se e' un amico
        let friend = |core: &Self| m.get("to")?.as_str().filter(|to| core.are_friends(me, to));
        match m.get("t")?.as_str()? {
            "ping" => tx.send(&json!({ "t": "pong" })),
            "presence" => {
                let user = self.db.users.get_mut(me)?;
                if let Some(psm) = m.get("psm").and_then(Value::as_str) {
                    user.psm = js_truncate(psm, 140);
                }
                if let Some(name) = text(m, "displayName", 64) {
                    user.display_name = name.trim().to_owned();
                }
                if let Some(s) = m.get("status").and_then(Value::as_str).filter(|s| STATUSES.contains(s)) {
                    self.online.get_mut(me)?.status = s.to_owned();
                }
                self.dirty = true;
                self.broadcast_presence(me);
                self.send_others(me, Some(id), &json!({ "t": "self", "me": self.self_with_status(me) }));
            }
            "visibility" => {
                let was_bg = self.is_bg(me);
                let flag = |k| m.get(k).and_then(Value::as_bool).unwrap_or(false);
                let sock = self.online.get_mut(me)?.socks.get_mut(&id)?;
                sock.hidden = flag("hidden");
                sock.bg = flag("bg") && sock.hidden;
                if self.is_bg(me) != was_bg {
                    self.broadcast_presence(me);
                }
            }
            "invite-create" => {
                let token = random_token::<18>();
                let expires = now_ms() + INVITE_TTL;
                self.db.invites.insert(token.clone(), Invite { from: me.to_owned(), expires });
                self.dirty = true;
                tx.send(&reply(m, json!({ "t": "invite-created", "token": token, "expires": expires })));
            }
            "invite-info" => tx.send(&reply(
                m,
                match self.invite_from(m) {
                    Some(from) => json!({ "t": "invite-info", "from": self.public_profile(&from, me) }),
                    None => json!({ "t": "invite-info", "error": "Invito non valido o scaduto" }),
                },
            )),
            "invite-accept" => {
                let fail = |e: &str| tx.send(&reply(m, json!({ "t": "invite-accepted", "error": e })));
                let Some(from) = self.invite_from(m) else {
                    fail("Invito non valido o scaduto");
                    return None;
                };
                if from == me {
                    fail("Non puoi accettare un tuo invito");
                    return None;
                }
                self.db.invites.shift_remove(m.get("token")?.as_str()?); // monouso
                let key = pair_key(me, &from);
                if !self.db.friendships.contains(&key) {
                    self.db.friendships.push(key);
                }
                self.dirty = true;
                let friend = self.public_profile(&from, me);
                tx.send(&reply(m, json!({ "t": "invite-accepted", "friend": friend })));
                self.send_others(me, Some(id), &json!({ "t": "friend-added", "friend": friend }));
                self.send_to(&from, &json!({ "t": "friend-added", "friend": self.public_profile(me, &from) }));
            }
            "friend-remove" => self.remove_friend(me, m.get("username")?.as_str()?),
            "signal" => {
                // Segnali WebRTC: gia' cifrati e autenticati dai client, li inoltriamo e basta.
                let to = friend(self)?;
                self.send_to(to, &json!({ "t": "signal", "from": me, "data": text(m, "data", MAX_SIGNAL)? }));
            }
            "pq-ct" => {
                // Segreto ML-KEM gia' sigillato dal client. Si deposita una volta sola.
                let to = friend(self)?;
                let data = text(m, "data", 4096)?;
                let key = format!("{me}>{to}");
                if self.db.pq_cts.contains_key(&key) {
                    return None;
                }
                self.db.pq_cts.insert(key, data.to_owned());
                self.dirty = true;
                self.send_to(to, &json!({ "t": "pq-ct", "from": me, "data": data }));
            }
            "relay" => {
                // Messaggio cifrato end-to-end: in coda fino alla conferma di ricezione.
                let to = friend(self)?;
                let item = Item {
                    id: text(m, "id", 64)?.into(),
                    from: me.into(),
                    gid: None,
                    data: text(m, "data", MAX_WS_PAYLOAD)?.into(),
                    ts: now_ms(),
                };
                let stored = json!({ "t": "relay-stored", "id": item.id });
                if !self.enqueue(to, item) {
                    tx.send(&json!({ "t": "relay-rejected", "id": stored["id"], "reason": "coda piena" }));
                    return None;
                }
                tx.send(&stored);
                if let Some(kind) = m.get("notify").and_then(Value::as_str) {
                    self.push_if_away(to, me, kind, None);
                }
            }
            "relay-ack" => {
                let ids: IndexSet<&str> = m.get("ids")?.as_array()?.iter().filter_map(Value::as_str).collect();
                let q = self.db.queue.get_mut(me)?;
                q.retain(|x| !ids.contains(x.id.as_str()));
                if q.is_empty() {
                    self.db.queue.shift_remove(me);
                }
                self.dirty = true;
            }
            "notify" => {
                // il messaggio e' andato in P2P: se l'amico non sta guardando l'app, una notifica
                let to = friend(self)?;
                self.push_if_away(to, me, m.get("kind")?.as_str()?, None);
            }
            "ring" => {
                // chiamata verso un amico con l'app in background: la notifica lo fa "squillare"
                let to = friend(self)?;
                let video = m.get("video").and_then(Value::as_bool).unwrap_or(false);
                let pushed = self.push_if_away(to, me, if video { "video" } else { "call" }, None);
                tx.send(&reply(m, json!({ "t": "ring-result", "pushed": pushed })));
            }
            "push-subscribe" => return self.subscribe(me, m),
            "push-unsubscribe" => self.drop_subscription(me, text(m, "endpoint", 1024)?),
            t @ ("group-create" | "group-update") => {
                let mut done = reply(m, json!({ "t": "group-done", "gid": m.get("gid") }));
                if let Err(e) = self.group_set(me, m, t == "group-create") {
                    done["error"] = json!(e);
                }
                // prima lo stato del gruppo, poi la risposta: il client lo trova gia' pronto
                tx.send(&done);
            }
            "group-leave" => {
                let gid = m.get("gid")?.as_str()?;
                let g = self.db.groups.get(gid).filter(|g| g.members.iter().any(|u| u == me))?;
                if g.owner == me {
                    // il proprietario che esce chiude il gruppo per tutti
                    let g = self.db.groups.shift_remove(gid)?;
                    self.dirty = true;
                    for u in &g.members {
                        self.send_to(u, &json!({ "t": "group-removed", "gid": gid, "closed": true }));
                    }
                } else {
                    self.group_drop(gid, me);
                }
            }
            "group-relay" => {
                // Gia' cifrato con la chiave del gruppo: una copia nella coda di ogni altro membro.
                let gid = m.get("gid")?.as_str()?;
                let g = self.db.groups.get(gid).filter(|g| g.members.iter().any(|u| u == me))?;
                let to: Vec<String> = g.members.iter().filter(|u| *u != me).cloned().collect();
                let item = Item {
                    id: text(m, "id", 64)?.into(),
                    from: me.into(),
                    gid: Some(gid.into()),
                    data: text(m, "data", MAX_WS_PAYLOAD)?.into(),
                    ts: now_ms(),
                };
                let full = to.iter().filter(|u| !self.enqueue(u, item.clone())).count();
                // chi non ha l'app davanti riceve una notifica (solo "chi" e "in quale gruppo")
                if let Some(kind) = m.get("notify").and_then(Value::as_str).filter(|k| matches!(*k, "msg" | "voice")) {
                    for u in &to {
                        self.push_if_away(u, me, kind, Some(gid));
                    }
                }
                tx.send(&json!({ "t": "group-stored", "id": item.id, "full": full }));
            }
            _ => {}
        }
        Some(())
    }

    /// Mette in coda e consegna subito a chi e' collegato. `false` se la coda e' piena.
    fn enqueue(&mut self, to: &str, item: Item) -> bool {
        if self.db.queue.get(to).is_some_and(|q| q.len() >= MAX_QUEUE_PER_USER) {
            return false;
        }
        self.send_to(to, &json!({ "t": "relay-batch", "items": [&item] }));
        self.db.queue.entry(to.to_owned()).or_default().push(item);
        self.dirty = true;
        true
    }

    fn invite_from(&self, m: &Value) -> Option<String> {
        let inv = self.db.invites.get(m.get("token")?.as_str()?)?;
        (inv.expires >= now_ms() && self.db.users.contains_key(&inv.from)).then(|| inv.from.clone())
    }

    fn remove_friend(&mut self, me: &str, other: &str) {
        let key = pair_key(me, other);
        let before = self.db.friendships.len();
        self.db.friendships.retain(|p| *p != key);
        let were_friends = self.db.friendships.len() != before;
        self.db.pq_cts.shift_remove(&format!("{me}>{other}"));
        self.db.pq_cts.shift_remove(&format!("{other}>{me}"));
        self.dirty = true;
        self.send_to(me, &json!({ "t": "friend-removed", "username": other }));
        if !were_friends {
            return; // un estraneo non deve poter mandare avvisi ad altri
        }
        self.send_to(other, &json!({ "t": "friend-removed", "username": me }));
        // Il proprietario di un gruppo distribuisce la chiave tramite le amicizie:
        // se l'amicizia finisce, l'ex amico esce dai suoi gruppi.
        let has = |g: &Group, owner: &str, u: &str| g.owner == owner && g.members.iter().any(|x| x == u);
        let drops: Vec<(String, &str)> = self
            .db
            .groups
            .iter()
            .filter_map(|(gid, g)| {
                let who = if has(g, me, other) {
                    other
                } else if has(g, other, me) {
                    me
                } else {
                    return None;
                };
                Some((gid.clone(), who))
            })
            .collect();
        for (gid, who) in drops {
            self.group_drop(&gid, who);
        }
    }

    // ------------------------------------------------------------ gruppi
    /// Cio' che un membro vede di un gruppo: chi c'e' e le SUE buste. Il nome del
    /// gruppo e la chiave sono dentro le buste, cifrati.
    fn group_view(&self, gid: &str, g: &Group, viewer: &str) -> Value {
        let members: Vec<Value> = g
            .members
            .iter()
            .filter_map(|u| self.db.users.get(u).map(|x| json!({ "username": u, "displayName": x.display_name })))
            .collect();
        let env: Map<String, Value> =
            g.env.iter().filter_map(|(e, by)| by.get(viewer).map(|s| (e.clone(), json!(s)))).collect();
        json!({ "gid": gid, "owner": g.owner, "epoch": g.epoch, "rekey": g.rekey, "members": members, "env": env })
    }

    /// Solo il proprietario crea e cambia un gruppo: ogni modifica (membri, nome)
    /// porta una chiave nuova (epoch + 1) con le buste per ciascun membro.
    fn group_set(&mut self, me: &str, m: &Value, create: bool) -> Result<(), String> {
        let bad = || "Richiesta non valida".to_owned();
        let gid = m.get("gid").and_then(Value::as_str).filter(|g| crate::util::is_token(g, 16, 32)).ok_or_else(bad)?;
        let members = m.get("members").and_then(Value::as_array).ok_or_else(bad)?;
        let env = m.get("env").filter(|e| e.is_object()).ok_or_else(bad)?;
        let epoch = m.get("epoch").and_then(Value::as_u64).ok_or_else(bad)?;
        let old = self.db.groups.get(gid);
        if create {
            if old.is_some() {
                return Err("Gruppo già esistente".into());
            }
            if self.db.groups.values().filter(|g| g.owner == me).count() >= MAX_GROUPS_PER_OWNER {
                return Err("Hai troppi gruppi".into());
            }
            if epoch != 1 {
                return Err(bad());
            }
        } else {
            let g = old.filter(|g| g.owner == me).ok_or("Solo chi ha creato il gruppo può modificarlo")?;
            if Some(epoch) != g.epoch.checked_add(1) {
                return Err("Il gruppo è cambiato nel frattempo, riprova".into());
            }
        }
        let members: IndexSet<&str> = members.iter().map(Value::as_str).collect::<Option<_>>().ok_or_else(bad)?;
        if !members.contains(me) || !(2..=MAX_GROUP_MEMBERS).contains(&members.len()) {
            return Err(format!("Un gruppo ha da 2 a {MAX_GROUP_MEMBERS} persone"));
        }
        let mut envelopes = IndexMap::new();
        for u in &members {
            if *u != me && !(self.db.users.contains_key(*u) && self.are_friends(me, u)) {
                return Err(format!("{u} non è tra i tuoi amici"));
            }
            let e = text(env, u, 16 * 1024).ok_or_else(|| format!("Manca la chiave per {u}"))?;
            envelopes.insert((*u).to_owned(), e.to_owned());
        }

        let g = self.db.groups.entry(gid.to_owned()).or_insert_with(|| Group {
            owner: me.to_owned(),
            members: vec![],
            epoch: 0,
            env: IndexMap::new(),
            rekey: false,
            extra: Map::from_iter([("created".to_owned(), json!(now_ms()))]),
        });
        let before = std::mem::replace(&mut g.members, members.iter().map(|u| (*u).to_owned()).collect());
        g.epoch = epoch;
        g.env.insert(epoch.to_string(), envelopes);
        g.env.retain(|e, _| e.parse::<u64>().is_ok_and(|e| e.saturating_add(GROUP_EPOCHS_KEPT) > epoch));
        g.rekey = false;
        self.dirty = true;
        self.group_notify(gid);
        for u in before.iter().filter(|u| !members.contains(u.as_str())) {
            self.send_to(u, &json!({ "t": "group-removed", "gid": gid }));
        }
        Ok(())
    }

    fn group_notify(&self, gid: &str) {
        let g = &self.db.groups[gid];
        for u in &g.members {
            self.send_to(u, &json!({ "t": "group", "group": self.group_view(gid, g, u) }));
        }
    }

    /// Un membro esce (o viene tolto per fine amicizia): da subito non riceve piu'
    /// nulla; il proprietario, appena e' online, genera una chiave nuova (rekey).
    fn group_drop(&mut self, gid: &str, u: &str) {
        let Some(g) = self.db.groups.get_mut(gid) else { return };
        g.members.retain(|x| x != u);
        for by_member in g.env.values_mut() {
            by_member.shift_remove(u);
        }
        self.dirty = true;
        if g.members.len() < 2 || !g.members.contains(&g.owner) {
            let left = self.db.groups.shift_remove(gid).map(|g| g.members).unwrap_or_default();
            for x in left.iter().map(String::as_str).chain([u]) {
                self.send_to(x, &json!({ "t": "group-removed", "gid": gid, "closed": true }));
            }
        } else {
            g.rekey = true;
            self.send_to(u, &json!({ "t": "group-removed", "gid": gid }));
            self.group_notify(gid);
        }
    }

    pub fn add_user(&mut self, username: &str, user: User) {
        self.db.users.insert(username.to_owned(), user);
        self.dirty = true;
    }
}
