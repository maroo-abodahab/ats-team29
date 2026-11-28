// Recruitment Pipeline pages (owner: May)
//   #/pipeline              pick a job
//   #/pipeline/:jobId       kanban board grouped by stage (+ move buttons for recruiters)
//   #/applications/:id      one application: stage moves, history, scorecards, interviews, emails
//   #/interviews            my upcoming interviews (recruiter / hiring manager)
const MOVES = { applied: ['screening', 'rejected'], screening: ['shortlisted', 'rejected'], shortlisted: ['interview', 'rejected'], interview: ['offer', 'rejected'], offer: ['hired', 'rejected'] };
const CRITERIA = [['technical', 'Technical skills'], ['communication', 'Communication'], ['problemSolving', 'Problem solving'], ['cultureFit', 'Culture fit']];

async function moveApplication(applicationId, toStage) {
  let reason;
  if (toStage === 'rejected') {
    reason = window.prompt('Reason for rejection (at least 5 characters, kept in the audit trail):');
    if (!reason) return false;
  }
  try {
    const res = await api('PATCH', `/api/pipeline/applications/${applicationId}/stage`, { toStage, ...(reason ? { reason } : {}) });
    toast(`Moved to ${label(toStage)}.${res.jobAutoClosed ? ' All openings are filled, so the job was closed automatically.' : ''}`, 'success');
    return true;
  } catch (err) { showError(err); return false; }
}

async function pipelineIndexView() {
  const user = requireLogin('recruiter', 'hiring_manager');
  if (!user) return;
  const { items } = await api('GET', '/api/jobs', undefined, { query: { limit: 50 } });
  const jobs = items.filter((j) => j.status !== 'draft' && (user.role === 'recruiter' || j.hiringManagerId === user.userId));
  render(pageHeader('Pipeline', 'Choose a job to open its hiring board.'),
    jobs.length ? h('div', { class: 'job-grid' }, jobs.map((j) => h('a', { class: 'job-card', href: `#/pipeline/${j.jobId}` }, h('h3', {}, j.title), h('div', { class: 'meta' }, badge(j.status), h('span', {}, j.departmentName), h('span', {}, `${j.hiredCount}/${j.openings} hired`))))) : emptyState('No published jobs yet.'));
}

async function boardView(jobId) {
  const user = requireLogin('recruiter', 'hiring_manager');
  if (!user) return;
  const data = await api('GET', `/api/pipeline/jobs/${encodeURIComponent(jobId)}/board`);
  const isRecruiter = user.role === 'recruiter';
  const columns = data.columns.filter((c) => c.cards.length || !['withdrawn'].includes(c.stage));
  render(h('p', {}, link('← Pipeline', '#/pipeline')),
    pageHeader(data.job.title, `${label(data.job.status)} · ${data.job.hiredCount}/${data.job.openings} hired${isRecruiter ? '' : ' · you see shortlisted candidates and later'}`, link('Applicants list', `#/applicants/${jobId}`, 'btn')),
    h('div', { class: 'board' }, columns.map((col) => h('div', { class: `column stage-col-${col.stage}` },
      h('div', { class: 'column-head' }, label(col.stage), h('span', { class: 'count' }, col.cards.length)),
      col.cards.map((c) => h('div', { class: 'kcard' },
        h('a', { href: `#/applications/${c.applicationId}`, class: 'kcard-name' }, c.candidateName),
        h('div', { class: 'muted small' }, `${label(c.source)} · applied ${fmtDate(c.submittedAt)}`),
        c.averageScore != null ? h('div', { class: 'small' }, `★ ${c.averageScore} (${c.reviewCount} scorecard${c.reviewCount === 1 ? '' : 's'})`) : null,
        c.nextInterviewAt ? h('div', { class: 'small' }, `Interview ${fmtDateTime(c.nextInterviewAt)}`) : null,
        isRecruiter && c.allowedMoves.length ? h('div', { class: 'kcard-actions' }, c.allowedMoves.map((to) => button(to === 'rejected' ? 'Reject' : `→ ${label(to)}`,
          async () => { if (await moveApplication(c.applicationId, to)) route(); }, `btn btn-tiny ${to === 'rejected' ? 'btn-danger' : ''}`))) : null))))));
}

