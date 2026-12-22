use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use hmac::{Hmac, Mac};
use rand_core::{OsRng, RngCore};
use serde_json::Value;
use sha2::Sha256;
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

/// Millisecondi dal 1970, come `Date.now()`: e' il formato delle date nel file dati.
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    OsRng.fill_bytes(&mut b);
    b
}

pub fn random_token<const N: usize>() -> String {
    URL_SAFE_NO_PAD.encode(random_bytes::<N>())
}

/// Lunghezza come la conta JavaScript (unita' UTF-16): i limiti sono gli stessi del client.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

pub fn js_truncate(s: &str, max: usize) -> String {
    let mut used = 0;
    s.chars()
        .take_while(|c| {
            used += c.len_utf16();
            used <= max
        })
        .collect()
}

/// Il campo `key` se e' una stringa non vuota lunga al massimo `max`.
pub fn text<'a>(v: &'a Value, key: &str, max: usize) -> Option<&'a str> {
    let s = v.get(key)?.as_str()?;
    // i byte UTF-8 sono sempre almeno quante le unita' UTF-16: di solito basta questo controllo
    (!s.is_empty() && (s.len() <= max || js_len(s) <= max)).then_some(s)
}

pub fn is_token(s: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn valid_username(s: &str) -> bool {
    (3..=32).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
}

/// scrypt con i parametri predefiniti di Node (N=16384, r=8, p=1): gli account esistenti restano validi.
pub fn hash_auth(auth_key: &str, salt: &str) -> String {
    let params = scrypt::Params::new(14, 8, 1, 32).expect("parametri scrypt validi");
    let mut out = [0u8; 32];
    scrypt::scrypt(auth_key.as_bytes(), salt.as_bytes(), &params, &mut out).expect("lunghezza scrypt valida");
    STANDARD.encode(out)
}

pub fn safe_equal(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

/// Sale finto ma stabile per i nomi utente che non esistono.
pub fn fake_salt(secret: &str, username: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("HMAC accetta ogni chiave");
    mac.update(username.as_bytes());
    let mut s = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    s.truncate(22);
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // Valori prodotti da Node con le stesse funzioni di server.js.
    #[test]
    fn hash_uguale_a_node() {
        assert_eq!(hash_auth("chiave-di-prova", "sale-di-prova"), "CbfkbfjyBQg7OTXJn7crffMubZSJNux2tC7G8J78fx0=");
        assert_eq!(fake_salt("segreto", "nessuno"), "ciW4T9-T41n2emBRJ-BCbA");
    }

    #[test]
    fn limiti_contati_come_javascript() {
        let v = json!({ "a": "😀😀", "vuota": "", "n": 3 });
        assert_eq!(text(&v, "a", 4), Some("😀😀"));
        assert_eq!(text(&v, "a", 3), None);
        assert_eq!(text(&v, "vuota", 10), None);
        assert_eq!(text(&v, "n", 10), None);
        assert_eq!(js_truncate("ab😀c", 3), "ab");
        assert_eq!(js_truncate("ab😀c", 4), "ab😀");
    }

    #[test]
    fn nomi_utente() {
        assert!(valid_username("marco.g-1_x"));
        for no in ["ab", "Marco", "con spazio", "perché", &"x".repeat(33)] {
            assert!(!valid_username(no), "{no}");
        }
    }
}
