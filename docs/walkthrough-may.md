# May: Recruitment Pipeline + Notifications. Study guide

## Your files
| Layer | Files |
|---|---|
| Frontend | `frontend/js/pipeline.js` (job picker, kanban board, application page, scorecards, interviews, e-mail log, my interviews) |
| Backend | `services/pipeline-service/src/workflow.js` (state machine), `context.js`, `routes/pipeline.js`, `routes/internal.js` |
| Data | `repositories/pipelineRepo.js` (DynamoDB), `repositories/notify.js` (SNS) |
| External API | `services/notifier/src/handler.js` (Brevo), `templates.js` |
| Cloud | `infra/services/30-pipeline.sh`, `40-notifier.sh`, `infra/iam/pipeline-policy.json`, `notifier-policy.json` |
| AWS services | Lambda ×2, DynamoDB (4 tables + GSIs), SNS, Secrets Manager (`ats/email`), SQS trigger, CloudWatch |

## Request flow to explain: "Move to offer"
1. Board or application page → `api('PATCH', /api/pipeline/applications/{id}/stage, {toStage:'offer'})`.
2. API Gateway `ANY /api/pipeline/{proxy+}` → Lambda `ats-pipeline-service`.
3. Router-level `requireAuth()` + `requireRole(recruiter, hiring_manager)`, then `requireRole('recruiter')` for stage moves (HM → 403, SEC-06).
4. `validate()`: toStage in the allowed list → 400.
5. `loadContext()`: Lambda-invokes **candidates** (application) and **jobs** (job); HM scope check.
6. `moveStage()`: `canMove(from, to)` from the `TRANSITIONS` table → 409 ILLEGAL_TRANSITION; rules: reject needs a reason (400); interview needs an interview (409); **offer needs at least one scorecard with an average ≥ 3.0** (409 SCORECARD_REQUIRED / SCORE_TOO_LOW); hire needs an open position; closed job → only reject.
7. Candidates `PATCH /api/internal/applications/{id}/stage` with `fromStage` → DynamoDB conditional update (no double moves) → 409 STALE if someone moved it first.
8. `addHistory()` (append-only `AtsStageHistory`) → if hired, jobs `POST /api/internal/jobs/{id}/hires` (job auto-closes when filled) → `notify('STAGE_CHANGED')` to SNS.
9. 200 `{application, jobAutoClosed}`.

## Notification flow (external integration)
SNS topic (stage/interview events) and SQS queue (application events from Laila) → Lambda
`ats-notifier` → `templates.render()` (HTML-escaped) → `getSecret('ats/email')` (only your notifier role
may read it) → `POST https://api.brevo.com/v3/smtp/email` with header `api-key` → `AtsNotifications`
row (`sent` / `failed` / `skipped`, recipient masked). 5xx → throw → SQS retries (3×, then DLQ) and SNS
async retry; 4xx → recorded as failed. Reserved addresses (`.test`, `.example`, `.invalid`, `.localhost`; tests and
seed data use them) are never sent: `isReservedAddress()` records them as `skipped` (`RESERVED_DOMAIN`), because
bounces would waste the Brevo quota and harm the sender reputation.

## Interview scheduling rules
Future date within 90 days, 15–180 min, video needs an https link and onsite needs a location;
interviewer = active recruiter or **this job's** hiring manager (asked from the jobs service); clash
detection: `interviewer-index` GSI query with a time range + overlap check (409 INTERVIEWER_BUSY) and the
same for the candidate; a shortlisted candidate auto-moves to *interview*; invitation e-mail through SNS.

## Likely questions
- *Why a state machine?* All allowed moves are in one table (`workflow.js`), so no request can skip stages (applied → hired is impossible). INT-08.
- *How do you stop two scorecards from one person?* The table key is (applicationId, reviewerId) with a conditional put → 409. reviewerId comes from the token. INT-13.
- *Why SNS + a separate Lambda?* A stage change never waits for or fails because of Brevo; retries are automatic; the Brevo key is isolated in one function.
- *Where is the Brevo key?* Secrets Manager `ats/email`; not in code, env vars, frontend or git (SEC-18).
- *What can a hiring manager do?* See shortlisted+ candidates of their own jobs, submit scorecards, update their own interviews; never move stages.
- *How is history protected?* Append-only (no update/delete code path, IAM gives no DeleteItem).

## Demo checklist
Board → screening → shortlisted → schedule an interview (try a clash → 409) → HM scorecard → offer (before the scorecard → 409) → hired (job auto-closes) → history timeline → e-mail log; as HM try another manager's board → 403; show notifier logs in CloudWatch.
