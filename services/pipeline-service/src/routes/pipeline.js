// /api/pipeline: Recruitment Pipeline (owner: May).
//
//   GET   /api/pipeline/jobs/:jobId/board                 recruiter | assigned HM   kanban board grouped by stage
//   PATCH /api/pipeline/applications/:id/stage            recruiter                 move stage (state machine + rules)
//   GET   /api/pipeline/applications/:id/history          recruiter | assigned HM   stage audit trail
//   POST  /api/pipeline/applications/:id/reviews          recruiter | assigned HM   submit an interview scorecard
//   GET   /api/pipeline/applications/:id/reviews          recruiter | assigned HM   scorecards + averages
//   POST  /api/pipeline/applications/:id/interviews       recruiter                 schedule an interview (+ email invite)
//   GET   /api/pipeline/applications/:id/interviews       recruiter | assigned HM   interviews of an application
//   PATCH /api/pipeline/interviews/:id                    recruiter | the interviewer   complete / cancel / no-show
//   GET   /api/pipeline/interviews/me                     recruiter | HM            my upcoming interviews
//   GET   /api/pipeline/applications/:id/notifications    recruiter                 emails sent for an application
const express = require('express');
const {
  validate, requireUuid, requireAuth, requireRole, log, ROLES,
  badRequest, forbidden, notFound, conflict, callService, expectOk
} = require('@ats/shared');
const repo = require('../repositories/pipelineRepo');
const { notify } = require('../repositories/notify');
const wf = require('../workflow');
const { loadContext, loadJob } = require('../context');

const router = express.Router();
const STAFF = [ROLES.RECRUITER, ROLES.HIRING_MANAGER];
router.use(requireAuth(), requireRole(...STAFF)); // candidates never reach the pipeline

const EMAIL_STAGES = ['shortlisted', 'offer', 'hired', 'rejected'];

// The one place a stage really changes: state machine + business rules, then
//  1) candidates service updates the application (optimistic lock on the old stage),
//  2) history row written here, 3) email via SNS, 4) jobs service told about hires.
async function moveStage({ user, application, job, toStage, reason, automatic = false }) {
  const from = application.currentStage;
  if (from === toStage) throw conflict(`The application is already in ${toStage}.`, 'NO_CHANGE');
  if (!wf.canMove(from, toStage)) throw conflict(`Cannot move an application from ${from} to ${toStage}.`, 'ILLEGAL_TRANSITION');
  if (job.status === 'closed' && toStage !== 'rejected') throw conflict('This job is closed; remaining candidates can only be rejected.', 'JOB_CLOSED');
  if (toStage === 'rejected' && (!reason || reason.length < 5)) {
    throw badRequest('A rejection reason is required.', [{ field: 'reason', message: 'must be at least 5 characters when rejecting' }]);
  }
  if (toStage === 'interview' && !automatic) {
    const interviews = await repo.interviewsForApplication(application.applicationId);
    if (!interviews.some((i) => i.status === 'scheduled' || i.status === 'completed')) {
      throw conflict('Schedule an interview before moving the candidate to the interview stage.', 'INTERVIEW_REQUIRED');
    }
  }
  if (toStage === 'offer') {
    const summary = wf.summariseReviews(await repo.listReviews(application.applicationId));
    if (!summary.count) throw conflict('At least one interview scorecard is required before making an offer.', 'SCORECARD_REQUIRED');
    if (summary.overallAverage < wf.MIN_OFFER_SCORE) {
      throw conflict(`Average score ${summary.overallAverage} is below the ${wf.MIN_OFFER_SCORE} needed for an offer.`, 'SCORE_TOO_LOW');
    }
  }
  if (toStage === 'hired' && job.hiredCount >= job.openings) throw conflict('All openings for this job are already filled.', 'JOB_FILLED');

  const { application: updated } = expectOk(await callService('candidates', 'PATCH', `/api/internal/applications/${application.applicationId}/stage`, {
    body: { fromStage: from, toStage, rejectionReason: toStage === 'rejected' ? reason : undefined }
  }));
  await repo.addHistory({
    applicationId: application.applicationId, jobId: application.jobId, fromStage: from, toStage,
    reason: reason || null, changedBy: user.userId, changedByRole: user.role, automatic,
    applicationSubmittedAt: application.submittedAt
  });
  log.info('STAGE_CHANGED', { applicationId: application.applicationId, jobId: application.jobId, from, to: toStage, by: user.userId, automatic });

  let jobUpdate = null;
  if (toStage === 'hired') {
    jobUpdate = expectOk(await callService('jobs', 'POST', `/api/internal/jobs/${application.jobId}/hires`));
  }
  if (EMAIL_STAGES.includes(toStage)) {
    await notify('STAGE_CHANGED', {
      applicationId: application.applicationId, jobTitle: application.jobTitle, stage: toStage,
      candidateName: application.candidateName, candidateEmail: application.candidateEmail
    });
  }
  return { application: updated, jobAutoClosed: Boolean(jobUpdate?.autoClosed) };
}

