// Controlled security tests against OUR OWN deployed application.
// Covers what the brief requires: unauthenticated access, unauthorized role, invalid input,
// ownership/access checks and a secret-exposure review, plus brute force, file upload,
// token forgery, internal-endpoint exposure, security headers and rate limiting.
// Results are written to evidence/security-tests.md for the report.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { API, call, recruiter, newCandidate, newStaff, newPublishedJob, recorder, brief, uid, strongPassword } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const jwt = createRequire(path.join(ROOT, 'services', 'jobs-service', 'package.json'))('jsonwebtoken');
const rec = recorder('security-tests.md', 'Security test table (automated)');
// AWS CLI for the Floci checks (adds the default Windows install folder to PATH)
const AWS_ENV = { ...process.env, AWS_PROFILE: 'floci', AWS_PAGER: '', PATH: [process.env.PATH, String.raw`C:\Program Files\Amazon\AWSCLIV2`].join(path.delimiter) };

let R; let hmA; let hmB; let job; let candA; let candB; let appA;

before(async () => {
  R = await recruiter();
  hmA = await newStaff(R.token, 'hiring_manager');
  hmB = await newStaff(R.token, 'hiring_manager');
  job = await newPublishedJob(R.token, hmA.user.userId);
  candA = await newCandidate('Alice Owner');
  candB = await newCandidate('Bob Other');
  appA = (await call('POST', '/api/applications', { token: candA.token, body: { jobId: job.jobId, source: 'linkedin' } })).data.application;
});
after(() => rec.write());

async function check(id, owner, scenario, expected, fn) {
  let result = { pass: false, actual: 'not run', evidence: '' };
  try { result = await fn(); } catch (err) { result = { pass: false, actual: `error: ${err.message}`, evidence: '' }; }
  rec.add({ id, owner, scenario, expected, ...result });
  assert.ok(result.pass, `${id} ${scenario}: ${result.actual}`);
}

test('SEC-01 unauthenticated access to a protected route is refused', () => check('SEC-01', 'Laila', 'GET /api/applications/me with NO token', '401 UNAUTHENTICATED', async () => {
  const r = await call('GET', '/api/applications/me');
  return { pass: r.status === 401, actual: `${r.status}`, evidence: brief(r) };
}));

