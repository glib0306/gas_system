# INTEGRATED GAS PROTECTION AND MONITORING SYSTEM (IGPMS)

# SOFTWARE REQUIREMENTS SPECIFICATION (SRS)

**Document ID:** IGPMS-SRS-001  
**Version:** 1.1 (draft for review)  
**Status:** Engineering Baseline, revision in review  
**Date:** December 2026  
**Deployment:** Fully Local / Offline  
**Scope:** Complete Gas Protection Platform  
**Intelligence:** AI + Traditional Analytics

---

# REVISION HISTORY

| Version | Date | Change |
|---|---|---|
| 1.0 | December 2026 | Engineering baseline |
| 1.1 | December 2026 | Updated the technology baseline to supported versions; added phase 1 scope, deployment topology, data quality states, tiered retention, alarm philosophy, read-only phase 1 command policy, AI training and acceptance rules, exposure calculation, tamper-evident audit, alarm delay and time sync targets, offline PKI and the open decisions in Appendix A. |

Items marked **[Proposed]** are engineering defaults awaiting project approval.

---

# 1. INTRODUCTION

## 1.1 Purpose

The purpose of this Software Requirements Specification (SRS) is to define the functional, non-functional, operational, security, integration and technical requirements of the Integrated Gas Protection and Monitoring System (IGPMS).

IGPMS is a comprehensive software platform designed to monitor hazardous gases, identify abnormal gas concentrations, detect potential leaks, manage safety alarms, coordinate emergency responses, monitor industrial equipment, analyze environmental conditions and support predictive maintenance.

The platform shall operate entirely within local computer infrastructure without requiring cloud services or internet connectivity.

## 1.2 Project Vision

To develop a comprehensive, intelligent, reliable and offline-capable gas monitoring and protection platform suitable for industrial, agricultural, commercial, residential and environmental applications.

## 1.3 Project Objectives

1. Monitor hazardous gases continuously.
2. Detect gas concentration abnormalities.
3. Identify potential gas leakage events.
4. Monitor oxygen deficiency and enrichment.
5. Monitor environmental conditions.
6. Integrate certified gas detection equipment.
7. Integrate independent safety controllers.
8. Coordinate approved emergency procedures.
9. Manage gas alarms and incidents.
10. Monitor ventilation systems.
11. Implement AI-based anomaly detection.
12. Predict sensor degradation and maintenance requirements.
13. Provide real-time dashboards.
14. Maintain historical measurements.
15. Support multiple facilities.
16. Provide comprehensive reporting.
17. Operate without internet connectivity.
18. Maintain secure local databases.
19. Provide complete audit records.
20. Support offline software and AI model updates.

## 1.4 Scope

IGPMS shall support the following environments:

- Industrial factories.
- Oil and gas facilities.
- Chemical plants.
- Agricultural farms.
- Greenhouses.
- Livestock facilities.
- Biogas plants.
- Laboratories.
- Hospitals.
- Residential buildings.
- Commercial buildings.
- Warehouses.
- Mining facilities.
- Underground facilities.
- Water treatment facilities.
- Energy production facilities.
- Other environments requiring gas monitoring.

Each environment shall have separately engineered sensor configurations, hazard classifications, alarm policies and safety procedures.

Phase 1 covers the environments approved by the project owner (IGPMS-HRS-001 section 2). Other environments are added later as deployment profiles.

## 1.5 Definitions

| Term | Definition |
|---|---|
| IGPMS | Integrated Gas Protection and Monitoring System |
| Gas Detector | Instrument that detects a specified gas |
| Sensor | Measurement component |
| Gateway | Device connecting field equipment to the application |
| PLC | Programmable Logic Controller |
| SIS | Safety Instrumented System |
| ESD | Emergency Shutdown |
| HMI | Human Machine Interface |
| AI | Artificial Intelligence |
| GIS | Geographic Information System |
| LEL | Lower Explosive Limit |
| PPM | Parts Per Million |
| PPMV | Parts Per Million by Volume |
| NDIR | Non-Dispersive Infrared |
| PID | Photoionization Detector |
| FAT | Factory Acceptance Test |
| SAT | Site Acceptance Test |
| SIL | Safety Integrity Level |
| RBAC | Role-Based Access Control |
| OT | Operational Technology |

