'use strict';

// These are local policy/structure tests, not provider acceptance. They check
// that a reviewed packet cannot silently gain deletion, public serving,
// production restoration, unattended activation or message-sending privileges.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const template = JSON.parse(fs.readFileSync(path.join(__dirname, '../ops/photo-backup/cloudformation.json'), 'utf8'));
const resources = template.Resources;
const account = '123456789012';
const bucket = 'rack-relic-synthetic-archive';
const bucketArn = `arn:aws:s3:::${bucket}`;
const roleArn = `arn:aws:iam::${account}:role/reviewed-photo-worker`;
const roleId = 'AROAABCDEFGHIJKLMNOPQ';
const tableArn = `arn:aws:dynamodb:us-west-2:${account}:table/photo-backup-jobs`;
const defaults = Object.fromEntries(Object.entries(template.Parameters).map(([key, value]) => [key, value.Default]));
const supplied = {
  ExpectedAccountId: account,
  ArtifactBucket: 'reviewed-private-artifacts',
  ArtifactKey: 'photo-backup/reviewed-package.zip',
  HmacSecretArn: `arn:aws:secretsmanager:us-west-2:${account}:secret:rr-manifest-HMAC-ABC123`
};
const refs = {
  'AWS::AccountId': account, 'AWS::Region': 'us-west-2', 'AWS::Partition': 'aws',
  'AWS::StackName': 'reviewed-backup', 'AWS::NoValue': undefined,
  ArchiveBucket: bucket, JobTable: 'photo-backup-jobs',
  WorkerFunction: 'photo-worker', MonitorFunction: 'photo-monitor',
  ScheduleGroup: 'reviewed-backup-photo-backup'
};
const attributes = {
  'ArchiveBucket.Arn': bucketArn,
  'JobTable.Arn': tableArn,
  'WorkerRole.Arn': roleArn,
  'WorkerRole.RoleId': roleId,
  'MonitorRole.Arn': `arn:aws:iam::${account}:role/reviewed-photo-monitor`,
  'WorkerLogGroup.Arn': `arn:aws:logs:us-west-2:${account}:log-group:worker:*`,
  'MonitorLogGroup.Arn': `arn:aws:logs:us-west-2:${account}:log-group:monitor:*`,
  'WorkerFunction.Arn': `arn:aws:lambda:us-west-2:${account}:function:photo-worker`,
  'MonitorFunction.Arn': `arn:aws:lambda:us-west-2:${account}:function:photo-monitor`,
  'ScheduleGroup.Arn': `arn:aws:scheduler:us-west-2:${account}:schedule-group/reviewed-backup-photo-backup`
};

function resolve(value, parameters = {}, pseudo = {}) {
  const params = {...defaults, ...supplied, ...parameters};
  const knownRefs = {...refs, ...pseudo, ...params};
  if (Array.isArray(value)) return value.map(item => resolve(item, parameters, pseudo)).filter(item => item !== undefined);
  if (!value || typeof value !== 'object') return value;
  if ('Ref' in value) return knownRefs[value.Ref];
  if ('Fn::GetAtt' in value) return attributes[value['Fn::GetAtt'].join('.')];
  if ('Condition' in value && Object.keys(value).length === 1) return resolve(template.Conditions[value.Condition], parameters, pseudo);
  if ('Fn::Equals' in value) {
    const [a, b] = resolve(value['Fn::Equals'], parameters, pseudo);
    return a === b;
  }
  if ('Fn::Not' in value) return !resolve(value['Fn::Not'][0], parameters, pseudo);
  if ('Fn::And' in value) return value['Fn::And'].every(item => resolve(item, parameters, pseudo));
  if ('Fn::Or' in value) return value['Fn::Or'].some(item => resolve(item, parameters, pseudo));
  if ('Fn::If' in value) {
    const [name, yes, no] = value['Fn::If'];
    return resolve(resolve(template.Conditions[name], parameters, pseudo) ? yes : no, parameters, pseudo);
  }
  if ('Fn::Sub' in value) return value['Fn::Sub'].replace(/\$\{([^}]+)\}/g, (_, key) => attributes[key] ?? knownRefs[key]);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item, parameters, pseudo)]).filter(([, item]) => item !== undefined));
}

