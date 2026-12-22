# INTEGRATED GAS PROTECTION AND MONITORING SYSTEM (IGPMS)

# SOFTWARE DESIGN DOCUMENT (SDD)

**Document ID:** IGPMS-SDD-001  
**Version:** 1.0 (draft for review)  
**Status:** Reference Design  
**Date:** December 2026  
**Implements:** IGPMS-SRS-001 v1.1  
**Hardware basis:** IGPMS-HDD-001 v1.0  
**Database scripts:** db/migrations/001_initial_schema.sql to 013_personnel_system.sql  

---

# REVISION HISTORY

| Version | Date | Change |
|---|---|---|
| 1.0 | December 2026 | First software design |
| 1.1 | December 2026 | Runtime moved to Node.js 12 and npm 6 with one shared `node_modules`: TypeScript 5.0, Express 4, Next.js 12, React 18, MUI 5, Jest (sections 2.1, 12.4, 13, 15) |
| 1.2 | December 2026 | Notification, import and AI services built; administration endpoints; privileged-role rule; ingest persistent MQTT session; deployment, backup, load and failover scripts with measured results (sections 2.1, 7.2, 7.5, 7.6, 8.2, 10.5, 11, 13, 15) |
| 1.3 | December 2026 | MFA enrolment with one-time setup codes; first administrator tool; MFA enforced for administration and change approval; Super Administrator creates AI Engineers; reused authenticator codes refused; AI dashboard, model deployment and signed model packages (sections 7.2, 8.2, 9.4, 9.6, 10.3, 12, 15) |
| 1.4 | December 2026 | Incidents, emergency contacts and versioned procedures; safety system and ventilation status; site, device, channel and fault band setup; maintenance, calibration and bump tests; workers, training and zone-estimate exposure; monitoring, incident, calibration, maintenance and exposure reports; role permission changes by change request; backup and update records (sections 7.2, 7.3, 7.4, 7.7, 12) |

Items marked **[Proposed]** follow the defaults in IGPMS-SRS-001 Appendix A.

---

# 1. INTRODUCTION

## 1.1 Purpose

This document describes how the IGPMS software is built: its services, the message flow from gateway to screen, the data model, the alarm and quality logic, the API, the AI pipeline, security and deployment. The SRS says what the software must do. This document is the plan developers build from.

## 1.2 Design Rules

These rules come from the SRS and decide most of the design below.

1. The alarm path does not wait for the database. A reading reaches the alarm logic and the operator screen before it is stored.
2. A reading that is not Good is never shown or summarized as a plain value, and it never clears an active alarm.
3. IGPMS sends no commands to field devices or safety systems in phase 1.
4. AI output is stored and shown as advice. No AI output changes an alarm, a threshold or a safety state.
5. Every configuration change is audited, and critical changes need a second person to approve them.
6. Nothing needs the internet, at build time on site or at run time.

---

# 2. ARCHITECTURE

## 2.1 Services

| Service | Language | Runs on | Job |
|---|---|---|---|
| Gateway agent | TypeScript, Node.js 12 | Edge gateway (HDD 5.4) | Read field I/O, apply fault bands, buffer, publish |
| MQTT broker | Eclipse Mosquitto 2.x | APP-1, APP-2 | Message bus between gateways and services |
| Safety interface poller | TypeScript, Node.js 12 | APP-1, APP-2 (active one only) | Read the F&G safety controller over OPC UA or Modbus TCP, read-only |
| Ingest service | TypeScript, Node.js 12 | APP-1, APP-2 (active one only) | Validate, assign quality, detect stale and duplicate data, write readings |
| Alarm service | TypeScript, Node.js 12 | APP-1, APP-2 (active one only) | Evaluate alarm rules, run the alarm state machine |
| API service | TypeScript, Node.js 12, Express 4 | APP-1, APP-2 | REST API, WebSocket, sessions, permissions, audit |
| Web client | TypeScript, Next.js 12, React 18, MUI 5 | APP-1, APP-2 | Operator and administrator screens |
| AI service | Python 3.12 | AI-1 | Anomaly detection, forecasts, sensor health predictions |
| Aggregation job | TypeScript, Node.js 12 | APP-1, APP-2 (active one only) | Build 1-minute and 15-minute tiers, copy event data, drop old partitions |
| Notification service | TypeScript, Node.js 12 | APP-1, APP-2 (active one only) | Send mail and push messages, record delivery |
| Import service | TypeScript, Node.js 12 | APP-1, APP-2 (active one only) | Import portable dock files and access control data |
| Database | MySQL 8.4 LTS | DB-1, DB-2 | All stored data |

"Active one only" services run on the active application server and start on the standby server at failover (section 11.3). A shared MySQL advisory lock (`GET_LOCK`) makes sure only one copy runs at a time.

**[Proposed]** TypeScript is used for the gateway agent as well as the server services, so message types and validation code are shared in one package.

All TypeScript parts run on Node.js 12.22 and are installed with npm 6 into one `node_modules` at the repository root, as the project owner asked. Every library is held at the newest version that still runs on Node 12: TypeScript 5.0, mqtt 4, mysql2 2, Express 4, Next.js 12. Code is compiled to CommonJS for ES2019. Node 12 has had no security fixes since April 2022 (open item 7).

## 2.2 Data Flow

```
 Field I/O ──> Gateway agent ──MQTT/TLS──> Broker ──> Ingest ──┬──> Broker (proc topic) ──┬──> Alarm service ──> Broker (alarm topic)
                (buffer)                     ^                  │                         ├──> API service ──WebSocket──> Web client
 Safety controller ──> Safety poller ────────┘                  │                         └──> AI service (1-minute features)
                                                                └──> MySQL (batched writes)
```

Ingest publishes each processed batch to the broker before it writes to MySQL. The alarm service and the API service both subscribe to the processed topic, so the screen and the alarms are updated without waiting for the database. The database write follows within 1 second.

## 2.3 Latency Budget

Target from SRS NFR-018: 2 seconds at the 95th percentile, from a detector output change to the alarm on screen.

| Step | Budget |
|---|---|
| Gateway scan (1-second scan, worst case) | 1,000 ms |
| Gateway to broker | 100 ms |
| Ingest validation and quality | 100 ms |
| Alarm evaluation | 100 ms |
| Broker to API service to WebSocket | 200 ms |
| Browser render | 200 ms |
| **Total** | **1,700 ms** |

The safety poller reads every 500 ms, so safety controller alarms reach the screen faster than this budget. Each step adds its timing to the message (`t_gw`, `t_ing`, `t_alm`), and the API service records the end-to-end delay for test 7 in HDD section 14.

---

# 3. MESSAGING

## 3.1 Topics

All topics start with `igpms/v1/<site>/`.

| Topic | Publisher | QoS | Content |
|---|---|---|---|
| `gw/<gatewayId>/data` | Gateway agent | 1 | Live sample batches |
| `gw/<gatewayId>/backfill` | Gateway agent | 1 | Buffered samples sent after an outage |
| `gw/<gatewayId>/status` | Gateway agent, plus broker Last Will | 1, retained | `online` or `offline`, clock offset, buffer fill |
| `sc/<safetySystemId>/data` | Safety poller | 1 | Safety controller sample batches |
| `proc` | Ingest | 0 | Processed batches for live display and alarms |
| `alarm` | Alarm service | 1 | Alarm state changes |
| `ai` | AI service | 1 | New AI predictions |
| `sys` | Every service | 1 | Service health heartbeats every 5 seconds |

