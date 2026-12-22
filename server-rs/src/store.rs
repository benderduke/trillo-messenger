//! Il file dati: stesso formato JSON del server Node, cosi' si passa dall'uno
//! all'altro (e si torna indietro) senza conversioni. I campi sconosciuti restano intatti.
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

#[derive(Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Db {
    pub users: IndexMap<String, User>,
    pub sessions: IndexMap<String, Session>,
    /// Coppie "a|b" in ordine alfabetico.
    pub friendships: Vec<String>,
    pub invites: IndexMap<String, Invite>,
    pub queue: IndexMap<String, Vec<Item>>,
    pub push: IndexMap<String, Vec<PushSub>>,
    /// "da>a" -> segreto ML-KEM incapsulato da "da" verso "a", sigillato dai client.
    pub pq_cts: IndexMap<String, String>,
    pub groups: IndexMap<String, Group>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vapid: Option<Vapid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct User {
    pub display_name: String,
    pub auth_salt: String,
    pub hash_salt: String,
    pub auth_hash: String,
    pub public_key: Value,
    pub enc_private_key: Value,
    #[serde(default)]
    pub pq_public_key: Option<String>,
    #[serde(default)]
    pub psm: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize)]
pub struct Session {
    pub username: String,
    pub expires: i64,
}

#[derive(Serialize, Deserialize)]
pub struct Invite {
    pub from: String,
    pub expires: i64,
}

/// Messaggio gia' cifrato in attesa del destinatario.
#[derive(Serialize, Deserialize, Clone)]
pub struct Item {
    pub id: String,
    pub from: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gid: Option<String>,
    pub data: String,
    pub ts: i64,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct PushSub {
    pub endpoint: String,
    pub keys: PushKeys,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct PushKeys {
    pub p256dh: String,
    pub auth: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Vapid {
    pub public_key: String,
    pub private_key: String,
}

/// `env`: epoca -> membro -> busta con la chiave del gruppo, che il server non puo' aprire.
#[derive(Serialize, Deserialize)]
pub struct Group {
    pub owner: String,
    pub members: Vec<String>,
    pub epoch: u64,
    #[serde(default)]
    pub env: IndexMap<String, IndexMap<String, String>>,
    #[serde(default)]
    pub rekey: bool,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Se il file c'e' ma non si legge e' un errore: partire con un archivio vuoto
/// significherebbe sovrascrivere tutti gli account al primo salvataggio.
pub fn load(path: &Path) -> io::Result<Db> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Db::default()),
        Err(e) => Err(e),
    }
}

/// Scrittura atomica: file temporaneo, fsync, rinomina.
pub fn write(path: &Path, json: &[u8]) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(".tmp");
    let mut f = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
    // un file dati esistente mantiene i suoi permessi (per esempio per i backup)
    if let Ok(old) = fs::metadata(path) {
        f.set_permissions(fs::Permissions::from_mode(old.permissions().mode()))?;
    }
    f.write_all(json)?;
    f.sync_all()?;
    fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn il_file_di_node_non_perde_nulla() {
        // un account creato prima di push, post-quantistica e gruppi, piu' campi futuri
        let old = json!({
            "users": { "anna": { "displayName": "Anna", "authSalt": "s", "hashSalt": "h", "authHash": "x",
                "publicKey": { "kty": "EC", "crv": "P-256", "x": "1", "y": "2" },
                "encPrivateKey": { "salt": "a", "iv": "b", "data": "c" }, "psm": "ciao", "created": 5, "futuro": [1] } },
            "sessions": { "t": { "username": "anna", "expires": 9 } },
            "friendships": ["anna|bob"], "invites": {},
            "queue": { "anna": [{ "id": "1", "from": "bob", "data": "1.x.y", "ts": 3 }] },
            "secret": "abc", "vapid": { "publicKey": "p", "privateKey": "k" }, "altro": { "a": 1 }
        });
        let db: Db = serde_json::from_value(old.clone()).unwrap();
        let mut new = serde_json::to_value(&db).unwrap();
        assert_eq!(new["users"]["anna"]["pqPublicKey"], Value::Null);
        new["users"]["anna"].as_object_mut().unwrap().shift_remove("pqPublicKey");
        for (k, v) in old.as_object().unwrap() {
            assert_eq!(&new[k], v, "{k}");
        }
    }

    #[test]
    fn file_rovinato_e_file_assente() {
        let dir = std::env::temp_dir().join(format!("trillo-store-{}", std::process::id()));
        let file = dir.join("server.json");
        assert!(load(&file).unwrap().users.is_empty());
        write(&file, b"{ rotto").unwrap();
        assert!(load(&file).is_err());
        write(&file, b"{}").unwrap();
        assert!(load(&file).is_ok());
        fs::remove_dir_all(dir).unwrap();
    }
}
