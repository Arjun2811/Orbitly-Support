/**
 * Structure-aware markdown chunker.
 *
 * Policy docs are short and highly structured, and the thing a support answer
 * needs is "the rule for MY situation" — which almost always lives inside one
 * H2 section. So we:
 *   1. Parse YAML-ish frontmatter (title, category, tiers) into metadata.
 *   2. Split on H2 headings so a chunk never straddles two policies.
 *   3. If a section is long, window it by paragraphs (~MAX_WORDS) with a
 *      one-paragraph overlap, never cutting a paragraph/table/list in half.
 *   4. Prefix every chunk with "Doc title › Section" (contextual header) so the
 *      embedding carries the context that the bare paragraph lacks
 *      ("within 14 days" means nothing without "Pro plan refunds").
 */
export interface DocMeta {
  doc_id: string;
  title: string;
  category: string;
  tiers: string[];
  updated: string;
}

export interface Chunk {
  id: string;
  doc_id: string;
  title: string;
  section: string;
  category: string;
  tiers: string[];
  text: string; // text that gets embedded (with contextual header)
  body: string; // raw section text shown to the model as a citation
}

const MAX_WORDS = 220;

export function parseFrontmatter(raw: string, docId: string): { meta: DocMeta; body: string } {
  const m = raw.match(/^---\n([\s\S]*?)\n---\n?/);
  const meta: DocMeta = { doc_id: docId, title: docId, category: "general", tiers: ["free", "pro", "enterprise"], updated: "" };
  if (!m) return { meta, body: raw };
  for (const line of m[1].split("\n")) {
    const [k, ...rest] = line.split(":");
    const v = rest.join(":").trim();
    if (k === "title") meta.title = v;
    if (k === "category") meta.category = v;
    if (k === "updated") meta.updated = v;
    if (k === "tiers") meta.tiers = v.replace(/[[\]]/g, "").split(",").map((s) => s.trim()).filter(Boolean);
  }
  return { meta, body: raw.slice(m[0].length) };
}

const wc = (s: string) => s.split(/\s+/).filter(Boolean).length;

export function chunkMarkdown(raw: string, docId: string): Chunk[] {
  const { meta, body } = parseFrontmatter(raw, docId);
  const sections: { heading: string; text: string }[] = [];
  let current = { heading: "Overview", text: "" };
  for (const line of body.split("\n")) {
    if (line.startsWith("# ")) continue; // doc title already in metadata
    if (line.startsWith("## ")) {
      if (current.text.trim()) sections.push(current);
      current = { heading: line.slice(3).trim(), text: "" };
    } else {
      current.text += line + "\n";
    }
  }
  if (current.text.trim()) sections.push(current);

  const chunks: Chunk[] = [];
  for (const sec of sections) {
    const paras = sec.text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    const windows: string[][] = [];
    let win: string[] = [];
    for (const p of paras) {
      if (win.length && wc(win.join(" ")) + wc(p) > MAX_WORDS) {
        windows.push(win);
        win = [win[win.length - 1]]; // one-paragraph overlap
      }
      win.push(p);
    }
    if (win.length) windows.push(win);

    windows.forEach((w, i) => {
      const bodyText = w.join("\n\n");
      chunks.push({
        id: `${docId}#${slug(sec.heading)}${windows.length > 1 ? `-${i}` : ""}`,
        doc_id: docId,
        title: meta.title,
        section: sec.heading,
        category: meta.category,
        tiers: meta.tiers,
        text: `${meta.title} › ${sec.heading}\n\n${bodyText}`,
        body: bodyText,
      });
    });
  }
  return chunks;
}

function slug(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}
