// The kernel owns the accept queue while Node is asleep. Hand the same listener
// to one child at a time so requests are never read, copied or retried here.
use postgres::{Client, NoTls};
use std::io;
use std::net::TcpListener;
use std::os::fd::{AsRawFd, OwnedFd};
use std::process::{Command, Stdio};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

fn wait(listener: &TcpListener, database: Option<&str>) -> Result<()> {
    let mut db = database.map(|url| Client::connect(url, NoTls)).transpose()?;
    loop {
        // Only this application's backend can enqueue while it is running.
        // Recheck at least once per minute for wall clock adjustments. Start
        // ten seconds early so the dispatcher is ready for the real deadline.
        let timeout = if let Some(client) = db.as_mut() {
            let row = client.query_one(
                "SELECT least(60000, greatest(0, coalesce(
                  ceil(extract(epoch FROM (min(due) - now())) * 1000) - 10000, 60000)))::int
                 FROM postiz_queue.jobs WHERE status='RUNNING' AND due IS NOT NULL",
                &[],
            )?;
            let millis: i32 = row.get(0);
            if millis == 0 {
                return Ok(());
            }
            millis
        } else {
            -1
        };
        let mut fd = libc::pollfd {
            fd: listener.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: fd is a single writable pollfd and the listener outlives poll.
        let n = unsafe { libc::poll(&mut fd, 1, timeout) };
        if n < 0 {
            let err = io::Error::last_os_error();
            if err.kind() != io::ErrorKind::Interrupted {
                return Err(err.into());
            }
        } else if n > 0 {
            if fd.revents & libc::POLLIN == 0 {
                return Err("standby listener failed".into());
            }
            return Ok(());
        }
    }
}

pub fn run() -> Result<()> {
    let mut args = std::env::args().skip(2);
    let port: u16 = args.next().ok_or("missing port")?.parse()?;
    let command: Vec<_> = args.collect();
    if command.is_empty() {
        return Err("missing child command".into());
    }
    let listener = TcpListener::bind(("127.0.0.1", port))?;
    let database = std::env::var("QUEUE_DATABASE_URL").ok();
    // Bootstrap the queue and cron jobs once before the API can sleep.
    let mut bootstrap = database.is_some();
    loop {
        if !bootstrap {
            println!("Standby on port {}", listener.local_addr()?.port());
            wait(&listener, database.as_deref())?;
        }
        bootstrap = false;
        let socket = OwnedFd::from(listener.try_clone()?);
        // Give Node fd 3 without overriding its stdin. Arguments are passed
        // verbatim to exec, never interpolated into the shell program.
        let status = Command::new("bash")
            .args(["-c", "exec 3<&0 </dev/null; exec \"$@\"", "standby"])
            .args(&command)
            .stdin(Stdio::from(socket))
            .env_remove("QUEUE_DATABASE_URL")
            .env("POSTIZ_LISTEN_FD", "3")
            .status()?;
        if status.code() != Some(75) {
            return Err(format!("server on port {port} exited unexpectedly ({status})").into());
        }
    }
}