## 1.6 Product Limitations

IGPMS is a supervisory monitoring, intelligence and management application.

It shall not replace certified gas detectors, safety PLCs, SIS, emergency shutdown systems or certified fire protection equipment.

Safety-critical protection functions shall be implemented and validated independently of the ordinary application and AI infrastructure.

---

# 2. SYSTEM OVERVIEW

## 2.1 General Architecture

The system shall contain the following layers:

1. Physical sensing layer.
2. Industrial communication layer.
3. Independent safety protection layer.
4. Edge gateway layer.
5. Data management layer.
6. AI and analytics layer.
7. Application service layer.
8. User interface layer.

## 2.2 Main Software Modules

### Module 01: Authentication and Authorization

- User registration.
- Local authentication.
- Password management.
- Role management.
- Permission management.
- Session management.
- Account locking.
- Login history.
- Access audit.

### Module 02: Facility Management

- Facility registration.
- Building management.
- Floor management.
- Room management.
- Zone management.
- Hazard classification.
- Facility mapping.
- Emergency location management.

### Module 03: Gas Sensor Management

- Sensor registration.
- Sensor identification.
- Sensor categorization.
- Manufacturer management.
- Model management.
- Serial number management.
- Gas type configuration.
- Measurement range configuration.
- Installation records.
- Sensor health monitoring.
- Calibration management.
- Sensor replacement management.

### Module 04: Real-Time Gas Monitoring

- Continuous gas measurement.
- Live concentration visualization.
- Historical measurement retrieval.
- Gas trend analysis.
- Multi-sensor comparison.
- Environmental measurement.
- Data quality validation.
- Sensor communication monitoring.

### Module 05: Gas Leakage Detection

- Threshold-based event detection.
- Rate-of-change detection.
- Abnormal concentration detection.
- Multi-sensor correlation.
- Potential leakage identification.
- Event localization.
- Leakage incident tracking.
- Leakage history.

### Module 06: Alarm Management

- Alarm configuration.
- Alarm generation.
- Alarm prioritization.
- Alarm acknowledgment.
- Alarm escalation.
- Alarm history.
- Alarm investigation.
- Alarm reporting.
- Alarm configuration audit.

### Module 07: Safety System Integration

- Safety controller status monitoring.
- PLC status integration.
- SIS status integration.
- Emergency shutdown status monitoring.
- Fire and gas panel integration.
- Safety system fault reporting.
- Approved command-interface monitoring.
- Safety event recording.

The application shall not bypass independent safety controls or independently execute uncertified safety functions.

### Module 08: Ventilation Management

- Ventilation equipment registration.
- Fan status monitoring.
- Airflow monitoring.
- Differential pressure monitoring.
- Exhaust status monitoring.
- Ventilation fault detection.
- Ventilation history.
- Approved ventilation request coordination.

### Module 09: Emergency Management

- Emergency incident creation.
- Emergency severity classification.
- Affected zone identification.
- Emergency notification.
- Evacuation procedure display.
- Personnel accountability.
- Emergency event timeline.
- Incident investigation.
- Emergency reporting.

### Module 10: AI Intelligence

- Gas anomaly detection.
- Concentration trend forecasting.
- Sensor fault prediction.
- Sensor degradation prediction.
- Ventilation performance analysis.
- Multi-sensor correlation.
- Predictive maintenance.
- AI confidence evaluation.
- AI model management.
- AI performance monitoring.

### Module 11: Maintenance Management

- Equipment registration.
- Inspection scheduling.
- Calibration scheduling.
- Maintenance planning.
- Repair management.
- Sensor replacement.
- Maintenance history.
- Calibration certificates.
- Maintenance notifications.

### Module 12: Personnel Safety Management

- Worker registration.
- Worker identification.
- Assigned facility management.
- Emergency personnel accountability.
- Exposure records.
- Safety training records.
- Incident participation history.

### Module 13: GIS and Mapping

- Facility maps.
- Building maps.
- Floor plans.
- Sensor location mapping.
- Hazard zone mapping.
- Alarm location visualization.
- Emergency equipment mapping.
- Evacuation route display.
- Offline map storage.

### Module 14: Reporting and Analytics

