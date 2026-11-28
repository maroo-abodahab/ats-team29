// Loads an application (from the CANDIDATES service) and its job (from the JOBS
// service), then decides whether the logged-in staff member may see / change it.
//   recruiter       -> any application
//   hiring manager  -> only for jobs assigned to them, and only shortlisted or later
const { ROLES, callService, expectOk, forbidden, log } = require('@ats/shared');
const { MANAGER_STAGES } = require('./workflow');

async function loadApplication(applicationId) {
  const { application } = expectOk(await callService('candidates', 'GET', `/api/internal/applications/${applicationId}`), 'Application not found.');
  return application;
}

async function loadJob(jobId) {
  return expectOk(await callService('jobs', 'GET', `/api/internal/jobs/${jobId}`), 'Job not found.');
}

async function loadContext(user, applicationId) {
  const application = await loadApplication(applicationId);
  const { job } = await loadJob(application.jobId);
  if (user.role === ROLES.HIRING_MANAGER) {
    const allowed = job.hiringManagerId === user.userId && MANAGER_STAGES.includes(application.currentStage);
    if (!allowed) {
      log.security('OWNERSHIP_DENIED', { userId: user.userId, role: user.role, applicationId, reason: 'not_assigned_or_not_shortlisted' });
      throw forbidden('You can only access shortlisted candidates for jobs assigned to you.');
    }
  }
  return { application, job };
}

module.exports = { loadApplication, loadJob, loadContext };
