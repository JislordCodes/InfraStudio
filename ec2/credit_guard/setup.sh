#!/usr/bin/env bash
# Installs the credit guard (see lambda_function.py). Safe to re-run.
# WARNING: once THRESHOLD of usage is reached (or only MIN_LEFT of credit remains), every server, disk, address and
# bucket in the account is permanently deleted.
#
#   AWS_PROFILE=... EMAIL=you@example.com bash ec2/credit_guard/setup.sh
set -euo pipefail
export AWS_REGION="${AWS_REGION:-eu-north-1}" AWS_PAGER=""
THRESHOLD="${THRESHOLD:-190}"
WARN="${WARN:-180}"
MIN_LEFT="${MIN_LEFT:-10}"
EMAIL="${EMAIL:?set EMAIL to the address that gets the warnings}"
NAME=infrastudio-credit-guard
ACCOUNT=$(aws sts get-caller-identity --query Account --output text | tr -d '\r')

cd "$(dirname "$0")"
work=.build
mkdir -p "$work"
trap 'rm -rf "$work"' EXIT

# Budget: usage before credits, added up over one long period (no monthly reset).
cat > "$work/budget.json" <<JSON
{"BudgetName":"$NAME","BudgetType":"COST","TimeUnit":"CUSTOM",
 "TimePeriod":{"Start":"2026-12-01T00:00:00Z","End":"2027-12-31T00:00:00Z"},
 "BudgetLimit":{"Amount":"$THRESHOLD","Unit":"USD"},
 "CostTypes":{"IncludeCredit":false,"IncludeRefund":false}}
JSON
# Recreated on every run so that changed thresholds take effect.
aws budgets delete-budget --account-id "$ACCOUNT" --budget-name $NAME >/dev/null 2>&1 || true
notes=""
for t in "$WARN" "$THRESHOLD"; do
  notes="$notes{\"Notification\":{\"NotificationType\":\"ACTUAL\",\"ComparisonOperator\":\"GREATER_THAN\",\"Threshold\":$t,\"ThresholdType\":\"ABSOLUTE_VALUE\"},\"Subscribers\":[{\"SubscriptionType\":\"EMAIL\",\"Address\":\"$EMAIL\"}]},"
done
echo "[${notes%,}]" > "$work/notifications.json"
aws budgets create-budget --account-id "$ACCOUNT" --budget file://$work/budget.json \
  --notifications-with-subscribers file://$work/notifications.json

cat > "$work/trust.json" <<JSON
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}
JSON
cat > "$work/policy.json" <<JSON
{"Version":"2012-10-17","Statement":[
 {"Effect":"Allow","Action":["ec2:Describe*","ec2:TerminateInstances","ec2:ReleaseAddress","ec2:DeleteVolume","ec2:DeregisterImage","ec2:DeleteSnapshot"],"Resource":"*"},
 {"Effect":"Allow","Action":["s3:ListAllMyBuckets","s3:ListBucket","s3:ListBucketVersions","s3:ListBucketMultipartUploads","s3:DeleteObject","s3:DeleteObjectVersion","s3:AbortMultipartUpload","s3:DeleteBucket"],"Resource":"*"},
 {"Effect":"Allow","Action":["budgets:ViewBudget","freetier:GetAccountPlanState"],"Resource":"*"},
 {"Effect":"Allow","Action":"events:DisableRule","Resource":"arn:aws:events:$AWS_REGION:$ACCOUNT:rule/$NAME"},
 {"Effect":"Allow","Action":["logs:CreateLogGroup","logs:CreateLogStream","logs:PutLogEvents"],"Resource":"*"}
]}
JSON
created_role=0
if ! aws iam get-role --role-name $NAME >/dev/null 2>&1; then
  aws iam create-role --role-name $NAME --assume-role-policy-document file://$work/trust.json >/dev/null
  created_role=1
fi
aws iam put-role-policy --role-name $NAME --policy-name $NAME --policy-document file://$work/policy.json
[ $created_role = 1 ] && sleep 15  # a new role takes a moment to become usable

if command -v zip >/dev/null; then zip -q "$work/guard.zip" lambda_function.py
else powershell.exe -NoProfile -Command "Compress-Archive -Force lambda_function.py $work/guard.zip"; fi
env="Variables={BUDGET_NAME=$NAME,RULE_NAME=$NAME,THRESHOLD_USD=$THRESHOLD,MIN_CREDIT_LEFT_USD=$MIN_LEFT}"
if aws lambda get-function --function-name $NAME >/dev/null 2>&1; then
  aws lambda update-function-code --function-name $NAME --zip-file fileb://$work/guard.zip >/dev/null
  aws lambda wait function-updated --function-name $NAME
  aws lambda update-function-configuration --function-name $NAME --environment "$env" >/dev/null
else
  aws lambda create-function --function-name $NAME --runtime python3.12 \
    --handler lambda_function.lambda_handler --timeout 600 --memory-size 256 \
    --role "arn:aws:iam::$ACCOUNT:role/$NAME" --environment "$env" \
    --zip-file fileb://$work/guard.zip >/dev/null
fi
aws lambda wait function-active-v2 --function-name $NAME

rule_arn=$(aws events put-rule --name $NAME --schedule-expression "rate(1 hour)" --state ENABLED --query RuleArn --output text | tr -d '\r')
aws lambda add-permission --function-name $NAME --statement-id hourly --action lambda:InvokeFunction \
  --principal events.amazonaws.com --source-arn "$rule_arn" >/dev/null 2>&1 || true
aws events put-targets --rule $NAME \
  --targets "Id=guard,Arn=arn:aws:lambda:$AWS_REGION:$ACCOUNT:function:$NAME" >/dev/null
echo "CREDIT_GUARD_READY threshold=$THRESHOLD warn=$WARN email=$EMAIL"
