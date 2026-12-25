# Architecture

[Project page](../README.md) · [User workflows](WORKFLOWS.md)

## Components

```mermaid
flowchart TB
    Z[Zotero 10: libraries / collections / reader] <--> P[plugin/bootstrap.js]
    P <-->|Local HTTP on 127.0.0.1:8765| S[backend/server.py]
    L[launcher.py: supervisor and process lock] --> S
    S --> E[retrieval/engine.py]
    E --> M[Local encoder and BERTScore]
    E <--> D[(SQLite)]
    S --> A[search/agent_search.py and evidence_search.py]
    A --> E
    A <-->|Optional model calls| K[OpenAI / Anthropic / DeepSeek / Ollama]
    S --> R[retrieval/document_relevance.py]
    R --> E
    S --> J[search/search_activity.py]
```

## Files and responsibilities

| File | Responsibility |
| --- | --- |
| `plugin/bootstrap.js` | Zotero integration, processing, search scope, UI, reader, citation style, temporary sessions and startup requests. |
| `backend/server.py` | Local HTTP endpoints, provider requests, one-step AI search and connection tests. |
| `backend/launcher.py` | Instance lock, logging and worker lifecycle. |
| `backend/retrieval/` | PDF indexing, embedding models, passage retrieval, document relevance and collection scope. |
| `backend/search/` | Agentic search, evidence review, background jobs and progress events. |
| `backend/providers/` | Provider model lists, ChatGPT authentication, request budgets and usage tracking. |
| `backend/settings.py` | Configuration and API keys through the OS credential store. |
| `backend/tests/` | Automated backend tests. |
| `backend/tools/` | Manual diagnostics and model smoke tests. |
| `backend/data/` | Local SQLite index, settings, model cache and logs. |

## Processing and storage

The plugin receives selected attachments and metadata from Zotero. The local service reads the PDF through its local path. It does not write directly to Zotero's database.

PDF text is normalized page by page and split into overlapping passages: up to 100 words with up to 20 words of overlap. Each chunk stores its library, attachment, page, order, text and embedding. PDF locations are resolved from text and coordinates when possible.

Important content terms, word pairs and the title provide up to 16 topic features. The topic vector is the normalized mean of chunk vectors. Normalized chunk vectors are stored in a compact binary format in SQLite; older JSON vectors are migrated when needed.

The main tables are `documents`, `chunks`, `saved_quotes` and `index_metadata`. Library IDs remain part of the mapping even when two libraries contain identical attachment IDs. The model ID and configuration are stored with the index so that query and document vectors stay compatible.

## Local search stages

1. **Set scope:** one library ID and optionally a fixed attachment list for a collection. An empty list stays empty.
2. **Coarse document filter:** for larger libraries, remove documents that appear especially distant. At least 85% are generally retained; matching topic features may retain additional documents. Short single-term queries bypass this exclusion.
3. **Cosine and BM25:** compare the query with every chunk in the remaining documents. Pass vector candidates within 0.06 of the best direct-search score. Independently search the selected scope with SQLite FTS5, respecting the query for each document language. FTS5 indexes existing chunk text on the first search and follows subsequent chunk changes. Reciprocal Rank Fusion merges the two candidate rankings.
4. **Optional BERTScore:** normal mode reranks the fused candidates in bounded batches using 65% BERTScore and 35% cosine. With acceleration enabled (default), initially score up to 40 and retain the remainder for pagination. Candidates admitted through BM25 still need sufficient BERTScore. Fast mode uses the fused ranking with no BERTScore. The existing cosine floor applies to candidates without a qualifying full-text match.
5. **Validate and deduplicate:** apply relevance thresholds, literal-query cases and model-specific rules; remove repeated original passages. A matching short literal query should retain distinct real occurrences.
6. **Paginate:** store verified results and search state; show at most 20 quotations per UI page. Search states expire after 900 seconds.

AI and evidence searches intentionally use broader candidate rules so the following model review can assess more aspects. For example, these flows allow a larger cosine range of 0.15. Those candidates are not yet quotations selected as reliable evidence. Model families may need their own minimum scores.

All values are current implementation parameters, not universal relevance calibration. Changes must be tested with positive queries, unrelated negative cases and scope boundaries.

The persisted `search_mode` setting is either `thorough` or `fast`. The HTTP service applies it to new direct queries; AI planning, agent tools and evidence retrieval propagate the job's settings snapshot, including fallbacks. Pagination retains the session's original mode even after a settings change. Both modes preserve scope, literal matches, deduplication and PDF locations. The document chart remains based on maximum chunk cosine. Fast mode can return less accurate results; AI and evidence review still run when configured and can remain the dominant latency.

## AI and evidence layer

Acceleration starts normal chat with planning and review, adding native follow-up only if evidence is missing. A shared five-request budget includes retries. Evidence review has a separate request budget. The first stage screens uncached passages during retrieval. The second reviews possible evidence, ambiguous cases and entire batches with invalid screening references. Both stages use the selected connection and share a per-job concurrency limit. Only final scoped passages count toward the balance. [Details](PERFORMANCE-EXPERIMENT.md).

One-step AI search formulates query variants in document languages, uses the local search flow and reviews a limited set of original passages. Multi-step search lets a model make real `search_library` calls. Each step can include up to 20 original passages from retrieved candidates in the model context. `finish_search` refers to validated sources.

The service enforces the step limit, reuse of identical queries, reference validation, fixed scope and a time budget. The AI cannot expand the scope on its own. If tool calls are unavailable or invalid, the service falls back to one-step search with a notice.

Evidence mode additionally classifies retrieved candidates as supporting, opposing or neutral/unclear, and as direct evidence or a related aspect. The tally is based on the number of passages assigned to each group.

## Document chart

For each processed document in scope:

```text
document_score = max(cosine(query_variant, chunk) for all chunks in the document)
```

The score is calculated independently of quotation filters, coarse topic prefiltering and AI selection. Available language-specific query variants are reused. Identical indexed content is grouped using text/page/chunk fingerprints. The best matching passage determines the score and suggested PDF location.

The observed score range is split into relative groups. Group shares count documents; they are not cosine values. Equal or missing values are handled separately.

## Changing models

A new model or input configuration requires new chunk and topic vectors. After confirmation, the vectors are calculated for every library in a separate staging area. They are activated in a transaction only after the rebuild succeeds. The old index remains usable until then and stays active if the rebuild fails. Text, quotations and notes are preserved.

## Windows startup

The release XPI contains the embedded Windows x64 Python runtime, CPU libraries, backend and `runtime/setup.ps1`. Zotero extracts the package under `%USERPROFILE%\.zitatlotse`, verifies SHA-256 and imports, then starts the absolute Python/launcher path. The launcher uses an OS file lock to prevent parallel supervisors and can replace a crashed worker once.

Zotero starts the service in the background. The supervisor waits on Zotero’s Windows process handle and closes the worker's control pipe when Zotero exits. The worker blocks until a request, a shutdown signal or the 15-minute idle deadline. A confirmed stop from the desktop robot ends the worker and supervisor. A new search wakes a stopped service. See [installation](INSTALLATION.md).

## Scaling

Cosine comparison is still an exact vector scan; its cost grows with the number of chunks considered. BERTScore runs after candidate selection and fusion. Query embeddings use a 128-entry LRU; reusable vector matrices have a 64 MiB budget and otherwise stream. Database/model changes invalidate matrix snapshots.
