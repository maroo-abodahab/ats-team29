#!/usr/bin/env bash
# [May] Notifier: external Brevo email API
#   Lambda ats-notifier, subscribed to the SNS topic and triggered by the SQS queue
source "$(dirname "$0")/../lib.sh"
step "Notifier (May)"
create_role "$ROLE_NOTIFIER" "$INFRA_DIR/iam/notifier-policy.json"
ENV='{"Variables":{"NODE_ENV":"production","SERVICE_NAME":"notifier","NOTIFICATIONS_TABLE":"AtsNotifications","EMAIL_SECRET_ID":"ats/email"}}'
deploy_function "$FN_NOTIFIER" "$ROLE_NOTIFIER" notifier src/handler.handler "$ENV" 256 15
FN_ARN="arn:aws:lambda:$REGION:$ACCOUNT:function:$FN_NOTIFIER"

# SNS -> Lambda (pipeline notifications)
ok aws lambda add-permission --function-name "$FN_NOTIFIER" --statement-id sns-invoke --action lambda:InvokeFunction \
  --principal sns.amazonaws.com --source-arn "$TOPIC_ARN"
if ! aws sns list-subscriptions-by-topic --topic-arn "$TOPIC_ARN" --query 'Subscriptions[].Endpoint' --output text | grep -q "$FN_NOTIFIER"; then
  aws sns subscribe --topic-arn "$TOPIC_ARN" --protocol lambda --notification-endpoint "$FN_ARN" >/dev/null
fi
echo "  SNS $TOPIC -> $FN_NOTIFIER"

# SQS -> Lambda (application events); only failed messages are retried
EXISTING=$(aws lambda list-event-source-mappings --function-name "$FN_NOTIFIER" --query 'EventSourceMappings[0].UUID' --output text 2>/dev/null)
if [ -z "$EXISTING" ] || [ "$EXISTING" = "None" ]; then
  aws lambda create-event-source-mapping --function-name "$FN_NOTIFIER" --batch-size 5 \
    --event-source-arn "arn:aws:sqs:$REGION:$ACCOUNT:$QUEUE" --function-response-types ReportBatchItemFailures >/dev/null
fi
echo "  SQS $QUEUE -> $FN_NOTIFIER"