router.get('/jobs/:jobId/board', async (req, res) => {
  const jobId = requireUuid(req.params.jobId, 'jobId');
  const { job } = await loadJob(jobId);
  if (req.user.role === ROLES.HIRING_MANAGER && job.hiringManagerId !== req.user.userId) {
    log.security('ACCESS_DENIED', { userId: req.user.userId, role: req.user.role, jobId, reason: 'not_assigned_manager' });
    throw forbidden('You can only view the pipeline of jobs assigned to you.');
  }
  const { items } = expectOk(await callService('candidates', 'POST', '/api/internal/applications/query', {
    body: { jobIds: [jobId], stages: req.user.role === ROLES.HIRING_MANAGER ? wf.MANAGER_STAGES : undefined }
  }));
  const cards = await Promise.all(items.map(async (a) => {
    const [reviews, interviews] = await Promise.all([repo.listReviews(a.applicationId), repo.interviewsForApplication(a.applicationId)]);
    const next = interviews.filter((i) => i.status === 'scheduled').sort((x, y) => x.scheduledAt.localeCompare(y.scheduledAt))[0];
    return {
      applicationId: a.applicationId, candidateId: a.candidateId, candidateName: a.candidateName,
      source: a.source, currentStage: a.currentStage, submittedAt: a.submittedAt, stageUpdatedAt: a.stageUpdatedAt,
      averageScore: wf.summariseReviews(reviews).overallAverage, reviewCount: reviews.length,
      nextInterviewAt: next?.scheduledAt || null, allowedMoves: wf.TRANSITIONS[a.currentStage]
    };
  }));
  const columns = wf.STAGES.map((stage) => ({ stage, cards: cards.filter((c) => c.currentStage === stage) }));
  res.json({ job: { jobId: job.jobId, title: job.title, status: job.status, openings: job.openings, hiredCount: job.hiredCount }, columns });
});

router.patch('/applications/:id/stage', requireRole(ROLES.RECRUITER), async (req, res) => {
  const id = requireUuid(req.params.id);
  const { toStage, reason } = validate(req.body, {
    toStage: { type: 'string', required: true, enum: wf.STAGES.filter((s) => s !== 'withdrawn' && s !== 'applied') },
    reason: { type: 'string', max: 300 }
  });
  const { application, job } = await loadContext(req.user, id);
  const result = await moveStage({ user: req.user, application, job, toStage, reason });
  res.json(result);
});

router.get('/applications/:id/history', async (req, res) => {
  const id = requireUuid(req.params.id);
  const { application } = await loadContext(req.user, id);
  const items = await repo.listHistory(id);
  res.json({ submittedAt: application.submittedAt, items });
});

