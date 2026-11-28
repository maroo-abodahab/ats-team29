// Deletes ALL application data on the LOCAL Floci deployment (tables stay, data goes):
//   node scripts/reset-data.js --yes
// Used to start a demo from a clean state. Refuses to run against real AWS.
const fs = require('fs');
const path = require('path');

process.env.AWS_PROFILE = process.env.AWS_PROFILE || 'floci';
const jobsDir = path.join(__dirname, '..', 'services', 'jobs-service');
const req = (m) => require(require.resolve(m, { paths: [jobsDir, path.join(__dirname, '..', 'services', 'candidates-service')] }));
const { DynamoDBClient, DescribeTableCommand } = req('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, ScanCommand, BatchWriteCommand } = req('@aws-sdk/lib-dynamodb');
const { S3Client, ListObjectVersionsCommand, DeleteObjectsCommand } = req('@aws-sdk/client-s3');
const { SecretsManagerClient, GetSecretValueCommand } = req('@aws-sdk/client-secrets-manager');
const { Client } = req('pg');

if (!process.argv.includes('--yes')) { console.log('This deletes all local ATS data. Run with --yes to confirm.'); process.exit(0); }
if (process.env.AWS_PROFILE !== 'floci') { console.log('Refusing: only for the local Floci deployment.'); process.exit(1); }

const raw = new DynamoDBClient({ region: 'us-east-1' });
const ddb = DynamoDBDocumentClient.from(raw);
const TABLES = ['AtsUsers', 'AtsCandidates', 'AtsApplications', 'AtsStageHistory', 'AtsReviews', 'AtsInterviews', 'AtsNotifications'];

async function clearTable(name) {
  const { Table } = await raw.send(new DescribeTableCommand({ TableName: name }));
  const keys = Table.KeySchema.map((k) => k.AttributeName);
  let n = 0; let start;
  do {
    const out = await ddb.send(new ScanCommand({ TableName: name, ExclusiveStartKey: start, ProjectionExpression: keys.map((_, i) => `#k${i}`).join(','), ExpressionAttributeNames: Object.fromEntries(keys.map((k, i) => [`#k${i}`, k])) }));
    for (let i = 0; i < out.Items.length; i += 25) {
      const batch = out.Items.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } }));
      await ddb.send(new BatchWriteCommand({ RequestItems: { [name]: batch } }));
      n += batch.length;
    }
    start = out.LastEvaluatedKey;
  } while (start);
  console.log(`  ${name}: deleted ${n} items`);
}

(async () => {
  for (const t of TABLES) await clearTable(t);

  const s3 = new S3Client({ region: 'us-east-1', forcePathStyle: true });
  const Bucket = 'ats-cv-bucket-local';
  const versions = await s3.send(new ListObjectVersionsCommand({ Bucket }));
  const objects = [...(versions.Versions || []), ...(versions.DeleteMarkers || [])].map((v) => ({ Key: v.Key, VersionId: v.VersionId }));
  if (objects.length) await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: objects } }));
  console.log(`  ${Bucket}: deleted ${objects.length} object versions`);

  const sm = new SecretsManagerClient({ region: 'us-east-1' });
  const { databaseUrl } = JSON.parse((await sm.send(new GetSecretValueCommand({ SecretId: 'ats/jobs-db' }))).SecretString);
  const url = new URL(databaseUrl);
  if (url.hostname === 'ats-postgres') { url.hostname = 'localhost'; url.port = '15432'; }
  const tls = url.hostname.endsWith('neon.tech');
  const pg = new Client({ connectionString: url.toString(), ssl: tls ? { rejectUnauthorized: true } : false });
  await pg.connect();
  await pg.query('TRUNCATE analytics_snapshots, job_events, jobs, departments RESTART IDENTITY CASCADE');
  await pg.end();
  console.log(`  jobs database (${tls ? 'Neon' : 'local Postgres'}): truncated`);

  const accounts = path.join(__dirname, '..', 'infra', 'demo-accounts.local.json');
  if (fs.existsSync(accounts)) fs.unlinkSync(accounts);
  console.log('Done. Run: node scripts/seed.js');
})().catch((err) => { console.error('Reset failed:', err.message); process.exit(1); });
