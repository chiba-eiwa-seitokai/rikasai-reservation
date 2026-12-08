import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// Load the actual application with inert DB/mail adapters and a synthetic environment.
// No production .env is loaded, no schema sync occurs, and no external service is used.
const source = process.env.FACTORY_SOURCE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const requireFromSource = createRequire(path.join(source,'package.json'));
let databaseCalls = 0;
let mailCalls = 0;
const blockedDB = new Proxy({}, {get:()=>()=>{databaseCalls++; throw new Error('Database access forbidden in auth tests');}});
const db = new Proxy({loadConfigCache:async()=>{}}, {get:(target,key)=>key in target ? target[key] : blockedDB});
const module = {exports:{}};
const jwtSecret = 'synthetic-auth-regression-test-secret';
const controlledRequire = name => {
  if (name === './server/db-postgres') return db;
  if (name === 'dotenv') return {config:()=>{}};
  if (name === 'nodemailer') return {createTransport:()=>{mailCalls++; throw new Error('Mail forbidden in auth tests');}};
  return requireFromSource(name);
};
const context = {module,exports:module.exports,require:controlledRequire,__dirname:source,
  process:{env:{NODE_ENV:'production',RUN_DB_SYNC:'false',JWT_SECRET:jwtSecret},exit:()=>{throw new Error('Unexpected process.exit');}},
  console:{log(){},warn(){},error(){}},Buffer,URL,setTimeout,clearTimeout};
vm.runInNewContext(fs.readFileSync(path.join(source,'app.js'),'utf8'),context,{filename:'app.js',timeout:5000});
const app = module.exports;
const jwt = requireFromSource('jsonwebtoken');
let server;
let base;
before(async()=>{
  server = app.listen(0,'127.0.0.1');
  await new Promise(resolve=>server.once('listening',resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async()=>{
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  assert.equal(databaseCalls,0,'authorization must reject before DB access');
  assert.equal(mailCalls,0,'auth tests must not send email');
});
test('admin APIs reject missing and invalid JWTs before accessing data',async()=>{
  assert.equal((await fetch(`${base}/api/report`)).status,401);
  assert.equal((await fetch(`${base}/api/report`,{headers:{Authorization:'Bearer invalid'}})).status,403);
});
test('reception users cannot access administrator reports',async()=>{
  const token = jwt.sign({id:1,role:'reception'},jwtSecret,{expiresIn:60});
  assert.equal((await fetch(`${base}/api/report`,{headers:{Authorization:`Bearer ${token}`}})).status,403);
});
test('production disables administrative test endpoints even for admins',async()=>{
  const token = jwt.sign({id:1,role:'admin'},jwtSecret,{expiresIn:60});
  assert.equal((await fetch(`${base}/api/admin/test/status`,{headers:{Authorization:`Bearer ${token}`}})).status,403);
});
test('student dashboard rejects anonymous requests before accessing data',async()=>{
  assert.equal((await fetch(`${base}/api/student/dashboard`)).status,401);
});