router.post('/applications/:id/reviews', async (req, res) => {
  const id = requireUuid(req.params.id);
  const score = { type: 'integer', required: true, min: 1, max: 5 };
  const body = validate(req.body, {
    scores: { type: 'object', required: true, schema: Object.fromEntries(wf.CRITERIA.map((c) => [c, score])) },
    recommendation: { type: 'string', required: true, enum: ['strong_hire', 'hire', 'no_hire', 'strong_no_hire'] },
    strengths: { type: 'string', max: 1000 },
    concerns: { type: 'string', max: 1000 },
    interviewId: { type: 'uuid' }
  });
  const { application } = await loadContext(req.user, id);
  if (!['shortlisted', 'interview', 'offer'].includes(application.currentStage)) {
    throw conflict(`Scorecards can only be added while the candidate is shortlisted, in interview or at offer (now: ${application.currentStage}).`, 'WRONG_STAGE');
  }
  if (body.interviewId) {
    const interview = await repo.getInterview(body.interviewId);
    if (!interview || interview.applicationId !== id) throw badRequest('Interview does not belong to this application.', [{ field: 'interviewId', message: 'unknown interview' }]);
  }
  const review = await repo.addReview({
    applicationId: id,
    reviewerId: req.user.userId, // from the token, never from the body
    reviewerName: req.user.name,
    reviewerRole: req.user.role,
    jobId: application.jobId,
    ...body,
    overall: wf.reviewAverage(body.scores),
    createdAt: new Date().toISOString()
  });
  log.info('REVIEW_SUBMITTED', { applicationId: id, reviewerId: req.user.userId, overall: review.overall, recommendation: review.recommendation });
  res.status(201).json({ review });
});

router.get('/applications/:id/reviews', async (req, res) => {
  const id = requireUuid(req.params.id);
  await loadContext(req.user, id);
  const reviews = await repo.listReviews(id);
  res.json({ summary: wf.summariseReviews(reviews), items: reviews.sort((a, b) => a.createdAt.localeCompare(b.createdAt)) });
});

router.post('/applications/:id/interviews', requireRole(ROLES.RECRUITER), async (req, res) => {
  const id = requireUuid(req.params.id);
  const body = validate(req.body, {
    interviewerId: { type: 'uuid', required: true },
    scheduledAt: { type: 'date', required: true, future: true },
    durationMinutes: { type: 'integer', required: true, min: 15, max: 180 },
    mode: { type: 'string', required: true, enum: ['onsite', 'video', 'phone'] },
    location: { type: 'string', max: 200 },
    meetingLink: { type: 'string', max: 300, pattern: /^https:\/\/[^\s]+$/, patternMessage: 'must be an https:// link' }
  });
  const start = Date.parse(body.scheduledAt);
  if (start > Date.now() + 90 * 86_400_000) throw badRequest('Interviews can be scheduled at most 90 days ahead.', [{ field: 'scheduledAt', message: 'must be within 90 days' }]);
  if (body.mode === 'video' && !body.meetingLink) throw badRequest('A video interview needs a meeting link.', [{ field: 'meetingLink', message: 'is required for video interviews' }]);
  if (body.mode === 'onsite' && !body.location) throw badRequest('An onsite interview needs a location.', [{ field: 'location', message: 'is required for onsite interviews' }]);

  const { application, job } = await loadContext(req.user, id);
  if (!['shortlisted', 'interview'].includes(application.currentStage)) {
    throw conflict(`Only shortlisted candidates can be invited to interview (now: ${application.currentStage}).`, 'WRONG_STAGE');
  }
  if (job.status === 'closed') throw conflict('This job is closed.', 'JOB_CLOSED');

  // The interviewer must be an active recruiter or THIS job's hiring manager (asked from the jobs service)
  const { user: interviewer } = expectOk(await callService('jobs', 'GET', `/api/internal/users/${body.interviewerId}`), 'Interviewer not found.');
  const eligible = interviewer.active && (interviewer.role === ROLES.RECRUITER || (interviewer.role === ROLES.HIRING_MANAGER && interviewer.userId === job.hiringManagerId));
  if (!eligible) throw badRequest('Interviewer must be an active recruiter or the hiring manager of this job.', [{ field: 'interviewerId', message: 'not eligible' }]);

  // Clash detection: the interviewer and the candidate cannot be in two interviews at once
  const end = start + body.durationMinutes * 60_000;
  const overlaps = (i) => i.status === 'scheduled' && Date.parse(i.scheduledAt) < end && Date.parse(i.scheduledAt) + i.durationMinutes * 60_000 > start;
  const windowStart = new Date(start - 3 * 3_600_000).toISOString();
  const windowEnd = new Date(end).toISOString();
  if ((await repo.interviewsForInterviewer(body.interviewerId, windowStart, windowEnd)).some(overlaps)) {
    throw conflict(`${interviewer.name} already has an interview at that time.`, 'INTERVIEWER_BUSY');
  }
  if ((await repo.interviewsForApplication(id)).some(overlaps)) throw conflict('The candidate already has an interview at that time.', 'CANDIDATE_BUSY');

  const interview = await repo.addInterview({
    applicationId: id, jobId: application.jobId, ...body,
    interviewerName: interviewer.name, createdBy: req.user.userId
  });
  log.info('INTERVIEW_SCHEDULED', { interviewId: interview.interviewId, applicationId: id, interviewerId: body.interviewerId });

  let stageMoved = false;
  if (application.currentStage === 'shortlisted') {
    await moveStage({ user: req.user, application, job, toStage: 'interview', reason: 'Interview scheduled', automatic: true });
    stageMoved = true;
  }
  await notify('INTERVIEW_SCHEDULED', {
    applicationId: id, jobTitle: application.jobTitle, candidateName: application.candidateName, candidateEmail: application.candidateEmail,
    interview: { scheduledAt: interview.scheduledAt, durationMinutes: interview.durationMinutes, mode: interview.mode, location: interview.location, meetingLink: interview.meetingLink, interviewerName: interviewer.name }
  });
  res.status(201).json({ interview, stageMovedToInterview: stageMoved });
});

