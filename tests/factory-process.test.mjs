import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bounded } from '../scripts/software-factory.mjs';

test('failed commands reject rather than continuing to publish', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'factory-process-'));
  try {
    await assert.rejects(bounded(process.execPath,['-e','process.exit(7)'], {
      cwd:dir,timeout:3000,log:path.join(dir,'failed.log'),
    }), /exited 7/);
  } finally { for(const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir,file)); fs.rmdirSync(dir); }
});

test('a timeout kills descendants as well as the parent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'factory-timeout-'));
  const pidFile = path.join(dir,'child.pid');
  const script = `const fs=require('node:fs'); const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); fs.writeFileSync(process.argv[1],String(child.pid)); setInterval(()=>{},1000);`;
  try {
    const started = Date.now();
    await assert.rejects(bounded(process.execPath,['-e',script,pidFile],{
      cwd:dir,timeout:1500,log:path.join(dir,'timeout.log'),
    }),/timed out/);
    assert.ok(Date.now()-started < 10_000,'timeout must terminate promptly');
    assert.ok(fs.existsSync(pidFile),'child actually started');
    const pid = Number(fs.readFileSync(pidFile,'utf8'));
    assert.throws(() => process.kill(pid,0), /ESRCH|no such process/i);
  } finally { for(const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir,file)); fs.rmdirSync(dir); }
});
