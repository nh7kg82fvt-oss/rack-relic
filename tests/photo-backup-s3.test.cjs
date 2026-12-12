'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {createS3PhotoArchive,policySha256,requiredArchiveDenyPolicy}=require('../ops/photo-backup/s3-archive.cjs');
const {createPhotoBackupRecovery}=require('../server/backup_recovery_photos.cjs');

const NOW=1797058800000,DAY=86400000;
const ACCOUNT='123456789012',REGION='us-west-2',BUCKET='rr-private-synthetic-archive';
const ROLE='arn:aws:iam::'+ACCOUNT+':role/rr-backup-worker',ROLE_ID='AROAEXAMPLEROLEID12345';
const IDENTITY='s3:'+ACCOUNT+':'+REGION+':'+BUCKET;
const SID='11111111-1111-4111-8111-111111111111';
const SELLER='55555555-5555-4555-8555-555555555555',LISTING='66666666-6666-4666-8666-666666666666';
const REF='zrfztnbyynrdzfeblkeq',SOURCE_ID='supabase:'+REF+':listing-photos';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const PHOTO=Buffer.from([255,216,255,4]);
const KEY='snapshots/'+sha(SOURCE_ID).slice(0,32)+'/'+SID+'/objects/'+sha(PHOTO);
function response(data={}){return {...data,$metadata:{httpStatusCode:200,requestId:'synthetic-request-id'}};}
function providerError(name,statusCode){return Object.assign(new Error('private provider path and secret must not leak'),{name,$metadata:{httpStatusCode:statusCode,requestId:'synthetic-request-id'}});}
function fixture(options={}){
 let now=NOW,seq=0;
 const files=new Map(),calls=[],hooks={},policy=requiredArchiveDenyPolicy(BUCKET);
 const state={policy,public:false,aclPublic:false,roleId:ROLE_ID,account:ACCOUNT,mode:'COMPLIANCE',retention:8,versioning:'Enabled',region:REGION,lifecycle:null,checksumCorrupt:false};
 const base={
  getCallerIdentity(){return response({Account:state.account,Arn:'arn:aws:sts::'+state.account+':assumed-role/rr-backup-worker/synthetic-session',UserId:state.roleId+':synthetic-session'});},
  getBucketLocation(){return response({LocationConstraint:state.region});},
  getPublicAccessBlock(){return response({PublicAccessBlockConfiguration:{BlockPublicAcls:true,IgnorePublicAcls:true,BlockPublicPolicy:!state.public,RestrictPublicBuckets:true}});},
  getBucketPolicyStatus(){return response({PolicyStatus:{IsPublic:state.public}});},
  getBucketPolicy(){return response({Policy:JSON.stringify(state.policy)});},
  getBucketAcl(){const owner='a'.repeat(64);return response({Owner:{ID:owner},Grants:[{Permission:'FULL_CONTROL',Grantee:{Type:'CanonicalUser',ID:owner}},...(state.aclPublic?[{Permission:'READ',Grantee:{Type:'Group',URI:'http://acs.amazonaws.com/groups/global/AllUsers'}}]:[])]});},
  getBucketOwnershipControls(){return response({OwnershipControls:{Rules:[{ObjectOwnership:'BucketOwnerEnforced'}]}});},
  getBucketVersioning(){return response({Status:state.versioning});},
  getObjectLockConfiguration(){return response({ObjectLockConfiguration:{ObjectLockEnabled:'Enabled',Rule:{DefaultRetention:{Mode:state.mode,Days:state.retention}}}});},
  getBucketEncryption(){return response({ServerSideEncryptionConfiguration:{Rules:[{ApplyServerSideEncryptionByDefault:{SSEAlgorithm:'AES256'}}]}});},
  getBucketLifecycleConfiguration(){if(state.lifecycle===null)throw providerError('NoSuchLifecycleConfiguration',404);return response(state.lifecycle);},
  listObjectVersions(){return response({Versions:[],DeleteMarkers:[],IsTruncated:false});},
  headObject(input){const f=files.get(input.Key);if(!f)throw providerError('NotFound',404);if(input.VersionId&&input.VersionId!==f.VersionId)throw providerError('NoSuchVersion',404);return response({...f,Body:undefined,Metadata:{...f.Metadata}});},
  getObject(input){const f=files.get(input.Key);if(!f)throw providerError('NoSuchKey',404);assert.equal(input.VersionId,f.VersionId);assert.equal(input.IfMatch,f.ETag);return response({...f,Metadata:{...f.Metadata},Body:Buffer.from(f.Body)});},
  putObject(input){
   assert.equal(input.IfNoneMatch,'*');assert.equal(input.ObjectLockMode,'COMPLIANCE');assert.equal(input.ServerSideEncryption,'AES256');
   assert.equal(input.ChecksumSHA256,Buffer.from(sha(input.Body),'hex').toString('base64'));assert.equal(input.ChecksumAlgorithm,'SHA256');
   assert.ok(input.ObjectLockRetainUntilDate.getTime()>=now+8*DAY);assert.equal(input.ACL,undefined);
   if(files.has(input.Key))throw providerError('PreconditionFailed',412);
   const f={VersionId:'synthetic-version-'+(++seq),ETag:'"synthetic-etag-'+seq+'"',ContentLength:input.Body.length,ContentType:input.ContentType,ChecksumSHA256:input.ChecksumSHA256,Metadata:{...input.Metadata},Body:Buffer.from(input.Body),LastModified:new Date(now),ObjectLockMode:input.ObjectLockMode,ObjectLockRetainUntilDate:input.ObjectLockRetainUntilDate,ServerSideEncryption:'AES256'};
   files.set(input.Key,f);return response({VersionId:f.VersionId,ChecksumSHA256:f.ChecksumSHA256,ServerSideEncryption:'AES256'});
  }
 };
 const ops=Object.fromEntries(Object.entries(base).map(([name,fn])=>[name,async(input,control)=>{
  calls.push({name,input,control});
  if(name!=='getCallerIdentity'){assert.equal(input.Bucket,BUCKET);assert.equal(input.ExpectedBucketOwner,ACCOUNT);}
  if(hooks[name])return hooks[name](input,control,()=>fn(input));
  return fn(input);
 }]));
 const config={enabled:true,ops,bucket:BUCKET,region:REGION,accountId:ACCOUNT,expectedRoleArn:ROLE,expectedRoleId:ROLE_ID,approvedBucketPolicySha256:policySha256(policy),clock:()=>now,...options};
 return {archive:createS3PhotoArchive(config),config,calls,files,state,hooks,setNow:value=>{now=value;}};
}
function put(f,key=KEY,bytes=PHOTO){return f.archive.putIfAbsent({key,bytes,contentType:'image/jpeg',sha256:sha(bytes),requirePrivate:true,minimumRetentionDays:7});}
function core(f){
 const path=SELLER+'/'+LISTING+'/photo.jpg';
 const source={projectRef:REF,bucket:'listing-photos',async listPage(){return {sourceIdentity:SOURCE_ID,checkedAt:NOW,items:[{path,version:'v1',size:PHOTO.length,contentType:'image/jpeg'}],nextCursor:null};},async readVersion(){return {version:'v1',response:new Response(PHOTO,{headers:{'content-type':'image/jpeg'}})};}};
 return createPhotoBackupRecovery({enabled:true,source,archive:f.archive,archiveIdentity:IDENTITY,manifestKey:Buffer.alloc(32,7),clock:()=>NOW});
}

