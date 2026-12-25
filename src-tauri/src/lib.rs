pub mod crypto;
pub mod live;
mod mainsail;
pub mod tx;

use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::time::Duration;
use tauri::Manager;
use zeroize::Zeroize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DerivedWallet {
    address: String,
    public_key: String,
}

#[tauri::command]
fn derive_wallet(mut passphrase: String, network: u8) -> Result<DerivedWallet, String> {
    let kp = crypto::KeyPair::from_passphrase(passphrase.trim());
    passphrase.zeroize();
    let kp = kp?;
    Ok(DerivedWallet {
        address: crypto::address_from_public_key(&kp.public, network),
        public_key: kp.public_hex(),
    })
}

#[tauri::command]
fn validate_address(address: String, network: u8) -> bool {
    crypto::decode_address(&address, network).is_ok()
}

#[tauri::command]
fn generate_mnemonic(words: usize) -> Result<String, String> {
    crypto::generate_mnemonic(words)
}

#[derive(Serialize)]
struct BuiltTx {
    tx: tx::TxData,
    size: usize,
}

#[tauri::command]
fn build_transaction(request: tx::BuildRequest) -> Result<BuiltTx, String> {
    let t = tx::build_and_sign(&request)?;
    let size = tx::serialize(&t, true, true)?.len();
    Ok(BuiltTx { tx: t, size })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SignedMessage {
    message: String,
    public_key: String,
    signature: String,
}

#[tauri::command]
fn sign_message(message: String, mut passphrase: String, expected_address: String, network: u8) -> Result<SignedMessage, String> {
    let kp = crypto::KeyPair::from_passphrase(passphrase.trim());
    passphrase.zeroize();
    let kp = kp?;
    if crypto::address_from_public_key(&kp.public, network) != expected_address {
        return Err("This passphrase does not belong to this wallet".into());
    }
    // a signed message is meant to be shared: never sign one that is a passphrase
    if crypto::looks_like_secret(&message, &[&kp.public]) {
        return Err("The message looks like a passphrase. Signed messages are meant to be shared, so it was not signed.".into());
    }
    let sig = kp.sign_ecdsa(&crypto::sha256(message.as_bytes()));
    Ok(SignedMessage { message, public_key: kp.public_hex(), signature: hex::encode(sig) })
}

#[tauri::command]
fn verify_message(message: String, public_key: String, signature: String) -> Result<bool, String> {
    let pk = hex::decode(public_key.trim()).map_err(|_| "Public key is not valid hex")?;
    let sig = hex::decode(signature.trim()).map_err(|_| "Signature is not valid hex")?;
    Ok(crypto::verify_any(&crypto::sha256(message.as_bytes()), &sig, &pk))
}

#[tauri::command]
fn address_from_public_key(public_key: String, network: u8) -> Result<String, String> {
    let pk = hex::decode(public_key.trim()).map_err(|_| "Public key is not valid hex")?;
    k256::PublicKey::from_sec1_bytes(&pk).map_err(|_| "Invalid public key")?;
    Ok(crypto::address_from_public_key(&pk, network))
}

// ---------- Mainsail (ARK on an EVM; see mainsail.rs) ----------

#[tauri::command]
fn ms_derive_wallet(mut passphrase: String) -> Result<DerivedWallet, String> {
    let kp = crypto::KeyPair::from_passphrase(passphrase.trim());
    passphrase.zeroize();
    let kp = kp?;
    Ok(DerivedWallet { address: mainsail::address_from_public_key(&kp.public)?, public_key: kp.public_hex() })
}

#[tauri::command]
fn ms_validate_address(address: String) -> bool {
    mainsail::parse_address(&address).is_ok()
}

/// EIP-55 form of each address (None where one is not a valid 0x address or fails its checksum).
#[tauri::command]
fn ms_checksum_addresses(addresses: Vec<String>) -> Vec<Option<String>> {
    addresses.iter().map(|a| mainsail::parse_address(a).ok().map(|raw| mainsail::checksum(&raw))).collect()
}

#[tauri::command]
fn ms_address_from_public_key(public_key: String) -> Result<String, String> {
    let pk = hex::decode(public_key.trim()).map_err(|_| "Public key is not valid hex")?;
    mainsail::address_from_public_key(&pk)
}

/// What a transaction would call (no keys): for the gas estimate.
#[tauri::command]
fn ms_describe_call(request: mainsail::CallRequest) -> Result<mainsail::Call, String> {
    mainsail::describe_call(request)
}

/// A transaction to sign, optionally with (or saving) the wallet's testnet passphrase kept in
/// the Keychain (see `vault`).
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct MsSign {
    #[serde(flatten)]
    request: mainsail::BuildRequest,
    #[serde(default)]
    use_saved: bool,
    #[serde(default)]
    remember: bool,
}

/// Off the main thread: reading the Keychain may show its own access prompt.
#[tauri::command]
async fn ms_build_transaction(mut request: MsSign) -> Result<mainsail::SignedTx, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let r = &mut request.request;
        if request.use_saved || request.remember {
            vault::check_testnet(r.chain_id, &r.expected_address)?;
        }
        if request.use_saved {
            r.passphrase.zeroize();
            r.passphrase = vault::load(&r.expected_address)?;
        }
        let signed = mainsail::build_and_sign(r)?;
        // build_and_sign has checked the passphrase belongs to the wallet, so only a working one is saved
        if request.remember && !request.use_saved {
            vault::save(&r.expected_address, &r.passphrase)?;
        }
        Ok(signed)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Whether passphrases can be saved on this system (the macOS Keychain only, for now).
#[tauri::command]
fn ms_passphrase_supported() -> bool {
    cfg!(target_os = "macos")
}

/// Which of these testnet wallets have a passphrase saved in the Keychain.
#[tauri::command]
fn ms_passphrase_saved(addresses: Vec<String>) -> Vec<bool> {
    addresses.iter().map(|a| vault::has(a)).collect()
}

/// Deletes a wallet's saved passphrase (nothing to do when there is none).
#[tauri::command]
fn ms_passphrase_forget(address: String) -> Result<(), String> {
    vault::forget(&address)
}

/// Testnet passphrases the user chose to save, in the login Keychain (macOS only): one generic
/// password per Mainsail testnet address. Mainnet passphrases are never saved.
mod winstate;

mod vault {
    use zeroize::Zeroize;

    const SERVICE: &str = "ARK Wallet testnet passphrase";
    const TESTNET_CHAIN_ID: u64 = 11812;

    fn key(address: &str) -> Result<String, String> {
        let a = address.trim();
        if !(a.len() == 42 && a.starts_with("0x") && a[2..].chars().all(|c| c.is_ascii_hexdigit())) {
            return Err("Only Mainsail testnet passphrases can be saved".into());
        }
        Ok(a.to_ascii_lowercase())
    }

    pub fn check_testnet(chain_id: u64, address: &str) -> Result<(), String> {
        if chain_id != TESTNET_CHAIN_ID {
            return Err("Saved passphrases are for testnet only".into());
        }
        key(address).map(|_| ())
    }

    #[cfg(target_os = "macos")]
    pub fn save(address: &str, passphrase: &str) -> Result<(), String> {
        let mut words = passphrase.split_whitespace().collect::<Vec<_>>().join(" ");
        let r = security_framework::passwords::set_generic_password(SERVICE, &key(address)?, words.as_bytes())
            .map_err(|e| format!("Could not save the passphrase in the Keychain: {e}"));
        words.zeroize();
        r
    }

    #[cfg(target_os = "macos")]
    pub fn load(address: &str) -> Result<String, String> {
        let mut bytes = security_framework::passwords::get_generic_password(SERVICE, &key(address)?)
            .map_err(|_| "No saved passphrase for this wallet")?;
        let r = String::from_utf8(bytes.clone()).map_err(|_| "The saved passphrase is unreadable".to_string());
        bytes.zeroize();
        r
    }

    #[cfg(target_os = "macos")]
    pub fn has(address: &str) -> bool {
        load(address).map(|mut p| p.zeroize()).is_ok()
    }

    #[cfg(target_os = "macos")]
    pub fn forget(address: &str) -> Result<(), String> {
        match security_framework::passwords::delete_generic_password(SERVICE, &key(address)?) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == -25300 => Ok(()), // errSecItemNotFound
            Err(e) => Err(format!("Could not delete the saved passphrase: {e}")),
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub fn save(_: &str, _: &str) -> Result<(), String> {
        Err("Saving passphrases needs the macOS Keychain".into())
    }
    #[cfg(not(target_os = "macos"))]
    pub fn load(_: &str) -> Result<String, String> {
        Err("Saving passphrases needs the macOS Keychain".into())
    }
    #[cfg(not(target_os = "macos"))]
    pub fn has(_: &str) -> bool {
        false
    }
    #[cfg(not(target_os = "macos"))]
    pub fn forget(_: &str) -> Result<(), String> {
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        #[test]
        fn only_testnet_addresses() {
            let a = "0x7783464d965A1E6a13B19b8222C56C53d32414ad";
            assert!(super::check_testnet(11812, a).is_ok());
            assert!(super::check_testnet(1, a).is_err());
            assert!(super::check_testnet(11812, "AN9NiarjAVwGiaXPjM9dxJZEEBC93txSup").is_err());
            assert_eq!(super::key(a).unwrap(), a.to_ascii_lowercase());
        }
    }
}

#[tauri::command]
fn ms_validator_public_key(mut passphrase: String) -> Result<String, String> {
    let r = mainsail::validator_public_key(&passphrase);
    passphrase.zeroize();
    r
}

#[tauri::command]
fn ms_sign_message(message: String, mut passphrase: String, expected_address: String) -> Result<SignedMessage, String> {
    let kp = crypto::KeyPair::from_passphrase(passphrase.trim());
    passphrase.zeroize();
    let kp = kp?;
    if !mainsail::address_from_public_key(&kp.public)?.eq_ignore_ascii_case(expected_address.trim()) {
        return Err("This passphrase does not belong to this wallet".into());
    }
    if crypto::looks_like_secret(&message, &[&kp.public]) {
        return Err("The message looks like a passphrase. Signed messages are meant to be shared, so it was not signed.".into());
    }
    let signature = mainsail::sign_message(&kp, &message)?;
    Ok(SignedMessage { message, public_key: kp.public_hex(), signature })
}

/// `signer` is a public key or a 0x address.
#[tauri::command]
fn ms_verify_message(message: String, signer: String, signature: String) -> Result<bool, String> {
    mainsail::verify_message(&message, &signer, &signature)
}

// ---------- HTTP (done in Rust to avoid CORS issues with custom nodes) ----------

/// One shared client so connections (TLS sessions) are reused across requests.
/// Timeouts come from measuring api.ark.io: successful calls take 0.1-3.3s and the server
/// itself gives up with a 500 at ~3.3s, so anything past 10s is a stalled connection.
fn client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c.clone());
    }
    let c = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(10))
        .pool_idle_timeout(Duration::from_secs(90))
        .user_agent("ark-wallet-desktop/0.1")
        .build()
        .map_err(|e| e.to_string())?;
    Ok(CLIENT.get_or_init(|| c).clone())
}

