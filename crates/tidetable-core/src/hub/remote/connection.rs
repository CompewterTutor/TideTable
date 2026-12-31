//! Machine-owned checkout connections shared with the Python CLI.
use super::*;
use crate::{agents::user_config_dir, json::write_json, FileLock};
use std::fs;

fn location() -> ClientResult<Option<(PathBuf, String)>> {
    let cwd = env::current_dir()
        .and_then(fs::canonicalize)
        .map_err(|e| e.to_string())?;
    let Some(root) = cwd.ancestors().find(|p| p.join(".git").exists()) else {
        return Ok(None);
    };
    let path = user_config_dir().join("connections.json");
    if !path.is_absolute() {
        return Err("Use an absolute TIDETABLE_CONFIG_HOME".into());
    }
    let existing = path
        .ancestors()
        .find(|p| p.exists())
        .ok_or("Cannot resolve configuration path")?;
    if existing
        .canonicalize()
        .map_err(|e| e.to_string())?
        .starts_with(root)
    {
        return Err("Use TIDETABLE_CONFIG_HOME outside this checkout".into());
    }
    let root = root.to_str().ok_or("Invalid checkout path")?;
    #[cfg(windows)]
    let root = if let Some(unc) = root.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        root.strip_prefix(r"\\?\").unwrap_or(root).to_owned()
    }
    .to_lowercase();
    Ok(Some((path, root.to_owned())))
}

fn read(path: &Path) -> ClientResult<Value> {
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(json!({}));
    }
    read_json(path).map_err(|e| e.to_string()).and_then(|v| {
        if v.is_object() {
            Ok(v)
        } else {
            Err("Invalid connections.json".into())
        }
    })
}

pub(super) fn validate(server: &str, project: &str) -> ClientResult<()> {
    if project.is_empty()
        || matches!(project, "." | "..")
        || !project
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
    {
        return Err("Invalid project slug".into());
    }
    let url = Url::parse(server).map_err(|_| "Invalid hub URL")?;
    if !server.bytes().all(|b| b.is_ascii_graphic())
        || server.contains(['\\', '?', '#', '@'])
        || url.port() == Some(0)
        || server.contains(":///")
        || !(server.starts_with("https://")
            || server.starts_with("http://")
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
    {
        return Err("Use an explicit HTTPS hub URL or loopback HTTP".into());
    }
    Ok(())
}

fn binding(data: &Value, root: &str) -> ClientResult<Option<(String, String)>> {
    let Some(entry) = data.get(root) else {
        return Ok(None);
    };
    let server = entry["server"].as_str().ok_or("Invalid connection")?;
    let project = entry["project"].as_str().ok_or("Invalid connection")?;
    validate(server, project)?;
    Ok(Some((server.into(), project.into())))
}

pub(super) fn saved() -> ClientResult<Option<(String, String)>> {
    let Some((path, root)) = location()? else {
        return Ok(None);
    };
    binding(&read(&path)?, &root)
}

pub(super) fn manage(
    verb: &str,
    explicit: Option<&str>,
    args: Vec<&str>,
    token: &str,
) -> ClientResult<u8> {
    let (path, root) = location()?.ok_or("Run inside a Git checkout")?;
    let mut result = json!({"checkout":root,"source":"local"});
    let item = match (verb, args.as_slice()) {
        ("connect", [slug]) => {
            let base = explicit.ok_or("Specify --server")?.trim_end_matches('/');
            validate(base, slug)?;
            let pair = (base.to_owned(), slug.to_string());
            if binding(&read(&path)?, &root)?.is_some_and(|old| old != pair) {
                return Err("Disconnect before changing the linked project".into());
            }
            let agent = ureq::AgentBuilder::new()
                .timeout(Duration::from_secs(30))
                .redirects(0)
                .build();
            let mut request = agent.get(&format!("{base}/api/{slug}/list"));
            if !token.is_empty() {
                if !token.bytes().all(|b| (32..127).contains(&b)) {
                    return Err("Invalid bearer token".into());
                }
                request = request.set("Authorization", &format!("Bearer {token}"));
            }
            let file = cache::path(base, slug, token);
            let check = |request: ureq::Request| match request.call() {
                Ok(r) => Ok(r),
                Err(ureq::Error::Status(401 | 403 | 404, _)) => {
                    cache::clear(&file)?;
                    Err("Cannot verify hub project".to_string())
                }
                Err(_) => Err("Cannot verify hub project".to_string()),
            };
            let res = check(request)?;
            if res.status() != 200
                || !res
                    .into_json::<Value>()
                    .is_ok_and(|v| v["phases"].is_array())
            {
                return Err("Invalid project response".into());
            }
            if !token.is_empty() && file.exists() {
                let graph = check(
                    agent
                        .get(&format!("{base}/api/{slug}/graph"))
                        .set("Authorization", &format!("Bearer {token}")),
                )?;
                if graph.status() != 200 {
                    return Err("Cannot refresh private graph".into());
                }
                cache::refresh(
                    &file,
                    &graph.into_json().map_err(|_| "Invalid graph")?,
                    false,
                )?;
            }
            Some(pair)
        }
        ("connection", []) => binding(&read(&path)?, &root)?,
        ("disconnect", []) => {
            if let Ok(Some((server, slug))) = binding(&read(&path)?, &root) {
                cache::clear(&cache::path(&server, &slug, token))?;
            }
            None
        }
        _ => return Err("Use --server URL connect PROJECT, connection or disconnect".into()),
    };
    if verb != "connection" {
        fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
        let _lock = FileLock::acquire(&path).map_err(|e| e.to_string())?;
        let mut data = read(&path)?;
        if let Some((server, project)) = &item {
            let old = binding(&data, &root)?;
            if old.is_some() && old != item {
                return Err("Connection changed during verification".into());
            }
            data[&root] = json!({"server":server,"project":project});
        } else {
            data.as_object_mut().unwrap().remove(&root);
        }
        write_json(&data, &path).map_err(|e| e.to_string())?;
    }
    if let Some((server, project)) = item {
        result["source"] = "hub".into();
        result["server"] = server.into();
        result["project"] = project.into();
    }
    println!("{result}");
    Ok(0)
}
