"""SQLite full-text candidates and rank fusion for indexed PDF chunks."""
import json
import re
import sqlite3
import unicodedata
from collections import defaultdict

BM25_LIMIT = 64
RRF_RANK_CONSTANT = 60


def ensure_full_text_index(db):
    """Build once from stored text, then track chunk changes in the same transaction."""
    if db.execute("SELECT 1 FROM sqlite_schema WHERE name='chunks_fts'").fetchone():
        return True
    try:
        db.executescript("""
            BEGIN IMMEDIATE;
            CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
                text, content='chunks', content_rowid='id', tokenize='unicode61 remove_diacritics 0'
            );
            CREATE TRIGGER IF NOT EXISTS chunks_fts_insert AFTER INSERT ON chunks BEGIN
                INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
            END;
            CREATE TRIGGER IF NOT EXISTS chunks_fts_delete AFTER DELETE ON chunks BEGIN
                INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
            END;
            CREATE TRIGGER IF NOT EXISTS chunks_fts_update AFTER UPDATE OF id, text ON chunks BEGIN
                INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
                INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
            END;
            INSERT INTO chunks_fts(chunks_fts) VALUES ('rebuild');
            COMMIT;
        """)
    except sqlite3.OperationalError as error:
        db.rollback()
        if str(error) != "no such module: fts5":
            raise
        return False
    return True


def words(text):
    return re.findall(r"[^\W_]+", unicodedata.normalize("NFC", text).lower())


def bm25_candidates(db, library_id, query, queries, attachment_keys, stopwords):
    """Rank matches independently of vector/topic cutoffs, within the search scope."""
    scope = "" if attachment_keys is None else " AND c.attachment_key IN (SELECT value FROM json_each(?))"
    scope_params = [] if attachment_keys is None else [json.dumps(attachment_keys)]
    variants = defaultdict(list)
    if queries:
        for row in db.execute("SELECT DISTINCT language FROM documents WHERE library_id=?", (library_id,)):
            language = row["language"]
            variants[queries.get(language or "und") or queries.get("default") or query].append(language)
    else:
        variants[query] = []
    ranked = {}
    for current_query, languages in variants.items():
        tokens = list(dict.fromkeys(word for word in words(current_query[:500]) if word not in stopwords))
        if not tokens:
            continue
        # Short keyword queries require all their terms. For longer natural-language
        # queries, require most terms before admitting a standalone full-text hit.
        operator = " AND " if len(tokens) <= 3 else " OR "
        expression = operator.join(f'"{token}"' for token in tokens)
        if languages:
            language_filter = " AND d.language IN (SELECT value FROM json_each(?))"
            params = [*scope_params, json.dumps(languages)]
        else:
            language_filter = ""
            params = scope_params
        rows = db.execute(
            "SELECT c.id,c.text FROM chunks_fts "
            "JOIN chunks c ON c.id=chunks_fts.rowid "
            "JOIN documents d ON d.library_id=c.library_id AND d.attachment_key=c.attachment_key "
            "WHERE chunks_fts MATCH ? AND c.library_id=?" + scope + language_filter +
            " ORDER BY rank,c.id LIMIT ?", (expression, library_id, *params, BM25_LIMIT))
        terms = set(tokens)
        minimum = (len(tokens) * 3 + 3) // 4 if len(tokens) > 3 else len(tokens)
        rank = 0
        for row in rows:
            if len(terms.intersection(words(row["text"]))) >= minimum:
                rank += 1
                ranked[row["id"]] = (rank, current_query)
    return ranked


def fuse_ranks(vector_ids, lexical_candidates):
    """Sum reciprocal ranks; never compare a BM25 score with raw cosine."""
    scores = {chunk_id: 1 / (RRF_RANK_CONSTANT + rank) for rank, chunk_id in enumerate(vector_ids, 1)}
    for chunk_id, (rank, _) in lexical_candidates.items():
        scores[chunk_id] = scores.get(chunk_id, 0) + 1 / (RRF_RANK_CONSTANT + rank)
    return scores