fn check_url(url: &str) -> Result<(), String> {
    if url.starts_with("https://") || url.starts_with("http://") {
        Ok(())
    } else {
        Err("Only http(s) URLs are allowed".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HttpResponse {
    status: u16,
    body: Value,
    /// Seconds from a Retry-After header (sent with 429 responses), if any.
    retry_after: Option<f64>,
}

async fn finish(resp: reqwest::Response) -> Result<HttpResponse, String> {
    let status = resp.status().as_u16();
    let retry_after = resp
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<f64>().ok());
    let text = resp.text().await.map_err(|e| format!("Network error: {e}"))?;
    let body = serde_json::from_str(&text).unwrap_or(Value::String(text));
    Ok(HttpResponse { status, body, retry_after })
}

fn net_err(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "Network error: the request timed out".into()
    } else if e.is_connect() {
        "Network error: could not connect to the server".into()
    } else {
        format!("Network error: {e}")
    }
}

#[tauri::command]
async fn http_get(url: String) -> Result<HttpResponse, String> {
    check_url(&url)?;
    let resp = client()?.get(&url).send().await.map_err(net_err)?;
    finish(resp).await
}

#[tauri::command]
async fn http_post(url: String, body: Value) -> Result<HttpResponse, String> {
    check_url(&url)?;
    let resp = client()?.post(&url).json(&body).send().await.map_err(net_err)?;
    finish(resp).await
}

// ---------- Exchange Worker ----------
// The only calls the Exchange tab makes: quote and create an order through the exchange Worker, which holds the
// aggregator API keys. The Worker URL is built in (EXCHANGE_WORKER_URL at build time overrides it, e.g. a local
// `wrangler dev`); fixed paths only, and a longer timeout than the ARK API calls because aggregator quotes and
// order creation can take a while.

const EXCHANGE_WORKER: &str = match option_env!("EXCHANGE_WORKER_URL") {
    Some(u) => u,
    None => "https://xc.geops.net",
};

fn drain_client() -> Result<reqwest::Client, String> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c.clone());
    }
    let c = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .user_agent("ark-wallet-desktop/0.1")
        .build()
        .map_err(|e| e.to_string())?;
    Ok(CLIENT.get_or_init(|| c).clone())
}

