fn main() {
    println!("cargo:rerun-if-changed=web/dist");
    println!("cargo:rustc-check-cfg=cfg(web_built)");
    if std::path::Path::new("web/dist/index.html").is_file() {
        println!("cargo:rustc-cfg=web_built");
    } else {
        println!(
            "cargo:warning=Web assets missing. Run npm --prefix web run build before serving."
        );
    }
}
