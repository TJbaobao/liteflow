// LiteFlow 客户端的桌面外壳。真正的客户端程序（带着 Node 运行时）压缩后嵌在这个程序里，
// 运行时释放到用户目录下启动；外壳负责显示它的页面、转发日志和收尾。不带命令行窗口。
#![windows_subsystem = "windows"]

mod core;
mod http;
mod logger;
mod platform;
mod setup;
mod window;

use std::process::ExitCode;

fn main() -> ExitCode {
    std::panic::set_hook(Box::new(|info| {
        let detail = format!("{info}");
        logger::log(&format!("桌面外壳内部错误：{detail}"));
        platform::alert(window::WINDOW_TITLE, &format!("程序遇到内部错误，需要重新打开。\n\n{detail}"));
    }));
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            logger::log(&format!("桌面外壳退出：{error}"));
            platform::alert(window::WINDOW_TITLE, &error);
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let dirs = logger::init()?;
    let Some(_instance) = platform::acquire_single_instance(&dirs.exe_dir) else {
        logger::log("客户端已经在运行，这次不再启动第二个");
        return Ok(());
    };
    // 首次运行（exe 旁边没有 .env）：先弹配置窗口填主服务地址、令牌、节点名称，写完 .env 再启动客户端。
    // 跳过时也会写一个只有主服务地址的 .env，下次不再弹；之后想重新配置，删掉 .env 再启动即可
    if !dirs.exe_dir.join(".env").exists() {
        match setup::run(env!("BUILD_LITEFLOW_HOST"), &dirs.exe_dir)? {
            setup::Outcome::Saved => {}
            setup::Outcome::Skipped => {}
        }
    }
    let mut client = core::Client::start(&dirs)?;
    let outcome = window::run(&mut client, &dirs.data_dir);
    client.stop();
    outcome
}

// FNV-1a：给一段内容算个短标识，用来认释放出来的客户端是不是这一版
fn fingerprint(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| (hash ^ u64::from(*byte)) * 0x100_0000_01b3)
}