#[tauri::command]
async fn exchange_post(path: String, body: Value) -> Result<HttpResponse, String> {
    if !matches!(path.as_str(), "/health" | "/quote" | "/order") {
        return Err("Unknown exchange call".into());
    }
    let base = EXCHANGE_WORKER.trim_end_matches('/');
    let url = reqwest::Url::parse(base).map_err(|_| "The exchange service URL is not valid".to_string())?;
    let local = matches!(url.host_str(), Some("localhost") | Some("127.0.0.1") | Some("[::1]"));
    if !(url.scheme() == "https" || (url.scheme() == "http" && local)) {
        return Err("The exchange service must use https".into());
    }
    let resp = drain_client()?.post(format!("{base}{path}")).json(&body).send().await.map_err(net_err)?;
    finish(resp).await
}

/// EIP-55 check for a 0x address: "invalid", "unchecked" (all one case, so no checksum to verify),
/// "ok" (mixed case and the checksum matches) or "bad-checksum" (mixed case with a typo somewhere).
#[tauri::command]
fn evm_address_check(address: String) -> &'static str {
    crypto::evm_address_check(address.trim())
}

// ---------- Local state (wallet collection + settings; never secrets) ----------

fn state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("state.json"))
}

#[tauri::command]
fn load_state(app: tauri::AppHandle) -> Result<Value, String> {
    let p = state_path(&app)?;
    match std::fs::read_to_string(&p) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| e.to_string()),
        Err(_) => Ok(Value::Null),
    }
}

