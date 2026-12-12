use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::{rngs::OsRng, RngCore};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri_plugin_http::reqwest;
use tauri_plugin_opener::OpenerExt;

const CALLBACK: &str = "/chinotto-google-oauth";
const AUTHORIZE: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const WAIT: Duration = Duration::from_secs(240);
const MAX_REQUEST: u64 = 16384;

#[derive(Default)]
pub struct GoogleOAuthState(Mutex<Option<Arc<AtomicBool>>>);

struct Attempt<'a> {
    state: &'a GoogleOAuthState,
    cancelled: Arc<AtomicBool>,
}

impl GoogleOAuthState {
    fn begin(&self) -> Result<Attempt<'_>, String> {
        let mut current = self
            .0
            .lock()
            .map_err(|_| "Google sign-in is unavailable.")?;
        if current
            .as_ref()
            .is_some_and(|cancelled| !cancelled.load(Ordering::Acquire))
        {
            return Err("A Google sign-in is already in progress.".into());
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        *current = Some(Arc::clone(&cancelled));
        Ok(Attempt {
            state: self,
            cancelled,
        })
    }

    fn cancel(&self) {
        if let Ok(current) = self.0.lock() {
            if let Some(cancelled) = current.as_ref() {
                cancelled.store(true, Ordering::Release);
            }
        }
    }
}

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        if let Ok(mut current) = self.state.0.lock() {
            if current
                .as_ref()
                .is_some_and(|cancelled| Arc::ptr_eq(cancelled, &self.cancelled))
            {
                *current = None;
            }
        }
    }
}

fn random_value() -> String {
    let mut bytes = [0; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn valid_client_id(client_id: &str) -> bool {
    client_id
        .strip_suffix(".apps.googleusercontent.com")
        .is_some_and(|prefix| {
            !prefix.is_empty()
                && prefix.len() <= 128
                && prefix
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}

fn configured_client() -> Option<(&'static str, &'static str)> {
    if !cfg!(target_os = "windows")
        && !cfg!(all(target_os = "macos", feature = "direct-distribution"))
    {
        return None;
    }
    let id = option_env!("CHINOTTO_GOOGLE_DESKTOP_CLIENT_ID")?.trim();
    let secret = option_env!("CHINOTTO_GOOGLE_DESKTOP_CLIENT_SECRET")?.trim();
    (valid_client_id(id) && !secret.is_empty()).then_some((id, secret))
}

fn authorize_url(
    client_id: &str,
    redirect: &str,
    state: &str,
    nonce: &str,
    verifier: &str,
) -> tauri::Url {
    let mut url = tauri::Url::parse(AUTHORIZE).expect("fixed Google authorization URL");
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    url.query_pairs_mut().extend_pairs([
        ("client_id", client_id),
        ("redirect_uri", redirect),
        ("response_type", "code"),
        ("scope", "openid email profile"),
        ("state", state),
        ("nonce", nonce),
        ("code_challenge", &challenge),
        ("code_challenge_method", "S256"),
        ("prompt", "select_account"),
    ]);
    url
}

#[derive(Debug, PartialEq, Eq)]
enum Callback {
    Code(String),
    Declined,
    ProviderError,
}

fn parse_callback(line: &str, expected_state: &str) -> Option<Callback> {
    let mut words = line.split_ascii_whitespace();
    if words.next()? != "GET" {
        return None;
    }
    let request = words.next()?;
    let query = request.strip_prefix(CALLBACK)?.strip_prefix('?')?;
    let mut url = tauri::Url::parse("http://127.0.0.1").ok()?;
    url.set_query(Some(query));
    let (mut state, mut code, mut error) = (None, None, None);
    for (name, value) in url.query_pairs() {
        let slot = match name.as_ref() {
            "state" => &mut state,
            "code" => &mut code,
            "error" => &mut error,
            _ => continue,
        };
        if slot.replace(value.into_owned()).is_some() {
            return None;
        }
    }
    if state.as_deref() != Some(expected_state) {
        return None;
    }
    match (code, error.as_deref()) {
        (Some(code), None) if !code.is_empty() => Some(Callback::Code(code)),
        (None, Some("access_denied")) => Some(Callback::Declined),
        (None, Some(_)) => Some(Callback::ProviderError),
        _ => None,
    }
}

fn read_callback(stream: &mut TcpStream, state: &str) -> Option<Callback> {
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    let mut line = String::new();
    let mut request = BufReader::new(&mut *stream).take(MAX_REQUEST);
    request.read_line(&mut line).ok()?;
    if !line.ends_with('\n') {
        return None;
    }
    let mut header = String::new();
    loop {
        header.clear();
        if request.read_line(&mut header).ok()? == 0 {
            return None;
        }
        if header == "\r\n" || header == "\n" {
            break;
        }
    }
    let callback = parse_callback(&line, state);
    let (status, body) = if callback.is_some() {
        ("200 OK", "Return to Chinotto to finish signing in.")
    } else {
        (
            "400 Bad Request",
            "This request does not match the current Chinotto sign-in.",
        )
    };
    let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    callback
}

fn wait_for_callback(
    listener: TcpListener,
    state: &str,
    cancelled: &AtomicBool,
) -> Result<Option<String>, String> {
    let started = Instant::now();
    while !cancelled.load(Ordering::Acquire) && started.elapsed() < WAIT {
        match listener.accept() {
            Ok((mut stream, _)) => match read_callback(&mut stream, state) {
                Some(Callback::Code(code)) => return Ok(Some(code)),
                Some(Callback::Declined) => return Ok(None),
                Some(Callback::ProviderError) => {
                    return Err("Google could not complete sign-in. Try again.".into())
                }
                None => continue,
            },
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(45));
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Err("The Google sign-in callback closed. Try again.".into()),
        }
    }
    if cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }
    Err("Google sign-in timed out. Try again.".into())
}

#[derive(Deserialize)]
struct GoogleToken {
    id_token: String,
}

#[derive(Deserialize)]
struct Claims {
    aud: String,
    iss: String,
    nonce: String,
}

fn check_claims(token: &str, client_id: &str, nonce: &str) -> bool {
    let Some(payload) = token.split('.').nth(1) else {
        return false;
    };
    let Ok(payload) = URL_SAFE_NO_PAD.decode(payload) else {
        return false;
    };
    let Ok(claims) = serde_json::from_slice::<Claims>(&payload) else {
        return false;
    };
    // Firebase verifies the Google signature and expiry when applying the credential.
    claims.aud == client_id
        && claims.nonce == nonce
        && matches!(
            claims.iss.as_str(),
            "accounts.google.com" | "https://accounts.google.com"
        )
}

async fn exchange_code(
    client: (&str, &str),
    redirect: &str,
    verifier: &str,
    code: &str,
    nonce: &str,
) -> Result<String, String> {
    let (client_id, client_secret) = client;
    let form = token_exchange_form(client_id, client_secret, redirect, verifier, code);
    let request_failed = "Could not reach Google to finish sign-in.";
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| request_failed)?;
    let response = client
        .post(TOKEN_URL)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form)
        .send()
        .await
        .map_err(|_| request_failed)?;
    if !response.status().is_success() {
        return Err(
            "Google rejected the sign-in exchange. Check the desktop OAuth client and try again."
                .into(),
        );
    }
    let bytes = response.bytes().await.map_err(|_| request_failed)?;
    let token: GoogleToken = serde_json::from_slice(&bytes)
        .map_err(|_| "Google did not send an identity credential.")?;
    if !check_claims(&token.id_token, client_id, nonce) {
        return Err("The Google credential did not match this sign-in.".into());
    }
    Ok(token.id_token)
}

