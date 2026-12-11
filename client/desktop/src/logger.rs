// 日志文件：外壳和客户端的输出都写在这里。桌面程序没有命令行窗口可以看，出了问题靠它查
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

pub struct Dirs {
    // exe 所在的目录：配置（.env）和状态文件在这里
    pub exe_dir: PathBuf,
    // 用户目录下的 LiteFlowClient：释放出来的客户端程序和网页组件的数据放这里
    pub data_dir: PathBuf,
}

static SINK: OnceLock<Mutex<fs::File>> = OnceLock::new();
// 超过这个大小就换新文件，旧的改名为 .1 留着
const MAX_BYTES: u64 = 2 * 1024 * 1024;

pub fn init() -> Result<Dirs, String> {
    let exe = std::env::current_exe().map_err(|error| format!("找不到程序自己的位置：{error}"))?;
    let exe_dir = exe.parent().ok_or("找不到程序所在的目录")?.to_path_buf();
    let data_dir = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| exe_dir.clone())
        .join("LiteFlowClient");
    // 日志放在 exe 旁边；那里写不了（比如放在只读的共享目录）时放到用户目录下。两处都写不了也不影响使用
    let sink = open_log(&exe_dir.join("liteflow-client.log")).or_else(|| {
        fs::create_dir_all(&data_dir).ok()?;
        open_log(&data_dir.join("liteflow-client.log"))
    });
    if let Some(sink) = sink {
        let _ = SINK.set(Mutex::new(sink));
    }
    Ok(Dirs { exe_dir, data_dir })
}

fn open_log(path: &Path) -> Option<fs::File> {
    rotate(path);
    OpenOptions::new().create(true).append(true).open(path).ok()
}

fn rotate(path: &Path) {
    let Ok(meta) = fs::metadata(path) else { return };
    if meta.len() < MAX_BYTES {
        return;
    }
    let previous = PathBuf::from(format!("{}.1", path.display()));
    let _ = fs::remove_file(&previous);
    let _ = fs::rename(path, previous);
}

pub fn log(text: &str) {
    let Some(sink) = SINK.get() else { return };
    if let Ok(mut file) = sink.lock() {
        let _ = writeln!(file, "[{}] {text}", crate::platform::local_time());
    }
}
