// 内置的客户端：解压并释放到用户目录，启动它，收集它的输出。页面地址从它的输出里拿
use std::{
    collections::VecDeque,
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, ExitStatus, Stdio},
    sync::{mpsc::{self, Receiver}, Arc, Mutex},
    time::{Duration, Instant},
};

use crate::{http, logger, platform};

// 编译时嵌进来的客户端（见 build/build-core.mjs）：开头 8 个字节是解压后的大小，后面是原始的 deflate 数据
static PACK: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/../build/out/core.pack"));
const CORE_NAME: &str = "liteflow-client-core.exe";
// 出错时给用户看的最后几行输出
const TAIL_LINES: usize = 12;

enum Output {
    Line(String),
    Url(String),
}

pub struct Client {
    child: Child,
    // 客户端的标准输入要被两处用：转发线程写权限应答，stop 写退出指令，所以放在共享句柄里
    stdin: Arc<Mutex<ChildStdin>>,
    output: Receiver<Output>,
    tail: VecDeque<String>,
    // 客户端的页面地址去掉 /ui；问它的 /health 用
    pub base_url: String,
}

impl Client {
    pub fn start(dirs: &logger::Dirs) -> Result<Client, String> {
        let exe = extract(&dirs.data_dir)?;
        let mut command = Command::new(&exe);
        command
            .current_dir(&dirs.exe_dir)
            // 配置和状态文件跟着外壳走，也就是使用者放 exe 的那个目录
            .env("LITEFLOW_CLIENT_DIR", &dirs.exe_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        platform::hide_console(&mut command);
        let mut child = command.spawn().map_err(|error| format!("没能启动客户端程序（{}）：{error}", exe.display()))?;
        platform::die_with_parent(&child);
        let (sender, output) = mpsc::channel();
        let stdout = child.stdout.take().ok_or("拿不到客户端的输出")?;
        let stderr = child.stderr.take().ok_or("拿不到客户端的输出")?;
        let stdin = Arc::new(Mutex::new(child.stdin.take().ok_or("拿不到客户端的输入")?));
        let stderr_sender = sender.clone();
        let stdout_stdin = Arc::clone(&stdin);
        std::thread::spawn(move || forward(stdout, sender, Some(stdout_stdin)));
        std::thread::spawn(move || forward(stderr, stderr_sender, None));

        // 等客户端报出页面地址；它在这之前就退出的话，把最后几行输出拿给用户看
        let deadline = Instant::now() + Duration::from_secs(40);
        let mut tail = VecDeque::new();
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("客户端在 40 秒内没有启动完成。{}", recent(&tail)));
            }
            match output.recv_timeout(left) {
                Ok(Output::Url(url)) => {
                    return Ok(Client { child, stdin, output, tail, base_url: url.trim_end_matches("/ui").to_string() });
                }
                Ok(Output::Line(line)) => keep(&mut tail, line),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let ended = child.wait().ok().map(|status| code_of(&status)).unwrap_or_default();
                    return Err(format!("客户端没有启动成功{ended}。{}", recent(&tail)));
                }
            }
        }
    }

    // 客户端还在不在。退出了就返回拿给用户看的原因
    pub fn poll(&mut self) -> Option<String> {
        for output in self.output.try_iter() {
            if let Output::Line(line) = output {
                keep(&mut self.tail, line);
            }
        }
        let status = self.child.try_wait().ok()??;
        Some(format!("客户端已经停止运行{}。{}", code_of(&status), recent(&self.tail)))
    }

    // 有没有任务正在执行。问不到时也按“有”算：宁可多问一句，也不要在不知道的情况下打断执行
    pub fn is_executing(&self) -> bool {
        match http::get_json(&format!("{}/health", self.base_url), Duration::from_secs(2)) {
            Ok(health) => !health["executing"].is_null(),
            Err(reason) => {
                logger::log(&format!("没拿到客户端的执行状态（{reason}），关闭窗口时按有任务在执行处理"));
                true
            }
        }
    }

    // 先通知客户端自己退出：它会中止正在执行的任务、把它标记为被中断、把自己设为离线。等不到再连同它启动的程序一起结束
    pub fn stop(&mut self) {
        if self.exited() {
            return;
        }
        if let Ok(mut stdin) = self.stdin.lock() {
            let _ = stdin.write_all(b"quit\n");
            let _ = stdin.flush();
        }
        let deadline = Instant::now() + Duration::from_secs(20);
        while Instant::now() < deadline {
            if self.exited() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        platform::kill_tree(self.child.id());
        let _ = self.child.wait();
    }

    fn exited(&mut self) -> bool {
        self.child.try_wait().ok().flatten().is_some()
    }
}

fn code_of(status: &ExitStatus) -> String {
    match status.code() {
        Some(code) => format!("（退出码 {code}）"),
        None => "（被强制结束）".to_string(),
    }
}

