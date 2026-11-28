// /api/internal/*: called ONLY by other ATS services (Lambda-to-Lambda, service token).
//
//   POST /api/internal/applications/:id/history   candidates: a candidate withdrew -> record it
//                                                 and cancel their upcoming interviews
//   POST /api/internal/analytics/stages           jobs (analytics): stage funnel + average days per stage
const express = require('express');
const { requireService, requireUuid, validate, log } = require('@ats/shared');
const repo = require('../repositories/pipelineRepo');
const wf = require('../workflow');

const router = express.Router();
router.use(requireService());

router.post('/applications/:id/history', async (req, res) => {
  const id = requireUuid(req.params.id);
  const body = validate(req.body, {
    fromStage: { type: 'string', required: true, enum: wf.STAGES },
    toStage: { type: 'string', required: true, enum: wf.STAGES },
    reason: { type: 'string', max: 300 },
    changedBy: { type: 'uuid', required: true },
    jobId: { type: 'uuid', required: true }
  });
  const entry = await repo.addHistory({ applicationId: id, ...body, changedByRole: 'candidate', automatic: false });

  let cancelled = 0;
  if (body.toStage === 'withdrawn') {
    const upcoming = (await repo.interviewsForApplication(id)).filter((i) => i.status === 'scheduled');
    for (const interview of upcoming) {
      if (await repo.setInterviewStatus(interview.interviewId, 'scheduled', 'cancelled', { updatedBy: body.changedBy, notes: 'Candidate withdrew' })) cancelled += 1;
    }
    if (cancelled) log.info('INTERVIEWS_CANCELLED_ON_WITHDRAW', { applicationId: id, cancelled });
  }
  res.status(201).json({ entry, interviewsCancelled: cancelled });
});

router.post('/analytics/stages', async (req, res) => {
  const { jobIds } = validate(req.body, { jobIds: { type: 'array', required: true, maxItems: 200, items: { type: 'uuid' } } });
  const history = (await Promise.all(jobIds.map((j) => repo.historyForJob(j)))).flat();

  // reached[stage] = number of different applications that were ever moved INTO that stage
  const reachedSets = Object.fromEntries(wf.ORDER.map((s) => [s, new Set()]));
  const byApp = new Map();
  history.forEach((h) => {
    if (reachedSets[h.toStage]) reachedSets[h.toStage].add(h.applicationId);
    if (!byApp.has(h.applicationId)) byApp.set(h.applicationId, []);
    byApp.get(h.applicationId).push(h);
  });
  // A candidate who reached "interview" also passed screening and shortlisting, even if
  // an older record is missing, so later stages count towards earlier ones.
  const reached = {};
  wf.ORDER.forEach((stage, i) => {
    const all = new Set();
    wf.ORDER.slice(i).forEach((later) => reachedSets[later].forEach((a) => all.add(a)));
    reached[stage] = all.size;
  });

  // Average days spent in each stage = time between entering it and leaving it
  const totals = {};
  byApp.forEach((entries) => {
    entries.sort((a, b) => a.changedAt.localeCompare(b.changedAt));
    let enteredAt = entries[0].applicationSubmittedAt || null;
    let stage = entries[0].fromStage;
    entries.forEach((e) => {
      if (enteredAt && stage) {
        const days = (Date.parse(e.changedAt) - Date.parse(enteredAt)) / 86_400_000;
        totals[stage] = totals[stage] || { sum: 0, n: 0 };
        totals[stage].sum += days; totals[stage].n += 1;
      }
      enteredAt = e.changedAt; stage = e.toStage;
    });
  });
  const averageDaysInStage = Object.fromEntries(Object.entries(totals).map(([s, t]) => [s, Math.round((t.sum / t.n) * 10) / 10]));
  res.json({ reached, averageDaysInStage, historyEntries: history.length });
});

module.exports = router;
