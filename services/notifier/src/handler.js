// ats-notifier Lambda (owner: May) - the EXTERNAL API integration.
//
// Triggered by:
//   - SNS topic  ats-pipeline-notifications  (stage changes, interview invites/cancellations)
//   - SQS queue  ats-application-events      (application submitted / withdrawn)
// For each event it renders an email and sends it with the Brevo transactional email
// API (https://api.brevo.com/v3/smtp/email). The Brevo API key is stored in AWS Secrets
// Manager ("ats/email") and only this function's IAM role may read it.
// Every attempt is recorded in DynamoDB table AtsNotifications (sent / failed / skipped),
// with the recipient address masked so the table does not hold full emails.
//
// Failure handling:
//   - Brevo 5xx / network error -> throw, so SQS retries the message (then dead-letter queue)
//     and SNS->Lambda async invocation retries twice.
//   - Brevo 4xx (bad request / bad key) -> recorded as failed, not retried (retrying won't help).
const { randomUUID } = require('crypto');
const { PutCommand } = require('@aws-sdk/lib-dynamodb');
// Only the pieces it needs (no Express here: the notifier is not an HTTP API)
const { ddb } = require('@ats/shared/src/dynamo');
const { getSecret } = require('@ats/shared/src/secrets');
const { log } = require('@ats/shared/src/logger');
const { render } = require('./templates');

process.env.SERVICE_NAME = 'notifier';
const TABLE = () => process.env.NOTIFICATIONS_TABLE || 'AtsNotifications';
const BREVO_URL = 'https://api.brevo.com/v3/smtp/email';

const maskEmail = (email = '') => email.replace(/^(.)(.*)(@.*)$/, (m, a, b, c) => `${a}${'*'.repeat(Math.min(b.length, 6))}${c}`);

// Reserved domains (RFC 2606) can never receive mail. Tests and seed data use them, so they are
// skipped instead of sent: bounces would waste the Brevo quota and harm the sender reputation.
const isReservedAddress = (email = '') => /@([^@]*[.])?((test|example|invalid|localhost)|example[.](com|net|org))$/i.test(email.trim());

async function record(event, status, extra = {}) {
  await ddb.send(new PutCommand({
    TableName: TABLE(),
    Item: {
      notificationId: randomUUID(),
      applicationId: event.applicationId || 'unknown',
      type: event.type,
      stage: event.stage,
      recipient: maskEmail(event.candidateEmail),
      status,
      ...extra,
      createdAt: new Date().toISOString()
    }
  }));
}

class RetryableError extends Error {}

async function sendEmail(event) {
  const content = render(event);
  if (!content) return 'not_needed';
  if (!event.candidateEmail) { await record(event, 'skipped', { reason: 'NO_RECIPIENT' }); return 'skipped'; }

  if (isReservedAddress(event.candidateEmail)) {
    await record(event, 'skipped', { reason: 'RESERVED_DOMAIN', subject: content.subject });
    return 'skipped';
  }

  const config = await getSecret(process.env.EMAIL_SECRET_ID || 'ats/email');
  if (!config.brevoApiKey || config.brevoApiKey.startsWith('REPLACE')) {
    log.warn('EMAIL_NOT_CONFIGURED', { type: event.type, applicationId: event.applicationId });
    await record(event, 'skipped', { reason: 'EMAIL_NOT_CONFIGURED', subject: content.subject });
    return 'skipped';
  }

  let res;
  try {
    res = await fetch(BREVO_URL, {
      method: 'POST',
      headers: { 'api-key': config.brevoApiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { email: config.senderEmail, name: config.senderName || 'ATS Recruitment' },
        to: [{ email: event.candidateEmail, name: event.candidateName || event.candidateEmail }],
        subject: content.subject,
        htmlContent: content.html,
        tags: ['ats', event.type]
      }),
      signal: AbortSignal.timeout(8000)
    });
  } catch (err) {
    log.error('EMAIL_NETWORK_ERROR', { type: event.type, applicationId: event.applicationId, error: err.message });
    await record(event, 'failed', { reason: 'NETWORK_ERROR', subject: content.subject });
    throw new RetryableError('Network error calling Brevo');
  }

  const body = await res.json().catch(() => ({}));
  if (res.ok) {
    log.info('EMAIL_SENT', { type: event.type, applicationId: event.applicationId, to: maskEmail(event.candidateEmail), providerMessageId: body.messageId });
    await record(event, 'sent', { providerMessageId: body.messageId, subject: content.subject });
    return 'sent';
  }
  // Brevo error codes are safe to log; the API key is never logged.
  log.error('EMAIL_FAILED', { type: event.type, applicationId: event.applicationId, status: res.status, code: body.code });
  await record(event, 'failed', { reason: `BREVO_${res.status}`, providerCode: body.code, subject: content.subject });
  if (res.status >= 500 || res.status === 429) throw new RetryableError(`Brevo ${res.status}`);
  return 'failed';
}

// Lambda entry point: works for both SNS and SQS events.
exports.handler = async (event) => {
  const records = event.Records || [];
  const failures = [];
  for (const r of records) {
    let message;
    try {
      message = JSON.parse(r.Sns ? r.Sns.Message : r.body);
    } catch {
      log.error('BAD_EVENT', { source: r.eventSource || r.EventSource });
      continue; // malformed message: retrying would never fix it
    }
    try {
      const result = await sendEmail(message);
      log.info('NOTIFICATION_HANDLED', { type: message.type, applicationId: message.applicationId, result, source: r.Sns ? 'sns' : 'sqs' });
    } catch (err) {
      if (!(err instanceof RetryableError)) log.error('NOTIFIER_ERROR', { type: message.type, error: err.message });
      if (r.messageId && !r.Sns) failures.push({ itemIdentifier: r.messageId });
      else throw err; // SNS: let Lambda's async retry handle it
    }
  }
  // SQS partial batch response: only the failed messages are retried.
  return { batchItemFailures: failures };
};

exports._test = { maskEmail, isReservedAddress, sendEmail };
