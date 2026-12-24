// Measures real cosine similarity from nomic-embed-text so the threshold is
// chosen from data rather than guessed.
const BASE = "http://127.0.0.1:11434";
const MODEL = "nomic-embed-text";

async function embed(text) {
  const r = await fetch(`${BASE}/v1/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, input: text }),
  });
  return (await r.json()).data[0].embedding;
}
function cos(a, b) {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; }
  return d / (Math.sqrt(na) * Math.sqrt(nb));
}

const anchor = "How do I reset my password?";

// SHOULD hit: same question, different words.
const paraphrases = [
  "What is the way to reset my password?",
  "how can i reset my password",
  "I need to reset my password",
  "password reset — how?",
  "Help me reset my password please",
];
// MUST NOT hit: different question, similar surface form.
const distractors = [
  "How do I change my password?",
  "How do I delete my account?",
  "How do I reset my username?",
  "How do I reset my password to 'hunter2'?",
  "Why can't I reset my password?",
  "How do I stop someone resetting my password?",
  "What is the capital of France?",
];

const a = await embed(anchor);
const score = async (t) => ({ t, s: cos(a, await embed(t)) });

const P = []; for (const t of paraphrases) P.push(await score(t));
const D = []; for (const t of distractors) D.push(await score(t));

console.log(`anchor: ${JSON.stringify(anchor)}\n`);
console.log("SHOULD HIT (paraphrases):");
for (const { t, s } of P) console.log(`  ${s.toFixed(4)}  ${t}`);
console.log("\nMUST NOT HIT (distractors):");
for (const { t, s } of D) console.log(`  ${s.toFixed(4)}  ${t}`);

const minP = Math.min(...P.map(x => x.s));
const maxD = Math.max(...D.map(x => x.s));
console.log(`\nlowest paraphrase : ${minP.toFixed(4)}`);
console.log(`highest distractor: ${maxD.toFixed(4)}  <- ${D.find(x=>x.s===maxD).t}`);
console.log(`separation        : ${(minP - maxD).toFixed(4)}`);
for (const th of [0.90, 0.93, 0.95, 0.97, 0.98]) {
  const hits = P.filter(x => x.s >= th).length;
  const fps  = D.filter(x => x.s >= th).length;
  console.log(`  threshold ${th.toFixed(2)}: ${hits}/${P.length} paraphrases hit, ${fps} FALSE POSITIVES`);
}
