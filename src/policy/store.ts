import { extractRefundRule, ruleJSON, REFUND_RULE_SCHEMA } from "./refund-rules.ts";
import { buildCorpus, digest, isEffective, keywordExpression, namespaceFor, normalizeSource, type PolicyChunk, type PolicyDocument } from "./chunks.ts";
export interface PolicyBindings {
    POLICY_DB: D1Database;
    POLICY_INDEX?: Vectorize;
    AI: Ai;
}
export interface Meter {
    d1RowsRead: number;
    d1RowsWritten: number;
    embeddingRequests: number;
    vectorQueries: number;
    vectorUpserts: number;
}
export const newMeter = (): Meter => ({ d1RowsRead: 0, d1RowsWritten: 0, embeddingRequests: 0, vectorQueries: 0, vectorUpserts: 0 });
export const EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";
export const SCHEMA = [
    REFUND_RULE_SCHEMA,
    "CREATE TABLE IF NOT EXISTS loopp_policy_documents (document_id TEXT NOT NULL, version TEXT NOT NULL, title TEXT NOT NULL, effective_from TEXT NOT NULL, effective_to TEXT, source_hash TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(document_id, version))",
    "CREATE TABLE IF NOT EXISTS loopp_policy_chunks (id TEXT PRIMARY KEY, document_id TEXT NOT NULL, version TEXT NOT NULL, heading TEXT NOT NULL, text TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, line_start INTEGER NOT NULL, line_end INTEGER NOT NULL, FOREIGN KEY(document_id,version) REFERENCES loopp_policy_documents(document_id,version))",
    "CREATE VIRTUAL TABLE IF NOT EXISTS loopp_policy_fts USING fts5(id UNINDEXED, title, heading, text, tokenize='porter unicode61')",
    "CREATE TABLE IF NOT EXISTS loopp_policy_index (namespace TEXT PRIMARY KEY, mutation TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS loopp_policy_supersessions (document_id TEXT NOT NULL, from_version TEXT NOT NULL, to_version TEXT NOT NULL, effective_on TEXT NOT NULL, PRIMARY KEY(document_id,from_version))"
];
function metered(result: D1Result, meter: Meter) {
    meter.d1RowsRead += result.meta?.rows_read ?? 0;
    meter.d1RowsWritten += result.meta?.rows_written ?? 0;
}
interface Row {
    id: string;
    document_id: string;
    title: string;
    version: string;
    effective_from: string;
    effective_to: string | null;
    source_hash: string;
    heading: string;
    text: string;
    start: number;
    end: number;
    line_start: number;
    line_end: number;
}
const SELECT = "SELECT c.*, d.title, d.effective_from, d.effective_to, d.source_hash FROM loopp_policy_chunks c JOIN loopp_policy_documents d ON c.document_id=d.document_id AND c.version=d.version";
const EFFECTIVE = "d.effective_from <= ? AND (d.effective_to IS NULL OR d.effective_to > ?)";
const fromRow = (row: Row): PolicyChunk => ({ id: row.id, documentId: row.document_id, title: row.title, version: row.version, effectiveFrom: row.effective_from, effectiveTo: row.effective_to, sourceHash: row.source_hash, heading: row.heading, text: row.text, start: row.start, end: row.end, lineStart: row.line_start, lineEnd: row.line_end });
export async function activeChunks(db: D1Database, day: string, meter: Meter) {
    const result = await db.prepare(SELECT + " WHERE " + EFFECTIVE + " ORDER BY c.id").bind(day, day).all<Row>();
    metered(result, meter);
    return result.results.map(fromRow);
}
export async function ingestPolicies(env: PolicyBindings, documents: PolicyDocument[], day: string, meter: Meter) {
    const chunks = await buildCorpus(documents);
    // Reject invalid structured business rules before any source is written.
    const refundRules = documents.map(document => extractRefundRule(document.body));
    for (const sql of SCHEMA)
        metered(await env.POLICY_DB.prepare(sql).run(), meter);
    const inserts: D1PreparedStatement[] = [];
    for (const [documentIndex, document] of documents.entries()) {
        const body = normalizeSource(document.body);
        const hash = await digest(body);
        const existing = await env.POLICY_DB.prepare("SELECT source_hash,title,effective_from,effective_to FROM loopp_policy_documents WHERE document_id=? AND version=?").bind(document.id, document.version).all<{
            source_hash: string;
            title: string;
            effective_from: string;
            effective_to: string | null;
        }>();
        metered(existing, meter);
        if (existing.results.some(row => row.source_hash !== hash || row.title !== document.title || row.effective_from !== document.effectiveFrom))
            throw Error("Published source version is immutable; publish a new version");
        const prior = existing.results[0];
        if (prior && prior.effective_to !== document.effectiveTo) {
            const successor = documents.find(candidate => candidate.id === document.id && candidate.version !== document.version && candidate.effectiveFrom === document.effectiveTo);
            if (prior.effective_to !== null || !document.effectiveTo || !successor)
                throw Error("A validity interval can only close once with an explicit successor");
            inserts.push(env.POLICY_DB.prepare("UPDATE loopp_policy_documents SET effective_to=? WHERE document_id=? AND version=? AND effective_to IS NULL").bind(document.effectiveTo, document.id, document.version));
            inserts.push(env.POLICY_DB.prepare("INSERT OR IGNORE INTO loopp_policy_supersessions VALUES (?,?,?,?)").bind(document.id, document.version, successor.version, document.effectiveTo));
        }
        inserts.push(env.POLICY_DB.prepare("INSERT OR IGNORE INTO loopp_policy_documents VALUES (?,?,?,?,?,?,?)").bind(document.id, document.version, document.title, document.effectiveFrom, document.effectiveTo, hash, body));
        const rule = refundRules[documentIndex];
        if (rule)
            inserts.push(env.POLICY_DB.prepare("INSERT OR IGNORE INTO loopp_refund_rules VALUES (?,?,?,?,?)").bind(document.id, document.version, rule.rule.ruleSet, hash, ruleJSON(rule.rule)));
    }
    for (const chunk of chunks) {
        inserts.push(env.POLICY_DB.prepare("INSERT OR IGNORE INTO loopp_policy_chunks VALUES (?,?,?,?,?,?,?,?,?)").bind(chunk.id, chunk.documentId, chunk.version, chunk.heading, chunk.text, chunk.start, chunk.end, chunk.lineStart, chunk.lineEnd));
        inserts.push(env.POLICY_DB.prepare("INSERT INTO loopp_policy_fts (id,title,heading,text) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM loopp_policy_fts WHERE id=?)").bind(chunk.id, chunk.title, chunk.heading, chunk.text, chunk.id));
    }
    for (const result of await env.POLICY_DB.batch(inserts))
        metered(result, meter);
    const active = chunks.filter(chunk => isEffective(chunk, day));
    const namespace = await namespaceFor(active);
    const indexed = await env.POLICY_DB.prepare("SELECT mutation FROM loopp_policy_index WHERE namespace=?").bind(namespace).all<{
        mutation: string;
    }>();
    metered(indexed, meter);
    let mutation = indexed.results[0]?.mutation ?? null;
    if (env.POLICY_INDEX && !mutation) {
        const embedding = await env.AI.run(EMBEDDING_MODEL, { text: active.map(chunk => chunk.title + "\n" + chunk.heading + "\n" + chunk.text), pooling: "mean" });
        meter.embeddingRequests++;
        if (!("data" in embedding) || !embedding.data || embedding.data.length !== active.length || embedding.data.some(vector => vector.length !== 384))
            throw Error("Unexpected embedding shape");
        const data = embedding.data;
        const result = await env.POLICY_INDEX.upsert(active.map((chunk, index) => ({ id: chunk.id, namespace, values: data[index] })));
        meter.vectorUpserts += active.length;
        mutation = result.mutationId;
        metered(await env.POLICY_DB.prepare("INSERT OR IGNORE INTO loopp_policy_index VALUES (?,?)").bind(namespace, mutation).run(), meter);
    }
    const actual = await activeChunks(env.POLICY_DB, day, meter);
    if (actual.length !== active.length || actual.some(chunk => !active.some(expected => expected.id === chunk.id)))
        throw Error("Ingestion readback mismatch");
    return { documents: documents.length, chunks: chunks.length, activeChunks: active.length, namespace, mutation, ids: chunks.map(chunk => chunk.id).sort(), active: actual, meter };
}
const queryEmbeddings = new Map<string, number[]>();
const readyNamespaces = new Set<string>();
export async function searchPolicies(env: PolicyBindings, query: string, mode: "keyword" | "vector", day: string, meter: Meter, options?: { topK?: number; verifyIndex?: boolean }) {
    if (!query.trim() || query.length > 1000)
        throw Error("Invalid query length");
    if (mode === "keyword") {
        const expression = keywordExpression(query);
        if (!expression)
            return [];
        const sql = SELECT + " JOIN loopp_policy_fts ON loopp_policy_fts.id=c.id WHERE loopp_policy_fts MATCH ? AND " + EFFECTIVE + " ORDER BY bm25(loopp_policy_fts,0,2,3,1),c.id LIMIT 3";
        const result = await env.POLICY_DB.prepare(sql).bind(expression, day, day).all<Row>();
        metered(result, meter);
        return result.results.map(fromRow);
    }
    if (!env.POLICY_INDEX)
        throw Error("Vector search is not configured");
    const active = await activeChunks(env.POLICY_DB, day, meter);
    const namespace = await namespaceFor(active);
    if (options?.verifyIndex || !readyNamespaces.has(namespace)) {
        const indexed = await env.POLICY_INDEX.getByIds(active.map(chunk => chunk.id));
        if (indexed.length !== active.length || active.some(chunk => !indexed.some(vector => vector.id === chunk.id && vector.namespace === namespace)))
            throw Error("Policy index is not ready for the current source snapshot");
        readyNamespaces.add(namespace);
    }
    let vector = queryEmbeddings.get(query);
    if (!vector) {
        const result = await env.AI.run(EMBEDDING_MODEL, { text: [query], pooling: "mean" });
        meter.embeddingRequests++;
        vector = "data" in result ? result.data?.[0] : undefined;
        if (!vector || vector.length !== 384)
            throw Error("Unexpected query embedding shape");
        if (queryEmbeddings.size >= 64)
            queryEmbeddings.clear();
        queryEmbeddings.set(query, vector);
    }
    const result = await env.POLICY_INDEX.query(vector, { namespace, topK: options?.topK ?? 3 });
    meter.vectorQueries++;
    // D1 remains authoritative. Never expose dangling, retired or other-snapshot IDs.
    return result.matches.flatMap(match => {
        const chunk = active.find(candidate => candidate.id === match.id);
        return chunk ? [chunk] : [];
    });
}
export async function readSource(db: D1Database, id: string, version: string) {
    return db.prepare("SELECT document_id AS id,version,title,effective_from AS effectiveFrom,effective_to AS effectiveTo,source_hash AS sourceHash,body FROM loopp_policy_documents WHERE document_id=? AND version=?").bind(id, version).first<PolicyDocument & {
        sourceHash: string;
    }>();
}
export async function readCurrentSource(db: D1Database, id: string, version: string, day: string) {
    return db.prepare("SELECT d.document_id AS id,d.version,d.title,d.effective_from AS effectiveFrom,d.effective_to AS effectiveTo,d.source_hash AS sourceHash,d.body FROM loopp_policy_documents d WHERE d.document_id=? AND d.version=? AND d.effective_from<=? AND (d.effective_to IS NULL OR d.effective_to>?) AND (SELECT count(*) FROM loopp_policy_documents p WHERE p.document_id=d.document_id AND p.effective_from<=? AND (p.effective_to IS NULL OR p.effective_to>?))=1").bind(id, version, day, day, day, day).first<PolicyDocument & {
        sourceHash: string;
    }>();
}
