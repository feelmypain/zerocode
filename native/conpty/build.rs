use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

fn main() {
    let target = env::var("TARGET").unwrap();
    if !target.ends_with("-pc-windows-msvc") {
        panic!("zerocode-conpty builds for *-pc-windows-msvc only, not {target}");
    }
    let root = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("../..");
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());

    // pnpm links packages into the store, where a package's own dependencies are its siblings.
    let node_pty = package(&root.join("apps/server/node_modules/node-pty"));
    let node_addon_api = package(&node_pty.join("../node-addon-api"));
    let node_api = package(&root.join("node_modules/node-api-headers"));
    let source = node_pty.join("src/win");

    let host_imports = out.join("host_imports.cc");
    fs::write(&host_imports, host_imports_source(&node_api)).unwrap();

    cc::Build::new()
        .cpp(true)
        .std("c++20")
        .files([source.join("conpty.cc"), source.join("path_util.cc")])
        .file(&host_imports)
        .include(node_addon_api)
        .include(node_api.join("include"))
        .define("NAPI_EXTERN", "__declspec(dllimport)")
        .define("NAPI_VERSION", "8")
        .define("NAPI_CPP_EXCEPTIONS", None)
        .define("NODE_GYP_MODULE_NAME", "conpty")
        .define("UNICODE", None)
        .define("_UNICODE", None)
        // Ubuntu 24.04 builds the release with clang 18; Microsoft's headers ask for 19.
        .define("_ALLOW_COMPILER_AND_STL_VERSION_MISMATCH", None)
        .flag("/EHsc")
        .warnings(false)
        .link_lib_modifier("+whole-archive")
        .compile("conpty");
    println!("cargo::rustc-link-lib=dylib=shlwapi");

    for changed in [PathBuf::from("build.rs"), source] {
        println!("cargo::rerun-if-changed={}", changed.display());
    }
}

/// Defines the import pointers a `dllimport` call goes through and fills them from the running
/// program. Importing from node.exe by name fails in zerocode.exe and the desktop app, and lld 18's
/// delay loading, the usual way around that, corrupts the arguments of each function's first call.
fn host_imports_source(node_api: &Path) -> String {
    let mut pointers = String::new();
    let mut lookups = String::new();
    let exports = fs::read_to_string(node_api.join("def/node_api.def")).unwrap();
    for name in exports
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with("n"))
    {
        writeln!(pointers, "extern \"C\" FARPROC __imp_{name} = nullptr;").unwrap();
        writeln!(
            lookups,
            "  __imp_{name} = GetProcAddress(host, \"{name}\");"
        )
        .unwrap();
    }
    format!(
        "#include <windows.h>\n{pointers}\n\
         static const bool resolved = [] {{\n  \
         const HMODULE host = GetModuleHandleW(nullptr);\n{lookups}  return true;\n}}();\n"
    )
}

fn package(link: &Path) -> PathBuf {
    let path = link.canonicalize().unwrap_or_else(|error| {
        panic!(
            "{}: {error}. Install the workspace dependencies first.",
            link.display()
        )
    });
    // clang-cl does not accept the \\?\ prefix canonicalize() adds on Windows.
    match path.to_str().and_then(|path| path.strip_prefix(r"\\?\")) {
        Some(plain) => PathBuf::from(plain),
        None => path,
    }
}
