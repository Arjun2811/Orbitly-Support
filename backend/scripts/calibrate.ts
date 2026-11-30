/**
 * Prints top dense similarity for in-scope vs out-of-scope queries so the
 * RAG_MIN_CONFIDENCE / RAG_HIGH_CONFIDENCE thresholds can be set from data.
 *   npx tsx scripts/calibrate.ts
 */
import { retriever } from "../src/rag/retriever.js";

const inScope = [
  "Can I get a refund on my monthly Pro plan?",
  "how long do card refunds take",
  "I lost my authenticator app, how do I reset two factor",
  "what is the uptime SLA and how much credit do I get",
  "my invoice is overdue what happens",
  "how do I set up SAML with Okta",
  "can I pause my subscription",
  "how many automation runs does pro include",
  "salesforce says token expired",
  "how do I export all my data",
  "I want my money back",
  "cancel enterprise contract notice period",
];
const outScope = [
  "what's the weather in Paris tomorrow",
  "write me a poem about cats",
  "how do I file my taxes",
  "who won the world cup in 2022",
  "explain quantum entanglement",
  "can you help me fix my python code",
  "what is the refund policy for Netflix",
  "is it legal to break my lease",
];

await retriever.init();
for (const [label, qs] of [["IN ", inScope], ["OUT", outScope]] as const) {
  for (const q of qs) {
    const r = await retriever.search(q);
    console.log(`${label} ${r.confidence.toFixed(3)} ${r.confidenceBand.padEnd(6)} ${r.hits[0]?.id.padEnd(48)} | ${q}`);
  }
}
