use std::error::Error;
use std::path::PathBuf;

use dhakaflix_core::metadata::import_imdb;

fn usage() {
    println!(
        "DhakaFLIX local metadata importer (pure Rust)\n\n\
         Usage:\n  dhakaflix-metadata --catalog <public/catalog> --imdb-dir <downloads> --output <data/metadata/local.json>\n\n\
         Download title.basics.tsv.gz and title.ratings.tsv.gz from\n\
         https://datasets.imdbws.com/ first. The source files are streamed and\n\
         only catalog-matching records are written. IMDb's non-commercial\n\
         license applies; verify https://www.imdb.com/interfaces/ before use."
    );
}

fn argument(args: &[String], name: &str) -> Option<PathBuf> {
    args.iter()
        .position(|argument| argument == name)
        .and_then(|index| args.get(index + 1))
        .map(PathBuf::from)
}

fn main() -> Result<(), Box<dyn Error>> {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if args.is_empty()
        || args
            .iter()
            .any(|argument| argument == "--help" || argument == "-h")
    {
        usage();
        return Ok(());
    }
    let catalog = argument(&args, "--catalog").ok_or("Missing --catalog <directory>")?;
    let imdb_dir = argument(&args, "--imdb-dir").ok_or("Missing --imdb-dir <directory>")?;
    let output = argument(&args, "--output").ok_or("Missing --output <local.json>")?;
    let snapshot = import_imdb(catalog, imdb_dir, &output)?;
    eprintln!(
        "Wrote {} local title records to {}",
        snapshot.titles.len(),
        output.display()
    );
    eprintln!("No API key or runtime metadata quota is used. Review the IMDb license before redistribution.");
    Ok(())
}
