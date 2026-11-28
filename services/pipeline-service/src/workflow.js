// The recruitment pipeline as a state machine (owner: May).
//
//   applied -> screening -> shortlisted -> interview -> offer -> hired
//      \___________\____________\______________\_________\----> rejected
//   (withdrawn is set by the candidate through the candidates service)
//
// Extra business rules checked before a move:
//   -> rejected   needs a reason (shown in the audit trail, never to other candidates)
//   -> interview  needs at least one scheduled interview
//   -> offer      needs at least one scorecard with an average score of 3.0 or more
//   -> hired      the job must still have an open position
//   closed job    only "rejected" is allowed (the role is no longer open)
const TRANSITIONS = {
  applied: ['screening', 'rejected'],
  screening: ['shortlisted', 'rejected'],
  shortlisted: ['interview', 'rejected'],
  interview: ['offer', 'rejected'],
  offer: ['hired', 'rejected'],
  hired: [],
  rejected: [],
  withdrawn: []
};
const STAGES = Object.keys(TRANSITIONS);
const ORDER = ['applied', 'screening', 'shortlisted', 'interview', 'offer', 'hired'];
const MANAGER_STAGES = ['shortlisted', 'interview', 'offer', 'hired'];
const MIN_OFFER_SCORE = 3.0;
const CRITERIA = ['technical', 'communication', 'problemSolving', 'cultureFit'];

const canMove = (from, to) => (TRANSITIONS[from] || []).includes(to);

function reviewAverage(scores) {
  const values = CRITERIA.map((c) => scores[c]);
  return Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100;
}

function summariseReviews(reviews) {
  if (!reviews.length) return { count: 0, overallAverage: null, perCriterion: {}, recommendations: {} };
  const perCriterion = {};
  CRITERIA.forEach((c) => {
    perCriterion[c] = Math.round((reviews.reduce((sum, r) => sum + r.scores[c], 0) / reviews.length) * 100) / 100;
  });
  const recommendations = {};
  reviews.forEach((r) => { recommendations[r.recommendation] = (recommendations[r.recommendation] || 0) + 1; });
  const overallAverage = Math.round((reviews.reduce((s, r) => s + r.overall, 0) / reviews.length) * 100) / 100;
  return { count: reviews.length, overallAverage, perCriterion, recommendations };
}

module.exports = { TRANSITIONS, STAGES, ORDER, MANAGER_STAGES, MIN_OFFER_SCORE, CRITERIA, canMove, reviewAverage, summariseReviews };
