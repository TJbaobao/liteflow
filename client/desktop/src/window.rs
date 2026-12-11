// 窗口：里面显示客户端自己的页面（本机回环地址上的 /ui），由系统自带的网页组件渲染
use std::time::{Duration, Instant};

use tao::{
    dpi::LogicalSize,
    event::{Event, StartCause, WindowEvent},
    event_loop::{ControlFlow, EventLoop},
    platform::run_return::EventLoopExtRunReturn,
    window::WindowBuilder,
};
use wry::{NewWindowResponse, WebContext, WebViewBuilder};

use crate::{core::Client, logger, platform};

pub const WINDOW_TITLE: &str = "LiteFlow 客户端";
// 窗口标题栏和任务栏用的图标：64×64 的像素数据，build/make-icon.mjs 生成
pub(crate) static ICON: &[u8] = include_bytes!("../resources/icon.rgba");

// 窗口和任务栏都设置同一个图标，配置窗口和主窗口共用
pub(crate) fn apply_icon(window: &tao::window::Window) {
  #[cfg(windows)]
  {
    use tao::platform::windows::WindowExtWindows;
    if let Ok(icon) = tao::window::Icon::from_rgba(ICON.to_vec(), 64, 64) {
      window.set_window_icon(Some(icon.clone()));
      window.set_taskbar_icon(Some(icon));
    }
  }
  #[cfg(not(windows))]
  let _ = window;
}

// 窗口关掉后返回。客户端中途自己退出了的话返回拿给用户看的原因
pub fn run(client: &mut Client, data_dir: &std::path::Path) -> Result<(), String> {
    let base = client.base_url.clone();
    let mut event_loop = EventLoop::new();
    let window = WindowBuilder::new()
        .with_title(WINDOW_TITLE)
        .with_inner_size(LogicalSize::new(1180.0, 820.0))
        .with_min_inner_size(LogicalSize::new(880.0, 600.0))
        .build(&event_loop)
        .map_err(|error| format!("创建窗口失败：{error}"))?;
    crate::window::apply_icon(&window);
    // 网页组件的缓存放在客户端的数据目录下，不散落在用户目录里
    let mut context = WebContext::new(Some(data_dir.join("webview")));
    let mut webview = Some(build_webview(&window, &mut context, &format!("{base}/ui"), &base)?);
    let mut failure = None;
    let mut next_check = Instant::now();
    event_loop.run_return(|event, _target, control_flow| {
        *control_flow = ControlFlow::WaitUntil(next_check);
        match event {
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                if confirm_close(client) {
                    // 网页组件必须先于事件循环销毁
                    webview.take();
                    *control_flow = ControlFlow::ExitWithCode(0);
                }
            }
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) => {
                next_check = Instant::now() + Duration::from_secs(1);
                if let Some(reason) = client.poll() {
                    failure = Some(reason);
                    webview.take();
                    *control_flow = ControlFlow::ExitWithCode(1);
                }
            }
            _ => {}
        }
    });
    drop(webview);
    drop(window);
    drop(context);
    drop(event_loop);
    match failure {
        Some(reason) => Err(reason),
        None => Ok(()),
    }
}

// 有任务在执行时先问一句，免得误关把执行打断了
fn confirm_close(client: &Client) -> bool {
    if !client.is_executing() {
        return true;
    }
    logger::log("有任务正在执行，关窗口前先请使用者确认");
    let quit = platform::confirm(
        WINDOW_TITLE,
        "有任务正在执行，现在退出会中断这次执行，它会被标记为失败，之后可以在主服务页面上重新执行。\n\n确定要退出吗？",
    );
    if !quit {
        logger::log("使用者选择不退出，窗口和正在执行的任务都保留");
    }
    quit
}

fn build_webview(
    window: &tao::window::Window,
    context: &mut WebContext,
    url: &str,
    base: &str,
) -> Result<wry::WebView, String> {
    let allowed = base.to_string();
    let allowed_too = allowed.clone();
    WebViewBuilder::new_with_web_context(context)
        .with_url(url)
        .with_navigation_handler(move |target| keep_inside(&target, &allowed))
        // 页面里“打开主服务页面”“PRD 链接”这类新开窗口的链接
        .with_new_window_req_handler(move |target, _features| {
            keep_inside(&target, &allowed_too);
            NewWindowResponse::Deny
        })
        .build(window)
        .map_err(|error| format!("窗口里的页面没有显示出来：{error}"))
}

// 客户端页面自己的地址留在窗口里；别的网页地址交给默认浏览器，窗口不被带去别的地方
fn keep_inside(target: &str, base: &str) -> bool {
    if target.starts_with(base) || target == "about:blank" {
        return true;
    }
    if target.starts_with("http://") || target.starts_with("https://") {
        platform::open_external(target);
    }
    false
}
