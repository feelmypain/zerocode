//! node-pty's Windows addon, compiled from the source `patches/node-pty@*.patch` corrects.
//!
//! node-pty's prebuilt `conpty.node` never closes the console of a shell that exits on its own
//! (<https://github.com/microsoft/node-pty/issues/965>). Cargo only drives the C++ build, so the
//! release cross-compiles it like the other helpers. Delete this crate once node-pty ships the fix.
