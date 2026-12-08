import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertIssue, assertLease, assertPaths, digest, parseReview, claimRef, leaseExpired, LEASE_MS, assertRegressionCoverage } from '../scripts/software-factory.mjs';
const ready = () => ({ title:'Example', body:'Requirement', state:'open', labels:[{name:'ready'}] });
test('ready requires both a trusted labeler and trusted author', () => {
  assert.doesNotThrow(() => assertIssue(ready(),'write','admin'));
  for (const permission of ['triage','read','none',undefined]) {
    assert.throws(() => assertIssue(ready(),permission,'admin'));
    assert.throws(() => assertIssue(ready(),'admin',permission));
  }
});
test('closed, blocked, PRs and missing ready cannot start', () => {
  for (const issue of [{...ready(),state:'closed'},{...ready(),pull_request:{}},
    {...ready(),labels:[]},{...ready(),labels:[{name:'ready'},{name:'needs-human'}]}]) {
    assert.throws(() => assertIssue(issue,'write','write'));
  }
});
test('automation, credentials, dependencies and data cannot be published', () => {
  assert.doesNotThrow(() => assertPaths(['app.js','docs/example.md','server/public/guest/index.html','tests/app-reservation.test.mjs']));
  for (const file of ['.github/workflows/ci.yml','.codex/config.toml','AGENTS.md','package.json','package-lock.json',
    'scripts/software-factory.mjs','tests/software-factory.test.mjs','server/db-postgres.js','server/database.json',
    'docs/key.pem','docs/.env','docs/../app.js','docs/secrets.json','docs/export.csv','docs\\escape.js']) {
    assert.throws(() => assertPaths([file]), file);
  }
  assert.throws(() => assertPaths([]));
  assert.throws(() => assertPaths(Array(21).fill('app.js')));
});
test('lease prevents late, edited, cancelled or closed publication', () => {
  const issue = {...ready(),labels:[{name:'factory-working'}]};
  const state = { expires:100, digest:digest(issue) };
  assert.doesNotThrow(() => assertLease(state,issue,99));
  assert.throws(() => assertLease(state,issue,100));
  assert.throws(() => assertLease(state,{...issue,body:'Changed after approval'},90));
  assert.throws(() => assertLease(state,{...issue,state:'closed'},90));
  assert.throws(() => assertLease(state,{...issue,labels:[]},90));
  assert.throws(() => assertLease(state,{...issue,labels:[...issue.labels,{name:'needs-human'}]},90));
});
test('review must explicitly approve with no findings; malformed results fail closed', () => {
  assert.deepEqual(parseReview({verdict:'approve',findings:[]}),{verdict:'approve',findings:[]});
  for (const result of [null,{}, {verdict:'approve'}, {verdict:'approve',findings:['Bug']},
    {verdict:'request_changes',findings:[]},{verdict:'APPROVE',findings:[]}]) assert.throws(() => parseReview(result));
});
test('a losing concurrent claimant skips the existing claim; unrelated errors fail',()=>{
  const conflict=new Error('Reference already exists');
  assert.equal(claimRef(()=>{},()=>false),true);
  assert.equal(claimRef(()=>{throw conflict;},()=>true),false);
  assert.throws(()=>claimRef(()=>{throw conflict;},()=>false),conflict);
});
test('recovery respects valid leases and gives missing metadata a full grace period',()=>{
  const labeled = new Date(1000).toISOString();
  assert.equal(leaseExpired([{expires:5000}],labeled,4999),false);
  assert.equal(leaseExpired([{expires:5000}],labeled,5000),true);
  assert.equal(leaseExpired([],labeled,1000+LEASE_MS-1),false);
  assert.equal(leaseExpired([],labeled,1000+LEASE_MS),true);
  assert.equal(leaseExpired([],undefined,Date.now()),false);
});
test('application changes need a new regression test; docs-only changes do not',()=>{
  assert.throws(()=>assertRegressionCoverage(['app.js']),/regression test/);
  assert.throws(()=>assertRegressionCoverage(['server/public/guest/index.html']),/regression test/);
  assert.doesNotThrow(()=>assertRegressionCoverage(['docs/example.md']));
  assert.doesNotThrow(()=>assertRegressionCoverage(['app.js','tests/app-case.test.mjs']));
});
