# ATS: Applicant Tracking System (Team 29)

Runs on **Floci** (local AWS emulator): API Gateway, Lambda, DynamoDB, S3, SQS, SNS, Secrets Manager, IAM, CloudWatch.
Optional external services: Neon (Postgres) and Brevo (e-mail).

## Requirements

- Docker Desktop (running)
- Node.js 22 or newer
- Git Bash (Windows) or any bash shell
- AWS CLI v2, with a `floci` profile (fake keys, local only):

```bash
aws configure set aws_access_key_id test --profile floci
aws configure set aws_secret_access_key test --profile floci
aws configure set region us-east-1 --profile floci
aws configure set endpoint_url http://localhost:4566 --profile floci
```

No AWS account is needed.

## Configuration

```bash
cp .env.example .env
```

All variables are optional; [.env.example](.env.example) explains each one.

| Variable | Used for | If empty |
|---|---|---|
| `NEON_DATABASE_URL` | Neon Postgres for the jobs service | a local Postgres container is used |
| `BREVO_API_KEY` | Brevo transactional e-mail API | e-mails are recorded as "skipped" |
| `BREVO_SENDER_EMAIL` | verified Brevo sender address | (needed only with a Brevo key) |
| `BREVO_SENDER_NAME` | sender name on e-mails | "ATS Recruitment" |
| `LOCAL_PG_PASSWORD` | password of the local Postgres container | generated automatically |

`.env` is git-ignored. The setup script copies the values into AWS Secrets Manager; the Lambdas read them from
there at runtime. No real key or password is stored in this repository.

## Run

```bash
bash infra/setup-floci.sh     # starts Floci + Postgres and deploys everything (first run: about 10 minutes)
node scripts/seed.js          # demo accounts and data; logins are written to infra/demo-accounts.local.json
```

- Website: http://localhost:4566/ats-web-local/index.html
- AWS console (Floci Dash): http://localhost:4566/_floci/ui

Log in with the accounts in `infra/demo-accounts.local.json` (recruiter, hiring managers, candidates).

## Test

```bash
node --test --test-concurrency=1 "tests/*.test.mjs"   # 22 integration + 18 security tests
bash infra/monitoring-report.sh 30                     # CloudWatch metrics and alarms
```

## Stop and start again

- Stop: `docker compose -f infra/floci/docker-compose.yml down` (data is kept)
- Start again: open Docker Desktop, then `bash infra/setup-floci.sh`