test('SEC-02 forged / tampered JWT is refused', () => check('SEC-02', 'Marwan', 'Token signed with an attacker key claiming role=recruiter, and an alg=none token', '401 for both', async () => {
  const forged = jwt.sign({ role: 'recruiter', email: 'x@x.x', name: 'Mallory' }, 'attacker-guess', { algorithm: 'HS256', subject: candA.user.userId, issuer: 'ats-auth', audience: 'ats-web', expiresIn: '1h' });
  const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: candA.user.userId, role: 'recruiter', aud: 'ats-web', iss: 'ats-auth' })).toString('base64url')}.`;
  const r1 = await call('POST', '/api/jobs', { token: forged, body: {} });
  const r2 = await call('GET', '/api/auth/staff', { token: none });
  return { pass: r1.status === 401 && r2.status === 401, actual: `${r1.status} / ${r2.status}`, evidence: `${brief(r1)} | ${brief(r2)}` };
}));

test('SEC-03 expired token is refused', () => check('SEC-03', 'Marwan', 'Correctly-shaped token whose exp is in the past', '401 UNAUTHENTICATED', async () => {
  const [, payload] = R.token.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  // Signed with the REAL key (read from Floci's Secrets Manager, test environment only) so the
  // ONLY thing wrong with it is the expiry time.
  const { jwtSecret } = JSON.parse(execSync('aws secretsmanager get-secret-value --secret-id ats/auth --query SecretString --output text', { env: AWS_ENV }).toString());
  const { iat, exp, ...rest } = claims;
  const expired = jwt.sign({ ...rest, iat: 1700000000, exp: 1700003600 }, jwtSecret, { algorithm: 'HS256' });
  const r = await call('GET', '/api/auth/me', { token: expired });
  return { pass: r.status === 401 && /expired/i.test(r.data.error.message), actual: `${r.status} "${r.data.error.message}"`, evidence: brief(r) };
}));

test('SEC-04 candidate cannot use recruiter functions (unauthorized role)', () => check('SEC-04', 'Marwan', 'Candidate token: POST /api/jobs and GET /api/auth/staff', '403 FORBIDDEN', async () => {
  const r1 = await call('POST', '/api/jobs', { token: candA.token, body: { title: 'Hack' } });
  const r2 = await call('GET', '/api/auth/staff', { token: candA.token });
  return { pass: r1.status === 403 && r2.status === 403, actual: `${r1.status} / ${r2.status}`, evidence: `${brief(r1)} | ${brief(r2)}` };
}));

test('SEC-05 candidate cannot move pipeline stages (unauthorized role)', () => check('SEC-05', 'May', 'Candidate token: PATCH /api/pipeline/applications/:own-id/stage to "offer"', '403 FORBIDDEN', async () => {
  const r = await call('PATCH', `/api/pipeline/applications/${appA.applicationId}/stage`, { token: candA.token, body: { toStage: 'offer' } });
  return { pass: r.status === 403, actual: `${r.status}`, evidence: brief(r) };
}));

test('SEC-06 hiring manager cannot move stages (recruiter-only action)', () => check('SEC-06', 'May', 'Assigned hiring manager token: PATCH stage', '403 FORBIDDEN', async () => {
  const r = await call('PATCH', `/api/pipeline/applications/${appA.applicationId}/stage`, { token: hmA.token, body: { toStage: 'screening' } });
  return { pass: r.status === 403, actual: `${r.status}`, evidence: brief(r) };
}));

test('SEC-07 IDOR: candidate cannot read or withdraw another candidate\'s application', () => check('SEC-07', 'Laila', 'Candidate B uses candidate A\'s applicationId: GET and PATCH /withdraw', '403 FORBIDDEN for both, A\'s application unchanged', async () => {
  const r1 = await call('GET', `/api/applications/${appA.applicationId}`, { token: candB.token });
  const r2 = await call('PATCH', `/api/applications/${appA.applicationId}/withdraw`, { token: candB.token, body: {} });
  const still = await call('GET', `/api/applications/${appA.applicationId}`, { token: candA.token });
  return { pass: r1.status === 403 && r2.status === 403 && still.data.application.currentStage === 'applied', actual: `${r1.status} / ${r2.status}, stage=${still.data.application.currentStage}`, evidence: `${brief(r1)} | ${brief(r2)}` };
}));

test('SEC-08 IDOR: candidate cannot download another candidate\'s CV', () => check('SEC-08', 'Laila', 'Candidate B: GET /api/candidates/:A/cv', '403 FORBIDDEN (role check)', async () => {
  const r = await call('GET', `/api/candidates/${candA.user.userId}/cv`, { token: candB.token });
  return { pass: r.status === 403, actual: `${r.status}`, evidence: brief(r) };
}));

test('SEC-09 hiring manager scope: other manager\'s job and non-shortlisted candidates are hidden', () => check('SEC-09', 'May', 'HM-B opens board of HM-A\'s job; HM-A opens an application still at "applied"', '403 for both', async () => {
  const r1 = await call('GET', `/api/pipeline/jobs/${job.jobId}/board`, { token: hmB.token });
  const r2 = await call('GET', `/api/pipeline/applications/${appA.applicationId}/history`, { token: hmA.token });
  const r3 = await call('GET', `/api/candidates/${candA.user.userId}/cv`, { token: hmA.token });
  return { pass: r1.status === 403 && r2.status === 403 && r3.status === 403, actual: `${r1.status} / ${r2.status} / CV ${r3.status}`, evidence: `${brief(r1)} | ${brief(r2)}` };
}));

test('SEC-10 invalid input is rejected with field details', () => check('SEC-10', 'Marwan', 'POST /api/jobs with short title, bad type, negative openings, unknown field', '400 VALIDATION_ERROR listing every field', async () => {
  const r = await call('POST', '/api/jobs', { token: R.token, body: { title: 'x', employmentType: 'slave', openings: -3, departmentId: 'not-a-uuid', isAdmin: true } });
  const fields = (r.data?.error?.details || []).map((d) => d.field);
  return { pass: r.status === 400 && ['title', 'employmentType', 'openings', 'departmentId', 'isAdmin'].every((f) => fields.includes(f)), actual: `${r.status} fields=${fields.join(',')}`, evidence: brief(r) };
}));

test('SEC-11 mass assignment: self-registration cannot choose a privileged role', () => check('SEC-11', 'Marwan', 'POST /api/auth/register with "role":"recruiter"', '400 (role is not an allowed field); no recruiter created', async () => {
  const r = await call('POST', '/api/auth/register', { body: { name: 'Eve', email: `eve.${uid()}@ats-test.test`, password: strongPassword(), role: 'recruiter' } });
  return { pass: r.status === 400 && JSON.stringify(r.data).includes('"role"'), actual: `${r.status}`, evidence: brief(r) };
}));

test('SEC-12 malicious and oversized CV uploads are rejected', () => check('SEC-12', 'Laila', 'Upload an EXE renamed to cv.pdf; upload a 2.5 MB PDF; upload .exe name', '415 / 413 / 400', async () => {
  const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200)]).toString('base64');
  const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(2.5 * 1024 * 1024)]).toString('base64');
  const r1 = await call('PUT', '/api/candidates/me/cv', { token: candB.token, body: { fileName: 'cv.pdf', contentType: 'application/pdf', contentBase64: exe } });
  const r2 = await call('PUT', '/api/candidates/me/cv', { token: candB.token, body: { fileName: 'big.pdf', contentType: 'application/pdf', contentBase64: big } });
  const r3 = await call('PUT', '/api/candidates/me/cv', { token: candB.token, body: { fileName: 'virus.exe', contentType: 'application/octet-stream', contentBase64: exe } });
  return { pass: r1.status === 415 && [413, 400].includes(r2.status) && r3.status === 400, actual: `${r1.status} / ${r2.status} / ${r3.status}`, evidence: `${brief(r1)} | ${brief(r2)}` };
}));

test('SEC-13 brute force: account locks after 5 wrong passwords', () => check('SEC-13', 'Marwan', '5 wrong passwords, then the CORRECT password', '401 x5, then 423 ACCOUNT_LOCKED even with the right password', async () => {
  const victim = await newCandidate('Lockout Victim', { withProfile: false, withCv: false });
  const codes = [];
  for (let i = 0; i < 5; i += 1) codes.push((await call('POST', '/api/auth/login', { body: { email: victim.email, password: 'Wrong-pass-1' } })).status);
  const final = await call('POST', '/api/auth/login', { body: { email: victim.email, password: victim.password } });
  return { pass: codes.every((c) => c === 401) && final.status === 423, actual: `${codes.join(',')} then ${final.status}`, evidence: brief(final) };
}));

test('SEC-14 login errors do not reveal which emails exist', () => check('SEC-14', 'Marwan', 'Wrong password for a real email vs a non-existent email', 'Same 401 status and same message', async () => {
  const fresh = await newCandidate('Enum Test', { withProfile: false, withCv: false });
  const r1 = await call('POST', '/api/auth/login', { body: { email: fresh.email, password: 'Wrong-pass-1' } });
  const r2 = await call('POST', '/api/auth/login', { body: { email: `nobody.${uid()}@ats-test.test`, password: 'Wrong-pass-1' } });
  return { pass: r1.status === 401 && r2.status === 401 && r1.data.error.message === r2.data.error.message, actual: `${r1.status} "${r1.data.error.message}" / ${r2.status} "${r2.data.error.message}"`, evidence: brief(r1) };
}));

test('SEC-15 internal service endpoints are not reachable from the internet', () => check('SEC-15', 'Marwan', 'Call /api/internal/jobs/:id through API Gateway (with and without a user token)', '404 (no route in API Gateway)', async () => {
  const r1 = await call('GET', `/api/internal/jobs/${job.jobId}`);
  const r2 = await call('POST', `/api/internal/jobs/${job.jobId}/hires`, { token: R.token });
  return { pass: r1.status === 404 && r2.status === 404, actual: `${r1.status} / ${r2.status}`, evidence: `${brief(r1)}` };
}));

test('SEC-16 security headers and CORS allow-list', () => check('SEC-16', 'Marwan', 'Response headers on /api/jobs; CORS request from https://evil.example', 'nosniff, HSTS, frame-ancestors; no CORS allow for evil origin', async () => {
  const r = await call('GET', '/api/jobs?limit=1');
  const evil = await call('GET', '/api/jobs?limit=1', { headers: { origin: 'https://evil.example' } });
  const good = await call('GET', '/api/jobs?limit=1', { headers: { origin: 'http://localhost:4566' } });
  const h = (k) => r.headers.get(k) || '';
  const pass = h('x-content-type-options') === 'nosniff' && h('strict-transport-security').includes('max-age') && h('content-security-policy').includes("frame-ancestors 'none'")
    && !evil.headers.get('access-control-allow-origin') && good.headers.get('access-control-allow-origin') === 'http://localhost:4566';
  return { pass, actual: `nosniff=${h('x-content-type-options')} hsts=${Boolean(h('strict-transport-security'))} evilACAO=${evil.headers.get('access-control-allow-origin')} goodACAO=${good.headers.get('access-control-allow-origin')}`, evidence: `x-powered-by=${r.headers.get('x-powered-by')}` };
}));

test('SEC-17 rate limiting on the auth endpoints', () => check('SEC-17', 'Marwan', '30 rapid login attempts from one client', 'Some requests answered 429 with Retry-After', async () => {
  const statuses = [];
  let retryAfter = null;
  for (let i = 0; i < 30; i += 1) {
    const r = await call('POST', '/api/auth/login', { body: { email: `flood.${uid()}@ats-test.test`, password: 'Wrong-pass-1' }, raw: true });
    statuses.push(r.status);
    if (r.status === 429) { retryAfter = r.headers.get('retry-after'); break; }
  }
  return { pass: statuses.includes(429) && Boolean(retryAfter), actual: `429 after ${statuses.length} requests, Retry-After=${retryAfter}s`, evidence: statuses.join(',') };
}));

test('SEC-18 secret exposure review: repository, git history, Lambda config, API responses', () => check('SEC-18', 'All', 'Scan files + git history for keys/passwords; inspect Lambda env vars; check user JSON for passwordHash', 'No secrets found anywhere', async () => {
  const patterns = /(AKIA[0-9A-Z]{16}|xkeysib-[a-z0-9-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY|postgres(?:ql)?:\/\/[^:\s]+:(?!\$\{)[^@\s]{6,}@|"jwtSecret"\s*:\s*"[A-Za-z0-9_-]{20,}")/;
  const files = execSync('git ls-files', { cwd: ROOT }).toString().split('\n').filter(Boolean);
  const fs = await import('node:fs');
  const hits = files.filter((f) => !f.endsWith('.zip') && fs.existsSync(path.join(ROOT, f)) && patterns.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  let historyHits = '';
  try { historyHits = execSync('git log -p --all', { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }).toString().split('\n').filter((l) => l.startsWith('+') && patterns.test(l)).join('\n'); } catch { historyHits = ''; }
  const ignored = execSync('git check-ignore .env infra/.secrets.local infra/demo-accounts.local.json', { cwd: ROOT }).toString().trim().split('\n').length === 3;
  const env = process.env.API_URL ? '' : execSync('aws lambda get-function-configuration --function-name ats-jobs-service --query Environment.Variables --output json', { env: AWS_ENV }).toString();
  const envHasSecret = /secret|password|apikey|databaseurl/i.test(Object.keys(env ? JSON.parse(env) : {}).join(' ')) || patterns.test(env);
  const me = await call('GET', '/api/auth/me', { token: R.token });
  const leak = JSON.stringify(me.data).includes('passwordHash');
  const pass = hits.length === 0 && !historyHits && ignored && !envHasSecret && !leak;
  return { pass, actual: `fileHits=${hits.length} historyHits=${historyHits ? 'yes' : 0} secretFilesIgnored=${ignored} lambdaEnvSecrets=${envHasSecret} passwordHashInApi=${leak}`, evidence: `${files.length} tracked files scanned; Lambda env keys: ${env ? Object.keys(JSON.parse(env)).join(',') : 'n/a'}` };
}));
