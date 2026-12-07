# Release downloads

[Project page](../README.md)

The [public releases](https://github.com/Cuzimnero/zitatlotse/releases) contain experimental builds for Zotero 10 on Windows x64.

## Release files

| File | Contents |
| --- | --- |
| `Zitatlotse-0.33.1.xpi` | Installable Zotero add-on with the Windows x64 Python runtime, CPU libraries and backend. |
| `Zitatlotse-0.33.1-source.zip` | Project source, tests and documentation. |
| `third-party-sources.zip` | Corresponding unmodified source for the bundled AGPL PDF library. |
| `SHA256SUMS.txt` | SHA-256 checksums for the downloads. |

For normal use, you only need the **XPI**. Source archives are provided for development, review and license compliance.

Use Zotero's add-on manager to install the XPI, then restart Zotero. [Installation guide](INSTALLATION.md)

## Publishing

The manually triggered **Build a draft release** workflow builds and tests the complete package. It creates an unpublished release draft only. The files are attached as assets; the XPI can be downloaded directly after the release is published. A regular push does not publish a release.

The requested tag must match `plugin/manifest.json`. [Release notes for 0.33.1](releases/v0.33.1.md)
