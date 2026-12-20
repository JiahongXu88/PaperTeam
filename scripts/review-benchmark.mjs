/** Offline benchmark. Record the printed digest independently BEFORE generating predictions. */
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";

const [mode, manifest, digest, results] = process.argv.slice(2);
const bytes = await readFile(manifest);
const hash = createHash("sha256").update(bytes).digest("hex");
const { source, annotators, rules, budget, developmentFamilies, cases } = JSON.parse(bytes);
assert(["synthetic","human"].includes(source));
assert(Array.isArray(annotators) && (source === "synthetic" || new Set(annotators).size >= 2));
assert(typeof rules === "string" && rules.trim());
assert(Number.isSafeInteger(budget) && budget > 0);
assert(Array.isArray(developmentFamilies) && Array.isArray(cases) && cases.length);
const key = s => {
  assert(typeof s === "string" && s.trim());
  return s.normalize("NFKC").trim().toLowerCase();
};
const development = new Set(developmentFamilies.map(key));
const labels = new Map();
for (const row of cases) {
  assert(!development.has(key(row.family)), "family overlap");
  assert(!labels.has(key(row.id)) && typeof row.error === "boolean");
  labels.set(key(row.id), row.error);
}
if (mode === "freeze") {
  console.log(hash);
} else {
  assert.equal(mode, "score");
  assert.equal(digest, hash, "manifest changed");
  const { calls, predictions } = JSON.parse(await readFile(results));
  assert(Number.isSafeInteger(calls) && calls >= 0 && calls <= budget, "budget exceeded");
  const count = {tp:0,fp:0,tn:0,fn:0,abstainPositive:0,abstainNegative:0};
  for (const {id,error} of predictions) {
    const label = labels.get(key(id));
    assert.notEqual(label, undefined, "duplicate or unknown case");
    labels.delete(key(id));
    assert(error === null || typeof error === "boolean");
    count[error === null ? label ? "abstainPositive":"abstainNegative" : error ? label ? "tp":"fp" : label ? "fn":"tn"]++;
  }
  assert.equal(labels.size, 0, "supply explicit null for abstentions");
  const ratio = (a,b) => b ? a/b : null;
  const {tp,fp,tn,fn,abstainPositive,abstainNegative} = count;
  console.log(JSON.stringify({hash,source,labelsIndependentlyVerified:false,calls,budget,...count,
    coverage:ratio(tp+fp+tn+fn,cases.length),precision:ratio(tp,tp+fp),recallIncludingAbstentions:ratio(tp,tp+fn+abstainPositive),
    falsePositiveRate:ratio(fp,tn+fp+abstainNegative),falseNegativeRate:ratio(fn,tp+fn+abstainPositive)}));
}