async function applicationDetailView(id) {
  const user = requireLogin('recruiter', 'hiring_manager');
  if (!user) return;
  const isRecruiter = user.role === 'recruiter';
  const [{ application: a }, history, reviews, interviews, notifications, staff] = await Promise.all([
    api('GET', `/api/applications/${encodeURIComponent(id)}`),            // candidates service (Laila)
    api('GET', `/api/pipeline/applications/${encodeURIComponent(id)}/history`),
    api('GET', `/api/pipeline/applications/${encodeURIComponent(id)}/reviews`),
    api('GET', `/api/pipeline/applications/${encodeURIComponent(id)}/interviews`),
    isRecruiter ? api('GET', `/api/pipeline/applications/${encodeURIComponent(id)}/notifications`) : null,
    isRecruiter ? api('GET', '/api/auth/staff') : null
  ]);

  // Stage controls
  const moves = MOVES[a.currentStage] || [];
  const stageCard = card('Stage', h('p', {}, 'Current: ', badge(a.currentStage), a.rejectionReason ? h('span', { class: 'muted small' }, ` (${a.rejectionReason})`) : null),
    isRecruiter && moves.length ? h('div', { class: 'actions-row' }, moves.map((to) => button(to === 'rejected' ? 'Reject' : `Move to ${label(to)}`, async () => { if (await moveApplication(id, to)) route(); }, `btn ${to === 'rejected' ? 'btn-danger' : 'btn-primary'}`))) : null,
    h('h3', {}, 'History'),
    h('ul', { class: 'timeline' },
      h('li', {}, h('strong', {}, 'Applied'), ' ', h('span', { class: 'muted' }, fmtDateTime(history.submittedAt))),
      history.items.map((e) => h('li', {}, h('strong', {}, `${label(e.fromStage)} → ${label(e.toStage)}`), ' ', h('span', { class: 'muted' }, `${fmtDateTime(e.changedAt)} · ${label(e.changedByRole)}${e.automatic ? ' (automatic)' : ''}`), e.reason ? h('div', { class: 'small' }, e.reason) : null))));

  // Scorecards
  const s = reviews.summary;
  const alreadyReviewed = reviews.items.some((r) => r.reviewerId === user.userId);
  let reviewForm = null;
  if (!alreadyReviewed && ['shortlisted', 'interview', 'offer'].includes(a.currentStage)) {
    reviewForm = h('form', { class: 'form scorecard', novalidate: true },
      CRITERIA.map(([key, text]) => field(text, select(key, [['', '–'], ['1', '1 – Poor'], ['2', '2 – Weak'], ['3', '3 – OK'], ['4', '4 – Good'], ['5', '5 – Excellent']], { required: true }))),
      field('Recommendation', select('recommendation', [['', 'Choose…'], ['strong_hire', 'Strong hire'], ['hire', 'Hire'], ['no_hire', 'No hire'], ['strong_no_hire', 'Strong no hire']], { required: true })),
      field('Strengths', textarea('strengths', { maxlength: 1000, rows: 2 })),
      field('Concerns', textarea('concerns', { maxlength: 1000, rows: 2 })),
      h('button', { type: 'submit', class: 'btn btn-primary' }, 'Submit scorecard'));
    onSubmit(reviewForm, async (v) => {
      const scores = Object.fromEntries(CRITERIA.map(([k]) => [k, v[k] ? Number(v[k]) : undefined]));
      await api('POST', `/api/pipeline/applications/${id}/reviews`, { scores, recommendation: v.recommendation, strengths: v.strengths, concerns: v.concerns });
      toast('Scorecard submitted.', 'success'); route();
    });
  }
  const reviewCard = card('Interview scorecards',
    s.count ? h('div', { class: 'score-summary' }, h('span', { class: 'big' }, `★ ${s.overallAverage}`), h('span', { class: 'muted' }, ` average of ${s.count} scorecard(s)`),
      h('div', { class: 'small' }, CRITERIA.map(([k, t]) => `${t}: ${s.perCriterion[k]}`).join(' · '))) : h('p', { class: 'muted' }, 'No scorecards yet. An offer needs at least one with an average of 3.0+.'),
    reviews.items.map((r) => h('div', { class: 'review' }, h('strong', {}, r.reviewerName), ' ', badge(r.recommendation, r.recommendation.includes('no') ? 'rejected' : 'hired'), ` ★ ${r.overall}`,
      r.strengths ? h('div', { class: 'small' }, `+ ${r.strengths}`) : null, r.concerns ? h('div', { class: 'small' }, `– ${r.concerns}`) : null)),
    reviewForm ? [h('h3', {}, 'Add your scorecard'), reviewForm] : alreadyReviewed ? h('p', { class: 'muted small' }, 'You have submitted your scorecard.') : null);

  // Interviews
  const updateInterview = (iv, status) => async () => {
    const notes = status === 'cancelled' ? undefined : (window.prompt('Notes (optional):') || undefined);
    try { await api('PATCH', `/api/pipeline/interviews/${iv.interviewId}`, { status, ...(notes ? { notes } : {}) }); toast(`Interview ${label(status).toLowerCase()}.`, 'success'); route(); } catch (err) { showError(err); }
  };
  let scheduleForm = null;
  if (isRecruiter && ['shortlisted', 'interview'].includes(a.currentStage)) {
    const interviewers = staff.items.filter((p) => p.active);
    const mode = select('mode', [['video', 'Video call'], ['onsite', 'Onsite'], ['phone', 'Phone']]);
    scheduleForm = h('form', { class: 'form grid-2', novalidate: true },
      field('Interviewer', select('interviewerId', [['', 'Choose…'], ...interviewers.map((p) => [p.userId, `${p.name} (${label(p.role)})`])], { required: true })),
      field('Date and time', input('scheduledAt', { type: 'datetime-local', required: true })),
      field('Duration (minutes)', input('durationMinutes', { type: 'number', min: 15, max: 180, value: 45 })),
      field('Mode', mode),
      field('Meeting link (video)', input('meetingLink', { placeholder: 'https://…' })),
      field('Location (onsite)', input('location', { maxlength: 200 })),
      h('div', { class: 'span-2' }, h('button', { type: 'submit', class: 'btn btn-primary' }, 'Schedule and email invitation')));
    onSubmit(scheduleForm, async (v) => {
      if (v.scheduledAt) v.scheduledAt = new Date(v.scheduledAt).toISOString();
      const res = await api('POST', `/api/pipeline/applications/${id}/interviews`, v);
      toast(`Interview scheduled${res.stageMovedToInterview ? ' and candidate moved to Interview' : ''}. Invitation email queued.`, 'success'); route();
    });
  }
  const interviewCard = card('Interviews',
    interviews.items.length ? h('table', { class: 'table compact' }, h('tbody', {}, interviews.items.map((iv) => h('tr', {},
      h('td', {}, fmtDateTime(iv.scheduledAt), h('div', { class: 'muted small' }, `${iv.durationMinutes} min · ${label(iv.mode)}`)),
      h('td', {}, iv.interviewerName), h('td', {}, badge(iv.status)),
      h('td', { class: 'row-actions' }, iv.status === 'scheduled' && (isRecruiter || iv.interviewerId === user.userId) ? [
        button('Completed', updateInterview(iv, 'completed'), 'btn btn-tiny'), button('No-show', updateInterview(iv, 'no_show'), 'btn btn-tiny'), button('Cancel', updateInterview(iv, 'cancelled'), 'btn btn-tiny btn-danger')] : null))))) : h('p', { class: 'muted' }, 'No interviews yet.'),
    scheduleForm ? [h('h3', {}, 'Schedule an interview'), scheduleForm] : null);

  const emailCard = notifications ? card('Emails to the candidate (Brevo)', notifications.items.length ? h('table', { class: 'table compact' }, h('tbody', {}, notifications.items.map((n) => h('tr', {},
    h('td', {}, fmtDateTime(n.createdAt)), h('td', {}, label(n.type)), h('td', {}, n.subject || ''), h('td', {}, badge(n.status, n.status === 'sent' ? 'hired' : n.status === 'failed' ? 'rejected' : 'draft')), h('td', { class: 'muted small' }, n.reason || n.recipient))))) : h('p', { class: 'muted' }, 'No emails yet.')) : null;

  render(h('p', {}, link('← Board', `#/pipeline/${a.jobId}`)),
    pageHeader(a.candidateName, `${a.jobTitle} · applied ${fmtDate(a.submittedAt)} via ${label(a.source)}${a.sourceDetail ? ` (${a.sourceDetail})` : ''}`,
      link('Candidate profile', `#/candidates/${a.candidateId}`, 'btn'), button('Download CV', () => openCv(a.candidateId), 'btn')),
    a.coverLetter ? card('Cover letter', h('p', { class: 'pre' }, a.coverLetter)) : null,
    h('div', { class: 'two-col' }, stageCard, reviewCard),
    interviewCard, emailCard);
}

async function myInterviewsView() {
  if (!requireLogin('recruiter', 'hiring_manager')) return;
  const { items } = await api('GET', '/api/pipeline/interviews/me');
  render(pageHeader('My interviews', 'Interviews where you are the interviewer (next 90 days).'),
    items.length ? h('table', { class: 'table' }, h('thead', {}, h('tr', {}, ['When', 'Mode', 'Status', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, items.map((iv) => h('tr', {}, h('td', {}, fmtDateTime(iv.scheduledAt), h('div', { class: 'muted small' }, `${iv.durationMinutes} min`)),
        h('td', {}, label(iv.mode), iv.meetingLink ? h('div', {}, h('a', { href: iv.meetingLink, target: '_blank', rel: 'noopener noreferrer' }, 'Join link')) : null),
        h('td', {}, badge(iv.status)), h('td', {}, link('Open application', `#/applications/${iv.applicationId}`, 'btn btn-small')))))) : emptyState('No interviews scheduled for you.'));
}