Backfill uses its own topic, so a large catch-up after an outage does not delay live data. Ingest writes backfilled samples to the database only and never publishes them on `proc`, so old data never drives live alarms or the live display.

## 3.2 Gateway Sample Batch

```json
{
  "gw": "S01-A03-GW-001",
  "seq": 184467,
  "sent": "2026-12-19T08:15:02.120Z",
  "clockOffsetMs": 4,
  "samples": [
    { "tag": 1201, "ts": "2026-12-19T08:15:02.000Z", "v": 12.4, "q": "GOOD", "mA": 7.97 },
    { "tag": 1202, "ts": "2026-12-19T08:15:02.000Z", "v": null, "q": "BAD", "mA": 2.1, "state": "INHIBIT" }
  ]
}
```

- `tag` is the numeric channel ID from the database. Gateways receive their channel list from the configuration API at start-up and after each change.
- `seq` goes up by one for each batch. Ingest uses `gw` and `seq` to drop duplicate batches.
- The gateway applies the fault and inhibit current bands (HRS 8.1.1) before publishing. A value inside a fault band is sent with `v: null`.

## 3.3 Broker Security

- TLS on port 8883 only. Each gateway has its own client certificate, issued by the site's offline CA (SRS section 10, item 13).
- The access list lets each gateway publish only to its own `gw/<gatewayId>/` topics. Server services use their own certificates.
- Anonymous access is off.

---

# 4. DATA QUALITY

## 4.1 Quality States

These are the states from SRS FR-005, in order of severity:

| Code | State | Set by | Meaning |
|---|---|---|---|
| 0 | GOOD | Gateway or ingest | Valid value, in range, fresh |
| 1 | UNCERTAIN | Ingest | Valid value, but calibration overdue or clock offset above the limit |
| 2 | BAD | Gateway or ingest | Out of range, fault band or failed validation |
| 3 | INHIBITED | Gateway or safety poller | Detector in inhibit, calibration or maintenance mode |
| 4 | STALE | Ingest | No new value within the channel's stale timeout |
| 5 | COMM_LOST | Ingest | Gateway or safety controller reported offline |

Flags stored next to the state: `BACKFILLED` (1), `CLAMPED_BY_RANGE` (2), `MANUAL_ENTRY` (4).

## 4.2 Ingest Validation

For each sample, in this order:

1. Drop the batch if `gw` and `seq` were already seen. A cache of the last 10,000 sequence numbers per gateway is kept.
2. Reject the sample if the channel ID is unknown or belongs to another gateway, and log it.
3. Keep the gateway's quality state if it is not GOOD.
4. Apply the channel's range. A value above the range maximum is held at the maximum, flagged CLAMPED_BY_RANGE and stays GOOD, so high alarms still fire. The screen shows it as "≥ maximum". A gas detector above its range is reporting a high concentration, and marking it BAD would stop the alarm logic from comparing it with setpoints. A value up to 1.25% of span below the minimum (the NAMUR NE43 margin) is held at the minimum and flagged. A value further below is set BAD and kept for the record, but never shown as a live value.
5. Set UNCERTAIN if calibration is overdue or the gateway's clock offset is above 500 ms.
6. Reject a timestamp more than 5 seconds in the future, and log it.
7. Mark the sample BACKFILLED if it came from the backfill topic.

## 4.3 Stale and Communication Loss

Ingest keeps the last sample time for every channel in memory. A sweep runs every 500 ms:

- If `now - last_ts > stale_timeout`, the channel becomes STALE and a synthetic STALE sample is published.
- If a gateway's or safety controller's status changes to `offline` (from the broker Last Will, a missed heartbeat or a lost controller link), all its channels become COMM_LOST at once.
- When fresh GOOD data arrives, the channel returns to GOOD.

STALE and COMM_LOST samples go into the raw table with a null value, so the history shows the gap and does not interpolate across it.

## 4.5 Safety Interface Poller

The poller reads one safety controller (HDD 4.2) every `safety_systems.poll_ms` and publishes each poll on `sc/<tag>/data` in the gateway batch format (section 3.2), so ingest handles both sources the same way. The batch time is the time the poll completed; the controller supplies no timestamps.

- **Read only.** The Modbus TCP client contains function codes 1 to 4 only, and refuses any other code before a frame is built. FW-3 blocks writes as well, so a write needs two independent failures. The OPC UA adapter follows once the controller is chosen (HDD section 17, item 1).
- **Addresses.** `channels.source_address` gives the location: `co:<n>`, `di:<n>`, `hr:<n>[.<bit>][:<type>][*<scale>]` or `ir:<n>[.<bit>][:<type>][*<scale>]`, with 0-based addresses and types u16 (default), i16, u32, i32 and f32, plus an `sw` suffix when the low word comes first. A bad address stops the poller at start-up with every problem listed. Neighbouring addresses are read together, up to 125 registers or 2,000 bits per request.
- **Quality.** A detector's PV takes its quality from its status channels on the same device: FLT set gives BAD with no value, INH set gives INHIBITED with the value kept, and an unreadable status channel gives UNCERTAIN. A read rejected by the controller (Modbus exception) makes only its own points BAD.
- **Link loss.** When no poll has succeeded for 2 poll periods (at least 1 second), the poller publishes `offline` on `sc/<tag>/status`, and ingest marks every channel of that controller COMM_LOST (section 4.3). The broker publishes the same status if the poller stops (Last Will). The first good poll publishes `online`. On a timeout the poller drops the TCP connection, so a late reply cannot be taken as the answer to the next request.

## 4.4 Display Rule

The web client shows a plain number only for GOOD. Every other state is shown with its label and an icon, plus the last good value with its age where that helps the operator. Zone summaries count a zone as clear only if every channel in it is GOOD and no alarm is active (SRS FR-005).

---

# 5. ALARM DESIGN

## 5.1 Alarm Sources

| Source | Example | Authority |
|---|---|---|
| Safety controller | Detector at alarm level 2 in the F&G controller | The safety controller. IGPMS mirrors its state. |
| IGPMS threshold rule | Advisory pre-alarm at 50% of the safety setpoint | IGPMS, advisory |
| IGPMS rate-of-change rule | CO rising faster than 5 ppm per minute | IGPMS, advisory |
| IGPMS quality rule | Channel STALE or COMM_LOST | IGPMS |
| System | Gateway offline, UPS on battery, clock offset | IGPMS |
| AI | Anomaly detected | Shown as an AI advisory, kept apart from alarms (section 9.5) |

For a detector wired to the safety controller, the safety controller's alarm is the real alarm. IGPMS threshold rules on the same channel are set below the safety setpoints and labeled "advisory" on screen.

## 5.2 Rule Types

| Type | Parameters |
|---|---|
| HIGH, HIGH_HIGH | Setpoint, deadband, on-delay, off-delay |
| LOW, LOW_LOW | Setpoint, deadband, on-delay, off-delay (used for oxygen deficiency) |
| RATE | Rise per minute, evaluation window |
| QUALITY | Which quality states raise it, delay |
| DISCRETE | Tag value that raises it (fan fault, safety controller alarm state) |

Every rule has a priority (LOW, MEDIUM, HIGH, CRITICAL), a latching flag, an operator action text and a rationalization record (SRS FR-007).

## 5.3 State Machine

Based on ISA-18.2.

