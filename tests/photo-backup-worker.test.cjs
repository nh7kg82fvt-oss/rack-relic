'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash,createHmac}=require('node:crypto');
const {createBackupWorker,configFromEnv}=require('../ops/photo-backup/worker.js');
const {createBackupMonitor}=require('../ops/photo-backup/monitor.js');
const NOW=Date.parse('2026-12-12T08:00:00.000Z');
const EVENT={version:1,scheduledTime:'2026-12-12T08:00:00Z'};
const KEY=Buffer.alloc(32,9);
const digest=value=>createHash('sha256').update(value).digest('hex');
const conditional=()=>Object.assign(new Error('conditional'),{name:'ConditionalCheckFailedException'});

function fixture(options={}) {
  const table=new Map(),objects=new Map(),metrics=[],writes=[];
  let serial=0,claimLost=false,commitLost=false,now=NOW;
  const config={mode:'synthetic',bucket:'rack-relic-review-archive',table:'rr-backup-jobs',accountId:'111122223333',
    region:'us-west-2',roleArn:'arn:aws:iam::111122223333:role/rr-photo-backup',roleId:'AROAABCDEFGHIJKLMNOP',
    policySha256:'a'.repeat(64),hmacSecretArn:'arn:aws:secretsmanager:us-west-2:111122223333:secret:manifest-key',
    sourceSecretArn:'',productionWrites:'false',retentionDays:8,timeoutMs:60000,maxObjects:500,maxTotalBytes:268435456,maxObjectBytes:2097152,
    ...(options.config||{})};
  const aws={
    async putItem(input) {
      const key=input.Item.pk.S;
      if(table.has(key))throw conditional();
      table.set(key,structuredClone(input.Item));
      if(options.loseClaim&&!claimLost){claimLost=true;throw new Error('network');}
      return {};
    },
    async getItem(input){return {Item:structuredClone(table.get(input.Key.pk.S))};},
    async updateItem(input) {
      const key=input.Key.pk.S, item=table.get(key)||{pk:input.Key.pk};
      const values=input.ExpressionAttributeValues;
      if(input.ConditionExpression?.includes('#state=:running')&&
         (item.state?.S!==values[':running'].S||item.snapshotId?.S!==values[':id'].S))throw conditional();
      for(const assignment of input.UpdateExpression.slice(4).split(',')) {
        const [raw,value]=assignment.trim().split('=');
        item[input.ExpressionAttributeNames?.[raw]||raw]=structuredClone(values[value]);
      }
      table.set(key,item);
      if(options.loseCommit&&!commitLost&&key.startsWith('RUN#')&&item.state?.S==='VERIFIED') {
        commitLost=true;throw new Error('network');
      }
      return {};
    },
    async getSecretValue(input){return {ARN:input.SecretId,VersionStages:['AWSCURRENT'],VersionId:'01234567-0123-4123-8123-012345678901',SecretString:JSON.stringify(
      input.SecretId===config.hmacSecretArn?{keyBase64:KEY.toString('base64')}:options.sourceSecret||{})};},
    async getObject(input){const object=objects.get(input.Key);return {VersionId:object.versionId,Metadata:{'rr-sha256':digest(object.bytes)}};},
    async putMetricData(input){metrics.push(structuredClone(input));return {};},
  };
  const archiveFactory=({ops})=>({
    async inspect(){if(options.preflightFails)throw new Error('identity mismatch');
      return {identity:'s3:'+config.accountId+':'+config.region+':'+config.bucket,private:true,immutable:true,
      deletePropagation:false,independentCredentialScope:true,retentionDays:8,checkedAt:now};},
    async read({key}) {
      const object=objects.get(key);if(!object)return null;
      await ops.getObject({Key:key});
      const bytes=options.corruptReceipt&&key.endsWith('/receipt.json')?Buffer.from('bad'):object.bytes;
      return new Response(bytes,{headers:{'content-type':object.type,'content-length':String(bytes.length)}});
    },
    async putIfAbsent({key,bytes,contentType}) {
      writes.push(key);
      if(objects.has(key))throw new Error('exists');
      objects.set(key,{bytes:Buffer.from(bytes),type:contentType,versionId:'version-'+objects.size});
      if(options.advanceOnReceipt&&key.endsWith('/receipt.json'))now+=options.advanceOnReceipt;
      if(options.loseReceipt&&key.endsWith('/receipt.json'))throw new Error('lost receipt acknowledgement');
    },
  });
  const worker=createBackupWorker({config,aws,clock:()=>now,uuid:()=>`33333333-3333-4333-8333-${String(++serial).padStart(12,'0')}`,archiveFactory});
  return {worker,aws,config,table,objects,metrics,writes,archiveFactory};
}

test('default configuration is closed before any provider operation',async()=>{
  const worker=createBackupWorker({config:configFromEnv({}),aws:new Proxy({},{get(){throw new Error('provider touched');}})});
  await assert.rejects(worker(EVENT),{code:'BACKUP_NOT_CONFIGURED'});
  for(const mode of ['production','source','disabled']) {
    await assert.rejects(fixture({config:{mode}}).worker(EVENT),{code:'BACKUP_NOT_CONFIGURED'});
  }
});

test('caller targets and stale/future schedule inputs cannot create a job',async()=>{
  const f=fixture();
  for(const input of [{...EVENT,bucket:'other'}, {...EVENT,scheduledTime:'2026-12-11T00:00:00Z'},
    {...EVENT,scheduledTime:'2026-12-13T00:00:00Z'}, {...EVENT,version:2}]) {
    await assert.rejects(f.worker(input),{code:'BACKUP_EVENT_REJECTED'});
  }
  assert.equal(f.table.size,0);
});

