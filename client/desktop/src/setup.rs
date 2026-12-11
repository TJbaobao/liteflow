// 首次运行（exe 旁边没有 .env）时弹出的配置窗口：填主服务地址、访问令牌、节点名称，可勾选允许执行任务。
// 保存后写入 exe 旁的 .env 并返回 Saved；跳过（或直接关窗）时写一个只有主服务地址的 .env，下次不再弹。
use std::{
    fs,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use tao::{
    dpi::LogicalSize,
    event::{Event, StartCause, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    platform::run_return::EventLoopExtRunReturn,
    window::WindowBuilder,
};
use wry::WebViewBuilder;

pub enum Outcome {
    Saved,
    Skipped,
}

// 配置窗口的页面：深色小表单。%%URL%% 和 %%NAME%% 在生成时替换成默认值
const SETUP_HTML: &str = r##"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="dark">
<style>
  html, body { margin: 0; }
  body { font: 13px/1.5 "Segoe UI", "Microsoft YaHei", sans-serif; background: #1e1e22; color: #e6e6ea; padding: 18px 22px; box-sizing: border-box; }
  h1 { margin: 0 0 4px; font-size: 16px; }
  p.lead { margin: 0 0 12px; color: #9c9ca6; font-size: 12px; }
  label { display: block; margin: 10px 0 4px; color: #9c9ca6; font-size: 12px; }
  input[type="text"], input[type="password"] { width: 100%; box-sizing: border-box; padding: 8px 10px; background: #151518; color: #e6e6ea; border: 1px solid #34343b; border-radius: 8px; font: inherit; }
  input:focus { outline: none; border-color: #e5823c; }
  .row { display: flex; align-items: center; gap: 8px; margin-top: 14px; }
  .row input[type="checkbox"] { accent-color: #e5823c; }
  .row label { margin: 0; color: #e6e6ea; }
  .hint { margin: 10px 0 0; color: #74747f; font-size: 11.5px; }
  .error { margin: 10px 0 0; color: #ff9aa3; font-size: 12px; min-height: 16px; }
  .buttons { display: flex; gap: 10px; margin-top: 14px; }
  button { flex: 1; padding: 9px 0; border-radius: 8px; border: 1px solid #34343b; background: #26262b; color: #e6e6ea; font: inherit; cursor: pointer; }
  button.primary { background: #e5823c; border-color: #e5823c; color: #1b1b1f; font-weight: 600; }
</style>
</head>
<body>
  <h1>LiteFlow 客户端 · 首次配置</h1>
  <p class="lead">填好下面几项，配置会保存到 exe 旁边的 .env 文件里</p>
  <label>主服务地址</label>
  <input type="text" id="url" value="%%URL%%">
  <label>访问令牌（主服务 .env 里的 API_TOKEN）</label>
  <input type="password" id="token" placeholder="必填">
  <label>节点名称（主服务上显示为 名称@主机名）</label>
  <input type="text" id="name" value="%%NAME%%">
  <div class="row"><input type="checkbox" id="exec"><label for="exec">允许执行主服务派来的任务（创建 exe 旁的 tasks 目录）</label></div>
  <div class="error" id="error"></div>
  <div class="buttons">
    <button id="skip">跳过，稍后配置</button>
    <button id="save" class="primary">保存并启动</button>
  </div>
  <p class="hint">之后仍可在 exe 旁的 .env 里修改（改完重启客户端生效）。</p>
<script>
  function post(data) { window.ipc.postMessage(JSON.stringify(data)); }
  document.getElementById('skip').addEventListener('click', () => post({ skip: true }));
  document.getElementById('save').addEventListener('click', () => {
    const url = document.getElementById('url').value.trim();
    const token = document.getElementById('token').value.trim();
    const name = document.getElementById('name').value.trim();
    if (!token) { document.getElementById('error').textContent = '访问令牌不能为空。'; return; }
    post({ url, token, name, exec: document.getElementById('exec').checked });
  });
  document.getElementById('token').addEventListener('keydown', event => { if (event.key === 'Enter') document.getElementById('save').click(); });
</script>
</body>
</html>
"##;

pub fn run(default_host: &str, exe_dir: &Path) -> Result<Outcome, String> {
    let default_url = format!("http://{}:3999", if default_host.is_empty() { "127.0.0.1" } else { default_host });
    let computer = std::env::var("COMPUTERNAME").unwrap_or_else(|_| String::from("本机"));
    // 机器名和 IP 都是本机生成的值，不含需要转义的字符；占位符用 %% 写法，避免和 CSS 里的 # 冲突
    let html = SETUP_HTML
        .replace("%%URL%%", &default_url)
        .replace("%%NAME%%", &computer);

    let received: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let received_ipc = Arc::clone(&received);

    let mut event_loop = EventLoop::new();
    // 配置窗口弹在主显示器正中间：按主屏物理尺寸和窗口的逻辑尺寸换算出左上角
    let centered = event_loop.primary_monitor().and_then(|monitor| {
        let screen = monitor.size();
        let pos = monitor.position();
        let scale = monitor.scale_factor();
        let width = (460.0 * scale).round();
        let height = (440.0 * scale).round();
        if screen.width as f64 <= width || screen.height as f64 <= height {
            return None; // 屏幕比窗口还小就交给系统默认位置
        }
        Some(tao::dpi::PhysicalPosition::new(
            pos.x + ((screen.width as f64 - width) / 2.0).round() as i32,
            pos.y + ((screen.height as f64 - height) / 2.0).round() as i32,
        ))
    });
    let mut window_builder = WindowBuilder::new()
        .with_title("LiteFlow 客户端 · 首次配置")
        .with_inner_size(LogicalSize::new(460.0, 440.0))
        .with_resizable(false);
    if let Some(position) = centered {
        window_builder = window_builder.with_position(position);
    }
    let window = window_builder
        .build(&event_loop)
        .map_err(|error| format!("创建配置窗口失败：{error}"))?;
    crate::window::apply_icon(&window);
    // 调试端口仅当设置了 LITEFLOW_DEBUG_PORT 时开启（验证自动化用）；参数会替换 wry 的默认值，
    // 所以把默认的那份也带上。配置窗口的数据目录和主窗口分开，两个窗口的浏览器参数不同才不冲突
    let mut builder = WebViewBuilder::new()
        .with_html(html)
        .with_ipc_handler(move |request| {
            *received_ipc.lock().unwrap() = Some(request.body().clone());
        });
    #[cfg(windows)]
    {
        use wry::WebViewBuilderExtWindows;
        let mut args = String::from("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection");
        if let Ok(port) = std::env::var("LITEFLOW_DEBUG_PORT") {
            args.push_str(&format!(" --remote-debugging-port={port}"));
        }
        builder = builder.with_additional_browser_args(&args);
    }
    let webview = builder.build(&window)
        .map_err(|error| format!("配置窗口的页面没有显示出来：{error}"))?;

    event_loop.run_return(|event, _target, control_flow| {
        *control_flow = ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(50));
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                // 直接关窗按跳过处理
                let mut received = received.lock().unwrap();
                if received.is_none() {
                    *received = Some(String::from(r#"{"skip":true}"#));
                }
                *control_flow = ControlFlow::ExitWithCode(0);
            }
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) => {
                if received.lock().unwrap().is_some() {
                    *control_flow = ControlFlow::ExitWithCode(0);
                }
            }
            _ => {}
        }
    });
    drop(webview);
    drop(window);
    drop(event_loop);

    let payload = received.lock().unwrap().take().unwrap_or_else(|| String::from(r#"{"skip":true}"#));
    let value: serde_json::Value = serde_json::from_str(&payload).unwrap_or(serde_json::json!({}));
    if value.get("skip") == Some(&serde_json::json!(true)) {
        write_env(&default_url, "", "", false, exe_dir)?;
        crate::logger::log("跳过了首次配置：.env 里只有主服务地址，令牌等以后手动填写");
        return Ok(Outcome::Skipped);
    }
    let mut url = value.get("url").and_then(|item| item.as_str()).unwrap_or(default_url.as_str()).trim().to_string();
    if !url.contains("://") {
        url = format!("http://{url}");
    }
    while url.ends_with('/') {
        url.pop();
    }
    let token = value.get("token").and_then(|item| item.as_str()).unwrap_or_default().trim().to_string();
    let name = value.get("name").and_then(|item| item.as_str()).unwrap_or_default().trim().to_string();
    let exec = value.get("exec") == Some(&serde_json::json!(true));
    if token.is_empty() {
        write_env(&default_url, "", "", false, exe_dir)?;
        crate::logger::log("首次配置没有填令牌：.env 里只有主服务地址，启动后可在页面上按提示填写");
        return Ok(Outcome::Skipped);
    }
    write_env(&url, &token, &name, exec, exe_dir)?;
    crate::logger::log(&format!("首次配置完成，已写入 .env（主服务 {url}，节点 {name}）"));
    Ok(Outcome::Saved)
}

fn write_env(url: &str, token: &str, name: &str, exec: bool, exe_dir: &Path) -> Result<(), String> {
    let mut content = format!("LITEFLOW_URL={url}\n");
    if !token.is_empty() {
        content.push_str(&format!("API_TOKEN={token}\n"));
    }
    if !name.is_empty() {
        content.push_str(&format!("AGENT_NAME={name}\n"));
    }
    content.push_str(&format!("EXEC_ENABLED={}\n", u8::from(exec)));
    if exec {
        let workdir = exe_dir.join("tasks");
        std::fs::create_dir_all(&workdir).map_err(|error| format!("创建执行目录失败：{error}"))?;
        content.push_str(&format!("EXEC_WORKDIR={}\n", workdir.display()));
    }
    fs::write(exe_dir.join(".env"), content).map_err(|error| format!("写不了 .env：{error}"))
}
