// 把图标和版本信息嵌进 exe：资源管理器里看到的图标、“属性”里的文件说明都来自这里
fn main() {
    println!("cargo:rerun-if-changed=resources/app.rc");
    println!("cargo:rerun-if-changed=resources/icon.ico");
    println!("cargo:rerun-if-changed=resources/app.manifest");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let _ = embed_resource::compile("resources/app.rc", embed_resource::NONE);
    }
    // 打包机器（通常就是主服务）的局域网 IP 由 build-exe.mjs 探测后传入，配置窗口拿它当默认主服务地址
    println!("cargo:rustc-env=BUILD_LITEFLOW_HOST={}", std::env::var("BUILD_LITEFLOW_HOST").unwrap_or_default());
}
