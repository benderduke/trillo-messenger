//! Server di Trillo Messenger: accessi, presenza, inviti, inoltro dei segnali WebRTC
//! e coda temporanea di blob GIA' CIFRATI per chi e' offline.
//! Non vede mai messaggi in chiaro e non conserva lo storico.
mod core;
mod http;
mod meet;
mod push;
mod store;
mod util;
mod ws;

use crate::core::Core;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use tokio::sync::{Notify, Semaphore};

const DEFAULT_ICE: &str = r#"[{"urls":"stun:stun.l.google.com:19302"}]"#;
const DEFAULT_SUBJECT: &str = "https://github.com/benderduke/trillo-messenger";

pub struct App {
    core: Mutex<Core>,
    save: Notify,
    /// Una sola scrittura del file dati per volta.
    writing: Mutex<()>,
    data_file: PathBuf,
    pusher: push::Pusher,
    push_slots: Semaphore,
    /// scrypt usa 16 MB e molta CPU: pochi per volta, o il Raspberry si blocca.
    hash_slots: Semaphore,
    ice_servers: serde_json::Value,
    vapid_public: String,
    public_dir: Option<PathBuf>,
    trusted_proxies: Vec<IpAddr>,
    next_conn: AtomicU64,
}

impl App {
    /// Lavora sullo stato; al rilascio del lock partono salvataggio e notifiche.
    fn with<R>(self: &Arc<Self>, f: impl FnOnce(&mut Core) -> R) -> R {
        let (out, dirty, jobs) = {
            let mut core = self.core.lock().unwrap_or_else(PoisonError::into_inner);
            let out = f(&mut core);
            (out, std::mem::take(&mut core.dirty), std::mem::take(&mut core.jobs))
        };
        if dirty {
            self.save.notify_one();
        }
        for job in jobs {
            let app = self.clone();
            tokio::spawn(async move { app.deliver(job).await });
        }
        out
    }

    async fn deliver(self: Arc<Self>, job: push::Job) {
        let outcome = {
            let _slot = self.push_slots.acquire().await;
            self.pusher.send(&job).await
        };
        match outcome {
            push::Outcome::Sent => {}
            push::Outcome::Gone => self.with(|c| c.drop_subscription(&job.to, &job.sub.endpoint)),
            push::Outcome::Failed(e) => eprintln!("Push non riuscito: {e}"),
        }
    }

    fn save_now(&self) -> io::Result<()> {
        let _one = self.writing.lock().unwrap_or_else(PoisonError::into_inner);
        let json = {
            let core = self.core.lock().unwrap_or_else(PoisonError::into_inner);
            serde_json::to_vec(&core.db)?
        };
        store::write(&self.data_file, &json)
    }

    /// Salva poco dopo ogni modifica, raggruppando quelle ravvicinate.
    async fn saver(self: Arc<Self>) {
        loop {
            self.save.notified().await;
            tokio::time::sleep(Duration::from_millis(200)).await;
            let app = self.clone();
            let done = tokio::task::spawn_blocking(move || app.save_now()).await;
            if let Err(e) = done.unwrap_or_else(|e| Err(io::Error::other(e))) {
                eprintln!("Salvataggio non riuscito, riprovo tra 5 secondi: {e}");
                tokio::time::sleep(Duration::from_secs(5)).await;
                self.save.notify_one();
            }
        }
    }
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

async fn listen(port: u16) -> io::Result<tokio::net::TcpListener> {
    if let Some(host) = env("HOST") {
        return tokio::net::TcpListener::bind((host.as_str(), port)).await;
    }
    // come Node: IPv6 e IPv4 insieme, o solo IPv4 dove IPv6 e' spento
    match tokio::net::TcpListener::bind(("::", port)).await {
        Err(e) if e.kind() != io::ErrorKind::AddrInUse => tokio::net::TcpListener::bind(("0.0.0.0", port)).await,
        r => r,
    }
}

async fn stop_signal() {
    use tokio::signal::unix::{signal, SignalKind};
    let mut term = signal(SignalKind::terminate()).expect("gestore di SIGTERM");
    tokio::select! {
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}

async fn run() -> Result<(), String> {
    let port = match env("PORT") {
        Some(p) => p.parse().map_err(|_| format!("PORT non valida: {p}"))?,
        None => 8080,
    };
    let data_file = PathBuf::from(env("DATA_FILE").unwrap_or_else(|| "data/server.json".into()));
    let mut db = store::load(&data_file).map_err(|e| format!("Impossibile leggere {}: {e}", data_file.display()))?;
    let vapid = db.vapid.get_or_insert_with(push::generate_vapid).clone();
    let pusher = push::Pusher::new(&vapid, env("VAPID_SUBJECT").unwrap_or_else(|| DEFAULT_SUBJECT.into()))?;
    let ice = env("ICE_SERVERS").unwrap_or_else(|| DEFAULT_ICE.into());
    let ice_servers = serde_json::from_str(&ice).map_err(|e| format!("ICE_SERVERS non è JSON valido: {e}"))?;
    let trusted_proxies = env("TRUST_PROXY")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.parse().map_err(|_| format!("TRUST_PROXY contiene un IP non valido: {s}")))
        .collect::<Result<_, _>>()?;

    // prima la porta: se e' occupata si esce senza aver toccato il file dati
    let listener = listen(port).await.map_err(|e| format!("Impossibile aprire la porta {port}: {e}"))?;
    let app = Arc::new(App {
        core: Mutex::new(Core::new(db)),
        save: Notify::new(),
        writing: Mutex::new(()),
        data_file,
        pusher,
        push_slots: Semaphore::new(16),
        hash_slots: Semaphore::new(2),
        ice_servers,
        vapid_public: vapid.public_key,
        public_dir: env("PUBLIC_DIR").map(PathBuf::from),
        trusted_proxies,
        next_conn: AtomicU64::new(1),
    });
    app.save_now().map_err(|e| format!("Impossibile scrivere {}: {e}", app.data_file.display()))?;

    tokio::spawn(app.clone().saver());
    let hourly = app.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(3600)).await;
            hourly.with(Core::cleanup);
        }
    });

    println!("Trillo Messenger (Rust {}) su http://localhost:{port}", env!("CARGO_PKG_VERSION"));
    let service = http::router(app.clone()).into_make_service_with_connect_info::<SocketAddr>();
    tokio::select! {
        r = async { axum::serve(listener, service).await } => r.map_err(|e| e.to_string())?,
        _ = stop_signal() => {}
    }
    // le ultime modifiche possono non essere ancora su disco
    app.save_now().map_err(|e| format!("Salvataggio finale non riuscito: {e}"))
}

#[tokio::main]
async fn main() {
    let code = match run().await {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    };
    // le connessioni ancora aperte non devono trattenere l'uscita
    std::process::exit(code);
}
