//! Web Push: contenuto cifrato per il browser (RFC 8291) e firma VAPID (RFC 8292).
//! La notifica dice solo "chi" e "che cosa" (messaggio, trillo, chiamata):
//! il testo resta cifrato end-to-end e lo si legge aprendo l'app.
use crate::store::{PushSub, Vapid};
use crate::util::{now_ms, random_bytes};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes128Gcm, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hkdf::Hkdf;
use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use rand_core::OsRng;
use serde_json::json;
use sha2::Sha256;
use std::time::Duration;

const RECORD_SIZE: u32 = 4096;

pub struct Job {
    pub to: String,
    pub sub: PushSub,
    pub payload: String,
    pub ttl: u32,
    pub urgent: bool,
    pub topic: Option<String>,
}

pub enum Outcome {
    Sent,
    /// L'iscrizione non esiste piu': va dimenticata.
    Gone,
    Failed(String),
}

pub struct Pusher {
    client: reqwest::Client,
    key: SigningKey,
    public_key: String,
    subject: String,
}

/// Decodifica base64url o base64 classico, con o senza `=`.
fn decode(s: &str) -> Option<Vec<u8>> {
    let s: String = s
        .trim_end_matches('=')
        .chars()
        .map(|c| match c {
            '+' => '-',
            '/' => '_',
            c => c,
        })
        .collect();
    URL_SAFE_NO_PAD.decode(s).ok()
}

pub fn generate_vapid() -> Vapid {
    let key = SecretKey::random(&mut OsRng);
    Vapid {
        public_key: URL_SAFE_NO_PAD.encode(key.public_key().to_encoded_point(false)),
        private_key: URL_SAFE_NO_PAD.encode(key.to_bytes()),
    }
}

fn encrypt(plain: &[u8], ua_public: &PublicKey, auth: &[u8], salt: [u8; 16], server: &SecretKey) -> Option<Vec<u8>> {
    let ua = ua_public.to_encoded_point(false);
    let own = server.public_key().to_encoded_point(false);
    let shared = p256::ecdh::diffie_hellman(server.to_nonzero_scalar(), ua_public.as_affine());

    let info = [b"WebPush: info\0", ua.as_bytes(), own.as_bytes()].concat();
    let mut ikm = [0u8; 32];
    Hkdf::<Sha256>::new(Some(auth), shared.raw_secret_bytes()).expand(&info, &mut ikm).ok()?;
    let hk = Hkdf::<Sha256>::new(Some(&salt), &ikm);
    let (mut key, mut nonce) = ([0u8; 16], [0u8; 12]);
    hk.expand(b"Content-Encoding: aes128gcm\0", &mut key).ok()?;
    hk.expand(b"Content-Encoding: nonce\0", &mut nonce).ok()?;

    // un solo record: 0x02 segna l'ultimo
    let sealed =
        Aes128Gcm::new(&key.into()).encrypt(Nonce::from_slice(&nonce), [plain, &[2]].concat().as_slice()).ok()?;
    Some([&salt[..], &RECORD_SIZE.to_be_bytes(), &[own.len() as u8], own.as_bytes(), &sealed].concat())
}

impl Pusher {
    pub fn new(vapid: &Vapid, subject: String) -> Result<Self, String> {
        let raw = decode(&vapid.private_key).ok_or("chiave VAPID non valida nel file dati")?;
        let key = SigningKey::from_slice(&raw).map_err(|e| format!("chiave VAPID non valida nel file dati: {e}"))?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self { client, key, public_key: vapid.public_key.clone(), subject })
    }

    fn authorization(&self, origin: &str) -> String {
        let head = URL_SAFE_NO_PAD.encode(r#"{"typ":"JWT","alg":"ES256"}"#);
        let claims = json!({ "aud": origin, "exp": now_ms() / 1000 + 12 * 3600, "sub": self.subject });
        let body = format!("{head}.{}", URL_SAFE_NO_PAD.encode(claims.to_string()));
        let sig: Signature = self.key.sign(body.as_bytes());
        format!("vapid t={body}.{}, k={}", URL_SAFE_NO_PAD.encode(sig.to_bytes()), self.public_key)
    }

    pub async fn send(&self, job: &Job) -> Outcome {
        let Ok(url) = reqwest::Url::parse(&job.sub.endpoint) else {
            return Outcome::Failed("indirizzo non valido".into());
        };
        let body = decode(&job.sub.keys.p256dh)
            .and_then(|k| PublicKey::from_sec1_bytes(&k).ok())
            .zip(decode(&job.sub.keys.auth))
            .and_then(|(k, auth)| {
                encrypt(job.payload.as_bytes(), &k, &auth, random_bytes(), &SecretKey::random(&mut OsRng))
            });
        let Some(body) = body else {
            return Outcome::Failed("chiavi dell'iscrizione non valide".into());
        };
        let mut req = self
            .client
            .post(url.clone())
            .header("Authorization", self.authorization(&url.origin().ascii_serialization()))
            .header("TTL", job.ttl)
            .header("Urgency", if job.urgent { "high" } else { "normal" })
            .header("Content-Type", "application/octet-stream")
            .header("Content-Encoding", "aes128gcm");
        if let Some(t) = &job.topic {
            req = req.header("Topic", t);
        }
        match req.body(body).send().await {
            Ok(r) if r.status().is_success() => Outcome::Sent,
            Ok(r) if matches!(r.status().as_u16(), 404 | 410) => Outcome::Gone,
            Ok(r) => Outcome::Failed(format!("risposta {}", r.status())),
            // senza indirizzo: identifica il dispositivo e finirebbe nei log
            Err(e) => Outcome::Failed(format!("{:?}", e.without_url())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Esempio completo dell'appendice A di RFC 8291.
    #[test]
    fn esempio_rfc_8291() {
        let ua = PublicKey::from_sec1_bytes(
            &decode("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4").unwrap(),
        )
        .unwrap();
        let server = SecretKey::from_slice(&decode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw").unwrap()).unwrap();
        let salt = decode("DGv6ra1nlYgDCS1FRnbzlw").unwrap().try_into().unwrap();
        let out = encrypt(
            b"When I grow up, I want to be a watermelon",
            &ua,
            &decode("BTBZMqHH6r4Tts7J_aSIgg").unwrap(),
            salt,
            &server,
        );
        assert_eq!(
            URL_SAFE_NO_PAD.encode(out.unwrap()),
            "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
        );
    }
}
