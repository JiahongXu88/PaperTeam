import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

const matrix=JSON.parse(await readFile(process.argv[2] ?? new URL("../docs/research/post-m18-matrix.json",import.meta.url),"utf8"));
const scale={ COMPLETE:1,PARTIAL:0.5,SCAFFOLD_ONLY:0.25,NOT_IMPLEMENTED:0,UNKNOWN:null };
const core=matrix.items.filter(i=>i.core);
const submission=matrix.items.filter(i=>i.group>0);
assert.equal(core.length,54);
assert.equal(submission.length,32);
assert.equal(new Set(matrix.items.map(i=>i.id)).size,matrix.items.length);
assert.deepEqual(matrix.domainWeights,[0,10,15,20,20,15,15,5]);
const metrics={};
for(const [name,rows,equal,domain] of [["核心",core,false,false],["投稿",submission,false,true],["核心等权",core,true,false],["投稿域内等权",submission,true,true]]) {
  const sums=[0,0,0,0,0,0];
  const weight=i=>equal?1:i.weight;
  for(const i of rows) {
    assert.equal(i.score,scale[i.status]);
    const w=weight(i)*(domain?matrix.domainWeights[i.group]/rows.filter(j=>i.group===j.group).reduce((s,j)=>s+weight(j),0):1);
    const values=[i.score??0,1,i.score===null,i.level>=2,i.level>=3,i.level>=4];
    values.forEach((v,n)=>sums[n]+=w*Number(v));
  }
  metrics[name]=sums.map(v=>Number(v.toFixed(8)));
}
assert.equal(matrix.cli.operations,26);
if(matrix.cli.additions) assert.equal(matrix.cli.additions.length,12);
assert.equal(matrix.cli.reachable,14+(matrix.cli.additions ?? []).filter(a=>a.exposed).length);
if (!process.argv.includes("--compute")) assert.deepEqual(metrics,matrix.metrics);
console.log(JSON.stringify(metrics));
