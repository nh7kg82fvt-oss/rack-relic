'use strict';

// Disabled-by-default server adapter. The injected operations must be bound to
// the official AWS SDK, a fixed regional endpoint and a dedicated assumed role.
// This module has no SDK dependency, credential discovery, delete or restore API.
const {createHash}=require('node:crypto');
const DAY=86400000;
const MAX_BYTES=2097152;
const SHA=/^[0-9a-f]{64}$/;
const KEY=/^snapshots\/[0-9a-f]{32}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(?:(?:manifest|receipt)\.json|objects\/[0-9a-f]{64})$/;
const OPS=Object.freeze(['getCallerIdentity','getBucketLocation','getPublicAccessBlock','getBucketPolicyStatus','getBucketPolicy','getBucketAcl','getBucketOwnershipControls','getBucketVersioning','getObjectLockConfiguration','getBucketEncryption','getBucketLifecycleConfiguration','listObjectVersions','headObject','getObject','putObject']);
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const jsonKey=key=>key.endsWith('/manifest.json')||key.endsWith('/receipt.json');

class S3PhotoArchiveError extends Error{
 constructor(code){super(code);this.name='S3PhotoArchiveError';this.code=code;}
}
function fail(code){throw new S3PhotoArchiveError(code);}
function sorted(value){
 if(Array.isArray(value))return value.map(sorted);
 if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,sorted(value[key])]));
 return value;
}
function policySha256(policy){
 const parsed=typeof policy==='string'?JSON.parse(policy):policy;
 if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))fail('S3_ARCHIVE_POLICY_REQUIRED');
 return digest(JSON.stringify(sorted(parsed)));
}
function requiredArchiveDenyPolicy(bucket){
 const resource='arn:aws:s3:::'+bucket+'/*';
 return {Version:'2012-10-17',Statement:[
  {Sid:'DenyArchiveObjectDeletion',Effect:'Deny',Principal:'*',Action:['s3:DeleteObject','s3:DeleteObjectVersion'],Resource:resource},
  {Sid:'DenyUnconditionalArchiveWrites',Effect:'Deny',Principal:'*',Action:'s3:PutObject',Resource:resource,Condition:{Null:{'s3:if-none-match':'true'}}},
  {Sid:'DenyNonComplianceArchiveWrites',Effect:'Deny',Principal:'*',Action:'s3:PutObject',Resource:resource,Condition:{StringNotEquals:{'s3:object-lock-mode':'COMPLIANCE'}}},
  {Sid:'DenyNonS3EncryptionArchiveWrites',Effect:'Deny',Principal:'*',Action:'s3:PutObject',Resource:resource,Condition:{StringNotEquals:{'s3:x-amz-server-side-encryption':'AES256'}}}
 ]};
}
const values=x=>Array.isArray(x)?x:[x];
function requiredDeniesPresent(policy,bucket){
 const actual=values(policy.Statement);
 return requiredArchiveDenyPolicy(bucket).Statement.every(required=>actual.some(statement=>{
  if(!statement||statement.Effect!=='Deny'||statement.Principal!=='*'||statement.NotAction||statement.NotResource||statement.NotPrincipal)return false;
  if(values(statement.Resource).length!==1||values(statement.Resource)[0]!==required.Resource)return false;
  if(!values(required.Action).every(action=>values(statement.Action).includes(action)))return false;
  return JSON.stringify(sorted(statement.Condition||{}))===JSON.stringify(sorted(required.Condition||{}));
 }));
}
function status(result,code=200){
 return result?.$metadata?.httpStatusCode===code&&typeof result.$metadata.requestId==='string'&&result.$metadata.requestId.length>0;
}
function namedError(error,names){
 return names.includes(error?.name||error?.Code||error?.code)&&status(error,404);
}
function timestamp(value){
 const n=value instanceof Date?value.getTime():typeof value==='string'?Date.parse(value):NaN;
 return Number.isSafeInteger(n)?n:NaN;
}
function validVersion(value){return typeof value==='string'&&value!=='null'&&/^[A-Za-z0-9+/=_-]{1,1024}$/.test(value);}
function checkLifecycle(result,retentionDays){
 if(result===null)return;
 if(!Array.isArray(result.Rules))fail('S3_ARCHIVE_LIFECYCLE_UNVERIFIED');
 for(const rule of result.Rules){
  if(!rule||!['Enabled','Disabled'].includes(rule.Status))fail('S3_ARCHIVE_LIFECYCLE_UNVERIFIED');
  if(rule.Status==='Disabled')continue;
  if(rule.Transitions?.length||rule.NoncurrentVersionTransitions?.length)fail('S3_ARCHIVE_LIFECYCLE_UNVERIFIED');
  if(rule.Expiration){
   if(!Number.isInteger(rule.Expiration.Days)||rule.Expiration.Days<retentionDays+1||rule.Expiration.Date||rule.Expiration.ExpiredObjectDeleteMarker)fail('S3_ARCHIVE_LIFECYCLE_UNVERIFIED');
  }
  if(rule.NoncurrentVersionExpiration&&(!Number.isInteger(rule.NoncurrentVersionExpiration.NoncurrentDays)||rule.NoncurrentVersionExpiration.NoncurrentDays<1))fail('S3_ARCHIVE_LIFECYCLE_UNVERIFIED');
 }
}