router.get('/applications/:id/interviews', async (req, res) => {
  const id = requireUuid(req.params.id);
  await loadContext(req.user, id);
  const items = await repo.interviewsForApplication(id);
  res.json({ items: items.sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt)) });
});

router.get('/interviews/me', async (req, res) => {
  const from = new Date(Date.now() - 86_400_000).toISOString();
  const to = new Date(Date.now() + 90 * 86_400_000).toISOString();
  const items = await repo.interviewsForInterviewer(req.user.userId, from, to);
  res.json({ items: items.sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt)) });
});

router.patch('/interviews/:id', async (req, res) => {
  const id = requireUuid(req.params.id);
  const body = validate(req.body, {
    status: { type: 'string', required: true, enum: ['completed', 'cancelled', 'no_show'] },
    notes: { type: 'string', max: 1000 }
  });
  const interview = await repo.getInterview(id);
  if (!interview) throw notFound('Interview');
  const isInterviewer = interview.interviewerId === req.user.userId;
  if (req.user.role !== ROLES.RECRUITER && !isInterviewer) {
    log.security('OWNERSHIP_DENIED', { userId: req.user.userId, role: req.user.role, interviewId: id });
    throw forbidden('Only a recruiter or the interviewer can update this interview.');
  }
  if (interview.status !== 'scheduled') throw conflict(`This interview is already ${interview.status}.`, 'ILLEGAL_TRANSITION');
  if (body.status !== 'cancelled' && Date.parse(interview.scheduledAt) > Date.now()) {
    throw conflict('An interview cannot be marked completed or no-show before it starts.', 'TOO_EARLY');
  }
  const updated = await repo.setInterviewStatus(id, 'scheduled', body.status, { updatedBy: req.user.userId, notes: body.notes });
  if (!updated) throw conflict('The interview changed meanwhile. Reload and try again.', 'STALE');
  log.info('INTERVIEW_UPDATED', { interviewId: id, status: body.status, by: req.user.userId });
  if (body.status === 'cancelled') {
    const { application } = await loadContext({ role: ROLES.RECRUITER, userId: req.user.userId }, interview.applicationId);
    await notify('INTERVIEW_CANCELLED', {
      applicationId: interview.applicationId, jobTitle: application.jobTitle, candidateName: application.candidateName,
      candidateEmail: application.candidateEmail, interview: { scheduledAt: interview.scheduledAt, mode: interview.mode }
    });
  }
  res.json({ interview: updated });
});

router.get('/applications/:id/notifications', requireRole(ROLES.RECRUITER), async (req, res) => {
  const id = requireUuid(req.params.id);
  await loadContext(req.user, id);
  const items = await repo.notificationsForApplication(id);
  res.json({ items: items.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
});

module.exports = { router, moveStage };
