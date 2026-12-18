//! Dependency-light, pure Rust building blocks for DhakaFLIX.
//!
//! The crate deliberately has no Tauri, Node.js, database, or network runtime
//! dependency. The desktop shell and the metadata importer can share the same
//! deterministic classification and snapshot code.

pub mod media;
pub mod metadata;