test('S3 adapter is inert by default and exposes no deletion, pruning or restore method',async()=>{
 const f=fixture({enabled:false});await assert.rejects(f.archive.inspect(),/S3_ARCHIVE_NOT_CONFIGURED/);assert.equal(f.calls.length,0);
 assert.deepEqual(Object.keys(f.archive).sort(),['inspect','putIfAbsent','read']);assert.ok(Object.isFrozen(f.archive));
});
test('fresh pinned AWS role and actual private policy evidence satisfy the existing archive contract',async()=>{
 const f=fixture();assert.deepEqual(await f.archive.inspect(),{identity:IDENTITY,private:true,immutable:true,deletePropagation:false,independentCredentialScope:true,retentionDays:8,checkedAt:NOW});
 assert.ok(f.calls.some(call=>call.name==='getBucketPolicy'));assert.ok(f.calls.some(call=>call.name==='getObjectLockConfiguration'));
});
test('the policy digest is stable under JSON object ordering but never ignores a changed policy',()=>{
 const p=requiredArchiveDenyPolicy(BUCKET);const reordered={Statement:p.Statement,Version:p.Version};
 assert.equal(policySha256(p),policySha256(reordered));assert.notEqual(policySha256(p),policySha256({...p,Statement:p.Statement.slice(1)}));
});
test('different account, recreated role, region, public bucket and GOVERNANCE mode fail closed',async()=>{
 for(const patch of [{account:'999999999999'},{roleId:'AROADIFFERENTROLE12345'},{region:'us-east-1'},{public:true},{aclPublic:true},{mode:'GOVERNANCE'},{retention:7},{versioning:'Suspended'}]){
  const f=fixture();Object.assign(f.state,patch);await assert.rejects(put(f),/S3_ARCHIVE_/);assert.equal(f.calls.filter(c=>c.name==='putObject').length,0);
 }
});
test('an approved digest cannot substitute for required deletion and conditional-write guards',async()=>{
 for(let i=0;i<4;i++){
  const f=fixture();f.state.policy.Statement.splice(i,1);const archive=createS3PhotoArchive({...f.config,approvedBucketPolicySha256:policySha256(f.state.policy)});
  await assert.rejects(archive.inspect(),/S3_ARCHIVE_POLICY_REQUIRED/);
 }
});
test('missing policy permission, malformed success and stale checks never establish archive evidence',async()=>{
 for(const name of ['getBucketPolicy','getBucketPolicyStatus','getObjectLockConfiguration']){
  const f=fixture();f.hooks[name]=()=>{throw providerError('AccessDenied',403);};await assert.rejects(f.archive.inspect(),error=>error.message==='S3_ARCHIVE_UNVERIFIED');
 }
 const f=fixture();f.hooks.getCallerIdentity=(_i,_c,next)=>({...next(),$metadata:{httpStatusCode:200}});await assert.rejects(f.archive.inspect(),/S3_ARCHIVE_PROVIDER_EVIDENCE_REQUIRED/);
 const g=fixture();g.hooks.getBucketAcl=(_i,_c,next)=>{g.setNow(NOW+5001);return next();};await assert.rejects(put(g),/S3_ARCHIVE_FRESH_EVIDENCE_REQUIRED/);assert.equal(g.calls.some(c=>c.name==='putObject'),false);
});
test('early expiry and archive-tier transitions fail while reviewed delayed cleanup is accepted',async()=>{
 for(const rule of [{Expiration:{Days:7}},{Expiration:{Date:new Date(NOW+DAY)}},{Transitions:[{Days:1,StorageClass:'GLACIER'}]},{NoncurrentVersionExpiration:{NoncurrentDays:0}}]){
  const f=fixture();f.state.lifecycle={Rules:[{Status:'Enabled',...rule}]};await assert.rejects(f.archive.inspect(),/S3_ARCHIVE_LIFECYCLE_UNVERIFIED/);
 }
 const f=fixture();f.state.lifecycle={Rules:[{Status:'Enabled',Expiration:{Days:9},NoncurrentVersionExpiration:{NoncurrentDays:1}}]};assert.equal((await f.archive.inspect()).immutable,true);
});
test('write is conditional, owner-bound, checksum-bound, versioned, private and COMPLIANCE retained',async()=>{
 const f=fixture(),r=await put(f);assert.equal(r.created,true);const file=f.files.get(KEY);assert.equal(file.ObjectLockMode,'COMPLIANCE');assert.equal(file.ServerSideEncryption,'AES256');
 const written=f.calls.find(c=>c.name==='putObject').input;assert.equal(written.Key,KEY);assert.equal(written.IfNoneMatch,'*');assert.equal(written.Metadata['rr-archive'],IDENTITY);assert.equal(written.ObjectLockRetainUntilDate.getTime(),NOW+8*DAY+300000);
 const response=await f.archive.read({key:KEY});assert.equal(response.headers.get('cache-control'),'private, no-store');assert.deepEqual(Buffer.from(await response.arrayBuffer()),PHOTO);
 await assert.rejects(put(f),/S3_ARCHIVE_OBJECT_EXISTS/);assert.equal(f.calls.filter(c=>c.name==='putObject').length,1);
});
test('missing is authoritative only after a successful empty version inventory',async()=>{
 const f=fixture();assert.equal(await f.archive.read({key:KEY}),null);assert.equal(f.calls.find(c=>c.name==='listObjectVersions').input.Prefix,KEY);
 for(const kind of ['denied','marker','older','truncated']){
  const g=fixture();g.hooks.listObjectVersions=()=>{if(kind==='denied')throw providerError('AccessDenied',403);return response({IsTruncated:kind==='truncated',Versions:kind==='older'?[{Key:KEY,VersionId:'old'}]:[],DeleteMarkers:kind==='marker'?[{Key:KEY,VersionId:'marker'}]:[]});};
  await assert.rejects(put(g),/S3_ARCHIVE_/);assert.equal(g.calls.some(c=>c.name==='putObject'),false);
 }
});
test('a terminal receipt uses only its exact immutable snapshot key and JSON content type',async()=>{
 const f=fixture(),key=KEY.replace(/objects\/[0-9a-f]{64}$/,'receipt.json'),bytes=Buffer.from('{"synthetic":true,"verified":true}');
 const input={key,bytes,contentType:'application/json',sha256:sha(bytes),requirePrivate:true,minimumRetentionDays:7};
 const result=await f.archive.putIfAbsent(input);assert.equal(result.created,true);assert.deepEqual(Buffer.from(await (await f.archive.read({key})).arrayBuffer()),bytes);
 await assert.rejects(f.archive.putIfAbsent(input),/S3_ARCHIVE_OBJECT_EXISTS/);
 for(const patch of [{contentType:'image/jpeg'},{key:key.replace('receipt.json','terminal.json')},{key:'receipts/'+SID+'.json'}])await assert.rejects(f.archive.putIfAbsent({...input,...patch}),/S3_ARCHIVE_/);
 assert.equal(f.calls.filter(c=>c.name==='putObject').length,1);
});
test('403 and nonexistent-version reads do not become successful absence',async()=>{
 const f=fixture();f.hooks.headObject=()=>{throw providerError('AccessDenied',403);};await assert.rejects(f.archive.read({key:KEY}),/S3_ARCHIVE_UNVERIFIED/);assert.equal(f.calls.some(c=>c.name==='listObjectVersions'),false);
 const g=fixture();await put(g);g.hooks.getObject=()=>{throw providerError('NoSuchVersion',404);};await assert.rejects(g.archive.read({key:KEY}),/S3_ARCHIVE_UNVERIFIED/);
});
test('revoked privacy after the absence check blocks dispatch',async()=>{
 const f=fixture();f.hooks.listObjectVersions=(_i,_c,next)=>{f.state.public=true;return next();};await assert.rejects(put(f),/S3_ARCHIVE_PRIVATE_POLICY_REQUIRED/);assert.equal(f.calls.some(c=>c.name==='putObject'),false);
});
test('incorrect per-object retention, encryption or private identity blocks a read',async()=>{
 for(const mutate of [f=>{f.ObjectLockMode='GOVERNANCE';},f=>{f.ObjectLockRetainUntilDate=new Date(NOW+6*DAY);},f=>{f.ServerSideEncryption='aws:kms';},f=>{f.Metadata['rr-archive']='s3:another';},f=>{f.VersionId='null';}]){
  const f=fixture();await put(f);mutate(f.files.get(KEY));await assert.rejects(f.archive.read({key:KEY}),/S3_ARCHIVE_OBJECT_/);
 }
});
test('a claimed SHA checksum never masks corrupt bytes or an oversized body stream',async()=>{
 const f=fixture();await put(f);f.files.get(KEY).Body=Buffer.from([255,216,255,99]);await assert.rejects(f.archive.read({key:KEY}),/S3_ARCHIVE_CHECKSUM_MISMATCH/);
 const g=fixture();await put(g);g.hooks.getObject=(_i,_c,next)=>({...next(),Body:new ReadableStream({start(c){c.enqueue(PHOTO);c.enqueue(PHOTO);c.close();}})});await assert.rejects(g.archive.read({key:KEY}),/S3_ARCHIVE_OBJECT_SIZE_REJECTED/);
});
test('misbound versions are rejected and successful reads explicitly request the pinned version',async()=>{
 const f=fixture();await put(f);f.hooks.getObject=(_i,_c,next)=>({...next(),VersionId:'replaced-version'});await assert.rejects(f.archive.read({key:KEY}),/S3_ARCHIVE_OBJECT_UNVERIFIED/);
 const g=fixture();await put(g);await g.archive.read({key:KEY});const get=g.calls.find(c=>c.name==='getObject');assert.equal(get.input.VersionId,g.files.get(KEY).VersionId);assert.equal(get.input.ChecksumMode,'ENABLED');
});
test('invalid keys, mismatched hashes, public requests and exceeded byte bounds do not invoke AWS',async()=>{
 for(const patch of [{key:'../private'},{key:KEY+'%2felsewhere'},{sha256:'0'.repeat(64)},{requirePrivate:false},{minimumRetentionDays:9},{bytes:Buffer.alloc(2097153)}]){
  const f=fixture();await assert.rejects(f.archive.putIfAbsent({key:KEY,bytes:PHOTO,contentType:'image/jpeg',sha256:sha(PHOTO),requirePrivate:true,minimumRetentionDays:7,...patch}),/S3_ARCHIVE_/);assert.equal(f.calls.length,0);
 }
});
test('aborted work cannot invoke an AWS operation',async()=>{
 const f=fixture(),controller=new AbortController();controller.abort();await assert.rejects(f.archive.inspect({signal:controller.signal}),/S3_ARCHIVE_FRESH_EVIDENCE_REQUIRED/);assert.equal(f.calls.length,0);
});
test('existing recovery core creates and re-verifies a synthetic snapshot through this adapter',async()=>{
 const f=fixture(),service=core(f),receipt=await service.createSnapshot({snapshotId:SID});assert.equal(receipt.verified,true);assert.equal(receipt.objectCount,1);assert.equal(receipt.cloudReady,false);assert.equal(receipt.releaseEnabled,false);
 assert.equal(f.files.size,2);const verified=await service.verifySnapshot({snapshotId:SID,manifestSha256:receipt.manifestSha256});assert.equal(verified.readOnly,true);
 const before=f.calls.filter(c=>c.name==='putObject').length;const replay=await service.createSnapshot({snapshotId:SID});assert.equal(replay.reused,true);assert.equal(f.calls.filter(c=>c.name==='putObject').length,before);
});
test('a lost real-transport acknowledgement reconciles the original keys without a second PUT',async()=>{
 const f=fixture();f.hooks.putObject=(_i,_c,next)=>{next();throw new Error('private network detail');};const receipt=await core(f).createSnapshot({snapshotId:SID});assert.equal(receipt.verified,true);
 const puts=f.calls.filter(c=>c.name==='putObject');assert.equal(puts.length,2);assert.equal(new Set(puts.map(c=>c.input.Key)).size,2);
});
test('partial or corrupt transport writes never publish a verified synthetic snapshot',async()=>{
 for(const kind of ['missing','corrupt']){
  const f=fixture();f.hooks.putObject=(input,_c,next)=>{if(kind==='corrupt'){next();f.files.get(input.Key).Body=Buffer.from([255,216,255,99]);}throw new Error('private transport error');};
  await assert.rejects(core(f).createSnapshot({snapshotId:SID}));assert.equal(f.calls.filter(c=>c.name==='putObject').length,1);assert.equal([...f.files.keys()].some(key=>key.endsWith('/manifest.json')),false);
 }
});