- Gas monitoring reports.
- Alarm reports.
- Incident reports.
- Sensor performance reports.
- Calibration reports.
- Maintenance reports.
- AI prediction reports.
- Environmental reports.
- Worker exposure reports.
- Facility performance reports.

### Module 15: System Administration

- System configuration.
- Database administration.
- Backup management.
- Restore management.
- Local update management.
- AI model deployment management.
- System health monitoring.
- Audit management.

## 2.3 Deployment Topology

**[Proposed]** Each site runs its own IGPMS instance with its own application, database and AI services, so a site keeps full monitoring when it loses its link to other sites.

Where a company needs cross-site reporting, an optional central reporting instance receives data from each site over a private WAN. Data flows one way, from site to central. The central instance shall not send configuration, commands or alarm acknowledgments to sites unless a later approved design allows it.

User accounts and roles are managed per site. Multi-facility support (NFR-011) applies within a site instance and at the central reporting instance.

---

# 3. STAKEHOLDERS AND USERS

## 3.1 User Roles

| Role | Responsibilities |
|---|---|
| Super Administrator | Complete software administration |
| System Administrator | Application configuration |
| Safety Manager | Safety management |
| Gas Monitoring Operator | Gas monitoring |
| Emergency Officer | Emergency coordination |
| Maintenance Engineer | Equipment maintenance |
| Instrumentation Engineer | Sensor and gateway configuration |
| AI Engineer | AI model management |
| Facility Manager | Facility operations |
| Environmental Officer | Environmental monitoring |
| Auditor | Audit and compliance |
| Worker | Safety information and notifications |
| Management | Reports and performance monitoring |

## 3.2 Permission Policy

The system shall implement role-based permissions.

Critical configuration changes shall require additional authorization, documented justification and an auditable approval process.

---

# 4. FUNCTIONAL REQUIREMENTS

## FR-001: Authentication

The system shall:

1. Support local authentication.
2. Support secure password storage.
3. Support account locking.
4. Support session expiration.
5. Support role-based access.
6. Record authentication events.
7. Support password reset by authorized administrators.
8. Support local multi-factor authentication where configured.

## FR-002: Facility Management

The system shall:

1. Register facilities.
2. Create buildings.
3. Create floors.
4. Create rooms.
5. Create hazard zones.
6. Assign responsible officers.
7. Define facility classifications.
8. Maintain facility configuration history.

## FR-003: Sensor Management

The system shall:

1. Register gas sensors.
2. Assign unique sensor identifiers.
3. Record manufacturer and model.
4. Record sensor technology.
5. Record gas type.
6. Record measurement range.
7. Record measurement units.
8. Record installation location.
9. Track calibration status.
10. Track maintenance status.
11. Detect communication failure.
12. Detect stale measurements using each channel's configured stale timeout (IGPMS-HRS-001 section 5.5).
13. Record sensor replacement.
14. Preserve sensor history.
15. Record the measurement type and, for %LEL channels, the LEL basis.

## FR-004: Gas Monitoring

The system shall monitor applicable gases, including:

- Methane (CH4).
- Carbon monoxide (CO).
- Carbon dioxide (CO2).
- Hydrogen sulfide (H2S).
- Ammonia (NH3).
- Hydrogen (H2).
- Oxygen (O2).
- Chlorine (Cl2).
- Propane.
- Butane.
- Nitrogen dioxide (NO2).
- Sulfur dioxide (SO2).
- Hydrogen chloride (HCl).
- Ethylene oxide (C2H4O).
- Volatile organic compounds (VOC).
- Other configured gases.

The system shall preserve the actual measurement unit and gas-specific measurement range.

## FR-005: Telemetry Processing

The system shall:

1. Receive telemetry from local gateways.
2. Validate incoming data.
3. Record measurement timestamps.
4. Record gateway receipt timestamps.
5. Detect duplicate measurements.
6. Detect invalid measurements.
7. Detect missing measurements.
8. Maintain data quality status.
9. Buffer data during temporary application outages.
10. Recover buffered data when service resumes.
11. Apply each analog channel's fault, inhibit and range bands (IGPMS-HRS-001 section 8.1.1).
12. Assign each value one quality state: Good, Uncertain, Bad, Stale, Inhibited or Communication Lost. Backfilled values keep their quality state and carry a backfill flag.
13. Detect gateway clock offset and raise a health alarm above the configured limit.
14. Store all timestamps in UTC with millisecond resolution.