function rulesPass(parameters = {}, pseudo = {}) {
  return Object.values(template.Rules).every(rule => {
    if (rule.RuleCondition && !resolve(rule.RuleCondition, parameters, pseudo)) return true;
    return rule.Assertions.every(assertion => resolve(assertion.Assert, parameters, pseudo));
  });
}

const list = value => Array.isArray(value) ? value : [value];
function wildcard(pattern, value) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(value);
}
function conditionMatches(condition = {}, context = {}) {
  return Object.entries(condition).every(([operator, entries]) => Object.entries(entries).every(([key, expected]) => {
    const actual = context[key];
    if (operator === 'Null') return (actual === undefined) === (String(expected) === 'true');
    if (operator === 'Bool') return actual !== undefined && String(actual) === String(expected);
    if (operator === 'StringEquals' || operator === 'ArnEquals') return actual !== undefined && list(expected).some(value => String(value) === String(actual));
    if (operator === 'StringNotEquals') return actual === undefined || list(expected).every(value => String(value) !== String(actual));
    if (operator === 'StringLike') return actual !== undefined && list(expected).some(value => wildcard(value, actual));
    if (operator === 'ForAllValues:StringEquals') return actual !== undefined && list(actual).every(value => list(expected).includes(value));
    if (actual === undefined) return false;
    if (operator === 'NumericLessThan') return Number(actual) < Number(expected);
    if (operator === 'NumericGreaterThan') return Number(actual) > Number(expected);
    if (operator === 'NumericLessThanEquals') return Number(actual) <= Number(expected);
    if (operator === 'NumericGreaterThanEquals') return Number(actual) >= Number(expected);
    throw new Error(`Unsupported local policy-test operator: ${operator}`);
  }));
}
function statementMatches(statement, action, resource, context) {
  return list(statement.Action).some(value => wildcard(value, action)) &&
    list(statement.Resource).some(value => wildcard(value, resource)) && conditionMatches(statement.Condition, context);
}
function roleStatements(role, parameters = {}) {
  return resolve(resources[role].Properties.Policies, parameters).flatMap(policy => policy.PolicyDocument.Statement);
}
function allowed(role, action, resource, context = {}, parameters = {}) {
  const statements = roleStatements(role, parameters);
  const matches = statements.filter(statement => statementMatches(statement, action, resource, context));
  return matches.some(statement => statement.Effect === 'Allow') && !matches.some(statement => statement.Effect === 'Deny');
}
const bucketStatements = resolve(resources.ArchiveBucketPolicy.Properties.PolicyDocument.Statement);
const validPut = {
  'aws:SecureTransport': true,
  's3:if-none-match': '*',
  's3:object-lock-mode': 'COMPLIANCE',
  's3:object-lock-retain-until-date': '2026-12-20T05:00:00Z',
  's3:object-lock-remaining-retention-days': 8.003,
  's3:x-amz-server-side-encryption': 'AES256'
};
function bucketDenies(action, context = validPut) {
  return bucketStatements.some(statement => statement.Effect === 'Deny' && statementMatches(statement, action, `${bucketArn}/snapshots/example/object`, context));
}

test('default deployment stays synthetic, unscheduled and blocked on independent policy and role review', () => {
  assert.equal(resolve(resources.WorkerSchedule.Properties.State), 'DISABLED');
  assert.equal(resolve(resources.MonitorSchedule.Properties.State), 'DISABLED');
  const env = resolve(resources.WorkerFunction.Properties.Environment.Variables);
  assert.equal(env.WORKER_MODE, 'synthetic');
  assert.equal(env.PRODUCTION_WRITES_ENABLED, 'false');
  assert.equal(env.APPROVED_BUCKET_POLICY_SHA256, '');
  assert.equal(env.EXPECTED_WORKER_ROLE_ID, '');
  assert.equal(env.EXPECTED_WORKER_ROLE_ARN, roleArn);
  assert.equal(resources.WorkerFunction.Properties.ReservedConcurrentExecutions, 1);
  assert.equal(resources.WorkerInvokeConfig.Properties.MaximumRetryAttempts, 0);
});