// 客户端的输出逐行写进日志；报出页面地址的那一行另外交给主线程；
// MCP 权限请求（LITEFLOW_UI_ASK={...}）弹出原生对话框，把使用者的选择写回答户端的标准输入
fn forward(stream: impl Read, sender: mpsc::Sender<Output>, stdin: Option<Arc<Mutex<ChildStdin>>>) {
    for line in BufReader::new(stream).lines().map_while(Result::ok) {
        if let Some(request) = line.trim().strip_prefix("LITEFLOW_UI_ASK=") {
            handle_permission_request(request.to_string(), stdin.clone());
            continue;
        }
        logger::log(&line);
        let output = match line.trim().strip_prefix("LITEFLOW_UI_URL=") {
            Some(url) => Output::Url(url.to_string()),
            None => Output::Line(line),
        };
        // 主线程不再收了（比如启动失败之后）也不影响继续写日志
        let _ = sender.send(output);
    }
}

// 弹出 MCP 权限对话框（阻塞等人选），把按钮映射成应答写回答户端。放独立线程，不卡输出转发
fn handle_permission_request(request: String, stdin: Option<Arc<Mutex<ChildStdin>>>) {
    std::thread::spawn(move || {
        let payload: serde_json::Value = match serde_json::from_str(&request) {
            Ok(value) => value,
            Err(_) => return,
        };
        let task = payload.get("title").and_then(|item| item.as_str()).unwrap_or("（未提供标题）");
        let agent = payload.get("agent").and_then(|item| item.as_str()).unwrap_or("智能体");
        let servers: Vec<String> = payload
            .get("servers")
            .and_then(|item| item.as_array())
            .map(|items| items.iter().filter_map(|item| item.as_str().map(String::from)).collect())
            .unwrap_or_default();
        if servers.is_empty() {
            return;
        }
        let list = servers.iter().map(|server| format!("\n  · {server}")).collect::<String>();
        let title = "LiteFlow 客户端 · MCP 权限";
        let body = format!(
            "任务「{task}」准备在 {agent} 上执行。该智能体配置了 {} 个 MCP 服务：{list}\n\n执行时允许调用这些 MCP 服务吗？",
            servers.len()
        );
        let answer = platform::ask_with_buttons(
            title,
            &body,
            &[
                ("本次允许", 1001),
                ("始终允许", 1002),
                ("本次拒绝", 1003),
                ("始终拒绝", 1004),
            ],
        );
        let value = match answer {
            1001 => "allow",
            1002 => "allow-always",
            1003 => "deny",
            1004 => "deny-always",
            _ => "deny",
        };
        logger::log(&format!("MCP 权限：使用者在弹窗里选择了 {value}"));
        if let Some(stdin) = stdin {
            if let Ok(mut guard) = stdin.lock() {
                let _ = guard.write_all(format!("LITEFLOW_PERMISSION={value}\n").as_bytes());
                let _ = guard.flush();
            }
        }
    });
}

fn keep(tail: &mut VecDeque<String>, line: String) {
    if line.trim().is_empty() {
        return;
    }
    if tail.len() == TAIL_LINES {
        tail.pop_front();
    }
    tail.push_back(line);
}

fn recent(tail: &VecDeque<String>) -> String {
    format!("\n\n客户端最近的输出：\n{}", tail.iter().cloned().collect::<Vec<_>>().join("\n"))
}

// 释放内置的客户端。每一版放在自己的目录里，已有的和这一版一样大就直接用；别的版本用不到了，顺手清掉
fn extract(data_dir: &Path) -> Result<PathBuf, String> {
    let size = u64::from_le_bytes(PACK[..8].try_into().expect("压缩文件至少有 8 个字节的文件头")) as usize;
    let packed = &PACK[8..];
    let dir = data_dir.join(format!("core-{:016x}", crate::fingerprint(packed)));
    let exe = dir.join(CORE_NAME);
    let up_to_date = up_to_date_size(&exe, size);
    if !up_to_date {
        let bytes = miniz_oxide::inflate::decompress_to_vec_with_limit(packed, size)
            .map_err(|error| format!("解压内置的客户端失败：{error}"))?;
        if bytes.len() != size {
            return Err(format!("解压出来的客户端大小不对：{} 字节，应为 {size} 字节", bytes.len()));
        }
        fs::create_dir_all(&dir).map_err(|error| format!("建不了目录 {}：{error}", dir.display()))?;
        let staging = dir.join("liteflow-client-core.tmp");
        fs::write(&staging, &bytes).map_err(|error| format!("写不了文件 {}：{error}", staging.display()))?;
        // 同一版的客户端可能正被另一个目录里的外壳用着，那时改名会失败：文件已经在了就直接用
        if let Err(error) = fs::rename(&staging, &exe) {
            let _ = fs::remove_file(&staging);
            if !up_to_date_size(&exe, size) {
                return Err(format!("没法把客户端放到 {}：{error}", exe.display()));
            }
        }
    }
    if let Ok(entries) = fs::read_dir(data_dir) {
        for entry in entries.flatten() {
            let stale = entry.file_name().to_string_lossy().starts_with("core-") && entry.path() != dir;
            // 删不掉（比如正被占用）就算了
            if stale {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
    Ok(exe)
}

fn up_to_date_size(exe: &Path, size: usize) -> bool {
    fs::metadata(exe).map(|meta| meta.len() as usize == size).unwrap_or(false)
}