Only values in the Good state shall be shown as a plain live reading. Values in any other state shall be shown with their state label and shall be excluded from "all clear" zone summaries.

## FR-006: Gas Leakage Detection

The system shall:

1. Detect configured threshold violations.
2. Identify abnormal concentration trends.
3. Correlate nearby sensors.
4. Identify affected zones.
5. Record suspected leakage.
6. Record confirmed leakage only after a Safety Manager or Emergency Officer enters a field verification record, such as a portable detector reading or a visual or acoustic confirmation.
7. Preserve measurement evidence.
8. Generate investigation records.

## FR-007: Alarm Management

The system shall support:

- Informational notifications.
- Warning alarms.
- High-priority alarms.
- Critical emergency alarms.

The system shall:

1. Generate alarm events.
2. Display alarm source.
3. Display measurement values.
4. Display affected zones.
5. Record alarm timestamps.
6. Record acknowledgment.
7. Support escalation.
8. Record operator comments.
9. Preserve alarm history.
10. Prevent unauthorized alarm modification.
11. Support authorized shelving with reason and expiry.
12. Record configuration changes.

Alarm thresholds and delays shall be approved through the site's engineering and safety-management process.

Alarm management shall follow a site alarm philosophy document based on ISA-18.2 or IEC 62682. The philosophy and the software shall cover:

- Deadband (hysteresis) for each analog alarm, so a reading near the threshold does not toggle the alarm.
- Latching for toxic gas and oxygen alarms. A latched alarm stays active until it is acknowledged and the reading has returned to normal.
- Alarm flood handling. **[Proposed]** A flood is more than 10 new alarms per operator in 10 minutes. During a flood, lower-priority alarms may be grouped by zone. Critical alarms are never grouped or suppressed.
- A target split of alarms across priority levels, reviewed monthly.
- A rationalization record for each alarm: cause, consequence, operator action and allowed response time.

## FR-008: Safety System Integration

The system shall:

1. Integrate with approved industrial controllers.
2. Monitor safety system status.
3. Record emergency shutdown status.
4. Record gas isolation status.
5. Monitor fire and gas panel status.
6. Detect safety communication failures.
7. Maintain independent application status.
8. Record authorized coordination events.

Ordinary application services shall not replace certified protective logic.

**[Proposed]** In phase 1, IGPMS shall read from safety systems, controllers and field devices and shall send no commands to them. Any later command path, such as a ventilation request, needs its own approved design covering:

- The roles allowed to issue each command.
- Second-person confirmation where the hazard assessment requires it.
- Command timeout, and confirmation of the result from field feedback.
- Blocking of commands while a related safety function has tripped.
- Audit of every command and its result.
- FAT and SAT tests for each command.

## FR-009: Ventilation Management

The system shall:

1. Register ventilation equipment.
2. Monitor equipment status.
3. Receive airflow readings.
4. Monitor differential pressure.
5. Detect ventilation faults.
6. Record ventilation history.
7. Display affected zones.
8. Support approved ventilation coordination.

## FR-010: Emergency Management

The system shall:

1. Register emergency incidents.
2. Assign incident severity.
3. Identify affected facilities.
4. Display emergency instructions.
5. Notify authorized personnel through the local notification channels in IGPMS-HRS-001 section 12.4, and record delivery failures.
6. Track acknowledgment.
7. Record evacuation information.
8. Maintain emergency event history.
9. Generate emergency reports.

## FR-011: AI Analytics

The system shall:

1. Perform local anomaly detection.
2. Analyze historical measurements.
3. Predict concentration trends.
4. Identify possible sensor degradation.
5. Analyze ventilation performance.
6. Correlate measurements from multiple sensors.
7. Provide confidence and uncertainty information.
8. Record model versions.
9. Maintain model performance history.
10. Support operator review.

AI shall remain advisory and shall not override certified safety protection.

AI training and acceptance:

- Real leak events are rare, so leak-related detection shall use unsupervised or statistical anomaly methods. Supervised models are used where labeled data exists, such as drift and maintenance prediction from calibration records.
- Each model shall have written acceptance figures before deployment. **[Proposed]** At most 1 false anomaly alert per 100 channels per week, measured on at least 30 days of site data, and a detection rate for injected test anomalies agreed with the Safety Manager.
- A new model shall run in shadow mode, with its output recorded and hidden from operators, for at least 30 days before its output is displayed.
- CPU capacity for all deployed models shall be tested at the full channel count before go-live.

