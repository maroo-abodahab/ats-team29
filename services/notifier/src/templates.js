// Email content for every notification type. All user-provided text is HTML-escaped
// before it is put into the email, so a name like "<script>" cannot inject markup.
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtDate = (iso) => new Date(iso).toLocaleString('en-GB', { dateStyle: 'full', timeStyle: 'short', timeZone: 'Africa/Cairo' }) + ' (Cairo time)';

const STAGE_TEXT = {
  shortlisted: { subject: 'You have been shortlisted', body: 'Good news! You have been shortlisted for the next step. We will contact you soon to arrange an interview.' },
  offer: { subject: 'We would like to make you an offer', body: 'Congratulations! The hiring team would like to make you an offer. A recruiter will contact you with the details.' },
  hired: { subject: 'Welcome aboard!', body: 'Congratulations, your hiring is confirmed. Welcome to the team!' },
  rejected: { subject: 'Update on your application', body: 'Thank you for your interest and the time you invested. After careful consideration we have decided not to move forward with your application at this time.' }
};

function wrap(name, paragraphs) {
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#1f2937">
<p>Dear ${esc(name)},</p>${paragraphs.map((p) => `<p>${p}</p>`).join('')}
<p>Kind regards,<br>The Recruitment Team</p>
<p style="font-size:12px;color:#6b7280">This is an automatic message from the Applicant Tracking System. Please do not reply.</p></div>`;
  return html;
}

// Returns { subject, html } or null when this event does not need an email.
function render(event) {
  const job = esc(event.jobTitle);
  switch (event.type) {
    case 'APPLICATION_SUBMITTED':
      return { subject: `Application received: ${event.jobTitle}`, html: wrap(event.candidateName, [`We have received your application for <b>${job}</b>.`, 'You can follow its progress at any time on the "My applications" page.']) };
    case 'APPLICATION_WITHDRAWN':
      return { subject: `Application withdrawn: ${event.jobTitle}`, html: wrap(event.candidateName, [`Your application for <b>${job}</b> has been withdrawn as you requested.`]) };
    case 'STAGE_CHANGED': {
      const t = STAGE_TEXT[event.stage];
      if (!t) return null;
      return { subject: `${t.subject}: ${event.jobTitle}`, html: wrap(event.candidateName, [`Regarding your application for <b>${job}</b>:`, esc(t.body)]) };
    }
    case 'INTERVIEW_SCHEDULED': {
      const i = event.interview || {};
      const where = i.mode === 'video' ? `Video call: <a href="${esc(i.meetingLink)}">${esc(i.meetingLink)}</a>`
        : i.mode === 'onsite' ? `Location: ${esc(i.location)}` : 'We will call you on the phone number in your profile.';
      return {
        subject: `Interview invitation: ${event.jobTitle}`,
        html: wrap(event.candidateName, [
          `You are invited to an interview for <b>${job}</b>.`,
          `<b>When:</b> ${esc(fmtDate(i.scheduledAt))} (${esc(i.durationMinutes)} minutes)<br><b>Interviewer:</b> ${esc(i.interviewerName)}<br>${where}`
        ])
      };
    }
    case 'INTERVIEW_CANCELLED':
      return { subject: `Interview cancelled: ${event.jobTitle}`, html: wrap(event.candidateName, [`Your interview for <b>${job}</b> on ${esc(fmtDate(event.interview?.scheduledAt))} has been cancelled. We will contact you about next steps.`]) };
    default:
      return null;
  }
}

module.exports = { render, esc };
