# Installation and updates

[Project page](../README.md)

## Requirements

- Zotero **10.0.x or 11.x** on **Windows x64**.
- PDFs available locally with extractable text. Zitatlotse does not perform OCR.
- Disk space for the CPU runtime and selected models.
- Internet access for the first download of the runtime and a search model.
- Optional AI connection through an eligible ChatGPT plan, an API key or Ollama with a model installed.

## Standard installation: the XPI only

1. Download the XPI from the [release page](https://github.com/Cuzimnero/zitatlotse/releases). These steps describe version 0.37.2 and later.
2. In Zotero, choose **Tools → Add-ons → Install Add-on From File** and select the XPI.
3. Restart Zotero. When prompted, choose **Download** to fetch the Windows runtime from the matching GitHub release. Select **Choose ZIP** if you already have that release's `windows-x64-runtime.zip`. You can open the prompt again with **Check service**.
4. Open the purple button. A progress bar shows the first-time setup while it is running.
5. Process a PDF or library item. The selected embedding model is downloaded when first needed. BERTScore loads on demand in Normal mode; Fast mode skips it and may be less accurate.

The installer verifies either copy of the ZIP against the SHA-256 digest embedded in the XPI before extracting it. Zotero starts the local search service once setup completes. Future updates reuse the runtime when the digest matches.

Direct search requires no AI account. For AI search, choose a provider and model under **Connections**. For **ChatGPT plan**, select **Continue with ChatGPT**, approve plan access in the browser, then pick a model and save the connection. Ollama is installed separately.

## Updates

Install the new XPI and restart Zotero. The add-on detects the new backend version and updates its code automatically. The database, settings, model cache and saved quotations remain at their existing data path. Changing the embedding model offers a separate, confirmed index rebuild.

During a code update, the add-on restarts its own service. Do not start an update while processing or an AI request is running.

## Startup and recovery

- Starting Zotero or installing or updating Zitatlotse starts the local service in the background. Fresh installations ask before downloading the runtime.
- The library column reads the index directly. Use the processing buttons to index new or changed PDFs.
- The service stays ready while Zotero is open. Closing Zotero stops the worker and supervisor.
- A new direct or AI search starts the service if needed. Status and settings checks leave a stopped service asleep.
- Use **Stop search service** in the Zitatlotse window or menu bar, or triple-click the robot and confirm. A new search wakes it.
- The supervisor tries once to recover a crashed worker. Resubmit an interrupted search to run it again.
- The UI displays setup failures. Submitting a search retries setup.

The standard installation needs no Windows scheduled task or administrator rights. The legacy installer can remove its own old Windows startup entries.

## Paths and diagnostics

| Contents | Location under `%USERPROFILE%\.zitatlotse` |
| --- | --- |
| Installed Python runtime | `runtime\<package-id>` |
| Installed version and startup paths | `installation.json` |
| Setup progress | `setup-state-<version>.json` |
| Index and saved quotations | `backend\data\quotes.sqlite` |
| Model cache | `backend\data\models` |
| Settings without keys | `backend\data\settings.json` |
| Protected ChatGPT session | `backend\data\chatgpt-accounts.dpapi` |
| Runtime checks | `runtime-check.log`, `runtime-error.log` |
| Process exits and thread snapshots during slow retrieval | `backend\data\service.log` |
| Search stages, timings and slow HTTP responses | `backend\data\diagnostics.jsonl` |
| Local HTTP timeouts and connection errors observed by Zotero | `client-diagnostics.jsonl` |

Keys are stored in the operating system's credential store. Do not share diagnostic logs or databases publicly without reviewing them.

The Windows service initializes its native search libraries on the main thread before it reports ready. Model weights load on demand afterward, so the first search can take longer.
The JSONL diagnostics record timing, response codes and technical identifiers. Zotero retries a delayed status check up to three times for the same running AI search.

## Build a release locally

Only developers need Python and Node.js:

```powershell
python build_runtime.py
python package.py
```

The Windows build downloads the official embedded Python, verifies its SHA-256 and checks library imports. Publish the XPI and `windows-x64-runtime.zip` together under the same version tag. Package versions and license files are included in the runtime. `python package.py --source-only` creates only the source archive.

The GitHub release workflow runs the Atlas code check on the XPI and includes the report in the Actions summary. The Atlas live test is run by the catalogue.

Other operating systems are not yet supported as complete installation distributions.
