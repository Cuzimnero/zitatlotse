![Zitatlotse's copper robot in a meadow beside the Zitatlotse wordmark](docs/assets/release/hero.png)

# Zitatlotse — AI search and PDF quotations for Zotero

**Your library. Your models. Evidence inside Zotero.**

Zitatlotse is an open-source [Zotero](https://www.zotero.org/) add-on for searching, reviewing and saving evidence from your PDF library.

**Zotero 10 · Windows x64 · v0.33.1 · Experimental · MIT project code**

[Download XPI](https://github.com/Cuzimnero/zitatlotse/releases/download/v0.33.1/Zitatlotse-0.33.1.xpi) · [Release notes](docs/releases/v0.33.1.md) · [All features](docs/FEATURES.md)

## Quick chat in the library

Click the robot to open a one-line chat in Zotero's document list. Press Enter to search. The answer appears in a speech bubble, and Zitatlotse can jump to the matching passage. Double-click the robot to open the full search interface.

![Zotero document list with the robot's quick chat open in a demo library](docs/assets/release/quick-chat.png)

*Captured in Zotero with fictional library entries.*

![AI search preview with the animated copper robot and demo data](docs/assets/release/searching.png)

[Current previews and Zotero screenshots](docs/SCREENSHOTS.md)

## Features

- Local direct search, multilingual AI search and optional tool-based follow-up searches.
- Supporting/opposing evidence with source references and passage counts.
- PDF jumps and passage highlighting; saved quotations, notes and Zotero citation styles.
- Library/collection filters and a document relevance chart.
- Built-in or compatible Hugging Face embeddings. Use an eligible ChatGPT plan, an OpenAI, Anthropic or DeepSeek API key, or local Ollama.
- Normal mode with BERTScore, Fast mode without it, and optional search acceleration.
- German/English interface following Zotero's language.

## Install

1. Download the XPI above.
2. In Zotero: **Tools → Add-ons → Install Add-on From File**, then restart.
3. Process a PDF or choose **Process all new or changed PDFs**.
4. Open the purple sidebar button. Configure an AI provider under **Connections** if needed.

The XPI includes the Windows Python runtime. Search models download on first use. Existing indexes and saved quotations survive updates.

## New in 0.33

- **ChatGPT sign-in** with an eligible plan, account picker and model list.
- **Copper robot** with quick search, animated progress and answers in Zotero.
- **Evidence review** with completed-batch progress, adjustable DeepSeek pacing, and optional timing and token metrics.
- **Lower-cost defaults** for new API connections.

## Notes

Cloud providers receive the question and retrieved passages; Ollama can keep AI requests local. Search quality, cold starts and large-library performance still need evaluation. Scanned PDFs require OCR. Automatic add-on updates are disabled.

[Installation](docs/INSTALLATION.md) · [Workflows](docs/WORKFLOWS.md) · [Architecture](docs/ARCHITECTURE.md) · [Tests](docs/STATUS.md) · [Privacy](docs/DATA.md) · [Contributing](CONTRIBUTING.md)

Original project code uses [MIT](LICENSE). Dependencies and models retain their own licenses. [Third-party notices](THIRD_PARTY.md)
