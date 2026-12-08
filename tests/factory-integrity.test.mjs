import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { capturePatch, assertPatchUnchanged } from '../scripts/software-factory.mjs';
test('checks cannot alter a previously validated patch or weaken existing tests',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'factory-integrity-'));
  function git(...args) {
    const result=spawnSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true});
    assert.equal(result.status,0,result.stderr);return result.stdout.trim();
  }
  try {
    git('init');fs.writeFileSync(path.join(root,'app.js'),'// base\n');
    fs.writeFileSync(path.join(root,'package.json'),'{}\n');
    fs.mkdirSync(path.join(root,'tests'));fs.writeFileSync(path.join(root,'tests/app-existing.test.mjs'),'// trusted regression\n');
    git('add','.');git('-c','user.name=Factory Test','-c','user.email=factory-test@example.invalid','commit','-m','base');
    const state={base:git('rev-parse','HEAD'),worktree:root};
    fs.writeFileSync(path.join(root,'app.js'),'// intended patch\n');
    const snapshot=capturePatch(state);
    assert.doesNotThrow(()=>assertPatchUnchanged(state,snapshot));
    // Simulate a successful test process silently replacing already-checked code.
    const result=spawnSync(process.execPath,['-e',"require('node:fs').writeFileSync('app.js','// untested replacement\\n')"],{cwd:root,windowsHide:true});
    assert.equal(result.status,0);
    assert.throws(()=>assertPatchUnchanged(state,snapshot),/Patch changed/);
    fs.writeFileSync(path.join(root,'tests/app-existing.test.mjs'),'// weakened\n');
    assert.throws(()=>capturePatch(state),/Existing regression tests are protected/);
    fs.writeFileSync(path.join(root,'tests/app-existing.test.mjs'),'// trusted regression\n');
    fs.writeFileSync(path.join(root,'package.json'),'{"scripts":{"test":"malicious"}}\n');
    git('add','package.json');
    fs.writeFileSync(path.join(root,'package.json'),'{}\n');
    // Working tree looks unchanged, but the protected file has a hidden staged change.
    assert.throws(()=>capturePatch(state),/Unexpected staged changes/);
  } finally {
    const resolved=fs.realpathSync(root);
    assert.ok(resolved.startsWith(fs.realpathSync(os.tmpdir())+path.sep+'factory-integrity-'));
    fs.rmSync(resolved,{recursive:true,force:true});
  }
});
