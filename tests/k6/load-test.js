// k6 load test (same tool as Lab 8). Simulates job seekers browsing and searching jobs
// while logged-in candidates check their applications.
//   k6 run -e API_URL=http://<api-id>.execute-api.localhost.floci.io:4566 -e CAND_EMAIL=... -e CAND_PASSWORD=... tests/k6/load-test.js
// Expected: p95 latency under the threshold, almost no errors. A few 429s are GOOD: they
// show the rate limiter protecting the backend, so they are counted separately.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const API = __ENV.API_URL;
const rateLimited = new Counter('rate_limited_429');

export const options = {
  scenarios: {
    browse: { executor: 'ramping-vus', exec: 'browse', startVUs: 0, stages: [{ duration: '20s', target: 10 }, { duration: '40s', target: 20 }, { duration: '10s', target: 0 }] },
    candidates: { executor: 'constant-vus', exec: 'candidate', vus: 3, duration: '60s', startTime: '5s' }
  },
  thresholds: {
    'http_req_duration{scenario:browse}': ['p(95)<1500'],
    'http_req_failed{expected_response:true}': ['rate<0.02'],
    checks: ['rate>0.95']
  }
};

// 200 and 429 are both "expected" (429 = protection working); anything else is a failure
http.setResponseCallback(http.expectedStatuses(200, 429));

const TERMS = ['developer', 'cloud', 'marketing', 'engineer', 'node', ''];

export function browse() {
  const q = TERMS[Math.floor(Math.random() * TERMS.length)];
  const list = http.get(`${API}/api/jobs?q=${q}&limit=8`, { tags: { name: 'GET /api/jobs' } });
  if (list.status === 429) rateLimited.add(1);
  check(list, { 'jobs list 200/429': (r) => r.status === 200 || r.status === 429 });
  if (list.status === 200) {
    const items = list.json('items') || [];
    if (items.length) {
      const one = http.get(`${API}/api/jobs/${items[0].jobId}`, { tags: { name: 'GET /api/jobs/:id' } });
      check(one, { 'job detail 200/429': (r) => r.status === 200 || r.status === 429 });
    }
  }
  http.get(`${API}/api/departments`, { tags: { name: 'GET /api/departments' } });
  sleep(1 + Math.random());
}

export function setup() {
  if (!__ENV.CAND_EMAIL) return { token: null };
  const res = http.post(`${API}/api/auth/login`, JSON.stringify({ email: __ENV.CAND_EMAIL, password: __ENV.CAND_PASSWORD }), { headers: { 'Content-Type': 'application/json' } });
  return { token: res.status === 200 ? res.json('token') : null };
}

export function candidate(data) {
  if (!data.token) { sleep(1); return; }
  const r = http.get(`${API}/api/applications/me`, { headers: { Authorization: `Bearer ${data.token}` }, tags: { name: 'GET /api/applications/me' } });
  if (r.status === 429) rateLimited.add(1);
  check(r, { 'my applications 200/429': (x) => x.status === 200 || x.status === 429 });
  sleep(2);
}
