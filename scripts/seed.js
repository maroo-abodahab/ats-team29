// Demo data for the ATS (run after infra/setup-floci.sh):
//   node scripts/seed.js            -> create accounts + demo data (skips if already seeded)
//   node scripts/seed.js --force    -> add another round of demo data
//
// 1. Bootstraps the FIRST recruiter directly in DynamoDB (there is no public way to create
//    staff: only a recruiter can create staff, so someone has to be first).
// 2. Everything else goes through the real API, exactly like the browser would.
// 3. Moves some demo timestamps into the past so the analytics (time-to-hire etc.) show
//    realistic numbers instead of "0 days". Only seeded demo records are changed.
//
// Demo passwords are random and saved to infra/demo-accounts.local.json (git-ignored).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

process.env.AWS_PROFILE = process.env.AWS_PROFILE || 'floci';
const jobsDir = path.join(__dirname, '..', 'services', 'jobs-service');
const req = (m) => require(require.resolve(m, { paths: [jobsDir] }));
const bcrypt = req('bcryptjs');
const { DynamoDBClient } = req('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand, TransactWriteCommand } = req('@aws-sdk/lib-dynamodb');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));
const ACCOUNTS_FILE = path.join(__dirname, '..', 'infra', 'demo-accounts.local.json');
const FORCE = process.argv.includes('--force');

function apiRoot() {
  const cfg = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'config.js'), 'utf8');
  const m = cfg.match(/const FLOCI_API = '([^']+)'/);
  if (process.env.API_URL) return process.env.API_URL;
  if (!m || m[1].includes('YOUR-')) throw new Error('API URL unknown: run infra/services/60-frontend.sh or set API_URL');
  return m[1];
}
const API = apiRoot();
const pw = () => `Demo-${crypto.randomBytes(6).toString('base64url')}9`;

async function call(method, url, { token, body } = {}) {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  if (res.status === 429) { // rate limited: wait as the server asks, then retry
    const wait = Number(res.headers.get('retry-after') || 10);
    process.stdout.write(`  (rate limited, waiting ${wait}s) `);
    await new Promise((r) => setTimeout(r, (wait + 1) * 1000));
    return call(method, url, { token, body });
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, data };
}
async function must(method, url, opts, okStatuses = [200, 201]) {
  const r = await call(method, url, opts);
  if (!okStatuses.includes(r.status)) throw new Error(`${method} ${url} -> ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}

async function bootstrapRecruiter(account) {
  const existing = await ddb.send(new QueryCommand({ TableName: 'AtsUsers', IndexName: 'email-index', KeyConditionExpression: 'email = :e', ExpressionAttributeValues: { ':e': account.email } }));
  if ((existing.Items || []).some((i) => i.type === 'user')) return;
  const userId = crypto.randomUUID();
  await ddb.send(new TransactWriteCommand({
    TransactItems: [
      { Put: { TableName: 'AtsUsers', Item: { userId: `EMAIL#${account.email}`, type: 'email-lock', owner: userId }, ConditionExpression: 'attribute_not_exists(userId)' } },
      { Put: { TableName: 'AtsUsers', Item: { userId, type: 'user', name: account.name, email: account.email, passwordHash: await bcrypt.hash(account.password, 10), role: 'recruiter', active: true, failedLogins: 0, createdBy: 'bootstrap-seed', createdAt: new Date().toISOString() } } }
    ]
  }));
  console.log(`bootstrapped first recruiter ${account.email}`);
}

const login = async (a) => (await must('POST', '/api/auth/login', { body: { email: a.email, password: a.password } })).token;

const tinyPdf = (name) => Buffer.from(`%PDF-1.4\n1 0 obj << /Title (${name} CV) >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`).toString('base64');

async function shiftApplication(applicationId, daysAgo, hiredDaysAgo) {
  const submittedAt = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const sets = ['submittedAt = :s'];
  const values = { ':s': submittedAt };
  if (hiredDaysAgo !== undefined) { sets.push('hiredAt = :h'); values[':h'] = new Date(Date.now() - hiredDaysAgo * 86_400_000).toISOString(); }
  await ddb.send(new UpdateCommand({ TableName: 'AtsApplications', Key: { applicationId }, UpdateExpression: `SET ${sets.join(', ')}`, ExpressionAttributeValues: values }));
  // spread the stage history evenly between submission and now/hire
  const hist = await ddb.send(new QueryCommand({ TableName: 'AtsStageHistory', KeyConditionExpression: 'applicationId = :a', ExpressionAttributeValues: { ':a': applicationId } }));
  const items = (hist.Items || []).sort((a, b) => a.historyId.localeCompare(b.historyId));
  const end = hiredDaysAgo ?? 0;
  for (let i = 0; i < items.length; i += 1) {
    const d = daysAgo - ((daysAgo - end) * (i + 1)) / items.length;
    await ddb.send(new UpdateCommand({
      TableName: 'AtsStageHistory', Key: { applicationId, historyId: items[i].historyId },
      UpdateExpression: 'SET changedAt = :c, applicationSubmittedAt = :s',
      ExpressionAttributeValues: { ':c': new Date(Date.now() - d * 86_400_000).toISOString(), ':s': submittedAt }
    }));
  }
}