## FR-012: Maintenance Management

The system shall:

1. Schedule maintenance.
2. Schedule calibration.
3. Record inspections.
4. Record repairs.
5. Record replacements.
6. Track overdue tasks.
7. Maintain maintenance certificates.
8. Generate maintenance reports.

## FR-013: Personnel Safety

The system shall:

1. Maintain worker profiles.
2. Record facility assignments.
3. Support emergency accountability.
4. Maintain authorized exposure records, with 8-hour TWA and 15-minute STEL values calculated by a documented method against the exposure limits of the site's jurisdiction (for example OSHA PEL, ACGIH TLV or EU IOELV). The limit source and its version shall be stored with each result.
5. Record safety training.
6. Restrict sensitive personnel information.
7. Apply a documented retention period and legal basis to personal and health data under local privacy law.

## FR-014: GIS

The system shall:

1. Display facility maps.
2. Display building maps.
3. Display sensor positions.
4. Display hazard zones.
5. Display incident positions.
6. Display emergency equipment.
7. Support offline maps.
8. Support local floor plans.

## FR-015: Reporting

The system shall generate:

- Daily monitoring reports.
- Weekly safety reports.
- Monthly safety reports.
- Alarm history reports.
- Incident reports.
- Sensor performance reports.
- Calibration reports.
- Maintenance reports.
- Environmental reports.
- AI performance reports.
- Facility risk reports.

## FR-016: Offline Operation

The system shall:

1. Operate without internet connectivity.
2. Use a local database.
3. Use locally deployed AI models.
4. Host maps locally.
5. Host documentation locally.
6. Provide local authentication.
7. Provide local notification services.
8. Support offline installation.
9. Support signed offline updates.
10. Support local backup and restoration.

## FR-017: Audit Management

The system shall record:

- User identity.
- Action type.
- Timestamp.
- Device identity.
- Previous configuration.
- Updated configuration.
- Reason for modification.
- Authorization information.
- Related incident or alarm.

Audit records shall be tamper-evident. **[Proposed]** Each record stores a hash of the previous record, and the chain is checked daily and on every export. Only the application can write audit records, and only the Auditor and Super Administrator roles can read them in full.

---

# 5. NON-FUNCTIONAL REQUIREMENTS

| ID | Requirement | Target |
|---|---|---|
| NFR-001 | Deployment | Fully local |
| NFR-002 | Internet dependency | None |
| NFR-003 | Application availability | 99.9% with redundant application servers (IGPMS-HRS-001 section 13.1); 99.5% with a single server |
| NFR-004 | Dashboard update | 1-second target |
| NFR-005 | Registered user accounts | 1,000–5,000 |
| NFR-006 | Monitoring channels | 20,000 per site instance at 1-second scan |
| NFR-007 | Concurrent clients | 250 at peak, including control room displays |
| NFR-008 | Database retention | Tiered, up to 5 years (section 7.2) |
| NFR-009 | Security | Role-based |
| NFR-010 | Auditability | Complete relevant event records |
| NFR-011 | Scalability | Multi-facility |
| NFR-012 | Maintainability | Modular architecture |
| NFR-013 | Reliability | Fault detection and recovery |
| NFR-014 | Backup | Local and tested |
| NFR-015 | AI | Local CPU inference |
| NFR-016 | Data integrity | Validated and traceable |
| NFR-017 | Accessibility | WCAG 2.1 AA; alarm states identifiable without color |
| NFR-018 | Alarm display delay | 2 seconds at 95th percentile from detector output change to operator display **[Proposed]** |
| NFR-019 | Time synchronization | Gateway offset within 100 ms of the site reference **[Proposed]** |

These application targets shall be validated through representative hardware and workload testing. They do not establish safety detector or emergency response performance.

---

# 6. USER INTERFACE REQUIREMENTS

## 6.1 Main Dashboard

The main dashboard shall display:

- Total facilities.
- Active zones.
- Total sensors.
- Online sensors.
- Offline sensors.
- Active alarms.
- Critical incidents.
- Maintenance due.
- Safety controller status.
- Communication health.