fn token_exchange_form(
    client_id: &str,
    client_secret: &str,
    redirect: &str,
    verifier: &str,
    code: &str,
) -> String {
    let mut encoded = tauri::Url::parse(TOKEN_URL).expect("fixed Google token URL");
    encoded.query_pairs_mut().extend_pairs([
        ("client_id", client_id),
        ("client_secret", client_secret),
        ("redirect_uri", redirect),
        ("code", code),
        ("code_verifier", verifier),
        ("grant_type", "authorization_code"),
    ]);
    encoded.query().expect("form fields").to_owned()
}

#[tauri::command]
pub fn google_oauth_available(window: tauri::WebviewWindow) -> bool {
    window.label() == "main" && configured_client().is_some()
}

#[tauri::command]
pub async fn start_google_oauth(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, GoogleOAuthState>,
) -> Result<Option<String>, String> {
    if window.label() != "main" {
        return Err("Google sign-in is unavailable in this build.".into());
    }
    let client = configured_client().ok_or("Google sign-in is unavailable in this build.")?;
    let attempt = state.begin()?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|_| "Could not open the local Google sign-in callback.")?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "Could not prepare Google sign-in.")?;
    let addr = listener
        .local_addr()
        .map_err(|_| "Could not start Google sign-in.")?;
    let redirect = format!("http://{addr}{CALLBACK}");
    let callback_state = random_value();
    let nonce = random_value();
    let verifier = random_value();
    let authorize = authorize_url(client.0, &redirect, &callback_state, &nonce, &verifier);
    app.opener()
        .open_url(authorize.as_str(), None::<&str>)
        .map_err(|_| "Could not open the browser for Google sign-in.")?;
    let cancelled = Arc::clone(&attempt.cancelled);
    let code = tauri::async_runtime::spawn_blocking(move || {
        wait_for_callback(listener, &callback_state, &cancelled)
    })
    .await
    .map_err(|_| "Could not receive the Google sign-in callback.")??;
    let Some(code) = code else { return Ok(None) };
    if attempt.cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }
    let result = exchange_code(client, &redirect, &verifier, &code, &nonce).await;
    if attempt.cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }
    if result.is_ok() {
        crate::ensure_main_window_focus(&app);
    }
    result.map(Some)
}