function createS3PhotoArchive({enabled=false,ops,bucket,region,accountId,expectedRoleArn,expectedRoleId,approvedBucketPolicySha256,retentionDays=8,clock=Date.now,maxEvidenceAgeMs=5000}={}){
 const rolePrefix='arn:aws:iam::'+accountId+':role/';
 const roleName=typeof expectedRoleArn==='string'?expectedRoleArn.split('/').at(-1):'';
 const identity='s3:'+accountId+':'+region+':'+bucket;
 const configured=enabled===true&&/^[0-9]{12}$/.test(accountId||'')&&/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket||'')&&!bucket.startsWith('xn--')&&/^[a-z]{2}(?:-[a-z]+)+-[0-9]$/.test(region||'')&&typeof expectedRoleArn==='string'&&expectedRoleArn.startsWith(rolePrefix)&&/^[A-Za-z0-9+=,.@_/-]+$/.test(expectedRoleArn.slice(rolePrefix.length))&&/^[A-Za-z0-9+=,.@_-]{1,64}$/.test(roleName)&&/^AROA[A-Z0-9]{12,32}$/.test(expectedRoleId||'')&&SHA.test(approvedBucketPolicySha256||'')&&Number.isInteger(retentionDays)&&retentionDays>=8&&retentionDays<=365&&Number.isInteger(maxEvidenceAgeMs)&&maxEvidenceAgeMs>=100&&maxEvidenceAgeMs<=60000&&typeof clock==='function'&&OPS.every(name=>typeof ops?.[name]==='function');
 const fixed={Bucket:bucket,ExpectedBucketOwner:accountId};
 function context(signal){
  if(!configured)fail('S3_ARCHIVE_NOT_CONFIGURED');
  if(signal!==undefined&&!(signal instanceof AbortSignal))fail('S3_ARCHIVE_UNVERIFIED');
  const startedAt=clock();
  if(!Number.isSafeInteger(startedAt)||startedAt<0)fail('S3_ARCHIVE_UNVERIFIED');
  return {signal,startedAt,open(){const now=clock();if(signal?.aborted||!Number.isSafeInteger(now)||now<startedAt||now-startedAt>maxEvidenceAgeMs)fail('S3_ARCHIVE_FRESH_EVIDENCE_REQUIRED');}};
 }
 async function guarded(signal,work){
  const c=context(signal);
  try{c.open();const result=await work(c);c.open();return result;}
  catch(error){if(error instanceof S3PhotoArchiveError)throw error;fail('S3_ARCHIVE_UNVERIFIED');}
 }
 async function call(name,input,c){
  c.open();const result=await ops[name](input,{abortSignal:c.signal});c.open();
  if(!status(result))fail('S3_ARCHIVE_PROVIDER_EVIDENCE_REQUIRED');
  return result;
 }
 async function lifecycle(c){
  try{return await call('getBucketLifecycleConfiguration',{...fixed},c);}
  catch(error){c.open();if(namedError(error,['NoSuchLifecycleConfiguration']))return null;throw error;}
 }
 async function inspectPolicy(c){
  const [caller,location,access,policyStatus,policyResult,acl,ownership,versioning,lock,encryption,lifecycleResult]=await Promise.all([
   call('getCallerIdentity',{},c),call('getBucketLocation',{...fixed},c),call('getPublicAccessBlock',{...fixed},c),call('getBucketPolicyStatus',{...fixed},c),call('getBucketPolicy',{...fixed},c),call('getBucketAcl',{...fixed},c),call('getBucketOwnershipControls',{...fixed},c),call('getBucketVersioning',{...fixed},c),call('getObjectLockConfiguration',{...fixed},c),call('getBucketEncryption',{...fixed},c),lifecycle(c)
  ]);
  const arnPrefix='arn:aws:sts::'+accountId+':assumed-role/'+roleName+'/';
  const session=typeof caller.Arn==='string'&&caller.Arn.startsWith(arnPrefix)?caller.Arn.slice(arnPrefix.length):'';
  if(caller.Account!==accountId||!/^[A-Za-z0-9+=,.@_-]{2,64}$/.test(session)||caller.UserId!==expectedRoleId+':'+session)fail('S3_ARCHIVE_IDENTITY_MISMATCH');
  const actualRegion=location.LocationConstraint==='EU'?'eu-west-1':location.LocationConstraint||'us-east-1';
  if(actualRegion!==region)fail('S3_ARCHIVE_IDENTITY_MISMATCH');
  const p=access.PublicAccessBlockConfiguration;
  if(!p||!['BlockPublicAcls','IgnorePublicAcls','BlockPublicPolicy','RestrictPublicBuckets'].every(k=>p[k]===true)||policyStatus.PolicyStatus?.IsPublic!==false)fail('S3_ARCHIVE_PRIVATE_POLICY_REQUIRED');
  let policy;
  try{policy=JSON.parse(policyResult.Policy);}catch{fail('S3_ARCHIVE_POLICY_REQUIRED');}
  if(policySha256(policy)!==approvedBucketPolicySha256||!requiredDeniesPresent(policy,bucket))fail('S3_ARCHIVE_POLICY_REQUIRED');
  const owner=acl.Owner?.ID,grant=acl.Grants?.[0];
  if(typeof owner!=='string'||!/^[a-f0-9]{64}$/i.test(owner)||!Array.isArray(acl.Grants)||acl.Grants.length!==1||grant?.Permission!=='FULL_CONTROL'||grant.Grantee?.Type!=='CanonicalUser'||grant.Grantee.ID!==owner)fail('S3_ARCHIVE_PRIVATE_POLICY_REQUIRED');
  const owners=ownership.OwnershipControls?.Rules;
  if(!Array.isArray(owners)||owners.length!==1||owners[0].ObjectOwnership!=='BucketOwnerEnforced'||versioning.Status!=='Enabled')fail('S3_ARCHIVE_PRIVATE_POLICY_REQUIRED');
  const retention=lock.ObjectLockConfiguration?.Rule?.DefaultRetention;
  if(lock.ObjectLockConfiguration?.ObjectLockEnabled!=='Enabled'||retention?.Mode!=='COMPLIANCE'||retention.Years!==undefined||!Number.isInteger(retention?.Days)||retention.Days<retentionDays)fail('S3_ARCHIVE_RETENTION_REQUIRED');
  const rules=encryption.ServerSideEncryptionConfiguration?.Rules;
  if(!Array.isArray(rules)||rules.length!==1||rules[0].ApplyServerSideEncryptionByDefault?.SSEAlgorithm!=='AES256'||rules[0].ApplyServerSideEncryptionByDefault?.KMSMasterKeyID)fail('S3_ARCHIVE_ENCRYPTION_REQUIRED');
  checkLifecycle(lifecycleResult,retentionDays);c.open();
  return Object.freeze({identity,private:true,immutable:true,deletePropagation:false,independentCredentialScope:true,retentionDays,checkedAt:clock()});
 }
 function checkKey(key){if(typeof key!=='string'||!KEY.test(key))fail('S3_ARCHIVE_KEY_REJECTED');}
 function checkObject(object,key,c){
  const contentType=object.ContentType;
  if(!validVersion(object.VersionId)||object.DeleteMarker===true||!Number.isSafeInteger(object.ContentLength)||object.ContentLength<1||object.ContentLength>MAX_BYTES||typeof object.ETag!=='string'||!/^"[^"\r\n]{1,200}"$/.test(object.ETag))fail('S3_ARCHIVE_OBJECT_UNVERIFIED');
  if(jsonKey(key)?contentType!=='application/json':!['image/jpeg','image/png','image/webp'].includes(contentType))fail('S3_ARCHIVE_OBJECT_UNVERIFIED');
  const createdAt=timestamp(object.LastModified),until=timestamp(object.ObjectLockRetainUntilDate);
  if(object.ObjectLockMode!=='COMPLIANCE'||!Number.isSafeInteger(createdAt)||createdAt>clock()+1000||!Number.isSafeInteger(until)||until<=clock()||until-createdAt<retentionDays*DAY||object.ServerSideEncryption!=='AES256'||object.SSEKMSKeyId||object.SSECustomerAlgorithm)fail('S3_ARCHIVE_OBJECT_RETENTION_UNVERIFIED');
  const sha=object.Metadata?.['rr-sha256'];
  if(!SHA.test(sha||'')||object.Metadata?.['rr-archive']!==identity||object.ChecksumSHA256!==Buffer.from(sha,'hex').toString('base64'))fail('S3_ARCHIVE_OBJECT_UNVERIFIED');
  c.open();return {sha,until};
 }
 async function headOrAbsent(key,c){
  try{return await call('headObject',{...fixed,Key:key,ChecksumMode:'ENABLED'},c);}
  catch(error){
   c.open();if(!namedError(error,['NotFound','NoSuchKey']))throw error;
   const versions=await call('listObjectVersions',{...fixed,Prefix:key,MaxKeys:1},c);
   // A delete marker is not absence. Do not create a replacement version and
   // obscure retained bytes, even if the ordinary HEAD reports 404.
   if(versions.IsTruncated!==false||!Array.isArray(versions.Versions||[])||!Array.isArray(versions.DeleteMarkers||[])||(versions.Versions||[]).length||(versions.DeleteMarkers||[]).length)fail('S3_ARCHIVE_ABSENCE_UNVERIFIED');
   return null;
  }
 }
 async function readBody(body,expected,c){
  const chunks=[];let size=0;
  const take=value=>{c.open();if(!(value instanceof Uint8Array))fail('S3_ARCHIVE_OBJECT_UNVERIFIED');size+=value.byteLength;if(size>expected||size>MAX_BYTES)fail('S3_ARCHIVE_OBJECT_SIZE_REJECTED');chunks.push(Buffer.from(value));};
  if(body instanceof Uint8Array)take(body);
  else if(body&&typeof body.getReader==='function'){
   const reader=body.getReader();
   try{for(;;){c.open();const part=await reader.read();c.open();if(part.done)break;take(part.value);}}
   catch(error){try{await reader.cancel();}catch{}throw error;}
   finally{reader.releaseLock();}
  }else if(body&&typeof body[Symbol.asyncIterator]==='function'){
   for await(const part of body)take(part);
  }else fail('S3_ARCHIVE_OBJECT_UNVERIFIED');
  c.open();if(size!==expected)fail('S3_ARCHIVE_OBJECT_SIZE_REJECTED');return Buffer.concat(chunks,size);
 }
 async function readKnown(key,head,c){
  const proof=checkObject(head,key,c);
  const object=await call('getObject',{...fixed,Key:key,VersionId:head.VersionId,IfMatch:head.ETag,ChecksumMode:'ENABLED'},c);
  const freshProof=checkObject(object,key,c);
  if(object.VersionId!==head.VersionId||object.ETag!==head.ETag||object.ContentLength!==head.ContentLength||object.ContentType!==head.ContentType||freshProof.sha!==proof.sha||freshProof.until<proof.until)fail('S3_ARCHIVE_OBJECT_UNVERIFIED');
  const bytes=await readBody(object.Body,object.ContentLength,c);
  if(digest(bytes)!==proof.sha)fail('S3_ARCHIVE_CHECKSUM_MISMATCH');
  return new Response(bytes,{status:200,headers:{'content-type':object.ContentType,'content-length':String(bytes.length),'cache-control':'private, no-store'}});
 }
 return Object.freeze({
  async inspect({signal}={}){return guarded(signal,inspectPolicy);},
  async read({key,signal}={}){return guarded(signal,async c=>{
   checkKey(key);await inspectPolicy(c);const head=await headOrAbsent(key,c);if(head===null)return null;return readKnown(key,head,c);
  });},
  async putIfAbsent({key,bytes,contentType,sha256,requirePrivate,minimumRetentionDays,signal}={}){return guarded(signal,async c=>{
   checkKey(key);
   if(!(bytes instanceof Uint8Array)||bytes.byteLength<1||bytes.byteLength>MAX_BYTES||!SHA.test(sha256||'')||digest(bytes)!==sha256||requirePrivate!==true||!Number.isInteger(minimumRetentionDays)||minimumRetentionDays<7||minimumRetentionDays>retentionDays||(jsonKey(key)?contentType!=='application/json':!['image/jpeg','image/png','image/webp'].includes(contentType)))fail('S3_ARCHIVE_WRITE_REJECTED');
   const body=Buffer.from(bytes);await inspectPolicy(c);
   // This second check catches tombstones and retained versions that an ordinary
   // create-only PUT alone would treat as a missing current object.
   if(await headOrAbsent(key,c)!==null)fail('S3_ARCHIVE_OBJECT_EXISTS');
   await inspectPolicy(c);c.open();
   const checksum=Buffer.from(sha256,'hex').toString('base64');
   const retainUntil=new Date(Math.ceil((clock()+retentionDays*DAY+300000)/1000)*1000);
   // Exactly one attempt here. SDK binding must disable automatic retries;
   // the caller reconciles an uncertain result by reading this ORIGINAL key.
   const written=await call('putObject',{...fixed,Key:key,Body:body,ContentLength:body.length,ContentType:contentType,ChecksumSHA256:checksum,ChecksumAlgorithm:'SHA256',IfNoneMatch:'*',ObjectLockMode:'COMPLIANCE',ObjectLockRetainUntilDate:retainUntil,ServerSideEncryption:'AES256',Metadata:{'rr-sha256':sha256,'rr-archive':identity}},c);
   if(!validVersion(written.VersionId)||written.ChecksumSHA256!==checksum||written.ServerSideEncryption!=='AES256')fail('S3_ARCHIVE_WRITE_UNVERIFIED');
   const actual=await call('headObject',{...fixed,Key:key,VersionId:written.VersionId,ChecksumMode:'ENABLED'},c);
   const proof=checkObject(actual,key,c);
   if(actual.VersionId!==written.VersionId||actual.ContentLength!==body.length||actual.ContentType!==contentType||proof.sha!==sha256||proof.until<retainUntil.getTime())fail('S3_ARCHIVE_WRITE_UNVERIFIED');
   return Object.freeze({created:true,versionId:written.VersionId});
  });}
 });
}

module.exports={createS3PhotoArchive,S3PhotoArchiveError,policySha256,requiredArchiveDenyPolicy};