```
                 condition true
   NORMAL ─────────────────────────> UNACK_ACTIVE
     ^                                 │        │
     │ condition false                 │ ack    │ condition false
     │ (non-latching)                  v        v
     │                           ACK_ACTIVE   UNACK_RTN ──ack──> NORMAL
     │                                 │
     └──── condition false ────────────┘ (non-latching)

   Latching alarms: ACK_ACTIVE + condition false ──> LATCHED ──reset──> NORMAL
                    UNACK_RTN + ack ──> LATCHED
                    LATCHED + condition true ──> UNACK_ACTIVE
   Any state ──shelve──> SHELVED ──expiry or unshelve──> re-evaluated
   Any state ──out of service──> OUT_OF_SERVICE (needs approved change request)
```

Leaving SHELVED or OUT_OF_SERVICE: an active condition returns as UNACK_ACTIVE and needs a fresh acknowledgment. An alarm that was LATCHED or UNACK_RTN keeps that state. A latching alarm that cleared while suppressed returns as LATCHED. Anything else returns to NORMAL.

Rules for evaluation:

- A sample that is not GOOD is not compared with the setpoint. The alarm keeps its current state, and the QUALITY rule for the channel raises its own alarm. Such a sample cancels a pending clear (off-delay) and leaves a pending raise (on-delay) running, so a detector fault never clears an alarm and never hides one that was about to raise.
- The deadband applies when clearing. A HIGH alarm at 25 ppm with a 2 ppm deadband clears only below 23 ppm.
- CRITICAL alarms cannot be shelved. Shelving any other alarm needs a reason and an expiry of at most 12 hours **[Proposed]**.
- Toxic gas and oxygen alarms are latching by default (SRS FR-007).

## 5.4 Alarm Floods

The alarm service counts new alarms for each operator console. Above 10 in 10 minutes **[Proposed]**, the client switches to flood view: CRITICAL and HIGH alarms stay listed one by one, and LOW and MEDIUM alarms are grouped by zone with a count. All alarms are still stored one by one.

## 5.5 Storage

Each alarm has one row in `alarms` (current state) and one row per state change in `alarm_events`. Nothing is updated in place without an event row, so the full history of any alarm can be rebuilt.

The open alarm row also stores the state machine's internal state: whether the condition is active, the state before shelving or out-of-service, and the shelf expiry (migration 002). After a restart, the alarm service rebuilds every open alarm from these columns, so a LATCHED or SHELVED alarm survives a restart. Pending on-delays and off-delays are not saved and start again from the next sample.

The alarm service publishes a state change before it is stored. Stores for one alarm rule are kept in order and retried every second until the database accepts them. A new alarm's `alarmId` is therefore null in the first alarm message, and clients match messages by `ruleId`.

---

# 6. DATABASE DESIGN

## 6.1 Overview

The full schema is in `db/migrations/001_initial_schema.sql`. The main table groups:

| Group | Tables |
|---|---|
| Access | `users`, `roles`, `permissions`, `role_permissions`, `user_roles`, `sessions`, `login_events` |
| Facility | `facilities`, `buildings`, `floors`, `zones` |
| Devices | `gateways`, `safety_systems`, `devices`, `channels`, `channel_fault_bands` |
| Readings | `readings_raw`, `readings_event`, `readings_1m`, `readings_15m`, `channel_last_value` |
| Alarms | `alarm_rules`, `alarms`, `alarm_events`, `alarm_shelves` |
| Incidents | `incidents`, `incident_events`, `incident_zones`, `leak_events` |
| Ventilation | `ventilation_systems` |
| Maintenance | `maintenance_tasks`, `calibration_records`, `bump_tests` |
| Personnel | `workers`, `worker_training`, `zone_presence`, `exposure_results`, `exposure_limits` |
| AI | `ai_models`, `ai_model_deployments`, `ai_predictions`, `ai_reviews` |
| Change control | `change_requests`, `config_history` |
| Audit | `audit_log`, `audit_chain_head` |
| Operations | `notifications`, `backup_records`, `import_jobs`, `schema_migrations` |

## 6.2 Readings Tables

`readings_raw` holds one row per channel per scan:

| Column | Type | Note |
|---|---|---|
| `channel_id` | INT UNSIGNED | |
| `ts` | DATETIME(3) | Measurement time, UTC |
| `value` | DOUBLE NULL | Null when there is no valid value |
| `quality` | TINYINT UNSIGNED | Section 4.1 |
| `flags` | TINYINT UNSIGNED | Section 4.1 |
| `recv_ts` | DATETIME(3) | Time ingest received it |

The primary key is (`channel_id`, `ts`), which is also the order most queries read in (one channel over a time range). The table is partitioned by day on `ts`. MySQL does not allow foreign keys on partitioned tables, so ingest checks channel IDs before writing (section 4.2, step 2).

`readings_1m` and `readings_15m` store minimum, maximum, average, sample count and worst quality per channel per interval. The aggregation job builds both tiers from `readings_raw` 5 minutes after each 15-minute interval closes. Minimum, maximum and average use GOOD and UNCERTAIN values only. `n_samples` counts every row, `n_good` counts GOOD rows, and `worst_quality` is the highest quality code in the interval.

Rows can arrive after their interval was built: gateway backfill (up to 72 hours) and ingest journal replay after a database outage. Ingest marks the 15-minute bucket of any row written more than 2 minutes after its timestamp in `agg_dirty`, in the same transaction as the row. The job rebuilds marked buckets and removes a mark only if no new row marked it meanwhile (the `seq` column). Progress is kept in `agg_state` (migration 003).

`readings_event` holds copies of raw rows from 1 hour before to 1 hour after each alarm or incident (SRS 7.2). For an alarm the copy covers every channel in the alarm's zone; for an incident, every channel in its zones, or the whole facility if it has none **[Proposed]**. The window is measured from when the alarm is raised or the incident opened. The job copies an event 5 minutes after its window closes. When a late row lands in a copied window, the window is copied again; existing rows are kept.

The job reads raw rows at READ COMMITTED, so its INSERT ... SELECT statements take no locks on `readings_raw` and cannot block ingest. A MySQL named lock keeps a second job instance from working at the same time.

`channel_last_value` holds one row per channel with the latest value and quality, for fast dashboard loads.

## 6.3 Writes

Ingest groups samples and writes every 500 ms or every 5,000 rows, whichever comes first, with one multi-row `INSERT ... ON DUPLICATE KEY UPDATE` per group. A large site (20,000 tags at 1 second) writes about 20,000 rows per second this way. This rate shall be load-tested on the selected database server before the order is placed (HDD 7.3).

If MySQL is unavailable, ingest keeps rows in memory (600,000 rows **[Proposed]**) and then spills the oldest rows to journal files on the application server's local disk. When writes succeed again, the journal is replayed oldest first. No row is dropped while the disk has space. Live display and alarms are not affected, because they never wait for the database.

Ingest cannot leave this to the gateway buffers. A gateway receives its MQTT acknowledgment from the broker, not from ingest, so it treats a sample as delivered even while the database is down. The gateway buffers cover a lost network link between the gateway and the broker, and the ingest journal covers a lost database.

The first row stored for a channel and time wins (`ON DUPLICATE KEY UPDATE` with no change), so a resent batch cannot overwrite what is already recorded.

## 6.4 Partition Maintenance

The aggregation job runs once a day:

1. Creates partitions ahead: daily for `readings_raw` (today and the next 7 days), monthly for `readings_event`, `readings_1m` and `readings_15m` (this month and the next 2). New partitions are split from the MAXVALUE partition.
2. Checks, for each raw partition past retention, that the aggregates are built past its end, that no late-row marks remain in it, and that every alarm and incident whose window reaches into it has been copied. The first partition that fails stays, with the reason logged as an error, and so do all newer ones.
3. Drops raw partitions entirely older than 30 days **[Proposed]**, 1-minute partitions older than 12 months and 15-minute partitions older than 60 months (D-07). Event partitions are never dropped.
4. Writes an audit entry for every partition dropped, with its bound and estimated row count.

