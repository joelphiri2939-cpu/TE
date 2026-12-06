# TeachMate Ecosystem Backend

Trusted server-side operations for staff attendance and leave management.

## Required environment

- `FIREBASE_SERVICE_ACCOUNT_JSON`: Firebase service-account JSON as a single-line environment value. Never commit this value.
- `ALLOWED_ORIGINS`: comma-separated exact deployed origins for TeachMate App and TeachMate Office.
- `PORT`: optional; defaults to 3001.

## Endpoints

- `GET /health`
- `POST /schools/:schoolId/staff-attendance`
- `POST /schools/:schoolId/leave-requests`
- `PATCH /schools/:schoolId/leave-requests/:requestId`

Every protected endpoint requires `Authorization: Bearer <Firebase ID token>`.

## Data paths

- `schools/{schoolId}/staffAttendance/{teacherId_YYYY-MM-DD}`
- `schools/{schoolId}/leaveRequests/{requestId}`
- `schools/{schoolId}/auditLog/{eventId}`

## Important

This backend is an initial trusted-service layer, not yet production-deployable. Firestore rules must be updated to deny direct client writes to these sensitive collections and permit only intended reads. Before deployment, confirm the deployed user-role fields and teacher membership lifecycle against the production database, add emulator/integration tests, set exact CORS origins, and configure the service account only in the hosting provider's secret manager. Do not deploy until those steps are complete.