test('account and region mismatch fail validation, and unattended operation needs monitoring and reviewed pins', () => {
  assert.equal(rulesPass(), true);
  assert.equal(rulesPass({}, {'AWS::AccountId': '999999999999'}), false);
  assert.equal(rulesPass({}, {'AWS::Region': 'us-east-1'}), false);
  assert.equal(rulesPass({EnableDailySchedule: 'true'}), false);
  const activate = {EnableDailySchedule: 'true', EnableMonitorSchedule: 'true', ApprovedBucketPolicySha256: 'a'.repeat(64), ExpectedWorkerRoleId: roleId};
  assert.equal(rulesPass(activate), true);
  assert.equal(rulesPass({...activate, EnableCloudWatchAlarms: 'false'}), false);
  assert.equal(rulesPass({SourceSecretArn: supplied.HmacSecretArn}), false);
});

test('archive has private owner-only access, real COMPLIANCE retention and encrypted versioned objects', () => {
  const resource = resources.ArchiveBucket;
  const p = resolve(resource.Properties);
  assert.equal(resource.DeletionPolicy, 'Retain');
  assert.equal(resource.UpdateReplacePolicy, 'Retain');
  assert.deepEqual(Object.values(p.PublicAccessBlockConfiguration), [true, true, true, true]);
  assert.deepEqual(p.OwnershipControls.Rules, [{ObjectOwnership: 'BucketOwnerEnforced'}]);
  assert.equal(p.VersioningConfiguration.Status, 'Enabled');
  assert.equal(p.ObjectLockEnabled, true);
  assert.deepEqual(p.ObjectLockConfiguration.Rule.DefaultRetention, {Mode: 'COMPLIANCE', Days: 8});
  assert.equal(p.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm, 'AES256');
  assert.equal(p.WebsiteConfiguration, undefined);
  assert.equal(p.AccessControl, undefined);
});

test('bucket rejects deletes, nonconditional writes, weak retention and destructive encryption choices', () => {
  assert.equal(bucketDenies('s3:PutObject'), false);
  for (const action of ['s3:DeleteObject', 's3:DeleteObjectVersion']) assert.equal(bucketDenies(action), true);
  for (const key of ['s3:if-none-match', 's3:object-lock-mode', 's3:object-lock-retain-until-date', 's3:x-amz-server-side-encryption']) {
    const missing = {...validPut}; delete missing[key];
    assert.equal(bucketDenies('s3:PutObject', missing), true, key);
  }
  for (const patch of [
    {'s3:if-none-match': 'some-etag'}, {'s3:object-lock-mode': 'GOVERNANCE'},
    {'s3:object-lock-remaining-retention-days': 6.9}, {'s3:object-lock-remaining-retention-days': 10},
    {'s3:x-amz-server-side-encryption': 'aws:kms'}, {'s3:x-amz-server-side-encryption-customer-algorithm': 'AES256'},
    {'s3:x-amz-storage-class': 'DEEP_ARCHIVE'}, {'aws:SecureTransport': false}
  ]) assert.equal(bucketDenies('s3:PutObject', {...validPut, ...patch}), true, JSON.stringify(patch));
});

test('worker permits the pinned archive operation but has no deletion, governance bypass or policy mutation authority', () => {
  const object = `${bucketArn}/snapshots/source/snapshot/objects/image`;
  assert.equal(allowed('WorkerRole', 's3:PutObject', object, validPut), true);
  assert.equal(allowed('WorkerRole', 's3:GetObjectVersion', object), true);
  assert.equal(allowed('WorkerRole', 's3:PutObject', 'arn:aws:s3:::another-bucket/snapshots/object', validPut), false);
  assert.equal(allowed('WorkerRole', 's3:PutObject', `${bucketArn}/unreviewed/object`, validPut), false);
  for (const action of ['s3:DeleteObject', 's3:DeleteObjectVersion', 's3:BypassGovernanceRetention', 's3:PutObjectAcl', 's3:PutObjectLegalHold']) {
    assert.equal(allowed('WorkerRole', action, object, validPut), false, action);
    assert.ok(roleStatements('WorkerRole').some(statement => statement.Effect === 'Deny' && statementMatches(statement, action, object, validPut)), action);
  }
  for (const action of ['s3:PutBucketPolicy', 's3:PutBucketObjectLockConfiguration', 's3:PutBucketVersioning', 's3:PutLifecycleConfiguration', 's3:PutBucketPublicAccessBlock']) {
    assert.equal(allowed('WorkerRole', action, bucketArn), false, action);
  }
  assert.equal(allowed('WorkerRole', 's3:ListBucketVersions', bucketArn, {'s3:prefix': 'snapshots/exact/key'}), true);
  assert.equal(allowed('WorkerRole', 's3:ListBucketVersions', bucketArn, {'s3:prefix': ''}), false);
});

