import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createOperations, stationValid, stationState, signalCount, japanDayStart, discordWebhook } = require('../server/operations');

const now = Date.parse('2027-07-17T01:00:00Z');
function fixture({ down=false, webhook }={}) {
  const values=new Map(), audit=[], routes=new Map(), notifications=[];
  const auth=()=>{}, roles=allowed=>({allowed});
  const app={get:(path,...handlers)=>routes.set(path,handlers),post:(path,...handlers)=>routes.set(path,handlers)};
  const ops=createOperations({ clock:()=>now, logger:{warn(){}}, webhook,
    Config:{upsert:async row=>values.set(row.key,row.value),findAll:async ({where})=>where.key.filter(k=>values.has(k)).map(key=>({key,value:values.get(key)}))},
    AuditLog:{create:async data=>audit.push(data),findAll:async()=>audit},
    GuestSlot:{count:async()=>3},Op:{gte:Symbol('gte'),lte:Symbol('lte')},
    sequelize:{authenticate:async()=>{if(down) throw Error('mock DB unavailable');},query:async (_sql,{replacements:{key,bucket,initial}})=>{
      const old=values.get(key); const value=old?.startsWith(bucket+':') ? `${bucket}:${Number(old.split(':')[1])+1}` : initial;
      values.set(key,value); return [[{value}]];
    }},fetcher:async (url,options)=>{notifications.push({url,options});return {ok:true};}
  });
  ops.register(app,auth,roles);
  async function call(path,body){ const out={status:200}; const res={set(){return this;},status(code){out.status=code;return this;},json(val){out.body=val;return this;}}; await routes.get(path).at(-1)({body},res,error=>{throw error;});return out; }
  return {ops, routes, auth, values, audit, notifications, call};
}
test('station status has bounded identifiers, server timestamps and timeout',()=>{
  assert.equal(stationValid(1),true); assert.equal(stationValid(21),false); assert.equal(stationValid('1'),false);
  assert.equal(stationState(JSON.stringify({lastSeen:new Date(now-90_000),mode:'manual'}),now).status,'online');
  assert.equal(stationState(JSON.stringify({lastSeen:new Date(now-90_001),mode:'qr'}),now).status,'offline');
  assert.equal(stationState('bad',now),null);
  assert.equal(japanDayStart(now),Date.parse('2027-07-16T15:00:00Z'));
});
test('health returns minimal status, including failure, without external calls',async()=>{
  assert.deepEqual(await fixture().call('/api/health'),{status:200,body:{status:'ok'}});
  assert.deepEqual(await fixture({down:true}).call('/api/health'),{status:503,body:{status:'unavailable'}});
});
test('operations routes preserve role checks and only accept numbered stations',async()=>{
  const f=fixture(); assert.equal(f.routes.get('/api/admin/operations')[0],f.auth);
  assert.deepEqual(f.routes.get('/api/admin/operations')[1].allowed,['admin']);
  assert.deepEqual(f.routes.get('/api/ops/heartbeat')[1].allowed,['admin','reception','scanner']);
  assert.equal((await f.call('/api/ops/heartbeat',{station:100,mode:'qr'})).status,400);
  assert.equal(f.values.size,0);
  assert.equal((await f.call('/api/ops/heartbeat',{station:2,mode:'qr',lastSeen:'fake',email:'secret@example.invalid'})).status,200);
  const {body}=await f.call('/api/admin/operations');
  assert.equal(body.stations.length,1);assert.equal(body.stations[0].lastSeen,new Date(now).toISOString());
  assert.equal(body.today,3); assert.equal(body.last15,3); assert.equal(JSON.stringify(body).includes('secret@example.invalid'),false);
});
test('warning counters are shared and only threshold crossings create history, default no notification',async()=>{
  const f=fixture(); for(let i=0;i<7;i++) await f.ops.signal('admin_login_failure');
  assert.equal(f.audit.length,1); assert.equal(f.audit[0].action,'ops.admin_login_failure');
  assert.equal(signalCount(f.values.get('ops.signal.admin_login_failure'),now),7);
  assert.equal(signalCount(f.values.get('ops.signal.admin_login_failure'),now+300_000),0);
  await f.ops.signal('mail_failure'); await f.ops.signal('mail_failure'); assert.equal(f.audit.length,2);
  assert.equal(f.notifications.length,0);
  assert.equal((await f.call('/api/admin/operations')).body.notificationConfigured,false);
});
test('optional notification is allowlisted and contains no authentication or guest data',async()=>{
  assert.equal(discordWebhook('https://evil.example/api/webhooks/123/abc'),null);
  assert.equal(discordWebhook('https://discord.com/api/webhooks/123/abc?override=true'),null);
  const f=fixture({webhook:'https://discord.com/api/webhooks/123/fake_test'});
  await f.ops.signal('mail_failure');await f.ops.signal('mail_failure');
  assert.equal(f.notifications.length,1);const body=JSON.parse(f.notifications[0].options.body);assert.deepEqual(body.allowed_mentions,{parse:[]});
  assert.match(body.content,/mail_failure/);
});