#[tauri::command]
pub fn cancel_google_oauth(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, GoogleOAuthState>,
) {
    if window.label() == "main" {
        state.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_a_pkce_challenge_and_never_the_verifier() {
        let url = authorize_url(
            "test.apps.googleusercontent.com",
            "http://127.0.0.1:78",
            "state",
            "nonce",
            "secret",
        );
        let query: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(
            query["code_challenge"],
            URL_SAFE_NO_PAD.encode(Sha256::digest(b"secret"))
        );
        assert_eq!(query["code_challenge_method"], "S256");
        assert_eq!(query["scope"], "openid email profile");
        assert_eq!(query["nonce"], "nonce");
        assert!(!query.contains_key("code_verifier"));
        assert!(!query.contains_key("client_secret"));
    }

    #[test]
    fn sends_the_desktop_client_credential_and_pkce_verifier_in_the_token_form() {
        let body = token_exchange_form(
            "test.apps.googleusercontent.com",
            "test+credential",
            "http://127.0.0.1:78/chinotto-google-oauth",
            "verifier",
            "test&code",
        );
        let mut url = tauri::Url::parse(TOKEN_URL).unwrap();
        url.set_query(Some(&body));
        let form: std::collections::HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(form["client_secret"], "test+credential");
        assert_eq!(form["code_verifier"], "verifier");
        assert_eq!(form["code"], "test&code");
        assert_eq!(form["grant_type"], "authorization_code");
    }

    #[test]
    fn accepts_only_the_matching_unambiguous_callback() {
        let req = |query: &str| format!("GET {CALLBACK}?{query} HTTP/1.1\r\n");
        assert_eq!(
            parse_callback(&req("state=secret&code=a%2Bb"), "secret"),
            Some(Callback::Code("a+b".into()))
        );
        assert_eq!(
            parse_callback(&req("state=secret&error=access_denied"), "secret"),
            Some(Callback::Declined)
        );
        assert_eq!(parse_callback(&req("state=wrong&code=a"), "secret"), None);
        assert_eq!(
            parse_callback(&req("state=secret&state=secret&code=a"), "secret"),
            None
        );
        assert_eq!(
            parse_callback(&req("state=secret&code=a&error=access_denied"), "secret"),
            None
        );
        assert_eq!(
            parse_callback("GET /other?state=secret&code=a HTTP/1.1", "secret"),
            None
        );
    }

    #[test]
    fn receives_the_browser_callback_over_ipv4_loopback() {
        use std::{io, net::SocketAddr, sync::mpsc};

        fn browser_request(addr: SocketAddr, query: &str) -> io::Result<String> {
            let timeout = Duration::from_secs(3);
            let mut stream = TcpStream::connect_timeout(&addr, timeout)?;
            stream.set_read_timeout(Some(timeout))?;
            stream.set_write_timeout(Some(timeout))?;
            write!(
                stream,
                "GET {CALLBACK}?{query} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
            )?;
            let mut response = String::new();
            stream.read_to_string(&mut response)?;
            Ok(response)
        }

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        let cancelled = AtomicBool::new(false);
        let (sender, receiver) = mpsc::channel();

        thread::scope(|scope| {
            scope.spawn(|| {
                let result = wait_for_callback(listener, "expected", &cancelled);
                let _ = sender.send(result);
            });

            let rejected = browser_request(addr, "state=wrong&code=sample");
            let accepted = browser_request(addr, "state=expected&code=sample%2Bcode");
            let result = receiver.recv_timeout(Duration::from_secs(3));
            cancelled.store(true, Ordering::Release);

            assert!(rejected.unwrap().starts_with("HTTP/1.1 400 Bad Request"));
            assert!(accepted.unwrap().starts_with("HTTP/1.1 200 OK"));
            assert_eq!(result.unwrap().unwrap().as_deref(), Some("sample+code"));
        });
    }

    #[test]
    fn cancelled_attempt_cannot_clear_a_new_attempt() {
        let state = GoogleOAuthState::default();
        let old = state.begin().unwrap();
        assert!(state.begin().is_err());
        state.cancel();
        let new = state.begin().unwrap();
        drop(old);
        assert!(state.begin().is_err());
        drop(new);
        assert!(state.begin().is_ok());
    }
}