#[tauri::command]
fn save_state(app: tauri::AppHandle, state: Value) -> Result<(), String> {
    let p = state_path(&app)?;
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(&state).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    // the collection is not secret, but which addresses you own is private: owner-only access
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

/// macOS: the trackpad "swipe between pages" gesture (three fingers, or two-or-three) arrives as an
/// NSEvent swipe that the webview never sees. Watch for it and tell the UI to go back or forward.
#[cfg(target_os = "macos")]
fn install_swipe_back(app: &tauri::AppHandle) {
    use objc2_app_kit::{NSEvent, NSEventMask};
    use std::ptr::NonNull;
    use tauri::Emitter;

    let handle = app.clone();
    let block = block2::RcBlock::new(move |ev: NonNull<NSEvent>| -> *mut NSEvent {
        // AppKit convention (as in Safari): deltaX > 0 is the "back" swipe, deltaX < 0 is "forward"
        let dx = unsafe { ev.as_ref().deltaX() };
        if dx > 0.0 {
            let _ = handle.emit("nav-back", ());
        } else if dx < 0.0 {
            let _ = handle.emit("nav-forward", ());
        }
        ev.as_ptr()
    });
    // the monitor must live for the whole app run
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::Swipe, &block) };
    std::mem::forget(monitor);
    std::mem::forget(block);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .setup(|_app| {
            winstate::restore(_app);
            #[cfg(target_os = "macos")]
            install_swipe_back(_app.handle());
            Ok(())
        })
        .on_window_event(winstate::track)
        .invoke_handler(tauri::generate_handler![
            derive_wallet,
            validate_address,
            generate_mnemonic,
            build_transaction,
            sign_message,
            verify_message,
            address_from_public_key,
            http_get,
            http_post,
            live::live_open,
            live::live_close,
            exchange_post,
            evm_address_check,
            ms_derive_wallet,
            ms_validate_address,
            ms_checksum_addresses,
            ms_address_from_public_key,
            ms_describe_call,
            ms_build_transaction,
            ms_passphrase_supported,
            ms_passphrase_saved,
            ms_passphrase_forget,
            ms_validator_public_key,
            ms_sign_message,
            ms_verify_message,
            load_state,
            save_state
        ])
        .build(tauri::generate_context!())
        .expect("error while building ARK Wallet")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                winstate::save(app);
            }
        });
}