## 6.5 Configuration History

Every table with configuration (facilities, zones, devices, channels, alarm rules, fault bands) is changed only through the API service. The API writes the old and new row as JSON in `config_history` in the same transaction as the change.

---

# 7. API DESIGN

## 7.1 Conventions

- Base path `/api/v1`, JSON only, HTTPS only.
- Authentication by session cookie (section 10.2). Each request that changes data also needs a CSRF token header.
- Lists use `?limit=` (default 100, max 1,000) and `?cursor=`. Time ranges use `?from=` and `?to=` in ISO 8601 UTC.
- Errors use one format:

```json
{ "error": { "code": "PERMISSION_DENIED", "message": "Role does not allow alarm.shelve", "requestId": "c1f2..." } }
```

## 7.2 Endpoints

| Resource | Methods | Main permission |
|---|---|---|
| `/auth/login`, `/auth/logout`, `/auth/mfa` | POST | None (login), session (others) |
| `/auth/mfa/enrol/start`, `/auth/mfa/enrol/confirm` | POST | Session waiting for MFA, user with no authenticator linked (10.3) |
| `/auth/me` | GET | Session |
| `/users`, `/users/{id}` | GET, POST, PATCH | `user.manage` |
| `/roles`, `/roles/{id}/permissions`, `/permissions` | GET, PUT | `role.manage` (change request). Refused when no role held by an active user would keep `role.manage`, `change.approve`, `user.manage` or `system.admin`, or when the role would gain an MFA permission while some of its users lack MFA. |
| `/facilities`, `/buildings`, `/floors`, `/zones` | GET, POST, PATCH | `facility.manage`. No deletes. The admin list of floors and zones is `?view=admin`; without it the monitoring views answer as before. |
| `/gateways`, `/gateways/{id}/config` | GET, POST, PATCH | `device.manage`. The config endpoint is called by gateways with their certificate, matched by fingerprint (`IGPMS_GATEWAY_CA_FILE`). |
| `/devices`, `/channels` | GET, POST, PATCH | `device.manage`. Sensors are devices; there is no separate `/sensors` path. |
| `/channels/{id}/fault-bands` | GET, PUT | `device.manage` (change request). One valid band, no overlaps, 0 to 25 mA. |
| `/telemetry/latest` | GET | `monitor.view` |
| `/telemetry/history` | GET | `monitor.view`. Picks raw, 1-minute or 15-minute tier from the time range. |
| `/alarm-rules` | GET, POST, PATCH | `alarm.configure` (change request) |
| `/alarms` | GET | `alarm.view` |
| `/alarms/{id}/ack`, `/alarms/{id}/comment` | POST | `alarm.ack` |
| `/alarms/{id}/shelve`, `/alarms/{id}/unshelve`, `/alarms/{id}/reset` | POST | `alarm.shelve`, `alarm.reset` |
| `/incidents`, `/incidents/{id}/events`, `/incidents/{id}/ack`, `/incidents/{id}/leaks`, `/incidents/{id}/roll-call`, `/incidents/{id}/accountability/{workerId}` | GET, POST, PATCH, PUT | `incident.manage` to write; `incident.manage`, `leak.confirm`, `alarm.view` or `monitor.view` to read and acknowledge. Closing needs a summary and is final. |
| `/emergency-contacts` | GET, POST, PATCH | `incident.manage` to write, audited |
| `/emergency-procedures`, `/emergency-procedures/{code}` | GET, POST, PATCH | `incident.manage` or `change.request` (change request). Each approval adds a version. |
| `/incidents/{id}/leak-confirmation` | POST | `leak.confirm` |
| `/safety-systems` | GET | `monitor.view` (read only, no write methods exist) |
| `/ventilation` | GET | `monitor.view` (read only in phase 1). Fans below 80 % of design airflow show low airflow. |
| `/maintenance`, `/maintenance/devices`, `/calibration`, `/bump-tests` | GET, POST, PATCH | `maintenance.manage`; `device.manage` and `report.view` may read. Calibration and bump test records cannot be changed. |
| `/workers`, `/workers/{id}/training` | GET, POST, PATCH | `personnel.manage`; `exposure.view` and `incident.manage` may read, without badge numbers |
| `/exposure-limits` | GET, POST, PATCH | `personnel.manage` |
| `/exposure`, `/exposure/calculate` | GET, POST | `exposure.view`; `exposure.view_own` reads the user's own results. Method in 7.7. |
| `/ai/models`, `/ai/predictions`, `/ai/predictions/{id}`, `/ai/forecasts` | GET | `ai.view`; shadow results also need `ai.deploy` or `change.approve` |
| `/ai/predictions/{id}/review` | POST | `ai.review` |
| `/ai/deployments`, `/ai/deployments/{id}/retire` | POST | `ai.deploy`; shadow starts and stops at once, go-live and retirement are change requests decided with `change.approve` |
| `/reports/alarms`, `/reports/monitoring`, `/reports/incidents`, `/reports/calibration`, `/reports/maintenance`, `/reports/exposure` | GET (JSON, or CSV with `format=csv`) | `report.view`; the exposure report also needs `exposure.view` and each view is audited. Up to 92 days, optional `facilityId`. |
| `/notification-routes` | GET, POST, PATCH | `system.admin` or `alarm.configure`. Each change is audited with a reason. |
| `/notifications` | GET | `system.admin`, `alarm.configure` or `audit.view` |
| `/import-jobs`, `/import-jobs/{id}` | GET | `system.admin`, `maintenance.manage`, `personnel.manage` or `audit.view` |
| `/audit` | GET | `audit.view` |
| `/change-requests`, `/change-requests/{id}/approve`, `/change-requests/{id}/reject` | GET, POST | `change.request`, `change.approve`. Entities: alarm rules, AI deployments, emergency procedures, channel fault bands and role permissions. A request based on an older state fails at approval. |
| `/system/health`, `/system/services`, `/system/backups`, `/system/backups/restore-tests`, `/system/updates` | GET, POST | `system.admin`; health needs no login. Backups are written by the backup script; the API shows them and records restore tests done by hand. Updates are recorded after the signed bundle is installed. |

The safety system and ventilation endpoints have no write methods in phase 1. This is enforced by the router, so no permission setting can turn writes on.

## 7.3 Change Requests

A request marked "change request" above does not change data directly. It creates a row in `change_requests` with the full proposed change and a reason. Another user with `change.approve` must approve it, and the API refuses approval by the same user. The change is applied in one transaction on approval, with a `config_history` row and an audit entry that names both users.

## 7.4 WebSocket

Endpoint `/api/v1/ws`. The client logs in with its session cookie and then subscribes:

```json
{ "op": "subscribe", "channels": ["zone:12", "alarms", "system"] }
```

Events, as listed in SRS 7.4:

| Event | Payload |
|---|---|
| `telemetry.updated` | Channel ID, ts, value, quality, flags |
| `sensor.status_changed` | Channel ID, old and new quality |
| `sensor.communication_lost`, `sensor.communication_restored` | Gateway or safety system ID and tag, channel IDs and zone IDs |
| `alarm.created`, `alarm.acknowledged`, `alarm.resolved` | Alarm row and the new event row |
| `incident.created`, `incident.updated` | Incident row |
| `ventilation.status_changed` | Ventilation system ID, fan states, airflow |
| `safety_system.status_changed` | Safety system ID, health state |
| `ai.anomaly_detected` | Prediction row |
| `maintenance.due` | Task row |
| `system.health_changed` | Service name, instance, state (up or down), last heartbeat |

