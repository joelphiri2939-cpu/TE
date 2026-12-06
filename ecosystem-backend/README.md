# TeachMate Ecosystem Backend

Trusted Firebase Admin SDK service for school operations. Node.js 20+.

## Deploy

A Render blueprint is provided at the repository root. Set these Render environment variables before deploying:

- \`FIREBASE_SERVICE_ACCOUNT_JSON\`: service-account JSON for Firebase project \`grok-7568a\`; keep it in the provider's secret store and never commit it.
- \`ALLOWED_ORIGINS\`: exact comma-separated HTTPS origins for the TeachMate teacher app and TeachMate Office.
- Set \`TEACHMATE_ECOSYSTEM_API\` in the Office and student portal configuration to the deployed HTTPS service URL.

## Routes

- \`GET /health\`
- Staff attendance: \`POST /schools/:schoolId/staff-attendance\`, \`GET /schools/:schoolId/staff-attendance\`
- Leave: \`POST /schools/:schoolId/leave-requests\`, \`PATCH /schools/:schoolId/leave-requests/:requestId\`
- Faculty: \`GET /schools/:schoolId/teachers\`, \`PATCH /schools/:schoolId/teachers/:teacherId/profile\`, \`POST /schools/:schoolId/teachers/:teacherId/revoke\`
- Expenses: \`POST /schools/:schoolId/expenses\`, \`GET /schools/:schoolId/expenses\`, \`PATCH /schools/:schoolId/expenses/:expenseId/review\`
- Payroll: \`POST /schools/:schoolId/payroll-periods\`, \`PATCH /schools/:schoolId/payroll-periods/:periodId/approve\`, \`PATCH /schools/:schoolId/payroll-periods/:periodId/payments/:teacherId\`, \`GET /schools/:schoolId/payroll-periods/:periodId\`
- Progression: \`POST /schools/:schoolId/promotion-batches/preview\`, \`POST /schools/:schoolId/promotion-batches\`
- Homework: create/list/publish assignments, list submissions, mark submissions
- Student portal: \`POST /student-portal/verify\`, student-scoped assignment and submission retrieval, submission creation
- PIN management: \`POST /schools/:schoolId/students/:studentId/portal-pin\`

All staff endpoints require a Firebase ID token in \`Authorization: Bearer <token>\`. Student sessions are issued as Firebase custom tokens with school, class and student claims after matching the student's name, ID, class and scrypt-hashed PIN.

## Data conventions

- ZMW amounts are integer minor units (ngwee), not floating-point values.
- Staff attendance uses one deterministic record ID per teacher and date.
- Homework submissions use the student ID as the document ID to prevent duplicate submissions.
- Teacher revocation disables school membership, not the global Firebase account.

## Current release status

This is a development build. It is not production-ready until:
1. The current Firestore rules are safely updated to prevent direct client writes to trusted-only records and enforce school membership/revocation.
2. Emulator integration tests cover role boundaries, cross-school isolation, student isolation, duplicate submissions, promotion retries and revocation.
3. The service is deployed with a real service-account secret and exact CORS origins.
4. The API URL is configured in both Office and student portal.
5. Existing offline sync, parent portal, payments and attendance workflows pass regression testing.

Do not deploy against production data until those gates are complete.
