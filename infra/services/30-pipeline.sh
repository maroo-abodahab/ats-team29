#!/usr/bin/env bash
# [May] Recruitment Pipeline service
#   DynamoDB AtsStageHistory, AtsReviews, AtsInterviews, AtsNotifications | SNS topic
#   IAM role ats-pipeline-role | Lambda ats-pipeline-service
source "$(dirname "$0")/../lib.sh"
step "Pipeline service (May)"
create_table AtsStageHistory \
  "AttributeName=applicationId,AttributeType=S AttributeName=historyId,AttributeType=S AttributeName=jobId,AttributeType=S" \
  "AttributeName=applicationId,KeyType=HASH AttributeName=historyId,KeyType=RANGE" \
  '[{"IndexName":"job-index","KeySchema":[{"AttributeName":"jobId","KeyType":"HASH"}],"Projection":{"ProjectionType":"ALL"}}]'
create_table AtsReviews "AttributeName=applicationId,AttributeType=S AttributeName=reviewerId,AttributeType=S" \
  "AttributeName=applicationId,KeyType=HASH AttributeName=reviewerId,KeyType=RANGE"
create_table AtsInterviews \
  "AttributeName=interviewId,AttributeType=S AttributeName=applicationId,AttributeType=S AttributeName=interviewerId,AttributeType=S AttributeName=scheduledAt,AttributeType=S" \
  "AttributeName=interviewId,KeyType=HASH" \
  '[{"IndexName":"application-index","KeySchema":[{"AttributeName":"applicationId","KeyType":"HASH"},{"AttributeName":"scheduledAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"ALL"}},{"IndexName":"interviewer-index","KeySchema":[{"AttributeName":"interviewerId","KeyType":"HASH"},{"AttributeName":"scheduledAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"ALL"}}]'
create_table AtsNotifications \
  "AttributeName=notificationId,AttributeType=S AttributeName=applicationId,AttributeType=S AttributeName=createdAt,AttributeType=S" \
  "AttributeName=notificationId,KeyType=HASH" \
  '[{"IndexName":"application-index","KeySchema":[{"AttributeName":"applicationId","KeyType":"HASH"},{"AttributeName":"createdAt","KeyType":"RANGE"}],"Projection":{"ProjectionType":"ALL"}}]'

echo "  SNS topic $TOPIC"
ok aws sns create-topic --name "$TOPIC"

create_role "$ROLE_PIPELINE" "$INFRA_DIR/iam/pipeline-policy.json"
ENV="{\"Variables\":{\"NODE_ENV\":\"production\",\"SERVICE_NAME\":\"pipeline-service\",\"HISTORY_TABLE\":\"AtsStageHistory\",\"REVIEWS_TABLE\":\"AtsReviews\",\"INTERVIEWS_TABLE\":\"AtsInterviews\",\"NOTIFICATIONS_TABLE\":\"AtsNotifications\",\"NOTIFY_TOPIC_ARN\":\"$TOPIC_ARN\",\"CORS_ORIGINS\":\"$WEB_ORIGIN\",\"JOBS_FUNCTION\":\"$FN_JOBS\",\"CANDIDATES_FUNCTION\":\"$FN_CANDIDATES\"}}"
deploy_function "$FN_PIPELINE" "$ROLE_PIPELINE" pipeline-service src/lambda.handler "$ENV" 256 15