Channels: `alarms`, `telemetry`, `zone:<id>`, `incidents`, `sensors`, `plant` (`monitor.view`), `ai` (`ai.view`), `maintenance` (`maintenance.manage`, `device.manage` or `report.view`) and `system` (`system.admin` or `monitor.view`). Sensor events come from the processed stream and the gateway and poller status topics. Ventilation, safety system and maintenance states are in the database, so the API polls them (5 s and 60 s) while at least one client listens. Service health comes from the heartbeats on the `sys` topic; a service is down after 15 s without one, and `GET /system/services` lists the current states. The first state seen for a channel, source, fan, controller, task or service is only remembered; events report changes after it, and clients load the starting state through REST. `sensor.communication_restored` is sent when a lost link comes back.

Telemetry updates for one zone are combined into one message every 250 ms, so a large zone does not flood the browser. Alarm events are sent at once. After a reconnect, the client reloads the alarm list and the latest values through REST before it trusts the stream again.

## 7.5 Notifications

The notification service (active one only) reads the database every 2 seconds rather than the `alarm` topic, because a new alarm's MQTT event goes out before the alarm row, and its ID, exist. Routes in `notification_routes` give a minimum priority, an optional zone, a role or one user, the channel (`mail` or `push`) and a delay:

- Delay 0: alarms raised in the last 15 minutes are sent once. Older alarms are not sent after a restart.
- Delay above 0: escalation, sent only while the alarm is still unacknowledged (`UNACK_ACTIVE`, `UNACK_RTN` or `LATCHED`) after the delay. Looks back 25 hours.
- One row per alarm, route and user (`dedupe_key`), so nothing is sent twice. A user with no mail address gets a failed row, so the gap is visible.
- Failed sends are retried after 30 s, doubling up to 15 minutes, until `IGPMS_NOTIFY_MAX_ATTEMPTS`.
- Mail goes to the site relay over SMTP with STARTTLS. Push goes on `igpms/v1/<site>/notify/<username>`, and the API passes it to that user's open WebSocket sessions. Subject and body text from rules is stripped of control characters.

Paging and SMS are not built (decision D-12 names mail and push only).

## 7.6 Imports

The import service (active one only) reads files from `inbox/dock/<source>/` and `inbox/access/<source>/` once they have not changed for 10 seconds. The file formats are vendor-neutral and documented in `services/import/src/records.ts`; a small converter per dock vendor produces them.

- Dock files (CSV or JSON): bump tests and calibrations, matched to devices by serial number. Alarm event and datalog records are counted and skipped, as no table holds them yet.
- Access control files (CSV): `in`, `out` and `muster` badge events, applied in time order to `zone_presence`. An entry closes the person's earlier open entry.
- One transaction per file with a savepoint per record, so a bad record fails alone and a crash leaves nothing half written. Each file is recorded in `import_jobs` with its SHA-256; the same file is not imported twice, and records already stored by an overlapping export are counted, not repeated.
- Imported files move to the archive; unreadable ones to a rejected folder with a reason file.

## 7.7 Exposure Estimate

Method `zone_estimate_v1`, used when no personal sampler data exists (SRS FR-013). For each worker and gas, each minute of the period is matched to the zone the worker's badge shows. The minute's value is the highest 1-minute average among the zone's usable detectors for that gas. Minutes outside any zone, or in a zone without a usable detector, count as zero and are reported as minutes without data. TWA8 is the sum of the minute values divided by 480. STEL15 is the highest mean over any 15 consecutive minutes. A ceiling limit is checked against the highest 1-minute maximum. Results are stored per worker, gas, period and source, so a second calculation replaces the first. The result is an estimate from fixed detectors and does not replace personal monitoring.

---

# 8. PERMISSIONS

## 8.1 Role Matrix

| Permission | Super Admin | Sys Admin | Safety Mgr | Operator | Emergency | Maint Eng | Instr Eng | AI Eng | Facility Mgr | Env Officer | Auditor | Worker | Mgmt |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| monitor.view | Y | Y | Y | Y | Y | Y | Y | Y | Y | Y | Y | Own zones | Y |
| alarm.view | Y | Y | Y | Y | Y | Y | Y | Y | Y | Y | Y | Own zones | Y |
| alarm.ack | | | Y | Y | Y | | | | | | | | |
| alarm.shelve | | | Y | Y | | | | | | | | | |
| alarm.reset | | | Y | Y | | | | | | | | | |
| alarm.configure | | | Y | | | | Y | | | | | | |
| change.request | Y | Y | Y | | | | Y | Y | Y | | | | |
| change.approve | Y | | Y | | | | | | Y | | | | |
| facility.manage | | Y | | | | | | | Y | | | | |
| device.manage | | Y | | | | | Y | | | | | | |
| role.manage | Y | | | | | | | | | | | | |
| incident.manage | | | Y | Y | Y | | | | Y | | | | |
| leak.confirm | | | Y | | Y | | | | | | | | |
| maintenance.manage | | | | | | Y | Y | | | | | | |
| personnel.manage | | | Y | | | | | | Y | | | | |
| exposure.view | | | Y | | | | | | | Y | | Own | |
| ai.view | Y | Y | Y | Y | | | | Y | | | | | Y |
| ai.deploy | | | | | | | | Y | | | | | |
| ai.review | | | Y | Y | | | | Y | | | | | |
| report.view | Y | Y | Y | Y | Y | Y | Y | Y | Y | Y | Y | | Y |
| audit.view | Y | | | | | | | | | | Y | | |
| user.manage | Y | Y | | | | | | | | | | | |
| system.admin | Y | Y | | | | | | | | | | | |

"Own zones" and "Own" are separate permissions in the seed data (`monitor.view_own`, `alarm.view_own`, `exposure.view_own`). The site configures the final matrix. This table is the seed data in the migration script.

## 8.2 Separation Rules

- The person who asks for a change cannot approve it.
- `ai.deploy` and `change.approve` are never given to the same role, nor to the same user through a mix of roles (`400 SEPARATION_OF_DUTIES`). That way an AI Engineer cannot deploy a model and approve the deployment.
- The Auditor role is read-only and cannot be combined with any role that changes data.
- Roles holding `user.manage`, `role.manage`, `system.admin`, `change.approve`, `audit.view` or `ai.deploy` can only be given or taken away by a user who holds every such permission of that role. A System Administrator can therefore create operators but cannot make anyone a Super Administrator or Auditor. One exception: holders of `role.manage` (the Super Administrator) may give and take `ai.deploy` without holding it, so the Super Administrator creates AI Engineers. The Super Administrator holds `change.approve`, so cannot take the AI Engineer role.
- Nobody can disable their own account or remove their own `user.manage`. A password reset, disable, MFA reset or role change ends that user's sessions.
- MFA setup codes (10.3) are shown once to the administrator who issued them and are never written to the audit log; the log records that one was issued.

---

# 9. AI DESIGN

## 9.1 Pipeline

```
 readings_1m (every minute) ──> Feature builder ──> Models ──> ai_predictions ──> MQTT "ai" ──> API ──> AI dashboard
 calibration_records, bump_tests ──────┘                            │
 neighbor channels in the same zone ───┘                            └──> ai_reviews (operator feedback)
```

The AI service reads from a read-only database account on DB-2 (the replica), so model work never slows down writes on DB-1.

## 9.2 Models

