//! Riunioni: il server fa solo da "centralino". Tiene una stanza per ogni riunione
//! aperta, con la sala d'attesa, e inoltra i segnali WebRTC tra l'host e gli ospiti.
//! Audio, video e chat passano tra i browser, ospitati dall'host. I segnali sono
//! cifrati con un segreto che sta solo nel link (dopo il #).
use crate::core::{ConnId, Tx, MAX_SIGNAL};
use crate::util::{is_token, random_token, text};
use serde_json::{json, Value};
use std::collections::HashMap;

const MAX_KNOCKS: usize = 32;

struct Guest {
    conn: ConnId,
    tx: Tx,
    admitted: bool,
}

struct Room {
    host: ConnId,
    host_tx: Tx,
    host_user: String,
    guests: HashMap<String, Guest>,
}

/// Il posto di una connessione: la stanza e, per gli ospiti, il loro identificativo.
#[derive(Clone)]
struct Seat {
    room: String,
    pid: Option<String>,
}

#[derive(Default)]
pub struct Meetings {
    rooms: HashMap<String, Room>,
    seats: HashMap<ConnId, Seat>,
}

fn error(tx: &Tx, e: &str) {
    tx.send(&json!({ "t": "meet-error", "error": e }));
}

impl Meetings {
    /// Chiude la stanza per tutti gli ospiti.
    fn close_room(&mut self, id: &str) -> Option<Room> {
        let room = self.rooms.remove(id)?;
        self.seats.remove(&room.host);
        for g in room.guests.values() {
            g.tx.send(&json!({ "t": "meet-ended", "reason": "host" }));
            self.seats.remove(&g.conn);
        }
        Some(room)
    }

    pub fn leave(&mut self, conn: ConnId) {
        let Some(seat) = self.seats.remove(&conn) else { return };
        match seat.pid {
            None => {
                self.close_room(&seat.room);
            }
            Some(pid) => {
                if let Some(room) = self.rooms.get_mut(&seat.room) {
                    room.guests.remove(&pid);
                    room.host_tx.send(&json!({ "t": "meet-left", "pid": pid }));
                }
            }
        }
    }

    pub fn handle(&mut self, conn: ConnId, user: Option<&str>, tx: &Tx, m: &Value) -> Option<()> {
        let seat = self.seats.get(&conn).cloned();
        let room_id = || m.get("room")?.as_str().filter(|r| is_token(r, 16, 32));
        match m.get("t")?.as_str()? {
            "meet-open" => {
                let Some(user) = user else {
                    error(tx, "Per ospitare una riunione devi accedere");
                    return None;
                };
                let id = room_id()?;
                if seat.is_some() {
                    return None;
                }
                if self.rooms.get(id).is_some_and(|r| r.host_user != user) {
                    error(tx, "Riunione già ospitata da un altro utente");
                    return None;
                }
                if let Some(old) = self.close_room(id) {
                    // l'host ha riaperto la pagina: la vecchia sessione termina
                    old.host_tx.send(&json!({ "t": "meet-ended", "reason": "replaced" }));
                }
                let room = Room { host: conn, host_tx: tx.clone(), host_user: user.to_owned(), guests: HashMap::new() };
                self.rooms.insert(id.to_owned(), room);
                self.seats.insert(conn, Seat { room: id.to_owned(), pid: None });
                tx.send(&json!({ "t": "meet-opened" }));
            }
            "meet-knock" => {
                let id = room_id()?;
                let data = text(m, "data", 4096)?;
                if seat.is_some() {
                    return None;
                }
                let Some(room) = self.rooms.get_mut(id) else {
                    error(tx, "La riunione non è attiva: l'host deve avere la pagina aperta");
                    return None;
                };
                if room.guests.len() >= MAX_KNOCKS {
                    error(tx, "Riunione piena");
                    return None;
                }
                let pid = random_token::<9>();
                room.guests.insert(pid.clone(), Guest { conn, tx: tx.clone(), admitted: false });
                tx.send(&json!({ "t": "meet-waiting", "pid": pid }));
                room.host_tx.send(&json!({ "t": "meet-knock", "pid": pid, "user": user, "data": data }));
                self.seats.insert(conn, Seat { room: id.to_owned(), pid: Some(pid) });
            }
            t @ ("meet-admit" | "meet-deny" | "meet-kick") => {
                let seat = seat.filter(|s| s.pid.is_none())?;
                let room = self.rooms.get_mut(&seat.room)?;
                let pid = m.get("pid")?.as_str()?;
                if t == "meet-admit" {
                    let g = room.guests.get_mut(pid)?;
                    g.admitted = true;
                    g.tx.send(&json!({ "t": "meet-admitted" }));
                } else {
                    let g = room.guests.remove(pid)?;
                    let reason = if t == "meet-deny" { "denied" } else { "kicked" };
                    g.tx.send(&json!({ "t": "meet-ended", "reason": reason }));
                    self.seats.remove(&g.conn);
                }
            }
            "meet-signal" => {
                let seat = seat?;
                let data = text(m, "data", MAX_SIGNAL)?;
                let room = self.rooms.get(&seat.room)?;
                match seat.pid {
                    None => {
                        let g = room.guests.get(m.get("pid")?.as_str()?).filter(|g| g.admitted)?;
                        g.tx.send(&json!({ "t": "meet-signal", "data": data }));
                    }
                    Some(pid) => {
                        room.guests.get(&pid).filter(|g| g.admitted)?;
                        room.host_tx.send(&json!({ "t": "meet-signal", "pid": pid, "data": data }));
                    }
                }
            }
            "meet-leave" => self.leave(conn),
            _ => {}
        }
        Some(())
    }
}
