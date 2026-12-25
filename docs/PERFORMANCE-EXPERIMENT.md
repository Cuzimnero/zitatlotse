# Search acceleration — 0.37.1

Enabled by default. Toggle **Settings → Search speed → Try search acceleration** to compare with the previous workflow. No index rebuild is required.

- **Fewer AI calls:** normal AI search starts with planning and review. Native follow-up runs only when evidence is missing and multi-step search is enabled. Planning, retries and tool turns share a five-request ceiling per chat job. DeepSeek planning disables thinking; review retains it.
- **Earlier results:** Normal mode initially BERT-scores up to 40 candidates. Remaining candidates stay available through pagination. Published pages keep their order; initial results are provisional rather than a complete global ranking. Extra pages are locally checked, not automatically AI-selected.
- **Caching:** reuse query embeddings (128-entry LRU) and document matrices (64 MiB budget). Larger libraries stream from SQLite. Database/model changes invalidate matrix snapshots; scope filters remain enforced.
- With automatic mode and acceleration enabled, a complete language-specific plan from the routing step replaces a separate planning request. When a plan is missing, the usual planner runs.
- The add-on resolves exact PDF highlights on opening a passage. It can preload the cached multilingual E5 Small encoder when the search interface loads a populated library.
- DeepSeek chat can preview cited text as it arrives. The final answer still undergoes the normal source checks.

## Two-stage evidence review

**Settings → Evidence search → Two-stage evidence review** applies to all providers and defaults to on. Screening starts while later pages are retrieved. The second pass reviews possible evidence, ambiguous cases and batches with invalid screening references. A false neutral can hide evidence. Use **Show all results** to inspect neutral passages or disable screening to review every passage in detail.

ChatGPT plans, OpenAI API, Anthropic and Ollama use the selected model for both passes. DeepSeek uses Flash followed by V4 Pro. Both passes can consume credits or plan limits. The second pass resends candidates, so speed and cost depend on the question.

| Connection | Default concurrent requests | Adjustable range per review |
| --- | ---: | ---: |
| ChatGPT plan | 6 | 1–16 |
| OpenAI API | 4 | 1–16 |
| Anthropic | 4 | 1–16 |
| Ollama | 1 | 1–4 |
| DeepSeek | 32 | 1–128, up to 10 during detailed second pass |

These local settings apply to batches within a search. Limits are saved separately by provider. When throttled, the running review backs off and reduces concurrency. Exhausted ChatGPT plan usage stops the review. The add-on never switches a plan request to a paid API key.

Batch sizes respect the configured count and a byte target that adapts separately for each provider and stage. Detailed second-pass requests are staggered by 150 ms and capped at 32 passages. A service-local cache holds up to 8,192 verdicts for one hour, separated by provider, model, ChatGPT profile or local server, claim, library, collection, source text, context and prompt version. Repeated searches can still incur planning costs.

The screening batch target stays fixed throughout each search. The next search uses one adjustment per phase based on median latency and input size. ChatGPT starts at 32,000 bytes for screening and stays between 24,000 and 40,000 bytes, subject to the selected passage count. Screening removes repeated excerpts from surrounding text and checks for overlapping passages on the same PDF page before submission. Available workers pick up queued batches while the agent continues planning.

## Earlier measurements for version 0.30.0

136 Python methods, three JavaScript programs, XPI integrity and isolated Windows setup/process-loss restart passed. No cloud calls or private PDFs were used.

In three paired warm runs with 120 synthetic chunks, E5 Small and multilingual BERTScore, median first-page time fell from **2.11 s to 0.66 s**. Full retrieval remained about **2.25 s**, with all 120 locations reachable. This measures earlier delivery, not improved search quality or cold-start speed. Live provider timing and native visual checks remain separate.