| Output (SRS 8.3) | Phase 1 method | Later option |
|---|---|---|
| Anomaly detected | Per-channel robust z-score (rolling median and MAD over 7 days), and Isolation Forest on zone feature vectors | Autoencoder |
| Watch condition | z-score between the watch and anomaly limits | |
| Suspected sensor fault | Rules: flat-line, sudden step with no neighbor response, noise increase. Isolation Forest on per-sensor diagnostics | |
| Predicted maintenance | Gradient boosting on calibration history (span drift, adjustment size, sensor age) | |
| Concentration forecast | Exponential smoothing per channel, 15 to 60 minutes ahead | LSTM, once 12 months of site data exist |
| Insufficient data | Fewer than 7 days of GOOD data, or more than 20% of samples not GOOD in the window | |
| Uncertain result | Model confidence below the deployment's threshold | |

Real leaks are rare, so phase 1 uses unsupervised and statistical methods for leak-related anomalies (SRS FR-011). Supervised models are used only where labels exist, such as calibration records.

## 9.3 Features

For each channel per minute: average, minimum, maximum, standard deviation, slope over 5, 15 and 60 minutes, fraction of GOOD samples, days since calibration, and the difference from the median of the other channels in the zone. For each zone: the same per-channel values plus temperature, humidity, airflow and fan states.

Samples that are not GOOD are left out of the features. They are counted in the GOOD fraction.

## 9.4 Model Lifecycle

| Stage | Rule |
|---|---|
| Training | Offline on AI-1, from exported site data. The training script, data range and parameters are stored with the model. |
| Packaging | A directory with `manifest.json`, the files it lists, and `signature.json`: an Ed25519 signature over the exact manifest bytes, which hold the SHA-256 of every listed file. Signed on AI-1 with the site key; servers trust public keys only. |
| Registration | `aiModel.js register` checks the signature against `/etc/igpms/ai-trust`, the manifest and every file, then adds the model undeployed with the signed manifest, signature and key id, and an audit record. |
| Shadow | At least 30 days. Predictions are stored with `shadow = 1` and hidden from operators. |
| Acceptance | Shadow results are checked against the SRS FR-011 figures. An approved change request moves the model to Active. |
| Active | Predictions are shown on the AI dashboard. Operator reviews are stored in `ai_reviews`. |
| Retired | Predictions stay in the database. The model can no longer be activated. |

The manifest holds `format` (1), `name`, `version`, `modelType`, `outputKind`, `training` (`from`, `to`, `script`, optional `data`), `features`, `params`, `metrics` and `files`. Only model types the AI service runs are accepted (`robust_zscore` reporting anomaly or sensor_fault, `exp_smoothing` reporting forecast), with the same parameter limits as the service, unknown fields refused. A name and version is registered once; a changed model needs a new version.

Deployment in the system works as follows. A holder of `ai.deploy` starts a shadow run directly, with a confidence threshold and a scope (zones, channels or the whole site); it is audited and needs no approval because operators see none of its results. Going active is a change request. The API accepts it only after 30 days in shadow, and a second person with `change.approve` decides it. On approval the shadow run ends, a new active deployment starts with the change request recorded on it, and the deployment named in `replaces`, if any, is retired in the same transaction. Retiring an active deployment is a change request too. The approval checks the model and deployment states again; when they no longer hold, the request is marked failed and nothing changes. The AI service reads its deployments every cycle, so an approved change takes effect at the next run.

**[Proposed]** Libraries: scikit-learn for Isolation Forest and gradient boosting, statsmodels for exponential smoothing. PyTorch is only needed later, for the LSTM or autoencoder.

## 9.5 Separation From Alarms

AI predictions are written only to `ai_predictions` and published only on the `ai` topic. The alarm service does not subscribe to that topic, and the AI database account has no write access to alarm tables. On screen, AI items appear in their own panel with the model name and confidence. They are never mixed into the alarm list.

## 9.6 AI Dashboard

The web client page "AI advisory" (permission `ai.view`) reads the API every 60 seconds. It has three panels.

| Panel | Content |
|---|---|
| Results to look at | Anomaly, watch, sensor fault, maintenance and uncertain results of the last 24 hours, newest first, with the model, confidence and a one-line reason built from the stored explanation. A second tab lists results nobody has reviewed. Holders of `ai.deploy` or `change.approve` get a third tab with shadow results. |
| Forecasts | The newest forecast per channel from the last 5 minutes. Each is checked against the channel's enabled alarm rules: the lowest HIGH or HIGH_HIGH setpoint and the highest LOW or LOW_LOW setpoint. Channels forecast to reach one come first, soonest first. |
| Models | Each deployment's stage and confidence threshold, and over the last 7 days the alerts and the reviewed false alerts per 100 channels per week, the unit of the SRS FR-011 acceptance figure. The channel count is the deployment scope, or the whole site. A rate is judged against the target only once someone has reviewed results. |

A reviewer with `ai.review` marks a result useful, false alert or unclear. False alert and unclear need a comment. Each review is a row in `ai_reviews` and an `ai.review` audit record. Shadow results are not reviewed by operators, and to users who may not see them a shadow result does not exist (404).

Holders of `ai.deploy` get a Deployment column in the models table: start or stop a shadow run, request go-live (offered once the 30 days are up) or request retirement. Requests waiting for a decision are listed above the models; a holder of `change.approve` other than the requester approves or rejects them there.

---

# 10. SECURITY DESIGN

## 10.1 Passwords

Argon2id with per-user salt (memory 64 MB, 3 iterations, parallelism 1 **[Proposed]**). Minimum 12 characters. Accounts lock for 15 minutes after 5 failed logins.

## 10.2 Sessions

- Server-side sessions in the `sessions` table. The cookie holds only a random 256-bit ID, with HttpOnly, Secure and SameSite=Strict set.
- Idle timeout 30 minutes for most roles. Control room operator consoles use a 12-hour shift session, locked to the console's client certificate **[Proposed]**.
- Logging out, or an administrator disabling the account, deletes the session at once.

## 10.3 Multi-Factor Authentication

TOTP (RFC 6238), which works offline. Required for Super Administrator, System Administrator, AI Engineer and any change approval. The API enforces this in two places:

- Per request. The permissions `user.manage`, `role.manage`, `system.admin`, `ai.deploy` and `change.approve` work only in a session that passed MFA. In any other session they are held back: the API answers `403 MFA_NEEDED`, and login and `/auth/me` list them as `permissionsNeedingMfa`, so the web client hides those screens and explains why. This also covers an account changed directly in the database.
- On user data. A role holding any of those permissions cannot be given to a user without MFA required, and MFA cannot be turned off for such a user (`400 MFA_REQUIRED_FOR_ROLE`). The check runs only when roles or MFA change, so an older account that breaks the rule can still be disabled or renamed.

The API holds the 32-byte key that seals each user's secret (AES-256-GCM); the database only stores the sealed secret.

Enrolment needs a one-time setup code as well as the password, so a password that leaks before the user links an authenticator is not enough to link an attacker's device:

1. When an administrator creates a user with MFA required, turns MFA on for a user with no authenticator, or resets MFA (lost phone), the API returns a 12-character setup code once. It stores only the SHA-256 of the code, valid for 72 hours. The administrator hands the code over in person or by phone after checking who the user is.
2. At login the user gives the password; the API answers `mfaRequired` and `mfaSetupRequired`. The user enters the setup code (`/auth/mfa/enrol/start`) and gets a new 160-bit secret as an otpauth URI, which the web client shows as a QR code drawn in the browser, and as text.
3. The user proves the secret with a code from the app (`/auth/mfa/enrol/confirm`). Only then is the secret stored for the user, the setup code cleared and the session given its permissions. Until then the secret waits in the session, sealed together with the hash of the setup code it was issued against, so a code that the administrator has replaced or that has expired cannot finish the enrolment.

