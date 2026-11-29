mod git_repo;
mod workspace;

use std::io::{self, BufRead, BufWriter, Write};
use std::path::Path;
use std::sync::{Arc, Mutex, mpsc};
use std::thread;

use serde::{Deserialize, Serialize};

use crate::git_repo::{discover_repos, repo_status_fast};
use crate::workspace::{classify_folders, scan_workspace_folders};

const PROTOCOL_VERSION: u32 = 1;

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Command {
    ClassifyFolders {
        version: u32,
        id: u64,
        paths: Vec<String>,
    },
    ScanWorkspaceFolders {
        version: u32,
        id: u64,
        root: String,
    },
    DiscoverRepos {
        version: u32,
        id: u64,
        paths: Vec<String>,
    },
    RepoStatusFast {
        version: u32,
        id: u64,
        cwd: String,
        #[serde(default = "default_true")]
        include_divergence: bool,
        #[serde(default = "default_true")]
        include_untracked: bool,
    },
    Shutdown {
        version: u32,
        id: u64,
    },
}

fn write_error(out: &mut impl Write, id: u64, message: &str) -> io::Result<()> {
    write!(out, "{{\"id\":{id},\"ok\":false,\"error\":")?;
    serde_json::to_writer(&mut *out, message).map_err(io::Error::other)?;
    out.write_all(b"}\n")?;
    out.flush()
}

fn write_result<T: Serialize>(out: &mut impl Write, id: u64, result: &T) -> io::Result<()> {
    write!(out, "{{\"id\":{id},\"ok\":true,\"result\":")?;
    serde_json::to_writer(&mut *out, result).map_err(io::Error::other)?;
    out.write_all(b"}\n")?;
    out.flush()
}

enum Job {
    ClassifyFolders {
        id: u64,
        paths: Vec<String>,
    },
    ScanWorkspaceFolders {
        id: u64,
        root: String,
    },
    DiscoverRepos {
        id: u64,
        paths: Vec<String>,
    },
    RepoStatusFast {
        id: u64,
        cwd: String,
        include_divergence: bool,
        include_untracked: bool,
    },
}

fn execute_job(job: Job, writer: &Arc<Mutex<BufWriter<io::Stdout>>>) {
    match job {
        Job::ClassifyFolders { id, paths } => {
            let result = classify_folders(&paths);
            if let Ok(mut out) = writer.lock() {
                let _ = write_result(&mut *out, id, &result);
            }
        }
        Job::ScanWorkspaceFolders { id, root } => {
            let result = scan_workspace_folders(Path::new(&root));
            if let Ok(mut out) = writer.lock() {
                let _ = write_result(&mut *out, id, &result);
            }
        }
        Job::DiscoverRepos { id, paths } => {
            let result = discover_repos(&paths);
            if let Ok(mut out) = writer.lock() {
                let _ = write_result(&mut *out, id, &result);
            }
        }
        Job::RepoStatusFast {
            id,
            cwd,
            include_divergence,
            include_untracked,
        } => {
            let result = repo_status_fast(&cwd, include_divergence, include_untracked);
            if let Ok(mut out) = writer.lock() {
                let _ = write_result(&mut *out, id, &result);
            }
        }
    }
}

fn main() {
    let stdin = io::stdin();
    let mut reader = io::BufReader::new(stdin.lock());
    let writer = Arc::new(Mutex::new(BufWriter::with_capacity(
        256 * 1024,
        io::stdout(),
    )));

    let pool_size = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 8);
    let (tx, rx) = mpsc::channel::<Job>();
    let rx = Arc::new(Mutex::new(rx));
    let mut workers = Vec::with_capacity(pool_size);
    for _ in 0..pool_size {
        let rx = Arc::clone(&rx);
        let writer = Arc::clone(&writer);
        workers.push(thread::spawn(move || {
            loop {
                let job = match rx.lock() {
                    Ok(guard) => guard.recv(),
                    Err(_) => break,
                };
                match job {
                    Ok(job) => execute_job(job, &writer),
                    Err(_) => break,
                }
            }
        }));
    }

    let mut line = String::new();

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let command: Command = match serde_json::from_str(trimmed) {
            Ok(cmd) => cmd,
            Err(err) => {
                if let Ok(mut out) = writer.lock() {
                    let _ = write_error(&mut *out, 0, &format!("invalid command: {err}"));
                }
                continue;
            }
        };

        match command {
            Command::ClassifyFolders { version, id, paths } => {
                if version != PROTOCOL_VERSION {
                    if let Ok(mut out) = writer.lock() {
                        let _ = write_error(&mut *out, id, "unsupported protocol version");
                    }
                    continue;
                }
                if tx.send(Job::ClassifyFolders { id, paths }).is_err() {
                    break;
                }
            }
            Command::ScanWorkspaceFolders { version, id, root } => {
                if version != PROTOCOL_VERSION {
                    if let Ok(mut out) = writer.lock() {
                        let _ = write_error(&mut *out, id, "unsupported protocol version");
                    }
                    continue;
                }
                if tx.send(Job::ScanWorkspaceFolders { id, root }).is_err() {
                    break;
                }
            }
            Command::DiscoverRepos { version, id, paths } => {
                if version != PROTOCOL_VERSION {
                    if let Ok(mut out) = writer.lock() {
                        let _ = write_error(&mut *out, id, "unsupported protocol version");
                    }
                    continue;
                }
                if tx.send(Job::DiscoverRepos { id, paths }).is_err() {
                    break;
                }
            }
            Command::RepoStatusFast {
                version,
                id,
                cwd,
                include_divergence,
                include_untracked,
            } => {
                if version != PROTOCOL_VERSION {
                    if let Ok(mut out) = writer.lock() {
                        let _ = write_error(&mut *out, id, "unsupported protocol version");
                    }
                    continue;
                }
                if tx
                    .send(Job::RepoStatusFast {
                        id,
                        cwd,
                        include_divergence,
                        include_untracked,
                    })
                    .is_err()
                {
                    break;
                }
            }
            Command::Shutdown { version, id } => {
                if version != PROTOCOL_VERSION {
                    if let Ok(mut out) = writer.lock() {
                        let _ = write_error(&mut *out, id, "unsupported protocol version");
                    }
                    continue;
                }
                if let Ok(mut out) = writer.lock() {
                    let _ = writeln!(&mut *out, "{{\"id\":{id},\"ok\":true}}");
                    let _ = out.flush();
                }
                break;
            }
        }
    }

    drop(tx);
    for handle in workers {
        let _ = handle.join();
    }
}
