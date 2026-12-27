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

    // Find the MinGW-w64 installation on Windows.
    let mingw_bin = find_mingw_bin_dir();
    let mingw_lib = find_mingw_lib_dir();

    if let Some(bin_dir) = &mingw_bin {
        println!("cargo:rustc-link-search=native={}", bin_dir.display());
        // The MSVC linker needs .lib import libraries; MinGW ships .dll files
        // instead. Generate import libraries from the DLLs using dlltool so
        // static linking works without manually creating .lib files.
        if let Some(dlltool) = find_dlltool(bin_dir) {
            let dlls = [
                ("libstdc++-6.dll", "stdc++-6.lib"),
                ("libwinpthread-1.dll", "winpthread-1.lib"),
            ];
            for (dll, lib) in &dlls {
                // Put the generated .lib next to the .a files if possible, else beside the DLL
                let out = mingw_lib
                    .as_ref()
                    .map(|l| l.join(lib))
                    .unwrap_or_else(|| bin_dir.join(lib));
                if !out.exists() {
                    let _ = std::process::Command::new(&dlltool)
                        .args(["-D", dll, "-l", out.to_str().unwrap()])
                        .current_dir(bin_dir)
                        .output();
                }
            }
        }
    }
    if let Some(lib_dir) = &mingw_lib {
        println!("cargo:rustc-link-search=native={}", lib_dir.display());
    }

    // Link against the generated (or pre-existing) import libraries.
    println!("cargo:rustc-link-lib=static=stdc++-6");
    println!("cargo:rustc-link-lib=static=winpthread-1");
}

/// Find the directory containing g++.exe (from PATH or common locations).
fn find_mingw_bin_dir() -> Option<std::path::PathBuf> {
    if let Ok(path_var) = std::env::var("PATH") {
        for entry in path_var.split(';') {
            let entry = entry.trim();
            if entry.is_empty() {
                continue;
            }
            let p = std::path::Path::new(entry);
            if p.join("g++.exe").exists() || p.join("gcc.exe").exists() {
                return Some(p.to_path_buf());
            }
        }
    }
    for c in ["C:/mingw64/bin", "C:/mingw/bin"] {
        let p = std::path::Path::new(c);
        if p.join("g++.exe").exists() {
            return Some(p.to_path_buf());
        }
    }
    None
}

/// Find the directory containing libstdc++.a.
fn find_mingw_lib_dir() -> Option<std::path::PathBuf> {
    for c in ["C:/mingw64/lib", "C:/mingw/lib"] {
        let p = std::path::Path::new(c);
        if p.join("libstdc++.a").exists() {
            return Some(p.to_path_buf());
        }
    }
    None
}

/// Find dlltool.exe in the MinGW bin directory.
fn find_dlltool(bin_dir: &std::path::Path) -> Option<std::path::PathBuf> {
    let dt = bin_dir.join("dlltool.exe");
    if dt.exists() {
        return Some(dt);
    }
    None
}
