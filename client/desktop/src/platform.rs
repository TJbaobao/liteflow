// 和 Windows 打交道的地方：提示框、防止重复启动、让客户端不弹出命令行窗口并随外壳一起结束、在默认浏览器里打开链接

#[cfg(windows)]
mod imp {
    use std::{
        os::windows::{io::AsRawHandle, process::CommandExt},
        path::Path,
        process::{Child, Command},
        sync::OnceLock,
    };
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, SYSTEMTIME},
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
            SystemInformation::GetLocalTime,
            Threading::CreateMutexW,
        },
        UI::{
            Shell::ShellExecuteW,
            WindowsAndMessaging::{
                FindWindowW, MessageBoxW, SetForegroundWindow, ShowWindow, IDYES, MB_DEFBUTTON2, MB_ICONERROR, MB_ICONQUESTION, MB_OK,
                MB_SETFOREGROUND, MB_TOPMOST, MB_YESNO, SW_RESTORE, SW_SHOWNORMAL,
            },
        },
    };

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(Some(0)).collect()
    }

    fn show(title: &str, text: &str, kind: u32) -> i32 {
        let title = wide(title);
        let text = wide(text);
        // 提示框可能被别的窗口挡住，所以置顶
        unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), kind | MB_SETFOREGROUND | MB_TOPMOST) }
    }

    pub fn alert(title: &str, text: &str) {
        show(title, text, MB_OK | MB_ICONERROR);
    }

    pub fn confirm(title: &str, text: &str) -> bool {
        show(title, text, MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2) == IDYES
    }

    // 任务对话框：按钮文字可以自定义（MCP 权限这种多选一的场景用），返回被点的按钮 id；关窗按 IDCANCEL 算
    pub fn ask_with_buttons(title: &str, body: &str, buttons: &[(&str, i32)]) -> i32 {
        use windows_sys::Win32::UI::Controls::{
            TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOG_BUTTON,
        };
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::UI::WindowsAndMessaging::IDCANCEL;

        let title = wide(title);
        let body = wide(body);
        let buttons_text: Vec<Vec<u16>> = buttons.iter().map(|(text, _)| wide(text)).collect();
        let buttons_config: Vec<TASKDIALOG_BUTTON> = buttons
            .iter()
            .zip(buttons_text.iter())
            .map(|((_, id), text)| TASKDIALOG_BUTTON { nButtonID: *id, pszButtonText: text.as_ptr() })
            .collect();
        let mut config: TASKDIALOGCONFIG = unsafe { std::mem::zeroed() };
        config.cbSize = std::mem::size_of::<TASKDIALOGCONFIG>() as u32;
        // 0x8 允许右上角关闭，0x10 命令链接样式的大按钮，0x1000 贴着屏幕上的活动窗口弹出
        config.dwFlags = 0x8 | 0x10 | 0x1000;
        config.pszWindowTitle = title.as_ptr();
        config.pszContent = body.as_ptr();
        config.cButtons = buttons_config.len() as u32;
        config.pButtons = buttons_config.as_ptr();
        let mut chosen: i32 = IDCANCEL;
        let hr = unsafe { TaskDialogIndirect(&config, &mut chosen, std::ptr::null_mut(), std::ptr::null_mut()) };
        if hr as u32 != ERROR_SUCCESS {
            return IDCANCEL;
        }
        chosen
    }

    pub struct Instance(HANDLE);

    impl Drop for Instance {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    // 同一个目录下只运行一个。已经在运行时把它现有的窗口调到前面，返回 None
    pub fn acquire_single_instance(exe_dir: &Path) -> Option<Instance> {
        let name = wide(&format!(
            "Local\\LiteFlowClient-{:016x}",
            crate::fingerprint(exe_dir.to_string_lossy().to_lowercase().as_bytes())
        ));
        let handle = unsafe { CreateMutexW(std::ptr::null(), 1, name.as_ptr()) };
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            if !handle.is_null() {
                unsafe { CloseHandle(handle) };
            }
            let window = unsafe { FindWindowW(std::ptr::null(), wide(crate::window::WINDOW_TITLE).as_ptr()) };
            if !window.is_null() {
                unsafe {
                    ShowWindow(window, SW_RESTORE);
                    SetForegroundWindow(window);
                }
            }
            return None;
        }
        // 句柄留到进程结束：进程还在，这个互斥量就一直被占着
        Some(Instance(handle))
    }

    // 客户端是命令行程序，不给这个标记就会弹出一个黑色窗口
    pub fn hide_console(command: &mut Command) {
        command.creation_flags(CREATE_NO_WINDOW);
    }

    struct Job(HANDLE);

    // 句柄关掉时系统会结束作业里的进程。它被放在下面的静态变量里，要到进程结束才会关
    impl Drop for Job {
        fn drop(&mut self) {
            unsafe { CloseHandle(self.0) };
        }
    }

    unsafe impl Send for Job {}
    unsafe impl Sync for Job {}

    static JOB: OnceLock<Job> = OnceLock::new();

    // 把客户端放进一个“作业”：外壳一旦不在了（包括被强制结束），Windows 会把它和它启动的程序一起结束，不会留下没人管的进程
    pub fn die_with_parent(child: &Child) {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return;
            }
            let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let configured = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const _,
                std::mem::size_of_val(&limits) as u32,
            ) != 0;
            if !configured || AssignProcessToJobObject(job, child.as_raw_handle()) == 0 {
                CloseHandle(job);
                return;
            }
            // 故意不关掉这个句柄，留到进程结束，那时系统才会结束作业里的进程
            let _ = JOB.set(Job(job));
        }
    }

    // 结束客户端和它启动的全部程序
    pub fn kill_tree(pid: u32) {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }

    pub fn open_external(url: &str) {
        unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                wide("open").as_ptr(),
                wide(url).as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            );
        }
    }

    pub fn local_time() -> String {
        let mut now: SYSTEMTIME = unsafe { std::mem::zeroed() };
        unsafe { GetLocalTime(&mut now) };
        format!(
            "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
            now.wYear, now.wMonth, now.wDay, now.wHour, now.wMinute, now.wSecond
        )
    }
}

