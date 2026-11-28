// Pipeline data in DynamoDB (owner: May).
//   AtsStageHistory   PK applicationId, SK historyId ("<ISO time>#<random>")   GSI job-index (jobId)
//                     Append-only audit trail of every stage change. Never updated or deleted.
//   AtsReviews        PK applicationId, SK reviewerId
//                     One scorecard per reviewer per application (the key makes a 2nd one impossible).
//   AtsInterviews     PK interviewId    GSI application-index (applicationId, scheduledAt)
//                                       GSI interviewer-index (interviewerId, scheduledAt)
//   AtsNotifications  PK notificationId GSI application-index (applicationId, createdAt)   (written by the notifier)
const { randomUUID } = require('crypto');
const { PutCommand, QueryCommand, GetCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { ddb, readAll, conflict } = require('@ats/shared');

const T = {
  history: () => process.env.HISTORY_TABLE || 'AtsStageHistory',
  reviews: () => process.env.REVIEWS_TABLE || 'AtsReviews',
  interviews: () => process.env.INTERVIEWS_TABLE || 'AtsInterviews',
  notifications: () => process.env.NOTIFICATIONS_TABLE || 'AtsNotifications'
};
const query = (cmd) => readAll((c) => ddb.send(new QueryCommand(c)), cmd);

// ---- Stage history --------------------------------------------------------
async function addHistory(entry) {
  const changedAt = new Date().toISOString();
  const item = { ...entry, changedAt, historyId: `${changedAt}#${randomUUID().slice(0, 8)}` };
  await ddb.send(new PutCommand({ TableName: T.history(), Item: item }));
  return item;
}
const listHistory = (applicationId) => query({
  TableName: T.history(), KeyConditionExpression: 'applicationId = :a', ExpressionAttributeValues: { ':a': applicationId }
});
const historyForJob = (jobId) => query({
  TableName: T.history(), IndexName: 'job-index', KeyConditionExpression: 'jobId = :j', ExpressionAttributeValues: { ':j': jobId }
});

// ---- Reviews (scorecards) -------------------------------------------------
async function addReview(review) {
  try {
    await ddb.send(new PutCommand({
      TableName: T.reviews(), Item: review,
      ConditionExpression: 'attribute_not_exists(applicationId) AND attribute_not_exists(reviewerId)'
    }));
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') throw conflict('You have already submitted a scorecard for this candidate.', 'ALREADY_REVIEWED');
    throw err;
  }
  return review;
}
const listReviews = (applicationId) => query({
  TableName: T.reviews(), KeyConditionExpression: 'applicationId = :a', ExpressionAttributeValues: { ':a': applicationId }
});

// ---- Interviews -----------------------------------------------------------
async function getInterview(interviewId) {
  const out = await ddb.send(new GetCommand({ TableName: T.interviews(), Key: { interviewId } }));
  return out.Item || null;
}
async function addInterview(data) {
  const item = { interviewId: randomUUID(), status: 'scheduled', createdAt: new Date().toISOString(), ...data };
  await ddb.send(new PutCommand({ TableName: T.interviews(), Item: item }));
  return item;
}
const interviewsForApplication = (applicationId) => query({
  TableName: T.interviews(), IndexName: 'application-index',
  KeyConditionExpression: 'applicationId = :a', ExpressionAttributeValues: { ':a': applicationId }
});
// Interviews of one interviewer that START within a time window (used for clash detection).
const interviewsForInterviewer = (interviewerId, fromIso, toIso) => query({
  TableName: T.interviews(), IndexName: 'interviewer-index',
  KeyConditionExpression: 'interviewerId = :i AND scheduledAt BETWEEN :f AND :t',
  ExpressionAttributeValues: { ':i': interviewerId, ':f': fromIso, ':t': toIso }
});
async function setInterviewStatus(interviewId, fromStatus, status, extra = {}) {
  try {
    const out = await ddb.send(new UpdateCommand({
      TableName: T.interviews(), Key: { interviewId },
      UpdateExpression: 'SET #s = :s, updatedAt = :now, updatedBy = :by, outcomeNotes = :n',
      ConditionExpression: '#s = :from',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':s': status, ':from': fromStatus, ':now': new Date().toISOString(), ':by': extra.updatedBy, ':n': extra.notes || null },
      ReturnValues: 'ALL_NEW'
    }));
    return out.Attributes;
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') return null;
    throw err;
  }
}

// ---- Notifications (read side; the notifier Lambda writes them) ----------
const notificationsForApplication = (applicationId) => query({
  TableName: T.notifications(), IndexName: 'application-index',
  KeyConditionExpression: 'applicationId = :a', ExpressionAttributeValues: { ':a': applicationId }
});

module.exports = {
  addHistory, listHistory, historyForJob,
  addReview, listReviews,
  getInterview, addInterview, interviewsForApplication, interviewsForInterviewer, setInterviewStatus,
  notificationsForApplication
};