Wrong setup codes and wrong authenticator codes count with wrong passwords: five in a row lock the account for 15 minutes and end the session.

Each authenticator code works once. The API records the 30-second time step of the last code it accepted for the user (`users.mfa_last_step`) and accepts only codes from a later step, as RFC 6238 section 5.2 recommends, so a code seen by someone else cannot be used again. The check and the record are one conditional update, so two logins with the same code cannot both pass. A reused code gets `401 MFA_CODE_USED` and is logged, but does not count towards the lockout, since it was a right code. The code that confirms enrolment counts as used, and resetting MFA clears the record. Turning MFA off withdraws any outstanding setup code.

The first Super Administrator is created on an APP server with `createAdmin.js`, which prints the setup code; it refuses once an active Super Administrator exists. Its `--recover` mode issues a new code (and optionally a new password) for a Super Administrator who lost the phone or password, since nobody above them can reset it in the web client. Both are written to the audit log as `ops:<host>`.

## 10.4 Audit Chain

Each `audit_log` row stores `prev_hash` and `row_hash`:

```
row_hash = SHA-256( prev_hash || canonical_json(record) )
```

`record` holds every stored column except the two hashes: id, ts, user_id, device_identity, action, entity, entity_id, before_json, after_json, reason, authorization_json, related_alarm_id, related_incident_id and request_id. Canonical JSON sorts object keys at every level, so the hash does not depend on how MySQL orders keys in a JSON column. The first record's `prev_hash` is 32 zero bytes.

Rows are written in a transaction that locks the single row in `audit_chain_head`, so the chain has one order. The ID is `last_id + 1` from that row, not AUTO_INCREMENT, so IDs have no gaps and a missing ID shows a deleted record. A record that describes a change is written in the same transaction as the change. The check reports the first failing ID and why: a missing ID, a `prev_hash` that does not match, a `row_hash` that does not match, or a head row that does not match the last record. A daily job and every export recompute the chain, and any break raises a system alarm. The database account used by the API has INSERT and SELECT on `audit_log` only, with no UPDATE or DELETE.

## 10.5 Database Accounts

| Account | Access |
|---|---|
| `igpms_api` | Read and write on application tables. Insert and select only on `audit_log`. |
| `igpms_ingest` | Insert on readings tables. Update on `channel_last_value`. Read on channel configuration. |
| `igpms_alarm` | Read and write on alarm tables. Read on channels and rules. |
| `igpms_ai` | Read on readings, channels and maintenance tables. Insert on `ai_predictions`. Connects to DB-2. |
| `igpms_agg` | Read and write on readings tables, and partition management. Read on channels, devices, zones, alarms and incidents. `agg_state` and `agg_dirty`. Insert on `audit_log`. |
| `igpms_poller` | Read on `safety_systems`, `devices` and `channels`. |
| `igpms_notify` | Read on alarms, rules, channels, devices, zones, users, roles and routes. Read and write on `notifications`. |
| `igpms_import` | Read on devices, workers and zones. Write on `import_jobs`, `bump_tests`, `calibration_records` and `zone_presence`. |
| `igpms_backup` | Backup privileges, binary log streaming, and writing its own `backup_records` rows. |

`deploy/db/create-accounts.sh` creates each account with `REQUIRE SSL` and a random password, and writes the service's connection secret.

Grants are in the migration script.

---

# 11. DEPLOYMENT

## 11.1 Packaging

**[Proposed]** Application services run as containers under Podman, managed by systemd. Each release is one signed offline bundle: container images, the database migrations, the web client build, and a manifest with SHA-256 hashes. MySQL runs natively on the database servers from the vendor's offline packages.

## 11.1a Start-up and Configuration

Each service reads its settings from environment variables, with secrets (database password, TLS keys, MFA key) passed as files. A service with bad settings lists every problem and exits non-zero, so systemd shows the cause and restarts it after the settings are fixed. SIGTERM stops a service cleanly within 10 seconds: ingest writes its buffer to the database, or to the journal if the database is down; the alarm service waits for the database writes in progress; and the poller reports its controller offline.

"Active one only" services (section 2.1) wait for a MySQL named lock, `igpms_active_<service>_<site>`, held on a dedicated connection. A standby copy retries every 5 seconds. If the lock connection drops, the active copy keeps running, because live display and alarms must not depend on the database, and takes the lock again when it can. If it finds that another copy took the lock meanwhile, it stops. While the database is down no copy can take the lock, so two copies can only run together for a moment after the database returns.

Every service publishes a heartbeat on `sys` every 5 seconds with its service name, host and process ID, and its own counters.

## 11.2 Services by Size Class

| Server | Small | Medium and Large |
|---|---|---|
| APP | All services, MySQL, AI | Broker, API, web, ingest, alarm, poller, aggregation, notification, import |
| DB | (combined) | MySQL primary (DB-1) and replica (DB-2) |
| AI | (combined) | AI service |

## 11.3 Failover

Ingest connects to the broker with a persistent session under a fixed client ID, so the broker queues gateway batches (QoS 1) while no ingest copy is connected and the copy that takes over receives them. The broker's queue limit must cover the takeover time (`max_queued_messages`, deploy/README.md).

The active application server holds a virtual IP. A health check every 2 seconds moves the virtual IP to the standby server after 3 failed checks, and the standby starts the "active one only" services from section 2.1. Gateways reconnect to the broker at the virtual IP and send their buffered data on the backfill topic.

## 11.4 Updates

1. The update bundle is brought in on approved media to the staging host in the DMZ (HDD conduit C6).
2. The staging host checks the signature and scans for malware.
3. Database migrations run first. Each migration can be rolled back, or comes with a tested restore point.
4. The standby server is updated first, then the roles are switched, then the other server is updated.
5. Every step is logged in `audit_log`.

## 11.5 Backup

**[Proposed]** Percona XtraBackup 8.4 runs a full backup every night and an incremental backup every 6 hours. The binary log streams continuously to the backup NAS, which gives a recovery point of about 15 minutes. Backups are encrypted, and the key is held apart from the NAS (SRS section 10, item 14). A restore to a test server is run once a month, and the result is stored in `backup_records`.

---

# 12. WEB CLIENT DESIGN

## 12.1 Screens

| Screen | Main content | SRS |
|---|---|---|
| Main dashboard | Site summary counts, active alarms, communication health, safety controller state | 6.1 |
| Zone view | Floor plan with live detector values and states | 6.2, FR-014 |
| Channel detail | Trend chart with quality shading, alarm rules, calibration status | 6.2 |
| Alarm list | Active alarms, sorted by priority then time, with ack, comment and shelve actions | FR-007 |
| Alarm history | Filter by zone, priority, time and channel | FR-007 |
| Emergency | Active incidents, affected zones, procedures, accountability, timeline, leak confirmation, printable incident report | 6.3 |
| Safety and ventilation | Safety controller link state and fan states, read only | FR-008, FR-009 |
| People | Workers, training, exposure limits and results | FR-013 |
| Reports | Alarm performance, monitoring and sensor performance, incidents, calibration, maintenance and exposure, each with CSV download | FR-015 |
| AI advisory | Predictions with confidence and reason, forecasts against alarm setpoints, model status and performance, review actions (section 9.6) | 6.4 |
| Maintenance | Tasks, calibration due, bump tests, certificates | FR-012 |
| Change requests | Pending approvals, history | 3.2 |
| Administration | Site setup (facilities to channels, gateways, fault bands), users, role permissions, backups, updates | Module 15 |
| Audit | Search and export audit records, with chain check result | FR-017 |

