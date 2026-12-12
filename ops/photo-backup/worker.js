'use strict';

const {createHash,createHmac,randomUUID}=require('node:crypto');
const {createPhotoBackupRecovery}=require('../../server/backup_recovery_photos.cjs');
const {TEST_ENVIRONMENTS}=require('../../server/test_environment_registry.cjs');
const {createS3PhotoArchive}=require('./s3-archive.cjs');
const {createSupabasePhotoSource}=require('./supabase-source.cjs');
const {createAwsRuntime}=require('./aws-runtime.cjs');
const hash=value=>createHash('sha256').update(value).digest('hex');
const S=value=>({S:String(value)}),N=value=>({N:String(value)});
const fail=code=>{throw Object.assign(new Error(code),{code});};
const safeError=error=>/^[A-Z][A-Z0-9_]{1,80}$/.test(error?.code||'')?error.code:'BACKUP_RUN_UNVERIFIED';
const decode=item=>item?Object.fromEntries(Object.entries(item).map(([k,v])=>[k,v.S??(v.N!==undefined?Number(v.N):undefined)])):null;

function configFromEnv(env=process.env) {
  return {mode:env.WORKER_MODE||'disabled',bucket:env.ARCHIVE_BUCKET,table:env.JOB_TABLE,
    accountId:env.EXPECTED_ACCOUNT_ID,region:env.EXPECTED_REGION,
    roleArn:env.EXPECTED_WORKER_ROLE_ARN,roleId:env.EXPECTED_WORKER_ROLE_ID,
    policySha256:env.APPROVED_BUCKET_POLICY_SHA256,hmacSecretArn:env.HMAC_SECRET_ARN,
    sourceSecretArn:env.SOURCE_SECRET_ARN||'',productionWrites:env.PRODUCTION_WRITES_ENABLED,
    retentionDays:Number(env.RETENTION_DAYS||8),timeoutMs:Number(env.RUN_DEADLINE_MS||60000),
    maxObjects:Number(env.MAX_OBJECTS||500),maxTotalBytes:Number(env.MAX_TOTAL_BYTES||268435456),
    maxObjectBytes:Number(env.MAX_IMAGE_BYTES||2097152)};
}
function validateConfig(c) {
  if (!c||!['synthetic','acceptance'].includes(c.mode)||c.productionWrites!=='false'||
      c.region!=='us-west-2'||!/^\d{12}$/.test(c.accountId||'')||
      !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(c.bucket||'')||
      !/^[A-Za-z0-9_.-]{3,255}$/.test(c.table||'')||
      !/^AROA[A-Z0-9]{12,32}$/.test(c.roleId||'')||
      !String(c.roleArn).startsWith('arn:aws:iam::'+c.accountId+':role/')||
      !/^[a-f0-9]{64}$/.test(c.policySha256||'')||c.retentionDays!==8||
      !Number.isInteger(c.timeoutMs)||c.timeoutMs<1000||c.timeoutMs>60000||
      !Number.isInteger(c.maxObjects)||c.maxObjects<1||c.maxObjects>500||
      !Number.isInteger(c.maxTotalBytes)||c.maxTotalBytes<1||c.maxTotalBytes>268435456||
      c.maxObjectBytes!==2097152) fail('BACKUP_NOT_CONFIGURED');
  const secretPrefix='arn:aws:secretsmanager:'+c.region+':'+c.accountId+':secret:';
  if (!c.hmacSecretArn?.startsWith(secretPrefix)||
      (c.sourceSecretArn&&(!c.sourceSecretArn.startsWith(secretPrefix)||c.sourceSecretArn===c.hmacSecretArn))||
      (c.mode==='acceptance'&&!c.sourceSecretArn)) fail('BACKUP_SECRET_SCOPE_REJECTED');
}
function syntheticSource(clock) {
  const projectRef=TEST_ENVIRONMENTS.acceptance.projectRef;
  const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6oWQAAAAASUVORK5CYII=','base64');
  const item={path:'11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/sample.png',
    version:'synthetic-v1',size:bytes.length,contentType:'image/png'};
  return Object.freeze({projectRef,bucket:'listing-photos',
    async listPage({cursor}) {
      if(cursor!==null)fail('SYNTHETIC_CURSOR_REJECTED');
      return {sourceIdentity:'supabase:'+projectRef+':listing-photos',checkedAt:clock(),items:[item],nextCursor:null};
    },
    async readVersion({path,version}) {
      if(path!==item.path||version!==item.version)fail('SYNTHETIC_OBJECT_REJECTED');
      return {version,response:new Response(bytes,{headers:{'content-type':'image/png','content-length':String(bytes.length),'cache-control':'no-store'}})};
    }});
}
async function jsonSecret(aws,arn) {
  const result=await aws.getSecretValue({SecretId:arn,VersionStage:'AWSCURRENT'});
  if(result.ARN!==arn||!result.VersionStages?.includes('AWSCURRENT')||
     !/^[A-Za-z0-9-]{32,64}$/.test(result.VersionId||'')||
     typeof result.SecretString!=='string'||result.SecretString.length>32768)fail('BACKUP_SECRET_UNVERIFIED');
  try{return {data:JSON.parse(result.SecretString),versionId:result.VersionId};}catch{fail('BACKUP_SECRET_UNVERIFIED');}
}
function createBackupWorker({config,aws,clock=Date.now,uuid=randomUUID,archiveFactory=createS3PhotoArchive,
  sourceFactory=createSupabasePhotoSource,recoveryFactory=createPhotoBackupRecovery}={}) {
  return async function run(event) {
    validateConfig(config);
    const startedAt=clock();
    if(!event||Object.keys(event).sort().join(',')!=='scheduledTime,version'||event.version!==1||
       typeof event.scheduledTime!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(event.scheduledTime)||
       !Number.isFinite(Date.parse(event.scheduledTime))||Date.parse(event.scheduledTime)>startedAt+300000||
       Date.parse(event.scheduledTime)<startedAt-21600000)fail('BACKUP_EVENT_REJECTED');
    const runKey='RUN#'+config.mode+'#'+event.scheduledTime.slice(0,10);
    const statusKey='STATUS#'+config.mode;
    const snapshotId=uuid();
    if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(snapshotId))fail('BACKUP_EVENT_REJECTED');
    const signal=AbortSignal.timeout(config.timeoutMs);
    const open=()=>{if(signal.aborted||clock()-startedAt>=config.timeoutMs)fail('BACKUP_RUN_DEADLINE');};
    const runOps=Object.fromEntries(Object.entries(aws).map(([name,operation])=>[name,async(input,options={})=>{
      open();const result=await operation(input,{...options,abortSignal:options.abortSignal?AbortSignal.any([signal,options.abortSignal]):signal});open();return result;
    }]));
    const get=async pk=>decode((await runOps.getItem({TableName:config.table,Key:{pk:S(pk)},ConsistentRead:true})).Item);
    const metric=(name,value,operations=runOps)=>operations.putMetricData({Namespace:'RackRelic/PhotoBackup',MetricData:[{
      MetricName:name,Value:value,Unit:'Count',Dimensions:[{Name:'ArchiveBucket',Value:config.bucket},{Name:'BackupMode',Value:config.mode}],
    }]});
    const versions=new Map();
    const tracedOps={...runOps,getObject:async(input,options)=>{
      const result=await runOps.getObject(input,options);
      versions.set(input.Key,{key:input.Key,versionId:result.VersionId,sha256:result.Metadata?.['rr-sha256']});
      return result;
    }};
    const archive=archiveFactory({enabled:true,ops:tracedOps,bucket:config.bucket,region:config.region,accountId:config.accountId,
      expectedRoleArn:config.roleArn,expectedRoleId:config.roleId,approvedBucketPolicySha256:config.policySha256,retentionDays:8,clock});
    // Actual provider identity is checked before a same-named job table could be
    // changed in an unintended account or either credential secret is read.
    await archive.inspect({signal});open();
    // One durable claim per UTC day and mode. A lost acknowledgement never
    // authorizes a new snapshot or a second write attempt.
    try {
      await runOps.putItem({TableName:config.table,Item:{pk:S(runKey),state:S('RUNNING'),snapshotId:S(snapshotId),startedAt:N(startedAt)},ConditionExpression:'attribute_not_exists(pk)'});
    } catch(error) {
      const prior=await get(runKey);
      if(prior?.state==='VERIFIED') return {recordedComplete:true,verificationRechecked:false,mode:config.mode,cloudReady:false,productionBackupVerified:false};
      fail('BACKUP_EXISTING_RUN_REQUIRES_RECONCILIATION');
    }
    try {
      await runOps.updateItem({TableName:config.table,Key:{pk:S(statusKey)},UpdateExpression:'SET lastAttemptAt=:at, lastRunState=:state',
        ConditionExpression:'attribute_not_exists(lastAttemptAt) OR lastAttemptAt <= :at',ExpressionAttributeValues:{':at':N(startedAt),':state':S('RUNNING')}});
      const keySecret=await jsonSecret(runOps,config.hmacSecretArn);
      const secret=keySecret.data;
      if(Object.keys(secret).join(',')!=='keyBase64'||typeof secret.keyBase64!=='string')fail('BACKUP_HMAC_KEY_REJECTED');
      const manifestKey=Buffer.from(secret.keyBase64,'base64');
      if(manifestKey.length!==32||manifestKey.toString('base64')!==secret.keyBase64)fail('BACKUP_HMAC_KEY_REJECTED');
      let source=syntheticSource(clock);
      if(config.mode==='acceptance') {
        const sourceSecret=(await jsonSecret(runOps,config.sourceSecretArn)).data;
        // Real production is deliberately unreachable in this first package.
        if(sourceSecret.projectRef!==TEST_ENVIRONMENTS.acceptance.projectRef)fail('PRODUCTION_SOURCE_DISABLED');
        source=sourceFactory({enabled:true,projectRef:sourceSecret.projectRef,expectedSubject:sourceSecret.subject,
          apiKey:sourceSecret.publishableKey,jwtPublicKey:sourceSecret.jwtPublicKey,
          credentialProvider:async()=>({accessToken:sourceSecret.accessToken}),clock,
          maxObjects:config.maxObjects,maxTotalBytes:config.maxTotalBytes,maxObjectBytes:config.maxObjectBytes});
      }
      const archiveIdentity='s3:'+config.accountId+':'+config.region+':'+config.bucket;
      const recovery=recoveryFactory({enabled:true,source,archive,archiveIdentity,manifestKey,clock,
        maxObjects:config.maxObjects,maxTotalBytes:config.maxTotalBytes,maxObjectBytes:config.maxObjectBytes,timeoutMs:Math.max(1,config.timeoutMs-(clock()-startedAt)),retentionDays:7});
      const captured=await recovery.createSnapshot({snapshotId});
      open();
      if(captured.verified!==true||captured.snapshotId!==snapshotId)fail('BACKUP_RUN_UNVERIFIED');
      const sourceTag=hash('supabase:'+source.projectRef+':listing-photos').slice(0,32);
      const prefix='snapshots/'+sourceTag+'/'+snapshotId+'/';
      const evidence=[...versions.values()].filter(v=>v.key.startsWith(prefix)).sort((a,b)=>a.key.localeCompare(b.key));
      if(!evidence.some(v=>v.key===prefix+'manifest.json')||evidence.some(v=>!v.versionId||!v.sha256))fail('BACKUP_VERSIONS_UNVERIFIED');
      const verifiedAt=clock();
      const receipt={version:1,mode:config.mode,runKey,archiveIdentity,snapshotId,manifestSha256:captured.manifestSha256,
        objectCount:captured.objectCount,totalBytes:captured.totalBytes,verifiedAt,versions:evidence,
        hmacKeyId:config.hmacSecretArn,hmacKeyVersionId:keySecret.versionId,
        productionBackupVerified:false,cloudReady:false,productionRestoreEnabled:false};
      const receiptText=JSON.stringify(receipt);
      const bytes=Buffer.from(JSON.stringify({receipt,hmacSha256:createHmac('sha256',manifestKey).update(receiptText).digest('hex')}));
      const receiptKey=prefix+'receipt.json',receiptSha256=hash(bytes);
      await archive.inspect({signal});open();
      try{await archive.putIfAbsent({key:receiptKey,bytes,contentType:'application/json',sha256:receiptSha256,requirePrivate:true,minimumRetentionDays:7,signal});}catch{}
      open();const readback=await archive.read({key:receiptKey,signal});open();
      if(!readback||readback.status!==200||hash(Buffer.from(await readback.arrayBuffer()))!==receiptSha256)fail('BACKUP_RECEIPT_UNVERIFIED');
      const receiptVersionId=versions.get(receiptKey)?.versionId;
      if(!receiptVersionId)fail('BACKUP_RECEIPT_UNVERIFIED');
      const completed={...receipt,receiptKey,receiptSha256,receiptVersionId};
      try {
        await runOps.updateItem({TableName:config.table,Key:{pk:S(runKey)},UpdateExpression:'SET #state=:verified, receipt=:receipt, receiptSha256=:sha, finishedAt=:at',
          ConditionExpression:'#state=:running AND snapshotId=:id',ExpressionAttributeNames:{'#state':'state'},ExpressionAttributeValues:{
            ':verified':S('VERIFIED'),':running':S('RUNNING'),':id':S(snapshotId),':receipt':S(JSON.stringify(completed)),':sha':S(receiptSha256),':at':N(verifiedAt)}});
      } catch {
        const observed=await get(runKey);
        if(observed?.state!=='VERIFIED'||observed.snapshotId!==snapshotId||observed.receiptSha256!==receiptSha256)fail('BACKUP_RECEIPT_COMMIT_UNKNOWN');
      }
      await runOps.updateItem({TableName:config.table,Key:{pk:S(statusKey)},UpdateExpression:'SET lastVerifiedAt=:at, lastVerifiedSnapshot=:id, lastRunState=:state, receiptSha256=:sha',
        ConditionExpression:'attribute_not_exists(lastVerifiedAt) OR lastVerifiedAt <= :at',ExpressionAttributeValues:{':at':N(verifiedAt),':id':S(snapshotId),':state':S('VERIFIED'),':sha':S(receiptSha256)}});
      await metric('VerifiedBackupSuccess',1);
      await metric('BackupFailure',0);
      return {verified:true,mode:config.mode,snapshotId,objectCount:captured.objectCount,totalBytes:captured.totalBytes,
        receiptSha256,cloudReady:false,productionBackupVerified:false,productionRestoreEnabled:false};
    } catch(error) {
      const code=safeError(error);
      // Failures are visible, but cannot erase an earlier independently verified
      // backup. Unknown writes stay attached to the original run and keys.
      await Promise.allSettled([
        aws.updateItem({TableName:config.table,Key:{pk:S(runKey)},UpdateExpression:'SET #state=:unknown, errorCode=:code',
          ConditionExpression:'#state=:running AND snapshotId=:id',ExpressionAttributeNames:{'#state':'state'},
          ExpressionAttributeValues:{':unknown':S('UNVERIFIED'),':running':S('RUNNING'),':id':S(snapshotId),':code':S(code)}}),
        aws.updateItem({TableName:config.table,Key:{pk:S(statusKey)},UpdateExpression:'SET lastFailureAt=:at, lastRunState=:state',
          ExpressionAttributeValues:{':at':N(clock()),':state':S('UNVERIFIED')}}),
        metric('BackupFailure',1,aws),
      ]);
      fail(code);
    }
  };
}
async function handler(event) {
  const config=configFromEnv();
  validateConfig(config); // Fail before loading any SDK or discovering credentials.
  return createBackupWorker({config,aws:createAwsRuntime({region:config.region})})(event);
}
module.exports={handler,createBackupWorker,configFromEnv,validateConfig,syntheticSource};