// 其他系统还没有做：这些函数先给一个能编译的版本
#[cfg(not(windows))]
mod imp {
    use std::{
        path::Path,
        process::{Child, Command},
        time::{SystemTime, UNIX_EPOCH},
    };

    pub struct Instance;

    pub fn alert(title: &str, text: &str) {
        eprintln!("{title}：{text}");
    }

    pub fn confirm(_title: &str, _text: &str) -> bool {
        true
    }

    pub fn acquire_single_instance(_exe_dir: &Path) -> Option<Instance> {
        Some(Instance)
    }

    pub fn hide_console(_command: &mut Command) {}

    pub fn die_with_parent(_child: &Child) {}

    pub fn kill_tree(pid: u32) {
        let _ = Command::new("kill").args(["-TERM", &pid.to_string()]).status();
    }

    pub fn open_external(url: &str) {
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        let _ = Command::new(opener).arg(url).spawn();
    }

    // 没有现成的本地时间库，先按世界时写
    pub fn local_time() -> String {
        let seconds = SystemTime::now().duration_since(UNIX_EPOCH).map(|passed| passed.as_secs()).unwrap_or(0);
        let (days, secs) = (seconds / 86400, seconds % 86400);
        // 日期换算用的是 Howard Hinnant 的 days_from_civil 逆运算
        let z = days as i64 + 719_468;
        let era = z.div_euclid(146_097);
        let day_of_era = z.rem_euclid(146_097);
        let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36524 - day_of_era / 146_096) / 365;
        let year = year_of_era + era * 400;
        let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
        let mp = (5 * day_of_year + 2) / 153;
        let day = day_of_year - (153 * mp + 2) / 5 + 1;
        let month = if mp < 10 { mp + 3 } else { mp - 9 };
        let year = if month <= 2 { year + 1 } else { year };
        format!("{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02} UTC", secs / 3600, secs / 60 % 60, secs % 60)
    }
}

pub use imp::*;
