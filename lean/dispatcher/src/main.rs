// One dispatcher per installation. The parent runs the activity code and commits
// its checkpoint before acknowledging. Only opaque run IDs cross this pipe.
mod standby;

use fallible_iterator::FallibleIterator;
use postgres::{Client, NoTls};
use std::io::{self, BufRead, Write};
use std::time::{Duration, Instant};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if std::env::args().nth(1).as_deref() == Some("standby") {
        return standby::run();
    }
    let mut db = Client::connect(&std::env::var("QUEUE_DATABASE_URL")?, NoTls)?;
    let owner: bool = db.query_one("SELECT pg_try_advisory_lock(17310, 112)", &[])?.get(0);
    if !owner {
        return Err("another dispatcher owns this queue".into());
    }
    db.batch_execute("LISTEN postiz_due")?;
    let mut input = io::stdin().lock().lines();
    let mut cleanup = Instant::now();
    println!("ready");
    loop {
        if Instant::now() >= cleanup {
            db.execute("DELETE FROM postiz_queue.jobs WHERE finished < now() - interval '7 days'", &[])?;
            cleanup = Instant::now() + Duration::from_secs(3600);
        }
        let next = db.query_opt(
            "SELECT run::text, ceil(extract(epoch FROM due - now()) * 1000)::bigint
             FROM postiz_queue.jobs WHERE status='RUNNING' AND due IS NOT NULL
             ORDER BY due, run LIMIT 1", &[])?;
        let wait = if let Some(row) = next {
            let millis: i64 = row.get(1);
            if millis <= 0 {
                let id: String = row.get(0);
                println!("{id}");
                io::stdout().flush()?;
                match input.next().transpose()? {
                    Some(ack) if ack == id => continue,
                    None => return Ok(()),
                    _ => return Err("invalid acknowledgement".into()),
                }
            }
            Duration::from_millis(millis as u64)
        } else {
            Duration::from_secs(60)
        };
        // LISTEN precedes the query, so an enqueue racing this wait is buffered.
        db.notifications().timeout_iter(wait.min(Duration::from_secs(60))).next()?;
    }
}
