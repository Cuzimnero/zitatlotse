# Zotero UI screenshots

[Project page](../README.md)

## Quick chat in Zotero

The floating robot opens a one-line chat in the document list. This capture uses a separate demo library with fictional titles.

![Zotero document list with the floating robot and an open quick chat](assets/release/quick-chat.png)

## Current previews

The current add-on code renders these views with synthetic data. They show the robot during AI search and the ChatGPT plan connection form.

![Current AI search running with the robot and a demo library](assets/release/searching.png)

![Current Connections view with the ChatGPT plan sign-in form](assets/release/chatgpt.png)

## Installed Zotero captures

These captures were taken in Zotero on Windows on October 9, 2026. They show all five main tabs, evidence mode and the additional embedding settings in the earlier theme.

The interface follows the active Zotero language, German in these captures. All explanations here are in English. Screenshots illustrate the installed interface; they are not a certification of the packaged release or search quality.

**Privacy:** Images are cropped to the add-on panel. Library statistics, saved quotation titles and passages, and configured connection values are covered with opaque masks. Blank areas in those locations are redactions, not empty application data. The surrounding Zotero library and PDF reader are excluded. No search was submitted to create these screenshots.

## AI Search

Ask a question in your own words, select the library and collection, and let the configured AI formulate search queries and review retrieved passages. The chat and result area are shown before a question is submitted.

![Actual AI Search tab in Zotero](assets/screenshots/ai-search.png)

## Find evidence

Select **Find evidence** in the chat mode selector and enter a claim. After a search, the add-on can group retrieved evidence as supporting, opposing or neutral. This screenshot shows the actual input mode before submission; it does not show a generated evidence result.

![Actual evidence search input mode in Zotero](assets/screenshots/evidence-search.png)

## Direct Search

Search without an AI provider, process the selected item or process all new and changed PDFs. Library and collection controls determine the search scope.

![Actual Direct Search tab in Zotero](assets/screenshots/direct-search.png)

## Saved Quotes

Search saved quotations by passage, title or note. Each quotation has controls to save a note, copy the citation, open the PDF and remove the saved quotation. Source titles and quotation text are hidden in this capture; the actual controls remain visible.

![Actual Saved Quotes tab with source content hidden](assets/screenshots/saved-quotes.png)

## Connections

Choose OpenAI, Anthropic, DeepSeek or Ollama, load available models, and configure or test the connection. Selected provider and model values and credential status are hidden for privacy. No credentials or connection settings were changed for the capture.

![Actual Connections tab with configured values hidden](assets/screenshots/connections.png)

## Settings

### Citations and multi-step search

Choose an installed Zotero citation style, enable agentic calls, limit search steps and control whether AI activity is shown.

![Actual citation and agentic search settings in Zotero](assets/screenshots/settings-search.png)

### Local embedding model

Select the retrieval model, read its language and resource description and open its Hugging Face model page. Changing the model requires confirmation before rebuilding stored embeddings. This capture shows the settings after scrolling down; the header remains visible.

![Actual embedding model settings in Zotero](assets/screenshots/settings-embeddings.png)

### Custom Hugging Face models

Expand the custom-model section to enter a compatible model repository, input profile, optional revision and processing batch size. The displayed repository is the built-in placeholder, not a newly loaded model. No model download or index rebuild was triggered for these screenshots.

![Actual custom Hugging Face model form in Zotero](assets/screenshots/settings-hugging-face.png)