test('provider identity failure precedes every durable job mutation',async()=>{
  const f=fixture({preflightFails:true});await assert.rejects(f.worker(EVENT),/identity mismatch/);
  assert.equal(f.table.size,0);assert.equal(f.writes.length,0);assert.equal(f.metrics.length,0);
});

test('overall deadline includes terminal receipt and cannot report late completion',async()=>{
  const f=fixture({advanceOnReceipt:60001});
  await assert.rejects(f.worker(EVENT),{code:'BACKUP_RUN_DEADLINE'});
  assert.equal(f.table.get('STATUS#synthetic').lastVerifiedAt,undefined);
  assert.equal(f.table.get('RUN#synthetic#2026-12-12').state.S,'UNVERIFIED');
});

test('synthetic capture records a signed immutable version receipt and separate success',async()=>{
  const f=fixture();const result=await f.worker(EVENT);
  assert.equal(result.verified,true);assert.equal(result.productionBackupVerified,false);
  assert.equal(result.objectCount,1);assert.equal(f.writes.length,3);
  const object=[...f.objects.entries()].find(([key])=>key.endsWith('/receipt.json'));
  const envelope=JSON.parse(object[1].bytes);
  assert.equal(envelope.hmacSha256,createHmac('sha256',KEY).update(JSON.stringify(envelope.receipt)).digest('hex'));
  assert.equal(envelope.receipt.versions.length,2);
  assert.equal(envelope.receipt.hmacKeyVersionId,'01234567-0123-4123-8123-012345678901');
  assert.ok(envelope.receipt.versions.every(v=>v.versionId&&v.sha256));
  assert.equal(f.table.get('STATUS#synthetic').lastVerifiedAt.N,String(NOW));
  assert.equal(f.table.has('STATUS#acceptance'),false);
  assert.ok(f.metrics.every(m=>m.MetricData[0].Dimensions.some(d=>d.Name==='BackupMode'&&d.Value==='synthetic')));
});

test('daily duplicate never writes a second snapshot or refreshes success evidence',async()=>{
  const f=fixture();await f.worker(EVENT);
  const writes=f.writes.length,metrics=f.metrics.length;
  const duplicate=await f.worker(EVENT);
  assert.equal(duplicate.recordedComplete,true);assert.equal(duplicate.verificationRechecked,false);
  assert.equal(f.writes.length,writes);assert.equal(f.metrics.length,metrics);
});

test('simultaneous invocations produce one durable claim and one snapshot',async()=>{
  const f=fixture();const results=await Promise.allSettled([f.worker(EVENT),f.worker(EVENT)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(f.writes.length,3);
});

test('uncertain durable claim blocks same-day retries before any archive write',async()=>{
  const f=fixture({loseClaim:true});
  await assert.rejects(f.worker(EVENT),{code:'BACKUP_EXISTING_RUN_REQUIRES_RECONCILIATION'});
  await assert.rejects(f.worker(EVENT),{code:'BACKUP_EXISTING_RUN_REQUIRES_RECONCILIATION'});
  assert.equal(f.writes.length,0);
});

test('a lost receipt acknowledgement reconciles the original retained receipt',async()=>{
  const f=fixture({loseReceipt:true});const result=await f.worker(EVENT);
  assert.equal(result.verified,true);
  assert.equal(f.writes.filter(k=>k.endsWith('/receipt.json')).length,1);
});

test('corrupt receipt never advances last verified status or success metric',async()=>{
  const f=fixture({corruptReceipt:true});
  await assert.rejects(f.worker(EVENT),{code:'BACKUP_RECEIPT_UNVERIFIED'});
  assert.equal(f.table.get('RUN#synthetic#2026-12-12').state.S,'UNVERIFIED');
  assert.equal(f.table.get('STATUS#synthetic').lastVerifiedAt,undefined);
  assert.equal(f.metrics.some(m=>m.MetricData[0].MetricName==='VerifiedBackupSuccess'),false);
  assert.equal(f.metrics.at(-1).MetricData[0].Value,1);
});

test('lost completed ledger acknowledgement uses consistent read without recapture',async()=>{
  const f=fixture({loseCommit:true});assert.equal((await f.worker(EVENT)).verified,true);
  assert.equal(f.writes.length,3);
});

test('acceptance worker cannot read the production project even with a supplied secret',async()=>{
  const f=fixture({config:{mode:'acceptance',sourceSecretArn:'arn:aws:secretsmanager:us-west-2:111122223333:secret:source-reader'},
    sourceSecret:{projectRef:'zrfztnbyynrdzfeblkeq'}});
  await assert.rejects(f.worker(EVENT),{code:'PRODUCTION_SOURCE_DISABLED'});
  assert.equal(f.writes.length,0);
});

test('monitor treats missing/future success as stale and never sends a message',async()=>{
  const f=fixture();const monitor=createBackupMonitor({config:f.config,aws:f.aws,clock:()=>NOW});
  assert.equal((await monitor()).stale,true);
  f.table.set('STATUS#synthetic',{lastVerifiedAt:{N:String(NOW+1)}});
  assert.equal((await monitor()).stale,true);
  f.table.set('STATUS#synthetic',{lastVerifiedAt:{N:String(NOW-3600000)}});
  const good=await monitor();assert.equal(good.stale,false);assert.equal(good.ageSeconds,3600);
  assert.equal(good.notificationDeliveryConfigured,false);
  f.table.set('STATUS#synthetic',{lastVerifiedAt:{N:String(NOW-108000000)}});
  assert.equal((await monitor()).stale,true);
});

test('synthetic success cannot satisfy acceptance staleness monitor',async()=>{
  const f=fixture();await f.worker(EVENT);
  const monitor=createBackupMonitor({config:{...f.config,mode:'acceptance'},aws:f.aws,clock:()=>NOW});
  assert.equal((await monitor()).stale,true);
});