## 6.2 Gas Monitoring Dashboard

The dashboard shall provide:

- Real-time readings.
- Gas concentration charts.
- Sensor status.
- Measurement units.
- Historical measurements.
- Zone status.
- Alarm history.
- Measurement quality.

## 6.3 Emergency Dashboard

The emergency dashboard shall provide:

- Current incidents.
- Affected zones.
- Alarm status.
- Emergency contacts.
- Approved emergency procedures.
- Evacuation information.
- Incident timeline.

## 6.4 AI Dashboard

The AI dashboard shall provide:

- Anomaly detection.
- Sensor fault predictions.
- Concentration forecasting.
- Model confidence.
- Model status.
- Model performance.
- Human review records.

---

# 7. TECHNICAL REQUIREMENTS

## 7.1 Technology Baseline

| Component | Technology |
|---|---|
| Frontend | Next.js 15.x or later |
| UI | React 19.x |
| Language | TypeScript 5.x |
| UI framework | Material UI (MUI) 6.x or later |
| Backend | Node.js 24 LTS |
| Backend framework | Express.js 5.x |
| Communication | WebSocket |
| Database | MySQL 8.4 LTS |
| MQTT broker | Eclipse Mosquitto 2.x |
| AI | Python 3.12 |
| AI libraries | scikit-learn, XGBoost, PyTorch (CPU builds) |
| AI processing | Local CPU |
| Mapping | Leaflet with locally hosted tiles |
| APIs | REST |
| Hardware communication | Modbus, OPC UA, MQTT and serial adapters |
| IDE | Visual Studio Code |

**[Proposed]** Version 1.0 named Node.js 12, Python 3.7 and MySQL 5.6.3-M6, which are all past end of support. MySQL 5.6.3-M6 is a 2011 development milestone that was never a production release, and it cannot store fractional seconds (added in 5.6.4) or JSON columns.

**Project owner decision, December 2026:** the JavaScript parts run on Node.js 12.22 with npm 6 and one shared `node_modules`, as version 1.0 named. Within that limit the build uses TypeScript 5.0, Express 4, Next.js 12, React 18 and MUI 5 in place of the versions in the table. This does not meet the security-fix rule below, so it is listed as open item 7 in IGPMS-SDD-001.

The versions above shall be confirmed at project start, pinned and tested for compatibility. Every dependency shall be on a release that still receives security fixes at go-live, and the project shall keep a plan for upgrades during the system's service life.

## 7.2 Database Requirements

Database name: `igpms_db`

The database shall support:

- User records.
- Facility records.
- Building records.
- Zone records.
- Device records.
- Sensor records.
- Sensor channels.
- Gas readings.
- Alarm rules.
- Alarms.
- Alarm acknowledgments.
- Incidents.
- Incident events.
- Maintenance records.
- Calibration records.
- AI models.
- AI predictions.
- Audit logs.
- Backup records.
- Configuration history.

All timestamps shall be stored as DATETIME(3) or TIMESTAMP(3) in UTC.

Gas readings shall be stored in tiers. **[Proposed]**

| Tier | Content | Retention |
|---|---|---|
| Raw | Every scanned value | 30 days |
| Event | Raw values from 1 hour before to 1 hour after each alarm or incident | Permanent, or as legal holds require |
| 1-minute | Minimum, maximum, average and worst quality state per channel | 1 year |
| 15-minute | Minimum, maximum, average and worst quality state per channel | 5 years |

Reading tables shall be partitioned by time, so expired partitions can be dropped without long delete operations. Storage shall be sized by calculation (IGPMS-HRS-001 section 13.2).

## 7.3 API Requirements

Base API:

`/api/v1`

Required endpoints:

- `/auth`
- `/users`
- `/roles`
- `/facilities`
- `/buildings`
- `/zones`
- `/devices`
- `/sensors`
- `/telemetry`
- `/alarms`
- `/alarm-rules`
- `/incidents`
- `/safety-systems`
- `/ventilation`
- `/maintenance`
- `/calibration`
- `/workers`
- `/exposure`
- `/ai`
- `/reports`
- `/audit`
- `/system`

## 7.4 WebSocket Requirements

The application shall support real-time events:

- telemetry.updated
- sensor.status_changed
- sensor.communication_lost
- alarm.created
- alarm.acknowledged
- alarm.resolved
- incident.created
- incident.updated
- ventilation.status_changed
- safety_system.status_changed
- ai.anomaly_detected
- maintenance.due
- system.health_changed

These events shall support application visibility, not replace independent safety signaling.

---

# 8. AI REQUIREMENTS

## 8.1 AI Model Categories

The platform shall support candidate models including:

- Isolation Forest.
- Random Forest.
- XGBoost.
- Autoencoder.
- LSTM.
- Statistical anomaly detection.
- Gradient Boosting.
- Bayesian uncertainty estimation.

## 8.2 AI Input Data

- Gas concentration.
- Historical concentration.
- Rate of change.
- Temperature.
- Humidity.
- Pressure.
- Airflow.
- Ventilation status.
- Sensor calibration history.
- Sensor health.
- Communication quality.
- Neighboring sensor readings.

## 8.3 AI Output

- Normal condition.
- Watch condition.
- Anomaly detected.
- Suspected sensor fault.
- Predicted maintenance.
- Insufficient data.
- Uncertain result.

## 8.4 AI Restrictions

AI shall not:

- Disable alarms.
- Change certified safety controller logic.
- Override emergency shutdown.
- Automatically reopen isolated gas supplies.
- Authorize hazardous-area entry.
- Declare an area safe solely through prediction.

---

# 9. SAFETY REQUIREMENTS

## 9.1 Safety Independence

IGPMS shall integrate with independently engineered and certified gas detection and protection systems.

## 9.2 Safety Components

- Fixed gas detectors.
- Portable gas detectors.
- Certified safety PLC.
- Safety relays.
- Safety-rated input/output modules.
- Emergency shutdown interfaces.
- Approved isolation equipment.
- Independent alarm signaling.
- Appropriate backup power.

## 9.3 Failure Conditions

The system shall detect and report:

- Sensor failure.
- Sensor disconnection.
- Gateway failure.
- Communication failure.
- Server failure.
- Database failure.
- AI service failure.
- Invalid measurement.
- Stale measurement.
- Calibration expiration.
- Power failure.

A failed or unavailable sensor shall never be represented as a valid zero-gas measurement. An inhibited or calibrating sensor shall be shown as inhibited, with the user and reason where known.

## 9.4 Safety Engineering

Site-specific safety engineering shall include:

- HAZID.
- HAZOP where applicable.
- FMEA.
- LOPA where applicable.
- Safety Requirements Specification.
- SIL assessment where applicable.
- Detector coverage assessment.
- FAT.
- SAT.
- Proof testing.
- Commissioning approval.

Relevant standards shall be selected based on jurisdiction and facility classification, including IEC 61508, IEC 61511, IEC 60079 and IEC 62443 where applicable.

---

# 10. CYBERSECURITY REQUIREMENTS

The system shall:

1. Operate on a private network.
2. Use local TLS certificates.
3. Enforce role-based permissions.
4. Store password hashes securely.
5. Restrict database access.
6. Record administrative actions.
7. Verify offline software update signatures.
8. Encrypt backup media.
9. Detect unauthorized configuration changes.
10. Apply network segmentation.
11. Restrict access to industrial networks.
12. Maintain security incident records.
13. Use an offline certificate authority for TLS certificates and update signing. Signing keys shall be kept on hardware security tokens or an offline machine, with documented custody.
14. Keep backup encryption keys apart from the backup media, with a documented key recovery procedure.
15. Define IEC 62443 zones and conduits and a target security level for each zone. **[Proposed]** SL 2 for the IGPMS and gateway zones.

---

# 11. BACKUP AND RECOVERY

The system shall provide:

- Automated local backups.
- Database backup.
- Configuration backup.
- AI model backup.
- Documentation backup.
- Offline recovery packages.
- Backup verification.
- Restoration testing.
- Recovery procedures.

The recovery point objective (RPO) and recovery time objective (RTO) shall be established and tested for each deployment.

---

# 12. TESTING REQUIREMENTS

Testing shall include:

1. Unit testing.
2. Integration testing.
3. API testing.
4. Database testing.
5. Hardware integration testing.
6. Telemetry validation.
7. Alarm testing.
8. AI validation.
9. Security testing.
10. Offline operation testing.
11. Performance testing.
12. Backup and recovery testing.
13. FAT.
14. SAT.
15. Independent safety validation.

