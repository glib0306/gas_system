# IGPMS

Integrated Gas Protection and Monitoring System. Supervisory monitoring only: the certified safety system stays independent of this software (SRS 1.6).

## Documents

| Document | File |
|---|---|
| Hardware Requirements Specification | [IGPMS-HRS-001-v1.1.md](IGPMS-HRS-001-v1.1.md) |
| Software Requirements Specification | [IGPMS-SRS-001-v1.1.md](IGPMS-SRS-001-v1.1.md) |
| Hardware Design Document | [IGPMS-HDD-001-v1.0.md](IGPMS-HDD-001-v1.0.md) |
| Software Design Document | [IGPMS-SDD-001-v1.0.md](IGPMS-SDD-001-v1.0.md) |
| Database schema | [db/migrations/001_initial_schema.sql](db/migrations/001_initial_schema.sql) |
| User guide (web client) | [userguide.pdf](userguide.pdf), built by `python scripts/docs/userguide.py userguide.pdf` (needs reportlab and Pillow). Screenshots are in `scripts/docs/img/`, taken from the built web client on test data |

## Code

| Package | Contents | SDD |
|---|---|---|
| `packages/shared` | Quality codes, 4-20 mA fault bands, message types and validation, MQTT topics, MySQL pool | 3, 4.1 |
| `services/ingest` | Batch processing, duplicate detection, stale and comm-loss tracking, database write buffer with disk journal, MySQL store, MQTT runtime | 4, 6.3 |
| `services/alarm` | Alarm conditions, ISA-18.2 state machine with restore after restart, flood detection, MySQL store, MQTT runtime | 5 |
| `services/api` | REST API and WebSocket push: login with Argon2id and TOTP, sessions, CSRF, alarm actions through the alarm service, telemetry and history, audit search and chain check, incidents and emergency procedures, safety system and ventilation status, site and device setup, maintenance and calibration, workers and exposure, reports, role permissions, backup and update records | 7, 8, 10 |
| `services/agg` | Aggregation job: 1-minute and 15-minute tiers, rebuild of buckets with late rows, event copies, partition creation and retention drops | 6.2, 6.4 |
| `services/safety-poller` | Read-only Modbus TCP client (function codes 1-4 only), address parsing and read grouping, detector quality from fault and inhibit channels, link-loss reporting | 4.5 |
| `services/web` | Operator web client (Next.js static export, MUI): login with the MFA step and MFA enrolment (QR code), live alarm list with priority shapes, flashing, horn and keyboard acknowledge, live values with the display rule, dashboard, floor plans, history, emergency screen, safety systems and ventilation, maintenance, people and exposure, reports, alarm rules and the other changes with two-person approval, site setup, users, role permissions, backups and updates, notification routes, audit chain check, push notices | 12 |
| `services/notify` | Notification service: mail over SMTP and on-premises push over MQTT for the routes set in the web client, escalation of unacknowledged alarms, retries with back-off, delivery record | 7.4 |
| `services/import` | Import service: docking station files (bump tests, calibrations) and access control exports (zone presence), one transaction per file, archive and reject folders | 2.1 |
| `services/ai` | AI service skeleton in Python 3.12: robust z-score, flat-line fault rule, Holt forecasts; writes `ai_predictions` and the `ai` topic only | 9 |
| `services/gateway-sim` | Simulated edge gateway: Last Will, fault currents, offline buffering and backfill | 13 |
| `deploy` | Containerfile, systemd units, settings examples, signed offline bundle, install, migrations, database accounts, backups. See [deploy/README.md](deploy/README.md) | 11 |
| `scripts/load`, `scripts/failover` | Load test at 20,000 tags and failover test for the active-one-only services | 11.3, NFR-018 |
| `tests/e2e` | Gateway to alarm pipeline, and simulated safety controller to alarm pipeline, through an in-process MQTT broker | 2.2, 2.3, 4.5 |
| `tests/integration` | The same against a real MySQL 8.4 database | 6 |