(async () => {
  let accounts = fs.existsSync(ACCOUNTS_FILE) ? JSON.parse(fs.readFileSync(ACCOUNTS_FILE, 'utf8')) : null;
  if (accounts?.seeded && !FORCE) {
    console.log('Already seeded (infra/demo-accounts.local.json). Use --force to add more demo data.');
    return;
  }
  if (!accounts) {
    accounts = {
      note: 'Demo accounts for the local Floci deployment only. Git-ignored. Never reuse these passwords.',
      recruiter: { name: 'Rana Recruiter', email: 'recruiter@ats-demo.test', password: pw() },
      recruiter2: { name: 'Omar HR', email: 'hr2@ats-demo.test', password: pw() },
      managerEng: { name: 'Hany Engineering Manager', email: 'hm.engineering@ats-demo.test', password: pw() },
      managerMkt: { name: 'Mona Marketing Manager', email: 'hm.marketing@ats-demo.test', password: pw() },
      candidates: []
    };
  }

  await bootstrapRecruiter(accounts.recruiter);
  const rec = await login(accounts.recruiter);

  for (const [key, role] of [['recruiter2', 'recruiter'], ['managerEng', 'hiring_manager'], ['managerMkt', 'hiring_manager']]) {
    const a = accounts[key];
    const r = await call('POST', '/api/auth/staff', { token: rec, body: { ...a, role } });
    if (![201, 409].includes(r.status)) throw new Error(`staff ${a.email}: ${r.status} ${JSON.stringify(r.data)}`);
  }
  const staff = (await must('GET', '/api/auth/staff', { token: rec })).items;
  const idOf = (email) => staff.find((s) => s.email === email).userId;
  const hmEng = idOf(accounts.managerEng.email);
  const hmMkt = idOf(accounts.managerMkt.email);

  // Departments
  for (const d of [['Engineering', 'Software and cloud engineering'], ['Marketing', 'Brand, digital and growth'], ['Finance', 'Accounting and financial planning']]) {
    await call('POST', '/api/departments', { token: rec, body: { name: d[0], description: d[1] } });
  }
  const depts = Object.fromEntries((await must('GET', '/api/departments')).items.map((d) => [d.name, d.departmentId]));

  // Jobs
  const in60 = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
  const jobSpecs = [
    { title: 'Backend Developer (Node.js)', departmentId: depts.Engineering, hiringManagerId: hmEng, openings: 2, location: 'Cairo (hybrid)', employmentType: 'full_time', salaryMin: 30000, salaryMax: 45000, description: 'Build and run REST APIs with Node.js and Express on AWS Lambda. You will design endpoints, write tests and work with DynamoDB and PostgreSQL.', requirements: '2+ years Node.js, REST, SQL or NoSQL, Git' },
    { title: 'Cloud Engineer', departmentId: depts.Engineering, hiringManagerId: hmEng, openings: 1, location: 'Remote (Egypt)', employmentType: 'full_time', salaryMin: 40000, salaryMax: 60000, description: 'Own our AWS infrastructure: IAM least privilege, Lambda, API Gateway, S3, CloudWatch monitoring and cost control for a growing product.', requirements: 'AWS, IAM, Linux, scripting' },
    { title: 'Digital Marketing Specialist', departmentId: depts.Marketing, hiringManagerId: hmMkt, openings: 1, location: 'Cairo', employmentType: 'full_time', salaryMin: 18000, salaryMax: 26000, description: 'Plan and run digital campaigns across LinkedIn and search, measure results and report on cost per applicant and conversion for the employer brand.', requirements: 'SEO/SEM, analytics, content' },
    { title: 'Financial Analyst Intern', departmentId: depts.Finance, openings: 1, location: 'Giza', employmentType: 'internship', closingDate: in60, description: 'Support monthly reporting and budgeting. A draft job without a hiring manager yet, so it cannot be published.' }
  ];
  const jobs = [];
  for (const spec of jobSpecs) {
    const { job } = await must('POST', '/api/jobs', { token: rec, body: spec });
    if (spec.hiringManagerId) await must('PATCH', `/api/jobs/${job.jobId}/status`, { token: rec, body: { status: 'published' } });
    jobs.push(job);
  }

  // Candidates
  const people = [
    ['Ahmed Samir', 'linkedin', ['Node.js', 'Express', 'DynamoDB']], ['Nour El-Din', 'referral', ['Node.js', 'PostgreSQL']],
    ['Salma Adel', 'careers_site', ['AWS', 'Terraform', 'Linux']], ['Youssef Kamal', 'job_board', ['JavaScript', 'React']],
    ['Mariam Fathy', 'linkedin', ['SEO', 'Google Ads']], ['Karim Hassan', 'university', ['Python', 'SQL']],
    ['Hana Mostafa', 'linkedin', ['AWS', 'Lambda', 'IAM']], ['Omar Tarek', 'careers_site', ['Node.js', 'Docker']],
    ['Laila Ibrahim', 'referral', ['Content', 'Analytics']], ['Mostafa Ali', 'job_board', ['Node.js', 'MongoDB']]
  ];
  const tag = crypto.randomBytes(3).toString('hex');
  const apps = [];
  for (let i = 0; i < people.length; i += 1) {
    const [name, source, skills] = people[i];
    const cand = { name, email: `${name.toLowerCase().replace(/[^a-z]/g, '.')}.${tag}@ats-demo.test`, password: pw() };
    const { token } = await must('POST', '/api/auth/register', { body: cand });
    accounts.candidates.push(cand);
    await must('PUT', '/api/candidates/me', { token, body: { fullName: name, phone: `+20 10 ${String(1000000 + i * 7919).slice(0, 4)} ${String(2000 + i)}`, location: 'Cairo', headline: `${skills[0]} professional`, skills, yearsExperience: 1 + (i % 6) } });
    await must('PUT', '/api/candidates/me/cv', { token, body: { fileName: `${name.replace(/\s/g, '_')}_CV.pdf`, contentType: 'application/pdf', contentBase64: tinyPdf(name) } });
    const job = jobs[i < 4 ? 0 : i < 7 ? (i === 4 ? 2 : 1) : i === 8 ? 2 : 0];
    const body = { jobId: job.jobId, source, coverLetter: `I am excited to apply for ${job.title}.`, ...(source === 'referral' ? { sourceDetail: 'Referred by a current employee' } : {}) };
    const { application } = await must('POST', '/api/applications', { token, body });
    apps.push({ ...application, jobId: job.jobId, idx: i });
  }

  // Pipeline moves (recruiter) + interviews + scorecards (manager)
  const recruiterId = idOf(accounts.recruiter.email) || staff.find((s) => s.role === 'recruiter').userId;
  const hmTokens = { [hmEng]: await login(accounts.managerEng), [hmMkt]: await login(accounts.managerMkt) };
  const move = (a, toStage, reason) => must('PATCH', `/api/pipeline/applications/${a.applicationId}/stage`, { token: rec, body: { toStage, reason } });
  const interview = (a, interviewerId, inDays) => must('POST', `/api/pipeline/applications/${a.applicationId}/interviews`, { token: rec, body: { interviewerId, scheduledAt: new Date(Date.now() + inDays * 86_400_000 + a.idx * 3_600_000).toISOString(), durationMinutes: 45, mode: 'video', meetingLink: 'https://meet.example.com/ats-interview' } });
  const review = (a, managerId, base) => must('POST', `/api/pipeline/applications/${a.applicationId}/reviews`, { token: hmTokens[managerId], body: { scores: { technical: base, communication: Math.min(5, base + 1), problemSolving: base, cultureFit: 4 }, recommendation: base >= 4 ? 'hire' : 'no_hire', strengths: 'Clear communication and solid fundamentals.' } });
  const managerFor = (a) => (jobs.find((j) => j.jobId === a.jobId).hiringManagerId);

  const plan = [
    { i: 0, to: 'hired', score: 5, daysAgo: 34, hired: 6 }, { i: 1, to: 'offer', score: 4, daysAgo: 20 },
    { i: 2, to: 'screening', daysAgo: 5 }, { i: 3, to: 'rejected_after_screening', daysAgo: 15 },
    { i: 4, to: 'interview', score: 3, daysAgo: 9 }, { i: 5, to: 'hired', score: 4, daysAgo: 41, hired: 12 },
    { i: 6, to: 'shortlisted', daysAgo: 7 }, { i: 7, to: 'applied', daysAgo: 2 },
    { i: 8, to: 'hired', score: 5, daysAgo: 25, hired: 3 }, { i: 9, to: 'rejected_at_applied', daysAgo: 11 }
  ];
  // Hires go last: filling a job auto-closes it, and a closed job only allows rejections.
  const ordered = [...plan.filter((x) => x.to !== 'hired'), ...plan.filter((x) => x.to === 'hired')];
  for (const p of ordered) {
    const a = apps[p.i];
    if (p.to === 'rejected_at_applied') { await move(a, 'rejected', 'Does not meet the minimum experience requirement'); continue; }
    if (p.to === 'applied') continue;
    await move(a, 'screening');
    if (p.to === 'rejected_after_screening') { await move(a, 'rejected', 'Another candidate was a closer match'); continue; }
    if (p.to === 'screening') continue;
    await move(a, 'shortlisted');
    if (p.to === 'shortlisted') continue;
    await interview(a, managerFor(a), 3 + p.i); // auto-moves to "interview"
    await review(a, managerFor(a), p.score);
    if (p.to === 'interview') continue;
    await move(a, 'offer');
    if (p.to === 'offer') continue;
    await move(a, 'hired');
  }
  for (const p of plan) await shiftApplication(apps[p.i].applicationId, p.daysAgo, p.hired);

  accounts.seeded = true;
  accounts.seededAt = new Date().toISOString();
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2));
  console.log(`Seeded: ${jobs.length} jobs, ${apps.length} applications. Accounts saved to infra/demo-accounts.local.json (git-ignored).`);
  console.log(`Recruiter id: ${recruiterId}`);
})().catch((err) => { console.error('Seed failed:', err.message); process.exit(1); });
