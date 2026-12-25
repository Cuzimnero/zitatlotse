# Release downloads

[Project page](../README.md)

The [public releases](https://github.com/Cuzimnero/zitatlotse/releases) contain experimental builds for Zotero 10 and 11 on Windows x64.

## Release files

| File | Contents |
| --- | --- |
| `Zitatlotse-0.37.12.xpi` | Zotero add-on and search backend. |
| `windows-x64-runtime.zip` | Windows x64 Python and CPU libraries, downloaded and verified during first setup. |
| `Zitatlotse-0.37.12-source.zip` | Project source, tests and documentation. |
| `third-party-sources.zip` | Corresponding unmodified source for the bundled AGPL PDF library. |
| `SHA256SUMS.txt` | SHA-256 checksums for the downloads. |

For normal use, you only need the **XPI**. Source archives are provided for development, review and license compliance.

Use Zotero's add-on manager to install the XPI, then restart Zotero. [Installation guide](INSTALLATION.md)

## Publishing

The manually triggered **Build a draft release** workflow builds and tests the complete package. It creates an unpublished release draft only. The files are attached as assets; the XPI can be downloaded directly after the release is published. A regular push does not publish a release.

The requested tag must match `plugin/manifest.json`. [Release notes for 0.37.12](releases/v0.37.12.md)