Not written yet: the OPC UA adapter for the safety poller, which waits for the controller choice. The AI service has the statistical models only; trained models arrive as signed packages (SDD 9).

## Requirements

Node.js 12.22 and npm 6.14. MySQL 8.4 LTS for the integration tests.

The whole repository shares one `node_modules` at the root. npm 6 has no workspaces, so every dependency is listed in the root `package.json`, and `@igpms/shared` is linked from `packages/shared` with a `file:` dependency. The package files under `packages/` and `services/` only name the package and its entry point.

Main versions, chosen as the newest that still run on Node 12:

| Part | Version | Note |
|---|---|---|
| TypeScript | 5.0.4 | TypeScript 5.1 and later need Node 14.17 |
| Jest, ts-jest | 28.1 | Vitest does not run on Node 12 |
| Express | 4.21 | `express-async-errors` passes errors from async handlers to the error handler, which Express 5 did on its own |
| mqtt | 4.3 | `connectAsync`, `publishAsync`, `subscribeAsync` and `endAsync` come from `@igpms/shared` |
| mysql2 | 2.3 | |
| Next.js | 12.3 | static export with `next export` |
| React | 18.3 | |
| MUI | 5.18 | |
| Argon2id | hash-wasm 4.12 | Node 12 has no built-in Argon2; the stored PHC strings are the same |

The code is compiled to CommonJS for ES2019, and `@types/node` 12 makes the compiler reject Node APIs that Node 12 does not have. Node 12 stopped getting security fixes in April 2022, so plan the move to a supported Node release before the system goes live.

## Commands

```
npm install
npm test               # unit and end-to-end tests
npm run test:coverage  # tests plus the coverage gate from SDD 13
npm run typecheck
npm run build          # compile every package to its dist folder
npm run web:build      # build the web client to services/web/out
npm run dev:broker     # plain MQTT broker on 127.0.0.1:1883 for development
```

On Windows, run these from a shell whose current folder starts with an upper-case drive letter (`C:\...`, which is what Explorer and a new terminal give). If the folder was entered as `c:\...`, Node loads React twice under the two spellings and the web build fails with `Cannot read property 'useContext' of null`.

## Running the services

Build first (`npm run build`). Each service is started with `npm start` in its folder, or `node services/<name>/dist/main.js`. Settings come from environment variables. Secrets can be given as a file path in `NAME_FILE` instead of `NAME`. A service with missing or wrong settings lists every problem and exits.