## 12.2 Alarm Display

Every alarm state has a color, a shape and a text label, so color is never the only cue (SRS NFR-017):

| Priority | Color | Shape | Sound |
|---|---|---|---|
| CRITICAL | Red | Octagon | Repeating tone until acknowledged |
| HIGH | Orange | Triangle | Repeating tone until acknowledged |
| MEDIUM | Yellow | Diamond | Single tone |
| LOW | Blue | Circle | None |

Unacknowledged alarms flash once per second. Every action can be done from the keyboard, and the alarm list has keyboard shortcuts for acknowledge and comment.

## 12.3 Maps

Leaflet with floor plan images as the map layer, stored locally. Outdoor site maps use tiles prepared offline and served by the API service. No map request leaves the site network.

## 12.4 Build and Delivery

The client uses the Next.js Pages Router with a static export (`next build`, then `next export`). There is no Next.js server: the API service serves the exported files from `IGPMS_WEB_ROOT` on the same origin as the REST API and WebSocket, so the session cookie (SameSite=Strict) and the CSRF header work without CORS. The Pages Router was chosen because its export has no inline scripts, so the pages run under `script-src 'self'`. The only inline block is the JSON page data, which browsers do not execute. `style-src` allows `'unsafe-inline'` because MUI's styling library injects style elements at run time.

| Path | Cache-Control | Other headers |
|---|---|---|
| Pages (`/`, `/alarms/`, `/404.html` fallback) | `no-store` | CSP, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` |
| `/_next/*` (content-hashed) | `public, max-age=31536000, immutable` | same |

The web client uses the same TypeScript compiler and `node_modules` as the services. Its pure display logic (`lib/display.ts`) is also type-checked and unit-tested with the rest of the repository.

Client behaviour in the first build:

- Login takes the password, then the TOTP code when the account has MFA. A user with no authenticator linked enters the setup code, scans the QR code and confirms with a code instead (10.3). The return path after login only accepts same-site paths.
- The alarm list holds every open alarm, loaded over REST and then kept current from WebSocket alarm events. After a reconnect, or an event without an alarm ID, it reloads from REST. The horn runs while any CRITICAL or HIGH alarm is unacknowledged and the operator has not silenced it; a new MEDIUM alarm plays one tone. Silencing covers the alarms unacknowledged at that moment. Any new alarm, including a new one from a rule that was silenced before, sounds again.
- Live values follow the display rule in 4.4: only a GOOD reading shows as a plain number. Every other state shows its label and the last good value with its age.
- While the WebSocket link is down a banner says so, and the client retries with backoff from 1 to 10 seconds.
- Menu items and action buttons are shown only for the permissions the user holds. The API still checks every request.

---

# 13. TEST DESIGN

| Level | Tooling | Scope |
|---|---|---|
| Unit | Jest with ts-jest (TypeScript), pytest (Python) | Quality rules, alarm state machine, fault bands, hash chain, permissions |
| Integration | Test containers for MySQL 8.4 and Mosquitto | Ingest to database, alarm service to broker, API to database |
| Gateway simulator | Built in this project | Simulates up to 20,000 tags, fault currents, outages, clock drift and duplicate batches |
| Load | Simulator plus k6 for the API and WebSocket | 20,000 tags at 1 second, 250 clients (SRS NFR-006, NFR-007) |
| Latency | Simulator step changes, timestamps at each stage | 2 seconds at the 95th percentile (SRS NFR-018) |
| Failover | Scripted server and service kills | No data lost, failover times as in HDD section 14 |
| Security | Permission matrix tests, CSRF, session expiry, audit chain tampering | SRS section 10 |
| AI | Replay of recorded site data with injected anomalies | SRS FR-011 figures |

The alarm state machine and the quality rules have 100% branch coverage as a release condition.

Results so far, on a development PC (Windows, Node.js 12.22, MySQL 8.4 with default settings, the development broker), with `scripts/load/load-test.js` and `scripts/failover/failover-test.js`:

| Test | Result |
|---|---|
| 20,000 tags at 1 s, 100 gateways, 3 minutes | 19,900 samples/s through ingest; processed batches p95 72 ms; alarm p95 412 ms (limit 2 s), 21 of 21 steps raised |
| Same, database completeness | Every sample stored. The test database wrote about 9,500 rows/s, so ingest kept memory at its limit and moved the backlog to its journal, then caught up after the run. Not yet measured on DB server hardware with production InnoDB settings |
| Ingest killed without warning | Standby active after 4.8 s; 5,800 of 5,800 samples stored |
| Alarm service killed without warning | Standby active after 4.8 s; an alarm stepped during the gap raised 4.6 s after the step |

Not yet run: Mosquitto with TLS, virtual IP failover between two servers, API and WebSocket load with 250 clients, and the AI replay test.

---

# 14. TRACEABILITY

| SRS | Design sections |
|---|---|
| FR-001 Authentication | 10.1, 10.2, 10.3 |
| FR-002 Facility management | 6.1, 7.2 |
| FR-003 Sensor management | 3.2, 4.3, 6.1, 7.2 |
| FR-004 Gas monitoring | 4, 12.1 |
| FR-005 Telemetry processing | 3, 4, 6.3 |
| FR-006 Leak detection | 5.2 (rate rules), 7.2 (leak confirmation), 9.2 |
| FR-007 Alarm management | 5, 12.2 |
| FR-008 Safety system integration | 2.1 (safety poller), 5.1, 7.2 (read-only endpoints) |
| FR-009 Ventilation | 6.1, 7.2 |
| FR-010 Emergency management | 7.2, 12.1 |
| FR-011 AI analytics | 9 |
| FR-012 Maintenance | 6.1, 7.2 |
| FR-013 Personnel safety | 6.1, 7.2, 8.1 |
| FR-014 GIS | 12.3 |
| FR-015 Reporting | 7.2 |
| FR-016 Offline operation | 1.2, 11 |
| FR-017 Audit | 6.5, 10.4 |
| NFR-003 Availability | 11.3 |
| NFR-006, NFR-007 Capacity | 6.3, 13 |
| NFR-017 Accessibility | 12.2 |
| NFR-018 Alarm display delay | 2.3 |
| NFR-019 Time sync | 4.2 (step 5), 3.2 |

---

# 15. OPEN ITEMS

| No. | Item | Needed from |
|---|---|---|
| 1 | Confirm TypeScript for the gateway agent, or choose Python | Project owner |
| 2 | Confirm Podman containers for deployment | Site IT |
| 3 | Safety controller tag list and interface details | Safety system designer |
| 4 | Report templates and the reports each role receives | Safety Manager |
| 5 | Final role matrix | Site |
| 6 | Decisions D-01 to D-15 in IGPMS-SRS-001 Appendix A | Project owner |
| 7 | Node.js 12 is past end of life (April 2022) and gets no security fixes. Choose a supported Node.js release before go-live; the code avoids newer Node APIs, so the move is mainly a version change | Project owner |
| 8 | Ingest write rate on the production database: measure 20,000 rows/s sustained on DB-1 hardware; if short, add parallel write connections | Project team |
| 9 | Dock vendor converters to the import format in section 7.6, and storage for dock alarm events and datalogs | Project team, dock vendor |

**END OF DOCUMENT**
