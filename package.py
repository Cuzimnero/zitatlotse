"""Build an XPI and source ZIP without local indexes, keys or model weights."""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile


ROOT = Path(__file__).resolve().parent
BACKEND = ROOT / "backend"
BACKEND_PACKAGES = ("providers", "retrieval", "search")
TOP_LEVEL = (
    "README.md", "LICENSE", "THIRD_PARTY.md", "CONTRIBUTING.md",
    "SECURITY.md", ".gitignore", ".gitattributes", "package.py",
    "requirements-dev.txt", "updates.json", "test_package.py", "Install-Zitatlotse.ps1", "Start-Zitatlotse.ps1",
    "test_plugin.js", "test_search_session.js", "test_processing_column.js", "smoke_service_start.js", "run_tests.py",
    "smoke_autostart.ps1", "build_runtime.py", "test_runtime.js", "test_runtime_setup.ps1",
)
PLUGIN = (
    "manifest.json", "bootstrap.js", "search.svg", "icon-48.png", "icon-96.png",
    "search-mascot.webp", "search-meadow.webp",
    "locale/de-DE/zitatfinder.ftl", "locale/en-US/zitatfinder.ftl",
)
RUNTIME_ASSET = "windows-x64-runtime.zip"
RELEASES_URL = "https://github.com/Cuzimnero/zitatlotse/releases/download"


def sha256_file(path: Path) -> str:
    """Hash large runtime archives without loading them into RAM."""
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def packaged_bootstrap(metadata: dict, setup_script: str) -> bytes:
    # Zotero already loads bootstrap.js at add-on startup. Reuse that loaded
    # code instead of opening a separate JAR resource during the first search.
    placeholder = "const BUNDLED_RUNTIME = null;"
    source = (ROOT / "plugin" / "bootstrap.js").read_text(encoding="utf-8")
    if source.count(placeholder) != 1:
        raise ValueError("Expected one bundled runtime placeholder in bootstrap.js")
    runtime = json.dumps({"manifest": metadata, "setupScript": setup_script})
    return source.replace(placeholder, f"const BUNDLED_RUNTIME = {runtime};", 1).encode("utf-8")


def validate_manifest(manifest):
    """Fail before publishing an XPI that Zotero rejects as an invalid extension."""
    if manifest.get("manifest_version") != 2 or not manifest.get("version"):
        raise ValueError("A versioned manifest_version 2 is required")
    target = manifest.get("applications", {}).get("zotero", {})
    # Zotero's Extension.sys.mjs requires update_url even for manual installation.
    for field in ("id", "update_url", "strict_min_version", "strict_max_version"):
        if not isinstance(target.get(field), str) or not target[field].strip():
            raise ValueError(f"applications.zotero.{field} is required")
    url = urlsplit(target["update_url"])
    if url.scheme != "https" or not url.hostname or url.hostname in {"example.com", "example.org"}:
        raise ValueError("update_url must point to a real HTTPS update manifest")
    if "*" in target["strict_min_version"]:
        raise ValueError("strict_min_version cannot contain a wildcard")


def backend_runtime_files():
    files = [BACKEND / name for name in ("launcher.py", "server.py", "settings.py", "diagnostics.py", "requirements.txt")]
    for package in BACKEND_PACKAGES:
        folder = BACKEND / package
        if not (folder / "__init__.py").is_file():
            raise ValueError(f"Missing backend package: {package}")
        files.extend(folder.glob("*.py"))
    return sorted(files)


def source_files():
    """Only public source locations; never descend into backend/data or venvs."""
    files = [ROOT / name for name in TOP_LEVEL]
    files += [ROOT / "plugin" / name for name in PLUGIN]
    files += backend_runtime_files()
    files += list((BACKEND / "tests").glob("*.py"))
    files += list((BACKEND / "tools").glob("*.py"))
    files += [file for file in (ROOT / "docs").rglob("*")
              if file.is_file() and file.suffix.lower() in {".md", ".png", ".svg"}]
    files += [file for file in (ROOT / ".github").rglob("*")
              if file.is_file() and file.suffix.lower() in {".md", ".yml", ".yaml"}]
    files += [ROOT / "runtime" / "setup.ps1", ROOT / "runtime" / "requirements-lock.txt"]
    return sorted(set(files))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "dist")
    parser.add_argument("--runtime", type=Path, default=ROOT / "dist" / RUNTIME_ASSET)
    parser.add_argument("--source-only", action="store_true", help="Build source without an installable XPI")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((ROOT / "plugin" / "manifest.json").read_text(encoding="utf-8"))
    validate_manifest(manifest)
    version = manifest["version"]
    # Stable file ordering makes it easy to inspect what is distributed.
    artifacts = []
    if not args.source_only:
        if not args.runtime.is_file():
            raise SystemExit("Runtime bundle missing. Run build_runtime.py first, or use --source-only.")
        corresponding_source = args.runtime.parent / "third-party-sources.zip"
        if not corresponding_source.is_file():
            raise SystemExit("Corresponding third-party source missing. Run build_runtime.py first.")
        runtime_meta = json.loads(args.runtime.with_suffix(".json").read_text(encoding="utf-8"))
        runtime_hash = sha256_file(args.runtime)
        if runtime_hash != runtime_meta["sha256"] or runtime_meta["platform"] != "win-x64":
            raise SystemExit("Runtime bundle checksum/platform mismatch")
        backend_zip = args.output / "backend-payload.zip"
        with ZipFile(backend_zip, "w", ZIP_DEFLATED) as archive:
            for file in backend_runtime_files():
                archive.write(file, file.relative_to(BACKEND).as_posix())
            archive.write(ROOT / "LICENSE", "LICENSE")
        metadata = {"version": version, "platform":"win-x64", "runtime_sha256":runtime_hash,
                    "runtime_url":f"{RELEASES_URL}/v{version}/{RUNTIME_ASSET}",
                    "runtime_size":args.runtime.stat().st_size,
                    "backend_sha256":sha256_file(backend_zip),
                    "python_version":runtime_meta["python_version"]}
        setup_script = (ROOT / "runtime" / "setup.ps1").read_bytes()
        xpi = args.output / f"Zitatlotse-{version}.xpi"
        with ZipFile(xpi, "w", ZIP_DEFLATED) as archive:
            for name in PLUGIN:
                if name == "bootstrap.js":
                    archive.writestr(name, packaged_bootstrap(metadata, setup_script.decode("utf-8")))
                else:
                    archive.write(ROOT / "plugin" / name, name)
            archive.writestr("runtime/setup.ps1", setup_script)
            archive.write(backend_zip, "runtime/backend.zip", compress_type=ZIP_STORED)
            archive.writestr("runtime/manifest.json", json.dumps(metadata, indent=2))
            archive.write(ROOT / "THIRD_PARTY.md", "THIRD_PARTY.md")
        artifacts.append(xpi)
        for asset, name in ((args.runtime, RUNTIME_ASSET), (corresponding_source, corresponding_source.name)):
            destination = args.output / name
            if asset.resolve() != destination.resolve():
                shutil.copyfile(asset, destination)
            artifacts.append(destination)
    source = args.output / f"Zitatlotse-{version}-source.zip"
    with ZipFile(source, "w", ZIP_DEFLATED) as archive:
        for file in source_files():
            archive.write(file, file.relative_to(ROOT).as_posix())
    artifacts.append(source)
    checksums = args.output / "SHA256SUMS.txt"
    checksums.write_text("".join(
        f"{sha256_file(file)}  {file.name}\n"
        for file in artifacts), encoding="utf-8")
    for file in [*artifacts, checksums]:
        print(file)


if __name__ == "__main__":
    main()