| Variable | Used by | Meaning |
|---|---|---|
| `IGPMS_SITE` | all | Site code, for example `S01` |
| `IGPMS_MQTT_URL` | all | Default `mqtts://127.0.0.1:8883` |
| `IGPMS_MQTT_CA_FILE`, `IGPMS_MQTT_CERT_FILE`, `IGPMS_MQTT_KEY_FILE` | all | Site CA and the service's client certificate; required for `mqtts` |
| `IGPMS_DB_URL_FILE` or `IGPMS_DB_URL` | all | `mysql://user:password@host:3306/igpms_db` |
| `IGPMS_DB_CA_FILE` | all | CA for MySQL TLS, optional |
| `IGPMS_JOURNAL_DIR` | ingest | Local directory for the database outage journal |
| `IGPMS_SAFETY_SYSTEM` | safety-poller | `safety_systems.tag` to read; one process per controller |
| `IGPMS_AGG_INTERVAL_MS` | agg | Default 60000 |
| `IGPMS_HTTP_HOST`, `IGPMS_HTTP_PORT` | api | Default `0.0.0.0`, `8443` |
| `IGPMS_TLS_CERT_FILE`, `IGPMS_TLS_KEY_FILE` | api | Server certificate; required unless `IGPMS_ALLOW_PLAIN_HTTP=1` (development only) |
| `IGPMS_MFA_KEY_FILE` | api | 32-byte key, raw or base64, for stored TOTP secrets |
| `IGPMS_ALLOWED_ORIGINS` | api | Comma-separated WebSocket origins; default is the same host |
| `IGPMS_WEB_ROOT` | api | Folder of the built web client (`services/web/out`); when set the API serves it on the same origin |
| `IGPMS_PLAN_DIR` | api | Folder of the floor plan images |
| `IGPMS_GATEWAY_CA_FILE` | api | CA for gateway client certificates. When set, a gateway can fetch `GET /gateways/:id/config` with its own certificate, matched by fingerprint |
| `IGPMS_NOTIFY_POLL_MS`, `IGPMS_NOTIFY_MAX_ATTEMPTS` | notify | Default 2000 and 5 |
| `IGPMS_SMTP_URL`, `IGPMS_SMTP_FROM` | notify | `smtp://` or `smtps://` mail relay and sender. Without a URL, mail is recorded as failed and push still works |
| `IGPMS_SMTP_REQUIRE_TLS`, `IGPMS_SMTP_CA_FILE`, `IGPMS_SMTP_USER`, `IGPMS_SMTP_PASSWORD_FILE` | notify | STARTTLS required by default; optional CA and login |
| `IGPMS_IMPORT_INBOX`, `IGPMS_IMPORT_ARCHIVE`, `IGPMS_IMPORT_REJECTED` | import | Folders; the inbox has `dock/<source>/` and `access/<source>/` |
| `IGPMS_IMPORT_SCAN_MS`, `IGPMS_IMPORT_SETTLE_MS`, `IGPMS_IMPORT_MAX_MB` | import | Default 30000, 10000 (a file must be unchanged this long), 50 |

Ingest, alarm, agg, notify, import and safety-poller run on the active server only: each waits for a MySQL named lock before starting, so a second copy stays on standby and takes over when the first stops. Every service publishes a heartbeat on `igpms/v1/<site>/sys` every 5 seconds and stops cleanly on SIGTERM.

For development without Mosquitto, `node scripts/dev-broker.js 1883` starts a plain MQTT broker on 127.0.0.1 (no TLS, no access control), and `IGPMS_MQTT_URL=mqtt://127.0.0.1:1883` points the services at it.

## Database

Apply the migrations with `deploy/db/migrate.sh`, which runs the pending ones in order and refuses to touch an existing database without a recent backup:

```
deploy/db/migrate.sh admin.cnf db/migrations --fresh            # first install
deploy/db/migrate.sh admin.cnf db/migrations --backup-id <id>   # update
```

| Migration | Adds |
|---|---|
| 001 | Schema, seed roles and permissions, database roles |
| 002 | Alarm state snapshot columns |
| 003 | Aggregation state; table-level API grants |
| 004 | `igpms_poller_role` |
| 005 | Floor plan size, zone outlines, alarm history index |
| 006 | `notification_routes`, delivery tracking columns, `igpms_notify_role` |
| 007 | `igpms_import_role`, duplicate-check indexes for dock records, backup role rights on `backup_records` and the binary log |
| 008 | MFA enrolment: `users.mfa_setup_hash` and `mfa_setup_expires`, `sessions.mfa_enrol_enc` |
| 009 | `users.mfa_last_step`: each authenticator code is accepted once |
| 010 | Indexes on `ai_predictions` for the AI dashboard lists and model performance |
| 011 | `ai_models`: signing key id, signature and the signed manifest bytes of each registered package |
| 012 | Emergency: `incidents.severity_at`, `emergency_contacts`, `emergency_procedures` (versioned, approved by change request), `incident_accountability`; notify role reads incidents |
| 013 | `exposure_results` detail, calculation time and user, one result per worker, gas, period and source; `software_updates` |

`deploy/db/create-accounts.sh` creates one TLS-only account per service with its role and writes the connection secrets.

Migration 003 replaces the API role's schema-wide grant with table grants, so the API account has only SELECT and INSERT on `audit_log`.

