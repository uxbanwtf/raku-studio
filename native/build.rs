fn main() {
    println!("cargo:rerun-if-changed=cpp");
    cc::Build::new()
        .cpp(true)
        .std("c++17")
        .opt_level(3)
        .include("cpp")
        .file("cpp/stretch.cpp")
        .flag_if_supported("-fno-rtti")
        .flag_if_supported("-fno-threadsafe-statics")
        .cpp_link_stdlib(None)
        .warnings(false)
        .compile("raku_stretch");
    // part of the file itself, so nothing extra has to be installed
    println!("cargo:rustc-link-lib=static=stdc++");
    println!("cargo:rustc-link-lib=static=winpthread");
    if let Ok(o) = std::process::Command::new("x86_64-w64-mingw32-g++-posix").arg("-print-file-name=libstdc++.a").output() {
        if let Some(dir) = std::path::Path::new(String::from_utf8_lossy(&o.stdout).trim()).parent() {
            println!("cargo:rustc-link-search=native={}", dir.display());
        }
    }
    println!("cargo:rustc-link-search=native=/usr/x86_64-w64-mingw32/lib");
}
