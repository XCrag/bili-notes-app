fn main() {
    // 把编译目标 triple 暴露给运行期 env!("TARGET")，供 prod 定位 core-<triple> sidecar。
    // TARGET 由 cargo 在构建 build script 时注入（dev/release 均存在）。
    println!("cargo:rustc-env=TARGET={}", std::env::var("TARGET").unwrap());
    tauri_build::build()
}