---

# 13. ACCEPTANCE CRITERIA

The platform shall be accepted when:

1. It installs on the approved local infrastructure.
2. It operates without internet access.
3. Local authentication works.
4. Facility management works.
5. Sensor registration works.
6. Telemetry ingestion works.
7. Data quality is correctly identified.
8. Historical measurements are available.
9. Alarm records are generated correctly.
10. Incident management works.
11. Hardware interfaces are validated.
12. AI predictions are validated for their intended advisory use against the acceptance figures in FR-011.
13. Maintenance functions work.
14. Reports can be generated.
15. Backup and restoration are successful.
16. Audit records are available.
17. Independent safety functions remain operational during application failure.
18. Site commissioning and safety approvals are completed.
19. Alarm display delay (NFR-018) and time synchronization (NFR-019) are measured and meet their targets.
20. Fault, inhibit, stale and communication-loss states are shown correctly for every channel type.

---

# 14. PROJECT DELIVERABLES

- IGPMS source code.
- IGPMS database.
- Database migration files.
- API documentation.
- Hardware integration documentation.
- AI model packages.
- AI evaluation reports.
- Installation packages.
- Offline dependencies.
- User manual.
- Administrator manual.
- Maintenance manual.
- Test documentation.
- Commissioning documentation.
- Backup and recovery procedures.

---

# 15. FINAL REQUIREMENTS BASELINE

**Project:** Integrated Gas Protection and Monitoring System  
**Scope:** Complete gas protection platform  
**Environments:** Phase 1 environments as approved; others as separate profiles  
**Deployment:** Fully local / offline  
**Intelligence:** AI + traditional analytics  
**Frontend:** Next.js + TypeScript  
**Backend:** Node.js + Express  
**UI:** Material-UI  
**Database:** MySQL 8.4 LTS  
**AI:** Python 3.12 + CPU  
**Communication:** REST + WebSocket + industrial protocols  
**Mapping:** Local GIS  
**Safety:** Independent certified safety architecture  
**IDE:** Visual Studio Code  

---

# APPENDIX A. OPEN DECISIONS

Each item below has a proposed default in this revision. The project owner shall accept or replace each one before design work that depends on it begins.

| ID | Decision | Proposed default | Affects |
|---|---|---|---|
| D-01 | Phase 1 environments | Industrial factories, chemical plants, water treatment facilities | HRS 2, SRS 1.4 |
| D-02 | Database platform | MySQL 8.4 LTS with time partitioning. PostgreSQL with TimescaleDB is the alternative if the MySQL choice is not fixed. | SRS 7.1, 7.2 |
| D-03 | Software versions | Table in SRS 7.1 | SRS 7.1 |
| D-04 | Deployment topology | One instance per site, optional one-way central reporting | SRS 2.3 |
| D-05 | IGPMS command path | Read-only in phase 1 | SRS FR-008, HRS 8.3 |
| D-06 | Availability target | Redundant application servers for 99.9%, otherwise 99.5% | SRS NFR-003, HRS 13.1 |
| D-07 | Data retention tiers | Raw 30 days, 1-minute 1 year, 15-minute 5 years, event data permanent | SRS 7.2, HRS 13.2 |
| D-08 | Alarm display delay and clock offset | 2 s at 95th percentile; 100 ms | SRS NFR-018, NFR-019, HRS 5.5, 9.5 |
| D-09 | Gateway buffer and ratings | 72 hours; IP65; -20 °C to +60 °C | HRS 9.2 |
| D-10 | Alarm flood threshold | 10 alarms per operator in 10 minutes | SRS FR-007 |
| D-11 | AI acceptance figures | 1 false alert per 100 channels per week; 30-day shadow mode | SRS FR-011 |
| D-12 | Notification channels | Local mail server and on-premises push | HRS 12.4, SRS FR-010 |
| D-13 | Personnel accountability | Badge readers at entrances and muster points | HRS 12.5, SRS Module 12 |
| D-14 | Portable detector data path | Docking station file export and scheduled import | HRS 7.3 |
| D-15 | IEC 62443 target security level | SL 2 for IGPMS and gateway zones | SRS 10 |


**END OF DOCUMENT**
