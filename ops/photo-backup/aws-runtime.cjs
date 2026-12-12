'use strict';

// Official SDK v3 only. Loaded lazily so importing the worker cannot contact a
// provider. Package pinned SDK dependencies before hosted acceptance; the local
// tests inject operations and never discover credentials or use the network.
function createAwsRuntime({region}={}) {
  if (region !== 'us-west-2') throw new Error('BACKUP_REGION_REJECTED');
  const modules = {
    s3: require('@aws-sdk/client-s3'),
    sts: require('@aws-sdk/client-sts'),
    ddb: require('@aws-sdk/client-dynamodb'),
    secrets: require('@aws-sdk/client-secrets-manager'),
    metrics: require('@aws-sdk/client-cloudwatch'),
  };
  const service = (name, Client, endpoint) => new modules[name][Client]({
    region, maxAttempts: 1, endpoint: 'https://' + endpoint + '.' + region + '.amazonaws.com',
  });
  const clients = {
    s3: service('s3', 'S3Client', 's3'),
    sts: service('sts', 'STSClient', 'sts'),
    ddb: service('ddb', 'DynamoDBClient', 'dynamodb'),
    secrets: service('secrets', 'SecretsManagerClient', 'secretsmanager'),
    metrics: service('metrics', 'CloudWatchClient', 'monitoring'),
  };
  const methods = {
    s3: ['GetBucketLocation','GetPublicAccessBlock','GetBucketPolicyStatus','GetBucketPolicy',
      'GetBucketAcl','GetBucketOwnershipControls','GetBucketVersioning','GetObjectLockConfiguration',
      'GetBucketEncryption','GetBucketLifecycleConfiguration','ListObjectVersions','HeadObject','GetObject','PutObject'],
    sts: ['GetCallerIdentity'], ddb: ['GetItem','PutItem','UpdateItem'],
    secrets: ['GetSecretValue'], metrics: ['PutMetricData'],
  };
  const ops = {};
  for (const [name, commands] of Object.entries(methods)) for (const command of commands) {
    ops[command[0].toLowerCase() + command.slice(1)] = (input, options={}) =>
      clients[name].send(new modules[name][command + 'Command'](input), {
        abortSignal: options.abortSignal ? AbortSignal.any([options.abortSignal,AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      });
  }
  return Object.freeze(ops);
}
module.exports = {createAwsRuntime};