test('durable state survives stack deletion and monitor cannot edit jobs, read images or read credentials', () => {
  const p = resources.JobTable.Properties;
  assert.equal(resources.JobTable.DeletionPolicy, 'Retain');
  assert.equal(p.DeletionProtectionEnabled, true);
  assert.equal(p.BillingMode, 'PAY_PER_REQUEST');
  assert.deepEqual(p.KeySchema, [{AttributeName: 'pk', KeyType: 'HASH'}]);
  for (const key of ['STATUS#synthetic', 'STATUS#acceptance']) assert.equal(allowed('MonitorRole', 'dynamodb:GetItem', tableArn, {'dynamodb:LeadingKeys': [key]}), true);
  assert.equal(allowed('MonitorRole', 'dynamodb:GetItem', tableArn, {'dynamodb:LeadingKeys': ['RUN#2026-12-11']}), false);
  for (const action of ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem']) assert.equal(allowed('MonitorRole', action, tableArn), false);
  assert.equal(allowed('MonitorRole', 's3:GetObject', `${bucketArn}/snapshots/object`), false);
  assert.equal(allowed('MonitorRole', 'secretsmanager:GetSecretValue', supplied.HmacSecretArn), false);
  assert.equal(allowed('WorkerRole', 'dynamodb:DeleteItem', tableArn), false);
  assert.equal(p.TimeToLiveSpecification, undefined, 'No automatic loss of durable verification receipts');
});

test('existing secrets are narrowly read with account/region guard and are never issued, rotated or written', () => {
  const context = {'aws:ResourceAccount': account, 'aws:RequestedRegion': 'us-west-2'};
  assert.equal(allowed('WorkerRole', 'secretsmanager:GetSecretValue', supplied.HmacSecretArn, context), true);
  assert.equal(allowed('WorkerRole', 'secretsmanager:GetSecretValue', supplied.HmacSecretArn, {...context, 'aws:ResourceAccount': '999999999999'}), false);
  assert.equal(allowed('WorkerRole', 'secretsmanager:GetSecretValue', supplied.HmacSecretArn, {...context, 'aws:RequestedRegion': 'us-east-1'}), false);
  for (const action of ['secretsmanager:PutSecretValue', 'secretsmanager:RotateSecret', 'secretsmanager:CreateSecret', 'iam:CreateAccessKey', 'iam:PassRole']) {
    assert.equal(allowed('WorkerRole', action, supplied.HmacSecretArn, context), false);
  }
  assert.ok(!Object.values(resources).some(resource => resource.Type === 'AWS::SecretsManager::Secret'));
});

test('scheduler can invoke only the two functions and passes only the versioned scheduled-time event', () => {
  const role = resolve(resources.SchedulerRole.Properties);
  assert.deepEqual(role.AssumeRolePolicyDocument.Statement[0].Principal, {Service: 'scheduler.amazonaws.com'});
  assert.equal(role.AssumeRolePolicyDocument.Statement[0].Condition.StringEquals['aws:SourceAccount'], account);
  assert.deepEqual(role.Policies[0].PolicyDocument.Statement[0].Action, 'lambda:InvokeFunction');
  assert.equal(role.Policies[0].PolicyDocument.Statement[0].Resource.length, 2);
  for (const name of ['WorkerSchedule', 'MonitorSchedule']) {
    const p = resources[name].Properties;
    assert.deepEqual(JSON.parse(p.Target.Input), {version: 1, scheduledTime: '<aws.scheduler.scheduled-time>'});
    assert.equal(p.Target.RetryPolicy.MaximumRetryAttempts, 0);
    assert.equal(p.ScheduleExpressionTimezone, 'America/Los_Angeles');
  }
});

test('passive failure and freshness states cannot mistake synthetic success for production or send external messages', () => {
  const alarms = Object.values(resources).filter(resource => resource.Type === 'AWS::CloudWatch::Alarm');
  assert.equal(alarms.length, 3);
  for (const alarm of alarms) {
    assert.equal(alarm.Properties.ActionsEnabled, false);
    for (const action of ['AlarmActions', 'OKActions', 'InsufficientDataActions']) assert.equal(alarm.Properties[action], undefined);
  }
  const freshness = resources.BackupStalenessAlarm.Properties;
  assert.equal(freshness.TreatMissingData, 'breaching');
  assert.equal(freshness.Threshold, 108000);
  assert.ok(freshness.Dimensions.some(item => item.Name === 'BackupMode' && item.Value === 'synthetic'));
  assert.ok(!Object.values(resources).some(resource => /AWS::(SNS|SES|Events)::/.test(resource.Type)));
  assert.equal(allowed('WorkerRole', 'cloudwatch:PutMetricData', '*', {'cloudwatch:namespace': 'RackRelic/PhotoBackup'}), true);
  assert.equal(allowed('WorkerRole', 'cloudwatch:PutMetricData', '*', {'cloudwatch:namespace': 'Unrelated/Metric'}), false);
});

test('no cold archive, paid always-on compute, networking or premature lifecycle cleanup is introduced', () => {
  assert.equal(resolve(resources.ArchiveBucket.Properties).LifecycleConfiguration, undefined);
  const enabled = resolve(resources.ArchiveBucket.Properties, {EnableLifecycleCleanup: 'true'}).LifecycleConfiguration.Rules[0];
  assert.equal(enabled.ExpirationInDays, 9);
  assert.equal(enabled.NoncurrentVersionExpiration.NoncurrentDays, 1);
  assert.equal(enabled.Transitions, undefined);
  assert.equal(resolve(resources.JobTable.Properties.PointInTimeRecoverySpecification).PointInTimeRecoveryEnabled, false);
  assert.ok(!Object.values(resources).some(resource => /AWS::(EC2|ECS|RDS|OpenSearch|ElasticLoadBalancing|KMS)::/.test(resource.Type)));
  for (const name of ['WorkerFunction', 'MonitorFunction']) {
    assert.equal(resources[name].Properties.VpcConfig, undefined);
    assert.equal(resources[name].Properties.ProvisionedConcurrencyConfig, undefined);
    assert.equal(resources[name].Properties.Runtime, 'nodejs22.x');
  }
  const env = resolve(resources.WorkerFunction.Properties.Environment.Variables);
  assert.equal(Number(env.MAX_OBJECTS), 500);
  assert.equal(Number(env.MAX_TOTAL_BYTES), 268435456);
  assert.equal(Number(env.MAX_IMAGE_BYTES), 2097152);
  assert.equal(Number(env.RUN_DEADLINE_MS), 60000);
});

test('template contains the exact mandatory deny conditions inspected by the S3 transport', () => {
  const {requiredArchiveDenyPolicy} = require('../ops/photo-backup/s3-archive.cjs');
  for (const required of requiredArchiveDenyPolicy(bucket).Statement) {
    assert.ok(bucketStatements.some(statement => statement.Effect === 'Deny' && statement.Principal === '*' &&
      statement.Resource === required.Resource && list(required.Action).every(action => list(statement.Action).includes(action)) &&
      JSON.stringify(statement.Condition || {}) === JSON.stringify(required.Condition || {})), required.Sid);
  }
});

test('all intrinsic references resolve to declared parameters/resources or AWS pseudo values', () => {
  const known = new Set([...Object.keys(template.Parameters), ...Object.keys(resources)]);
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (value.Ref) assert.ok(value.Ref.startsWith('AWS::') || known.has(value.Ref), value.Ref);
    if (value['Fn::GetAtt']) assert.ok(resources[value['Fn::GetAtt'][0]], value['Fn::GetAtt'][0]);
    if (value['Fn::If']) assert.ok(template.Conditions[value['Fn::If'][0]], value['Fn::If'][0]);
    for (const child of Object.values(value)) visit(child);
  }
  visit(template);
});