## API

All routes are under `/api/v1`. Requests that change state need the `X-CSRF-Token` header with the token returned at login. Errors have the form `{"error": {"code", "message", "requestId"}}`.

| Method and path | Permission | Notes |
|---|---|---|
| `POST /auth/login` | none | `{username, password}`. 5 wrong passwords lock the account for 15 minutes (423). Without MFA, `permissionsNeedingMfa` lists the permissions this session may not use (SDD 10.3) |
| `POST /auth/mfa` | session | `{code}`, when login returned `mfaRequired: true`. Each code works once: a reused one gets 401 `MFA_CODE_USED` |
| `POST /auth/mfa/enrol/start` | session | `{setupCode}`, when login returned `mfaSetupRequired: true`. Returns `{secret, uri, issuer, account}` for the authenticator app |
| `POST /auth/mfa/enrol/confirm` | session | `{code}` from the app. Links the authenticator and completes the login |
| `POST /auth/logout`, `GET /auth/me` | session | |
| `GET /alarms?state=open\|closed\|all&zoneId=` | `alarm.view` or `alarm.view_own` | Unacknowledged first, then by priority |
| `GET /alarms/:id` | same | Alarm with its event history |
| `POST /alarms/:id/ack` | `alarm.ack` | Optional `{comment}` |
| `POST /alarms/:id/reset` | `alarm.reset` | Latched alarms after they clear |
| `POST /alarms/:id/shelve` | `alarm.shelve` | `{until, reason}`. Not for CRITICAL (409). 1 minute to 12 hours. |
| `POST /alarms/:id/unshelve` | `alarm.shelve` | |
| `POST /alarms/:id/comment` | `alarm.ack` | `{comment}` |
| `GET /zones` | `monitor.view` or `monitor.view_own` | Zones the user may see, with their facility |
| `GET /telemetry/latest?zoneId=` | `monitor.view` or `monitor.view_own` | Old values are reported STALE |
| `GET /telemetry/history?channelId&from&to&tier=` | same | Tier chosen from the range unless given |
| `GET /audit`, `GET /audit/verify` | `audit.view` | Filters `from`, `to`, `userId`, `action`, `afterId`, `limit` (max 1000). Oldest first; `order=desc` gives the newest first. Each record has `userName` |
| `GET /system/health` | none | |
| `GET /system/services` | `system.admin` or `monitor.view` | Services seen on the heartbeat topic since the API started, up or down |
| `GET /alarm-rules`, `GET /alarm-rules/:id` | `alarm.view` or `alarm.configure` | |
| `POST /alarm-rules`, `PATCH /alarm-rules/:id` | `alarm.configure` | Creates a change request (202), nothing changes yet. PATCH takes `{baseVersion, changes, reason}` |
| `GET /change-requests?status&entity=` | `change.request`, `change.approve` or `alarm.configure` | Entities: `alarm_rules`, `ai_model_deployments`, `emergency_procedures`, `channel_fault_bands`, `role_permissions`. The approve answer names `entity`, `entityId` and an id field for the entity (`ruleId`, `deploymentId`, `procedureId`, `channelId`, `roleId`) |
| `POST /change-requests/:id/approve`, `.../reject` | `change.approve` | A second person only (403 for the requester). 409 if the rule changed meanwhile. Reject needs a note |
| `GET /roles` | `user.manage`, `role.manage`, `system.admin` or `alarm.configure` | |
| `GET /users`, `GET /users/:id`, `POST /users`, `PATCH /users/:id` | `user.manage` (with MFA) | Roles with privileged permissions can only be given or taken by someone who holds them. Auditor stays alone. No self-disable or self-lockout. Password reset, disable, MFA reset and role changes end the user's sessions. Creating a user with MFA, turning MFA on, or `resetMfa` returns a one-time `mfaSetupCode` (valid 72 hours) for the user's first login. Roles with administration, AI deployment or change approval need `mfaRequired`. The Super Administrator may give AI Engineer; no user may hold both `ai.deploy` and `change.approve` |
| `GET /ai/models` | `ai.view` | Models, deployments and status. Performance per deployment over the last 7 days: alerts and reviewed false alerts per 100 channels per week (SRS FR-011). Shadow figures only for holders of `ai.deploy` or `change.approve` |
| `GET /ai/predictions?outcome&shadow=1&reviewed=yes\|no&from&to&zoneId&channelId&deploymentId&limit` | `ai.view` | Newest first; by default the last 24 hours and the outcomes worth a look. `shadow=1` needs `ai.deploy` or `change.approve` |
| `GET /ai/predictions/:id` | `ai.view` | With its reviews. A shadow result is a 404 to those who may not see it |
| `POST /ai/predictions/:id/review` | `ai.review` | `{verdict: useful\|false_alert\|unclear, comment}`. A comment is required unless useful. Shadow results are not reviewed (409). Audited |
| `GET /ai/forecasts?zoneId&limit` | `ai.view` | Newest forecast per channel from the last 5 minutes, with the first alarm setpoint it reaches; nearest first |
| `POST /ai/deployments` | `ai.deploy` (with MFA) | `{modelId, stage, confidenceThreshold, scope, replaces, reason}`. `stage: shadow` starts a shadow run at once (201, audited). `stage: active` creates a change request (202) once the model has run 30 days in shadow; `replaces` names an active deployment to retire on approval |
| `POST /ai/deployments/:id/retire` | `ai.deploy` (with MFA) | `{reason}`. Ends a shadow run at once, or creates a change request to retire an active deployment |
| `POST /change-requests/:id/approve` for an AI deployment | `change.approve` | Checks the 30 days and the deployment states again; if they no longer hold, the request is marked failed (409) |
| `GET /reports/alarms?from&to&format=json\|csv` | `report.view` | ISA-18.2 figures: rates, floods, top 10, chattering, stale, time to acknowledge. Up to 92 days |
| `GET /reports/monitoring\|incidents\|calibration\|maintenance\|exposure?from&to&facilityId&format=json\|csv` | `report.view`; exposure also needs `exposure.view` | `{summary, sections: [{title, columns, rows}], notes}`. Monitoring gives min, average, max, availability and alarms per channel from the 1-minute tier up to 7 days, the 15-minute tier beyond. Each exposure report view is audited. Up to 92 days |
| `GET /incidents?status=active\|open\|contained\|closed\|all&from&to`, `GET /incidents/:id` | `incident.manage`, `leak.confirm`, `alarm.view` or `monitor.view` | The single incident has events, leaks, linked and open alarms in its zones, notifications, roll call and the procedures for its zones |
| `POST /incidents`, `PATCH /incidents/:id` | `incident.manage` | Code `INC-YYYY-NNNN`. Zones must share one facility. Open and contained go both ways; closing needs a summary and is final |
| `POST /incidents/:id/events`, `.../ack`, `.../leaks`, `.../roll-call`, `PUT .../accountability/:workerId` | `incident.manage` (ack: any reader) | Every write is audited and sent on the `incidents` WebSocket channel |
| `POST /incidents/:id/leak-confirmation` | `leak.confirm` | `{leakId, result: confirmed\|rejected, verificationMethod, note}` |
| `GET`, `POST`, `PATCH /emergency-contacts` | read as incidents; write `incident.manage` | Audited |
| `GET /emergency-procedures?all=1&code`, `POST`, `PATCH /emergency-procedures/:code` | read as incidents; write `incident.manage` or `change.request` | Writes create a change request; each approval adds a version |
| `GET /safety-systems`, `GET /ventilation?zoneId` | `monitor.view` | Read-only. A controller is stale after max(10 s, 3 polls) without a report. Fans show running, stopped, fault, low airflow (under 80 % of design) or unknown |
| `GET`, `POST`, `PATCH /facilities`, `/buildings`, `/floors`, `/zones` | `facility.manage` | The admin list of floors and zones is `?view=admin`. No deletes; each change goes to `config_history` and the audit log |
| `GET`, `POST`, `PATCH /gateways`, `/devices`, `/channels` | `device.manage` | Channel tags are `<device tag>.<param>`. The admin channel list is `?view=admin` |
| `GET`, `PUT /channels/:id/fault-bands` | read `device.manage`, `facility.manage`, `maintenance.manage` or `monitor.view`; PUT `device.manage` | PUT creates a change request. One valid band, no overlaps, 0 to 25 mA |
| `GET /gateways/:id/config` | gateway client certificate or `device.manage` | Channels and fault bands for the gateway |
| `GET`, `POST`, `PATCH /maintenance`, `GET /maintenance/devices` | read `maintenance.manage`, `device.manage` or `report.view`; write `maintenance.manage` | Done and cancelled are final |
| `GET`, `POST /calibration`, `GET`, `POST /bump-tests` | same as maintenance | Records cannot be changed. Expired calibration gas is refused. A pass or adjusted calibration with `nextDue` moves the channel's calibration due date |
| `GET`, `POST`, `PATCH /workers`, `/workers/:id/training` | read `personnel.manage`, `exposure.view` or `incident.manage`; write `personnel.manage` | Badge and account links only for `personnel.manage` |
| `GET`, `POST`, `PATCH /exposure-limits` | write `personnel.manage` | |
| `GET /exposure`, `POST /exposure/calculate` | `exposure.view` (`exposure.view_own` sees only the user's own worker record) | Calculate takes `{date}` or `{from, to}` up to 24 hours and a limit source. Method `zone_estimate_v1`: badge presence times the zone's highest 1-minute average |
| `PUT /roles/:id/permissions` | `role.manage` (with MFA) | `{permissions, reason}`, the full new list. Creates a change request. Refused if no other role held by an active user would keep `role.manage`, `change.approve`, `user.manage` or `system.admin`, or if the role would gain an MFA permission while some of its users lack MFA |
| `GET /permissions` | `role.manage`, `user.manage` or `system.admin` | |
| `GET /system/backups`, `POST /system/backups/restore-tests` | `system.admin` (with MFA) | History, last full backup, last restore test, overdue flags (26 hours, 35 days). The POST records a restore test done by hand |
| `GET`, `POST /system/updates` | `system.admin` (with MFA) | The running version and the update record. Failed or rolled-back updates need notes |
| `GET`, `POST`, `PATCH /notification-routes` | `system.admin` or `alarm.configure` | Every change audited with a reason |
| `GET /notifications?status&alarmId&limit` | `system.admin`, `alarm.configure` or `audit.view` | Delivery record |
| `GET /import-jobs?kind&status&limit`, `GET /import-jobs/:id` | `system.admin`, `maintenance.manage`, `personnel.manage` or `audit.view` | The single job includes its error summary |

The WebSocket is at `/api/v1/ws` and uses the session cookie. Send `{"op": "subscribe", "channels": ["alarms", "telemetry", "zone:<id>"]}`. Telemetry comes every 250 ms as `{"type": "telemetry.updated", "samples": [...]}` with the newest value per channel. Alarm events (`alarm.created`, `alarm.acknowledged`, `alarm.resolved`, `alarm.state_changed`) come at once and carry the rule's type, setpoint, message, operator action, unit and zone, so the client can show them without another request.

Push notifications for the signed-in user arrive on the same socket as `{"type": "notification", "notification": {...}}`.

The `incidents` channel sends `incident.created` and `incident.updated` with the incident; new events, leaks and roll call changes come as `incident.updated`. It needs `incident.manage`, `leak.confirm`, `alarm.view` or `monitor.view`.

More channels, each refused with `FORBIDDEN` without the permission:

| Channel | Permission | Events |
|---|---|---|
| `sensors` | any socket user; zones as for telemetry | `sensor.status_changed` `{channelId, zoneId, from, to, ts}` when a channel's quality changes; `sensor.communication_lost` and `sensor.communication_restored` `{sourceType: gateway|safety_system, sourceId, tag, channelIds, zoneIds}` from the gateway and poller status topics |
| `plant` | `monitor.view` | `ventilation.status_changed` `{from, to, ventilation}` and `safety_system.status_changed` `{from, to, safetySystem}` (to is the status, or `stale`). Polled every 5 s while someone listens |
| `ai` | `ai.view` | `ai.anomaly_detected` `{advisory: true, prediction}` for watch, anomaly and sensor fault results of active models |
| `maintenance` | `maintenance.manage`, `device.manage` or `report.view` | `maintenance.due` `{task}` when an open task falls due and again when it becomes overdue. Polled every 60 s while someone listens |
| `system` | `system.admin` or `monitor.view` | `system.health_changed` `{service, instance, state: up|down, lastSeenAt}`. A service is down after 15 s without a heartbeat. `GET /system/services` gives the current list |

A state that was already there when the API started, or when the first client subscribed, is not announced; screens load it through REST and the events carry the changes after that.

Alarm actions go to the alarm service over MQTT, because it owns alarm state. If it does not answer within 3 seconds the API returns 503 and nothing changes.

## Web client

`services/web` uses the same `node_modules` and TypeScript as the services.

```
npm run web:build     # next build, then next export to services/web/out
```

Then start the API with `IGPMS_WEB_ROOT` pointing at `services/web/out`. Pages are sent with a strict Content-Security-Policy (`script-src 'self'`) and `no-store`. The export has no inline scripts apart from the JSON data block Next.js adds, which browsers do not run. Files under `/_next` have content hashes in their names and are cached for a year.

`npm run web:dev` also works on port 3000, but the session cookie only works on the same origin as the API, so the built export served by the API is the reliable way to try the client.

Keyboard on the alarm list: up and down arrows select, A acknowledges, C comments, S silences the horn.

## Deployment

See [deploy/README.md](deploy/README.md): Podman containers under systemd, a signed offline bundle (`deploy/bundle/make-bundle.sh`, checked by `verify-bundle.sh` before install), migrations, database accounts and backups. `services/api/dist/tools/auditEvent.js` writes operations steps to the audit log. `services/api/dist/tools/createAdmin.js` creates the first Super Administrator, or recovers one who lost the phone or password, and prints the MFA setup code (deploy/README.md, site setup step 5). `services/api/dist/tools/aiModel.js` creates the AI signing key, signs model packages on AI-1, and verifies and registers them in `ai_models` (site setup step 6).

## Load and failover tests

```
IGPMS_LOAD_DESTRUCTIVE=1 node scripts/load/load-test.js --seed --db <url> --mqtt <url>   # test database only
# start ingest and alarm against the same broker and database, then:
node scripts/load/load-test.js --db <url> --mqtt <url> --minutes 5 --check-db 600
# stop them again, then:
node scripts/failover/failover-test.js --service ingest --db <url> --mqtt <url>
node scripts/failover/failover-test.js --service alarm --db <url> --mqtt <url>
```

The load test runs 100 simulated gateways with 200 channels each and steps alarm values. It passes when alarm latency p95 is at most 2 s (NFR-018), processed batches p95 at most 1 s, every step raises its alarm, and with `--check-db` every sample reaches `readings_raw`.

## MySQL integration tests

These empty every table in the database they are pointed at. Use a test server only. Both variables are required:

```
IGPMS_TEST_MYSQL_URL=mysql://root@127.0.0.1:3308/igpms_db
IGPMS_TEST_DB_DESTRUCTIVE=1
npm test
```

Without them the integration tests are skipped. The test files take a MySQL named lock, so they run one at a time against the shared database. The aggregation tests rebuild the readings partitions and put them back afterwards.
