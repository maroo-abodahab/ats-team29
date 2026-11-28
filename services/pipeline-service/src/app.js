// Pipeline service (owner: May): stage workflow, scorecards, interviews, notifications.
// Deployed as its own Lambda (ats-pipeline-service) behind API Gateway route /api/pipeline/*.
// Emails are sent by a SECOND Lambda (ats-notifier, also May's) via SNS and SQS.
const { createApp, rateLimit } = require('@ats/shared');
const { router: pipelineRoutes } = require('./routes/pipeline');
const internalRoutes = require('./routes/internal');

module.exports = createApp({
  serviceName: 'pipeline-service',
  healthPath: '/api/health/pipeline',
  mount(app) {
    app.use('/api/internal', internalRoutes);
    app.use('/api', rateLimit({ windowMs: 60_000, max: 120, keyPrefix: 'pipeline' }));
    app.use('/api/pipeline', pipelineRoutes);
  }
});
