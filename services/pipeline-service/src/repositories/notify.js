// Publishes candidate notifications to the SNS topic "ats-pipeline-notifications".
// The notifier Lambda is subscribed to the topic and sends the email through the
// external Brevo API. The pipeline never calls the email API itself, so a slow or
// failing email provider can never slow down or break a stage change.
const { SNSClient, PublishCommand } = require('@aws-sdk/client-sns');
const { log } = require('@ats/shared');

const sns = new SNSClient({});

async function notify(type, payload) {
  const topicArn = process.env.NOTIFY_TOPIC_ARN;
  if (!topicArn) { log.warn('NOTIFY_SKIPPED', { type, reason: 'NOTIFY_TOPIC_ARN not set' }); return; }
  try {
    await sns.send(new PublishCommand({
      TopicArn: topicArn,
      Message: JSON.stringify({ type, ...payload, occurredAt: new Date().toISOString() }),
      MessageAttributes: { type: { DataType: 'String', StringValue: type } }
    }));
    log.info('NOTIFICATION_PUBLISHED', { type, applicationId: payload.applicationId });
  } catch (err) {
    log.error('NOTIFICATION_PUBLISH_FAILED', { type, applicationId: payload.applicationId, error: err.message });
  }
}

module.exports = { notify };
