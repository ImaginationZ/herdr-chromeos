//! herdr-helper: one program behind `tailscale`, `hc`, `wg`, `wg-quick`,
//! `xray` and `nc` in the in-app Linux (spike). It hands its name, its
//! arguments, the terminal's size and its input to the app's Go side over
//! one TCP connection to a reserved address, which the page's socket bridge
//! answers itself, and writes back what the Go side's command prints.
//!
//! Frames both ways: type (u8), length (u32 LE), payload.
//!   helper → page: 0 start (cols u16, rows u16, flags u8, then argv, each
//!                  ending in NUL), 1 input, 2 resize (cols u16, rows u16),
//!                  3 end of input
//!   page → helper: 1 output, 4 exit (status i32)
//!
//! Plain wasm32-wasip1 Rust with the few WASIX calls declared by hand
//! (wasmer-wasix 0.706.0: sock_open, sock_connect, tty_get, tty_set).

use std::fs::File;
use std::io::{Read, Write};
use std::os::fd::FromRawFd;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Tty {
    cols: u32,
    rows: u32,
    width: u32,
    height: u32,
    stdin_tty: bool,
    stdout_tty: bool,
    stderr_tty: bool,
    echo: bool,
    line_buffered: bool,
}

#[link(wasm_import_module = "wasix_32v1")]
extern "C" {
    fn sock_open(af: i32, ty: i32, pt: i32, fd: *mut u32) -> i32;
    fn sock_connect(fd: u32, addr: *const u8) -> i32;
    fn tty_get(t: *mut Tty) -> i32;
    fn tty_set(t: *const Tty) -> i32;
}

#[link(wasm_import_module = "wasi_snapshot_preview1")]
extern "C" {
    fn poll_oneoff(subs: *const u8, events: *mut u8, n: u32, got: *mut u32) -> i32;
}

/// The reserved address (TEST-NET-1) the page answers itself.
const HELPER: [u8; 4] = [192, 0, 2, 1];
const PORT: u16 = 1;

fn frame(sock: &mut File, ty: u8, payload: &[u8]) -> std::io::Result<()> {
    let mut b = Vec::with_capacity(5 + payload.len());
    b.push(ty);
    b.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    b.extend_from_slice(payload);
    sock.write_all(&b)
}

fn tty() -> Option<Tty> {
    let mut t = Tty::default();
    (unsafe { tty_get(&mut t) } == 0).then_some(t)
}

/// One poll subscription (WASI preview1: 48 bytes).
fn sub(buf: &mut Vec<u8>, userdata: u64, read_fd: Option<u32>, timeout_ns: u64) {
    let mut s = [0u8; 48];
    s[0..8].copy_from_slice(&userdata.to_le_bytes());
    match read_fd {
        Some(fd) => {
            s[8] = 1; // fd_read
            s[16..20].copy_from_slice(&fd.to_le_bytes());
        }
        None => {
            s[8] = 0; // clock, monotonic, relative
            s[16..20].copy_from_slice(&1u32.to_le_bytes());
            s[24..32].copy_from_slice(&timeout_ns.to_le_bytes());
        }
    }
    buf.extend_from_slice(&s);
}

fn main() {
    let status = run().unwrap_or_else(|e| {
        eprintln!("herdr-helper: {e}");
        1
    });
    std::process::exit(status);
}

