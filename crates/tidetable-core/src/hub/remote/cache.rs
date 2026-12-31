//! Shared credential-scoped graph cache. Never used by scheduling or mutations.
use super::*;
use crate::{agents::user_config_dir, json::write_json, FileLock};
use sha2::{Digest, Sha256};
use std::fs;

pub(super) fn path(base: &str, slug: &str, token: &str) -> PathBuf {
    let digest = Sha256::digest(format!("{base}\0{slug}\0{token}").as_bytes());
    user_config_dir()
        .join("private-graphs")
        .join(format!("{}.cache", auth::hex(&digest)))
}

fn prepare(file: &Path) -> ClientResult<()> {
    let dir = file.parent().unwrap();
    if !dir.is_absolute() || dir.is_symlink() || file.is_symlink() {
        return Err("Use private configuration storage outside Git".into());
    }
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = dir.metadata().map_err(|e| e.to_string())?;
        // SAFETY: geteuid takes no arguments and has no failure case.
        if metadata.mode() & 0o077 != 0 || metadata.uid() != unsafe { libc::geteuid() } {
            return Err("Graph storage must be owned by you and private (0700)".into());
        }
    }
    if dir
        .canonicalize()
        .map_err(|e| e.to_string())?
        .ancestors()
        .any(|p| p.join(".git").exists())
    {
        return Err("Use private configuration storage outside Git".into());
    }
    Ok(())
}

pub(super) fn clear(file: &Path) -> ClientResult<()> {
    if file.exists() {
        prepare(file)?;
        let _lock = FileLock::acquire(file).map_err(|e| e.to_string())?;
        if file.exists() {
            fs::remove_file(file).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub(super) fn refresh(file: &Path, graph: &Value, enable: bool) -> ClientResult<()> {
    if !enable && !file.exists() {
        return Ok(());
    }
    prepare(file)?;
    if !graph["revision"].is_u64() || !graph["phases"].is_array() {
        return Err("Invalid graph response".into());
    }
    let _lock = FileLock::acquire(file).map_err(|e| e.to_string())?;
    if enable || file.exists() {
        write_json(
            &json!({"graph":graph,"refreshed_at":chrono::Utc::now().to_rfc3339()}),
            file,
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub(super) fn show(file: &Path) -> ClientResult<()> {
    prepare(file)?;
    let mut data =
        read_json(file).map_err(|_| "No offline graph. Run graph --cache online first")?;
    if !data["graph"]["revision"].is_u64()
        || !data["graph"]["phases"].is_array()
        || !data["refreshed_at"].is_string()
    {
        return Err("Invalid offline graph".into());
    }
    data["graph"]["stale"] = true.into();
    data["graph"]["refreshed_at"] = data["refreshed_at"].take();
    println!("{}", serde_json::to_string_pretty(&data["graph"]).unwrap());
    Ok(())
}

fn document(report: &Value) -> Value {
    // Hash the compact, insertion-ordered UTF-8 JSON shared by both clients.
    let digest = Sha256::digest(serde_json::to_vec(report).unwrap());
    json!({"sha256":auth::hex(&digest),"snapshot":report})
}

pub(super) fn export(file: &Path, slug: &str, graph: &Value, name: &str) -> ClientResult<Value> {
    if name.is_empty()
        || name.len() > 64
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
    {
        return Err("Invalid milestone name".into());
    }
    let stem = file.file_stem().unwrap().to_str().unwrap();
    let path = file.with_file_name(format!("{stem}-{name}.json"));
    prepare(&path)?;
    let node =
        |v: &Value| json!({"id":v["id"],"title":v["title"],"prerequisites":v["prerequisites"]});
    let mut phases = vec![];
    for phase in graph["phases"].as_array().ok_or("Invalid phases")? {
        let mut tasks = vec![];
        for task in phase["tasks"].as_array().ok_or("Invalid tasks")? {
            let mut data = node(task);
            data["status"] = if task["status"] == "in_progress" {
                "pending".into()
            } else {
                task["status"].clone()
            };
            tasks.push(data);
        }
        let mut data = node(phase);
        data["tasks"] = tasks.into();
        phases.push(data);
    }
    let revision = graph["revision"].as_u64().ok_or("Invalid revision")?;
    let mut report = json!({"milestone":name,"project":slug,"visibility":"private","phases":phases,"revision":revision});
    let _lock = FileLock::acquire(&path).map_err(|e| e.to_string())?;
    if path.exists() {
        let edited = "Edited snapshot. Preserve it and use a new milestone name";
        let text = fs::read_to_string(&path).map_err(|e| e.to_string())?;
        let old: Value = serde_json::from_str(&text).map_err(|_| edited)?;
        let data = &old["snapshot"];
        let previous = data["revision"].as_u64().ok_or(edited)?;
        if text.replace("\r\n", "\n")
            != serde_json::to_string_pretty(&document(data)).unwrap() + "\n"
        {
            return Err(edited.into());
        }
        report["revision"] = previous.into();
        if data == &report {
            return Ok(json!({"path":path,"changed":false,"revision":previous}));
        }
        if revision < previous {
            return Err("Older hub revision. Use a new milestone name after rollback".into());
        }
        report["revision"] = revision.into();
    }
    write_json(&document(&report), &path).map_err(|e| e.to_string())?;
    Ok(json!({"path":path,"changed":true,"revision":revision}))
}
