'use strict';
const {createAwsRuntime}=require('./aws-runtime.cjs');

function createBackupMonitor({config,aws,clock=Date.now}={}) {
  return async function run() {
    if(!config||config.region!=='us-west-2'||!['synthetic','acceptance'].includes(config.mode)||
       !/^\d{12}$/.test(config.accountId||'')||! /^[A-Za-z0-9_.-]{3,255}$/.test(config.table||'')||!config.bucket)throw new Error('BACKUP_MONITOR_NOT_CONFIGURED');
    const result=await aws.getItem({TableName:'arn:aws:dynamodb:'+config.region+':'+config.accountId+':table/'+config.table,Key:{pk:{S:'STATUS#'+config.mode}},ConsistentRead:true});
    const value=Number(result.Item?.lastVerifiedAt?.N);
    const now=clock();
    const present=Number.isSafeInteger(value)&&value>0&&value<=now;
    const age=present?Math.floor((now-value)/1000):2147483647;
    await aws.putMetricData({Namespace:'RackRelic/PhotoBackup',MetricData:[{
      MetricName:'LastVerifiedBackupAgeSeconds',Value:age,Unit:'Seconds',
      Dimensions:[{Name:'ArchiveBucket',Value:config.bucket},{Name:'BackupMode',Value:config.mode}],
    }]});
    return {mode:config.mode,stale:!present||age>=108000,ageSeconds:present?age:null,
      productionBackupVerified:false,notificationDeliveryConfigured:false};
  };
}
async function handler() {
  const config={region:process.env.EXPECTED_REGION,accountId:process.env.EXPECTED_ACCOUNT_ID,mode:process.env.WORKER_MODE||'disabled',
    table:process.env.JOB_TABLE,bucket:process.env.ARCHIVE_BUCKET};
  if(config.region!=='us-west-2'||!['synthetic','acceptance'].includes(config.mode))throw new Error('BACKUP_MONITOR_NOT_CONFIGURED');
  return createBackupMonitor({config,aws:createAwsRuntime({region:config.region})})();
}
module.exports={handler,createBackupMonitor};