fn run() -> std::io::Result<i32> {
    let mut argv: Vec<String> = std::env::args().collect();
    if let Some(name) = argv.first_mut() {
        *name = name.rsplit('/').next().unwrap_or(name).to_string();
    }
    // Connect.
    let mut fd = 0u32;
    let e = unsafe { sock_open(1, 1, 6, &mut fd) }; // Inet4, Stream, Tcp
    if e != 0 {
        return Err(std::io::Error::other(format!("sock_open: errno {e}")));
    }
    let mut addr = [0u8; 20];
    addr[0] = 1; // Inet4
    addr[2..4].copy_from_slice(&PORT.to_ne_bytes());
    addr[4..8].copy_from_slice(&HELPER);
    let e = unsafe { sock_connect(fd, addr.as_ptr()) };
    if e != 0 {
        return Err(std::io::Error::other(format!("cannot reach the app (errno {e})")));
    }
    let mut sock = unsafe { File::from_raw_fd(fd as i32) };

    // The terminal: its size, and raw input while the Go side has it.
    let saved = tty();
    let on_tty = saved.map(|t| t.stdin_tty).unwrap_or(false);
    let (mut cols, mut rows) = saved.map(|t| (t.cols, t.rows)).unwrap_or((80, 24));
    if let (true, Some(t)) = (on_tty, saved) {
        let raw = Tty { echo: false, line_buffered: false, ..t };
        unsafe { tty_set(&raw) };
    }
    let restore = || {
        if let (true, Some(t)) = (on_tty, saved) {
            unsafe { tty_set(&t) };
        }
    };

    let mut start = Vec::new();
    start.extend_from_slice(&(cols as u16).to_le_bytes());
    start.extend_from_slice(&(rows as u16).to_le_bytes());
    start.push(on_tty as u8 | (saved.map(|t| t.stdout_tty).unwrap_or(false) as u8) << 1);
    for a in &argv {
        start.extend_from_slice(a.as_bytes());
        start.push(0);
    }
    frame(&mut sock, 0, &start)?;

    let mut stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut input_open = true;
    let mut pending: Vec<u8> = Vec::new();
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        let mut subs = Vec::new();
        sub(&mut subs, 1, Some(fd), 0);
        let mut n = 1;
        if input_open {
            sub(&mut subs, 0, Some(0), 0);
            n += 1;
        }
        if on_tty {
            // The size is read, not signalled: a resize shows within 250 ms.
            sub(&mut subs, 2, None, 250_000_000);
            n += 1;
        }
        let mut events = [0u8; 32 * 3];
        let mut got = 0u32;
        let e = unsafe { poll_oneoff(subs.as_ptr(), events.as_mut_ptr(), n, &mut got) };
        if e != 0 {
            restore();
            return Err(std::io::Error::other(format!("poll_oneoff: errno {e}")));
        }
        for i in 0..got as usize {
            let ev = &events[i * 32..(i + 1) * 32];
            let which = u64::from_le_bytes(ev[0..8].try_into().unwrap());
            match which {
                1 => {
                    let k = sock.read(&mut buf)?;
                    if k == 0 {
                        restore();
                        return Err(std::io::Error::other("the app closed the connection"));
                    }
                    pending.extend_from_slice(&buf[..k]);
                    while pending.len() >= 5 {
                        let len = u32::from_le_bytes(pending[1..5].try_into().unwrap()) as usize;
                        if pending.len() < 5 + len {
                            break;
                        }
                        let ty = pending[0];
                        let body: Vec<u8> = pending[5..5 + len].to_vec();
                        pending.drain(..5 + len);
                        match ty {
                            1 => {
                                // A reader that went away (`| head`): end as a shell's SIGPIPE would.
                                if let Err(e) = stdout.write_all(&body).and_then(|_| stdout.flush()) {
                                    if e.kind() == std::io::ErrorKind::BrokenPipe {
                                        restore();
                                        return Ok(141);
                                    }
                                    return Err(e);
                                }
                            }
                            4 => {
                                restore();
                                return Ok(i32::from_le_bytes(body[..4].try_into().unwrap()));
                            }
                            _ => {}
                        }
                    }
                }
                0 => {
                    let k = stdin.read(&mut buf)?;
                    if k == 0 {
                        input_open = false;
                        frame(&mut sock, 3, &[])?;
                    } else {
                        frame(&mut sock, 1, &buf[..k])?;
                    }
                }
                _ => {
                    if let Some(t) = tty() {
                        if (t.cols, t.rows) != (cols, rows) {
                            (cols, rows) = (t.cols, t.rows);
                            let mut b = Vec::new();
                            b.extend_from_slice(&(cols as u16).to_le_bytes());
                            b.extend_from_slice(&(rows as u16).to_le_bytes());
                            frame(&mut sock, 2, &b)?;
                        }
                    }
                }
            }
        }
    }
}
