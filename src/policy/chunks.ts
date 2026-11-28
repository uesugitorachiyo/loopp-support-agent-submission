export interface PolicyDocument {
  id: string;
  title: string;
  version: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  body: string;
}

export interface PolicyChunk {
  id: string;
  documentId: string;
  title: string;
  version: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  sourceHash: string;
  heading: string;
  text: string;
  start: number;
  end: number;
  lineStart: number;
  lineEnd: number;
}

export const normalizeSource = (body: string) => body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
export async function digest(value: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
export function isEffective(document: Pick<PolicyDocument, "effectiveFrom" | "effectiveTo">, day: string) {
  return document.effectiveFrom <= day && (!document.effectiveTo || day < document.effectiveTo);
}

// Preserve exact spans in normalized Markdown. Split at headings and paragraphs;
// use a bounded character split only when a paragraph itself exceeds the cap.
export async function chunkDocument(document: PolicyDocument): Promise<PolicyChunk[]> {
  if (!/^[A-Za-z0-9-]+$/.test(document.id) || !/^[a-z0-9.-]+$/.test(document.version)) throw Error("Invalid source identity");
  const body = normalizeSource(document.body);
  const sourceHash = await digest(body);
  const headings = [...body.matchAll(/^## (.+)$/gm)];
  const chunks: PolicyChunk[] = [];
  for (let section = 0; section < headings.length; section++) {
    const match = headings[section];
    const heading = match[1];
    const sectionEnd = headings[section + 1]?.index ?? body.length;
    const contentStart = match.index! + match[0].length;
    if (!body.slice(contentStart, sectionEnd).trim()) continue;
    let start = match.index!;
    while (start < sectionEnd) {
      while (/\s/.test(body[start] ?? "") && start < sectionEnd) start++;
      if (start >= sectionEnd) break;
      // Keep each dental rule and its exceptions in one retrievable passage.
      let end = document.id.startsWith("POL-") ? sectionEnd : Math.min(start + 900, sectionEnd);
      if (end < sectionEnd) {
        const boundary = body.lastIndexOf("\n\n", end);
        if (boundary > start + 100) end = boundary;
      }
      if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1]) && /[\uDC00-\uDFFF]/.test(body[end])) end--;
      while (end > start && /\s/.test(body[end - 1])) end--;
      const text = body.slice(start, end);
      const id = "lp2_" + (await digest([document.id, document.version, sourceHash, start, end].join(":"))).slice(0, 56);
      chunks.push({ id, documentId: document.id, title: document.title, version: document.version,
        effectiveFrom: document.effectiveFrom, effectiveTo: document.effectiveTo, sourceHash,
        heading, text, start, end,
        lineStart: body.slice(0, start).split("\n").length,
        lineEnd: body.slice(0, end).split("\n").length });
      start = end;
    }
  }
  return chunks;
}

export async function buildCorpus(documents: PolicyDocument[]) {
  const identities = new Set<string>();
  const validDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value + "T00:00:00Z")) && new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value;
  for (const document of documents) {
    const identity = document.id + "@" + document.version;
    if (identities.has(identity)) throw Error("Duplicate source version");
    identities.add(identity);
    if (!validDay(document.effectiveFrom)
      || (document.effectiveTo !== null && (!validDay(document.effectiveTo) || document.effectiveTo <= document.effectiveFrom))) throw Error("Invalid effective interval");
  }
  const chunks = (await Promise.all(documents.map(chunkDocument))).flat();
  for (const a of documents) for (const b of documents) {
    if (a === b || a.id !== b.id) continue;
    if (a.effectiveFrom < (b.effectiveTo ?? "9999-12-31") && b.effectiveFrom < (a.effectiveTo ?? "9999-12-31")) throw Error("Overlapping policy versions");
  }
  return chunks;
}

export async function namespaceFor(chunks: PolicyChunk[]) {
  return "loopp2-" + (await digest(chunks.map(chunk => chunk.id).sort().join("\n"))).slice(0, 24);
}

const stopWords = new Set("a an the i my me we our is are was be do does did can could would should how what when where why which who of to for on in at by and or it its this that with have has please tell about policy current under after before much long".split(" "));
export function keywordExpression(query: string) {
  const terms = [...new Set(query.toLowerCase().match(/[a-z0-9]+/g) ?? [])]
    .filter(term => term.length > 1 && !stopWords.has(term)).slice(0, 24);
  return terms.map(term => '"' + term + '"').join(" OR ");
}

export function cite(chunk: PolicyChunk) {
  const label = `${chunk.title} v${chunk.version}, L${chunk.lineStart}–L${chunk.lineEnd}`;
  const url = `/api/policy-sources/${chunk.documentId}/${chunk.version}#L${chunk.lineStart}-L${chunk.lineEnd}`;
  return `[${label}](${url})`;
}

export const ABSTAIN = "The current fictional policies do not establish an answer. Please clarify the question or ask support to review it.";
export function renderSelection(raw: string, candidates: PolicyChunk[]): { answer: string; selected: PolicyChunk[] } {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.sources) || parsed.sources.length === 0 || parsed.sources.length > 2) return { answer: ABSTAIN, selected: [] };
    const indices: number[] = [...new Set<number>(parsed.sources)];
    if (indices.some(index => !Number.isInteger(index) || index < 0 || index >= candidates.length)) return { answer: ABSTAIN, selected: [] };
    const selected = indices.map(index => candidates[index]);
    return { answer: "According to the current fictional policy:\n\n" + selected.map(chunk => chunk.text + "\n" + cite(chunk)).join("\n\n"), selected };
  } catch { return { answer: ABSTAIN, selected: [] }; }
}
