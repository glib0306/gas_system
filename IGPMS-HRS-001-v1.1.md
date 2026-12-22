# INTEGRATED GAS PROTECTION AND MONITORING SYSTEM (IGPMS)

# HARDWARE REQUIREMENTS SPECIFICATION (HRS)

**Document ID:** IGPMS-HRS-001  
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
| 1.1 | December 2026 | Added phase 1 scope, gas-to-technology matrix, measurement types and LEL basis, acquisition timing, analog fault and inhibit handling, portable data path, wireless interfaces, gateway buffering and ratings, time synchronization, notification and accountability equipment, server redundancy, storage sizing and requirement references. |

Items marked **[Proposed]** are engineering defaults awaiting project approval. Open decisions are listed in Appendix A of IGPMS-SRS-001.

---

# 1. INTRODUCTION

## 1.1 Purpose

This Hardware Requirements Specification defines the hardware requirements, equipment categories, sensor technologies, communication infrastructure, computing equipment, safety equipment, installation requirements and integration interfaces for IGPMS.

The objective is to establish a hardware platform capable of continuously monitoring hazardous gases and environmental conditions while integrating with independently engineered industrial safety systems.

## 1.2 Hardware Objectives

1. Detect hazardous gas concentrations.
2. Monitor oxygen levels.
3. Detect potential gas leaks.
4. Monitor environmental conditions.
5. Collect measurements from distributed sensors.
6. Provide reliable industrial communication.
7. Support local data acquisition.
8. Integrate with certified safety controllers.
9. Coordinate approved ventilation and isolation interfaces.
10. Support local AI processing.
11. Maintain monitoring during network interruptions through appropriate edge buffering.
12. Support offline operation.
13. Provide maintainable and replaceable field equipment.
14. Support multiple facilities and environments.

## 1.3 Hardware Design Principles

- Industrial-grade equipment.
- Gas-specific detector selection.
- Hazardous-area suitability.
- Independent safety protection.
- Electrical isolation.
- Local communication.
- Redundant power where required.
- Maintainability.
- Calibration accessibility.
- Environmental protection.
- Expandability.
- Offline operation.

## 1.4 Hardware Scope

The hardware scope includes:

1. Gas detection equipment.
2. Environmental sensors.
3. Portable gas detectors.
4. Industrial communication equipment.
5. Data acquisition equipment.
6. Edge gateways.
7. Safety controllers.
8. Safety relays and interfaces.
9. Ventilation interfaces.
10. Gas isolation interfaces.
11. Audible and visual alarm equipment.
12. Server infrastructure.
13. Network infrastructure.
14. Power supply and UPS equipment.
15. Backup equipment.
16. Installation accessories.
17. Time synchronization equipment.
18. Local notification equipment.
19. Personnel accountability equipment.

## 1.5 Requirement References

Each numbered or bulleted requirement in this document is referenced as HRS-<section>-<item>, where <item> is the item's position in its list. For example, HRS-9.2-5 is the fifth gateway requirement in section 9.2 (local buffering). FAT, SAT and IGPMS-SRS-001 shall use these references for traceability.

---

# 2. SUPPORTED ENVIRONMENTS

IGPMS hardware shall support appropriately engineered installations in:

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

Each deployment shall use a site-specific hazard assessment and equipment selection process.

Phase 1 deployments shall be limited to environments approved by the project owner. **[Proposed]** Industrial factories, chemical plants and water treatment facilities.

Other environments shall be added later as separate deployment profiles, because different detector standards and certification rules apply to them. For example:

- Residential buildings use domestic alarm standards such as EN 50291 or UL 2034 for CO alarms.
- Hospitals add medical gas pipeline and clinical area requirements.
- Underground mines need Group I equipment under IEC 60079 and local mining regulations.
- Farms, greenhouses and livestock facilities usually need wireless field networks and corrosion-resistant equipment.

---

# 3. GAS DETECTION REQUIREMENTS

## 3.1 Supported Gases

The platform shall support suitable certified detectors for the following gases:

| No. | Gas | Formula | Primary monitoring concern |
|---|---|---|---|
| 1 | Methane | CH4 | Combustible atmosphere |
| 2 | Carbon monoxide | CO | Toxic exposure |
| 3 | Carbon dioxide | CO2 | Asphyxiation |
| 4 | Hydrogen sulfide | H2S | Toxic exposure |
| 5 | Ammonia | NH3 | Toxic exposure |
| 6 | Hydrogen | H2 | Combustible atmosphere |
| 7 | Oxygen | O2 | Deficiency/enrichment |
| 8 | Chlorine | Cl2 | Toxic exposure |
| 9 | Propane | C3H8 | Combustible atmosphere |
| 10 | Butane | C4H10 | Combustible atmosphere |
| 11 | Nitrogen dioxide | NO2 | Toxic exposure |
| 12 | Sulfur dioxide | SO2 | Toxic exposure |
| 13 | Hydrogen chloride | HCl | Corrosive/toxic exposure |
| 14 | Ethylene oxide | C2H4O | Toxic and fire hazards |
| 15 | Volatile organic compounds | VOC | Compound-specific exposure |

Additional gases shall be supported through configurable device profiles and compatible hardware adapters.

---

# 4. GAS SENSOR TECHNOLOGY REQUIREMENTS

## 4.1 Electrochemical Sensors

Applications:

- Carbon monoxide.
- Hydrogen sulfide.
- Ammonia.
- Chlorine.
- Nitrogen dioxide.
- Sulfur dioxide.
- Hydrogen chloride.
- Ethylene oxide at toxic exposure levels.
- Hydrogen at ppm levels.
- Oxygen, where appropriate.

Requirements:

- Gas-specific measurement.
- Suitable measurement range.
- Environmental compensation.
- Calibration support.
- Documented cross-sensitivity.
- Defined sensor lifetime.
- Fault diagnostics.

## 4.2 Catalytic Bead Sensors

Applications:

- Selected combustible gases.
- Suitable hydrocarbon applications.

Requirements:

- Appropriate gas calibration.
- Defined oxygen requirements.
- Poisoning resistance information.
- Hazardous-area suitability.
- Calibration and maintenance support.

## 4.3 Infrared Sensors

Applications:

- Methane.
- Selected hydrocarbons.
- Carbon dioxide.

Requirements:

- Gas-specific optical measurement.
- Defined environmental operating range.
- Optical contamination diagnostics.
- Calibration support.
- Appropriate hazardous-area certification.

Infrared sensors cannot detect hydrogen, because H2 does not absorb infrared radiation. Hydrogen detection shall use catalytic bead, electrochemical or thermal conductivity technology.

## 4.4 NDIR Sensors

Applications:

- Carbon dioxide.
- Selected hydrocarbon gases.

Requirements:

- Measurement accuracy.
- Defined response characteristics.
- Environmental compensation.
- Calibration capability.
- Sensor diagnostics.

## 4.5 PID Sensors

Applications:

- Selected volatile organic compounds.

Requirements:

- Documented response factors.
- Lamp status monitoring.
- Calibration support.
- Humidity compensation where applicable.
- Compound-specific interpretation.

## 4.6 Ultrasonic Gas Leak Detectors

Applications:

- Detection of acoustic signatures from pressurized gas leaks.

Requirements:

- Appropriate operating frequency.
- Environmental noise assessment.
- Installation suitability.
- Fault diagnostics.
- Integration with the gas monitoring system.

Ultrasonic detectors shall complement rather than replace suitable gas concentration detectors.

## 4.7 Open-Path Gas Detectors

Applications:

- Monitoring gas clouds across designated optical paths.

Requirements:

- Suitable target gas.
- Defined measurement path.
- Alignment monitoring.
- Optical obstruction diagnostics.
- Weather and environmental suitability.

## 4.8 Thermal Conductivity Sensors

Applications:

- Hydrogen at percent-volume levels.
- Carbon dioxide and other gases at percent-volume levels in binary mixtures.

Requirements:

- Defined background gas composition.
- Documented cross-sensitivity to other gases in the mixture.
- Calibration support.

## 4.9 Paramagnetic and Zirconia Oxygen Sensors

Applications:

- Oxygen measurement where electrochemical cells are unsuitable, such as long-term process or analyzer use.

Requirements:

- Defined sample conditioning.
- Calibration support.
- Fault diagnostics.

## 4.10 Metal-Oxide Semiconductor Sensors

Metal-oxide semiconductor sensors respond to many gases and drift with humidity and temperature. They may be used for indication only, unless the site's engineering review approves them as the alarm detector for a specific gas.

## 4.11 Gas-to-Technology Matrix

Each detector shall use a technology listed for its gas below, unless an engineering review documents a different choice.

| Gas | Permitted technologies |
|---|---|
| Methane | Infrared, catalytic bead, open-path infrared |
| Carbon monoxide | Electrochemical |
| Carbon dioxide | NDIR; thermal conductivity at percent-volume levels |
| Hydrogen sulfide | Electrochemical |
| Ammonia | Electrochemical (toxic range); catalytic bead or infrared (flammable range) |
| Hydrogen | Catalytic bead (%LEL); electrochemical (ppm); thermal conductivity (%vol) |
| Oxygen | Electrochemical, paramagnetic, zirconia |
| Chlorine | Electrochemical |
| Propane | Infrared, catalytic bead, open-path infrared |
| Butane | Infrared, catalytic bead, open-path infrared |
| Nitrogen dioxide | Electrochemical |
| Sulfur dioxide | Electrochemical |
| Hydrogen chloride | Electrochemical |
| Ethylene oxide | Electrochemical or PID with documented response factor (toxic range); catalytic bead or infrared (flammable range) |
| Volatile organic compounds | PID (toxic range); catalytic bead or infrared (flammable range) |

Ultrasonic leak detectors are not listed because they do not measure concentration (section 4.6).

---

# 5. SENSOR MEASUREMENT REQUIREMENTS

## 5.1 Measurement Parameters

Each sensor shall provide, where supported:

- Sensor identifier.
- Gas type.
- Measurement type: concentration, path-integrated concentration, acoustic level or status.
- Measurement value.
- Measurement unit.
- Measurement timestamp.
- Device status.
- Measurement quality.
- Calibration status.
- Communication status.
- Fault status.

## 5.2 Measurement Units

The platform shall support:

- PPM.
- PPMV.
- PPB.
- Percent volume.
- Percent LEL.
- Percent oxygen.
- mg/m3.
- ppm·m and %LEL·m for open-path detectors.
- dB sound pressure level for ultrasonic leak detectors.
- Other documented engineering units.

Unit conversion shall use gas-specific conversion factors and documented conditions where necessary.

Each %LEL channel shall record the LEL basis used for its calibration, such as IEC 60079-20-1 (methane 4.4 %vol) or another documented source (methane 5.0 %vol). Each mg/m3 conversion shall record the reference temperature and pressure.

## 5.3 Measurement Range

The measurement range shall be determined according to:

- Gas type.
- Expected concentration.
- Hazard assessment.
- Applicable exposure limits.
- Detector technology.
- Required alarm and measurement performance.

No universal measurement range shall be applied to all gases.

## 5.4 Sensor Accuracy

Each sensor shall have documented:

- Accuracy.
- Repeatability.
- Resolution.
- Response time.
- Measurement range.
- Drift characteristics.
- Operating temperature.
- Operating humidity.
- Cross-sensitivity.
- Calibration requirements.

The selected equipment must satisfy the site's approved performance requirements.

## 5.5 Acquisition Timing

Each channel shall have a documented:

- Scan rate at the gateway. **[Proposed]** 1 second for gas channels and 10 seconds for environmental channels.
- Stale timeout, after which the value is marked stale. **[Proposed]** 3 times the scan period, and at least 5 seconds.
- Maximum delay from a detector output change to the alarm shown on the IGPMS operator display. **[Proposed]** 2 seconds at the 95th percentile under design load.

The display delay shall be measured at FAT and SAT. It applies to IGPMS only. Response times of the independent safety system are set by that system's own safety requirements.

---

# 6. ENVIRONMENTAL SENSOR REQUIREMENTS

## 6.1 Temperature Sensors

Requirements:

- Local temperature measurement.
- Configurable measurement range.
- Defined accuracy.
- Digital or analog interface.
- Industrial installation suitability.

## 6.2 Humidity Sensors

Requirements:

- Relative humidity measurement.
- Environmental compensation.
- Defined accuracy.
- Digital or analog communication.

## 6.3 Pressure Sensors

Requirements:

- Process pressure monitoring.
- Differential pressure monitoring.
- Defined pressure range.
- Suitable process connection.
- Industrial protection.

## 6.4 Airflow Sensors

Requirements:

- Ventilation airflow monitoring.
- Defined measurement range.
- Suitable duct or area installation.
- Fault indication.
- Local signal interface.

## 6.5 Other Environmental Sensors

The platform shall optionally support:

- Wind speed.
- Wind direction.
- Barometric pressure.
- Dust concentration.
- Particulate matter.
- Equipment temperature.
- Vibration.
- Fan current.
- Door status.
- Enclosure temperature.

---

# 7. PORTABLE GAS DETECTION EQUIPMENT

## 7.1 Requirements

Portable equipment shall support suitable applications including:

- Worker personal monitoring.
- Maintenance inspection.
- Confined-space assessment.
- Emergency investigation.
- Equipment inspection.

## 7.2 Required Characteristics

- Multi-gas measurement where applicable.
- Audible alarms.
- Visual alarms.
- Vibration alarms where available.
- Battery monitoring.
- Calibration management.
- Bump-test management.
- Device identification.
- Local data download.
- Maintenance records.

Portable equipment shall not automatically be considered suitable for every gas or every confined-space application.

Entry decisions must follow the applicable approved safety procedure.

## 7.3 Portable Data Path

The project shall define how portable detector data reaches IGPMS. **[Proposed]** Vendor docking stations export calibration, bump-test, alarm-event and datalog records in a documented file format (CSV or JSON), and IGPMS imports these files on a set schedule. Each import shall record the source dock, the device serial number and the file checksum.

Wireless area monitors that report live readings shall connect through an industrial gateway and be handled as fixed channels, with their location recorded at each deployment.

---

# 8. INDUSTRIAL DATA ACQUISITION REQUIREMENTS

## 8.1 Analog Inputs

The hardware architecture shall support suitable:

- 4–20 mA inputs.
- 0–10 V inputs.
- Isolated analog inputs.
- Temperature transmitter interfaces.

### 8.1.1 Analog Fault and Inhibit Signaling

Many detectors use currents below 4 mA to signal fault, inhibit, calibration or beam block, and each vendor uses its own values. For each 4–20 mA channel the configuration shall record:

- The valid measurement band.
- The under-range and over-range bands.
- Each fault, inhibit and maintenance current band from the detector datasheet.

Where the vendor gives no values, NAMUR NE43 shall be used: 3.8–20.5 mA is a valid measurement, and 3.6 mA or less or 21.0 mA or more is a fault.

A current below the valid band shall never be clamped to zero or shown as a valid reading. It shall be shown as fault, inhibit or under-range according to the configured bands.

## 8.2 Digital Inputs

The system shall support:

- Detector fault status.
- Detector alarm status.
- Fan running status.
- Fan fault status.
- Valve position feedback.
- Equipment operating status.
- Power failure status.

## 8.3 Digital Outputs

Where approved by the safety and controls engineering design, interfaces may support:

- Non-safety notification outputs.
- Supervisory ventilation requests.
- Status signaling.
- Approved inter-system coordination.

Safety-critical outputs shall be implemented through appropriately certified and engineered control equipment, not ordinary software GPIO or gateway commands.

---

# 9. COMMUNICATION HARDWARE REQUIREMENTS

## 9.1 Supported Interfaces

| Interface | Application |
|---|---|
| RS-485 | Industrial serial communication |
| Modbus RTU | Field instrument communication |
| Modbus TCP | Ethernet instrumentation |
| OPC UA | Industrial data exchange |
| MQTT | Local telemetry |
| EtherNet/IP | Compatible industrial controllers |
| CAN bus | Embedded equipment |
| USB serial | Local maintenance and instrumentation |
| Digital I/O | Equipment status |
| Analog I/O | Sensor measurement |
| WirelessHART / ISA100.11a | Wireless field instruments |
| LoRaWAN | Low-rate wireless sensors on farms and large outdoor sites, for non-safety monitoring |

## 9.2 Industrial Gateway

Each gateway shall support:

- Local sensor acquisition.
- Protocol conversion.
- Device identification.
- Communication diagnostics.
- Local buffering.
- Timestamp management.
- Data quality reporting.
- Duplicate detection.
- Offline operation.
- Controlled software updates.

Gateway buffering shall:

- Hold at least 72 hours of data at full scan rate. **[Proposed]**
- Raise a warning at 80% of buffer capacity.
- Discard the oldest data first when full, and record the discarded time range.
- Resend buffered data in time order with the original timestamps after recovery.
- Flag resent data as backfilled.

Gateways and their enclosures shall have documented:

- Ingress protection. **[Proposed]** IP65 or better for outdoor, washdown and livestock areas.
- Operating temperature range. **[Proposed]** -20 °C to +60 °C.
- EMC immunity to IEC 61000-6-2.
- Corrosion protection, such as conformal-coated electronics, where H2S, NH3, Cl2 or similar gases are present. ISA-71.04 severity G3 is a suitable reference.

## 9.3 Network Hardware

Required equipment may include:

- Managed industrial Ethernet switches.
- Industrial routers.
- Firewalls.
- Fiber-optic equipment.
- Isolated serial converters.
- Network monitoring equipment.
- Redundant network interfaces where required.

## 9.4 Communication Failure Requirements

The system shall detect:

- Device disconnection.
- Cable interruption.
- Communication timeout.
- Invalid data.
- Repeated data.
- Gateway failure.
- Network interruption.

The loss of communications shall not create an incorrect healthy reading.

## 9.5 Time Synchronization

Each site shall have a local time source that works without internet access. **[Proposed]** A GPS-disciplined NTP server, with a second NTP server or a holdover oscillator for redundancy. Where GPS reception is not possible, such as underground, a local reference clock with documented drift shall be used.

Requirements:

- Servers, gateways and workstations shall synchronize to the local time source.
- Gateway clock offset shall stay within 100 ms of the reference. **[Proposed]**
- An offset above 500 ms shall raise a system health alarm.
- PTP (IEEE 1588) shall be used where event order finer than 10 ms is required.
- All stored timestamps shall be in UTC. Local time is applied only for display and reports.

---

# 10. INDEPENDENT SAFETY HARDWARE

## 10.1 Certified Safety Controllers

The system shall support integration with appropriately certified safety controllers.

Requirements:

- Appropriate safety certification.
- Defined safety functions.
- Fault diagnostics.
- Configuration control.
- Independent power considerations.
- Documented safety response.
- Validated interfaces.

## 10.2 Safety PLC

The safety PLC shall be selected according to the site's safety requirements.

It shall support the required:

- Safety input channels.
- Safety output channels.
- Diagnostics.
- Redundancy, where required.
- Safety communications, where approved.
- Proof-testing procedures.

## 10.3 Safety Relays

Requirements:

- Appropriate safety certification.
- Compatible input devices.
- Appropriate output ratings.
- Defined fault behavior.
- Installation according to manufacturer requirements.

## 10.4 Emergency Shutdown Equipment

The platform shall support monitoring and integration with:

- Emergency shutdown controllers.
- Approved gas isolation systems.
- Process shutdown interfaces.
- Fire and gas systems.
- Local emergency signaling.

The safety function shall remain independent of the IGPMS server, database and AI service.

## 10.5 Gas Isolation Equipment

Valve and actuator selection shall be based on:

- Process requirements.
- Gas compatibility.
- Pressure rating.
- Temperature rating.
- Required failure position.
- Actuator design.
- Hazardous-area classification.
- Certification.
- Functional safety requirements.

Valve fail position must be determined by process hazard analysis rather than applying one universal fail-closed rule.

---

# 11. VENTILATION HARDWARE

The system shall support integration with:

- Industrial exhaust fans.
- Fresh-air supply fans.
- Ventilation control panels.
- Airflow transmitters.
- Differential pressure transmitters.
- Fan status contacts.
- Approved variable-frequency drive interfaces.
- HVAC controllers.

Requirements:

1. Monitor fan status.
2. Monitor airflow.
3. Monitor equipment fault status.
4. Detect abnormal ventilation conditions.
5. Record operational history.
6. Support approved supervisory coordination.

Ventilation capacity and equipment placement must be established by qualified ventilation and safety engineers.

---

# 12. AUDIBLE AND VISUAL ALARM HARDWARE

## 12.1 Audible Alarm Devices

Requirements:

- Suitable sound output.
- Environmental suitability.
- Appropriate certification.
- Local activation.
- Maintenance accessibility.

## 12.2 Visual Alarm Devices

Requirements:

- Suitable visibility.
- Appropriate warning indications.
- Environmental suitability.
- Hazardous-area certification where required.

## 12.3 Emergency Notification Interfaces

The system may integrate with:

- Local announcement systems.
- Emergency notification panels.
- Approved beacons.
- Local communication equipment.

The independent emergency signaling system shall not rely exclusively on a web browser, email or IGPMS server.

## 12.4 Local Notification Equipment

IGPMS notifications to people shall use local channels only. The project shall select one or more of:

- A local mail server.
- On-premises push notifications to workstations and site mobile devices over the private network.
- Paging or radio system interfaces.
- A GSM SMS gateway, only if the site's security policy permits a cellular link.

Failed notification delivery shall be detected and logged.

## 12.5 Personnel Accountability Equipment

Emergency accountability (IGPMS-SRS-001 Modules 09 and 12) needs equipment that records who is in each area. Where accountability is required, the design shall include:

- Badge readers at controlled area entrances.
- Badge readers or scanners at muster points.
- Optional location tags for workers in large or hazardous areas.

Where no such equipment is installed, accountability shall be recorded manually, and the emergency dashboard shall label it as manual.

---

# 13. SERVER HARDWARE REQUIREMENTS

## 13.1 Application Server

Initial recommended design:

| Component | Requirement |
|---|---|
| CPU | 8-core modern server-class processor |
| RAM | 32 GB minimum target |
| Storage | Enterprise SSD |
| Storage redundancy | Mirrored storage |
| Network | Gigabit Ethernet or higher |
| Power | UPS-backed |
| OS | Hardened supported local OS |
| Cooling | Suitable server cooling |
| Management | Local administrative access |

Where the 99.9% availability target (IGPMS-SRS-001 NFR-003) applies, a second application server shall be provided, with automatic or documented manual failover.

## 13.2 Database Server

Recommended:

- Dedicated storage capacity.
- Enterprise SSD.
- Redundant storage.
- Backup storage.
- Monitoring.
- Controlled database access.

Storage shall be sized by calculation from channel count, scan rate, row size, index overhead and the retention period of each data tier (IGPMS-SRS-001 section 7.2). As a reference, 20,000 channels at a 1-second scan produce about 1.7 billion rows per day. At about 60 bytes per row including indexes, that is roughly 100 GB of raw data per day, so full-rate data cannot be kept for 5 years on a single server and retention shall be tiered.

## 13.3 AI Server

Initial CPU-based design:

| Component | Requirement |
|---|---|
| CPU | 8-core or higher |
| RAM | 32 GB or higher |
| GPU | Not required initially |
| Storage | SSD |
| Network | Local LAN |
| Runtime | Compatible local Python environment |

AI and database services may share a server for small deployments, but must be isolated logically and capacity-tested.

## 13.4 Operator Workstations

Minimum design target:

- Modern multi-core CPU.
- 16 GB RAM.
- SSD storage.
- Full HD monitor.
- Ethernet connection.
- Supported browser.
- Local access to IGPMS.

## 13.5 Control Room Display

The system shall support:

- Full HD or higher monitors.
- Multi-monitor operation.
- Wall-mounted dashboards.
- Alarm overview displays.
- Local workstation operation.

---

# 14. POWER REQUIREMENTS

## 14.1 Power Supply

All field equipment shall use manufacturer-approved power supplies.

## 14.2 UPS

UPS protection shall be provided according to equipment criticality.

Potential UPS-protected equipment:

- IGPMS application server.
- Database server.
- Network switches.
- Industrial gateways.
- Safety controller power supplies where required by the independent safety design.
- Control room workstations.

## 14.3 Backup Power

The site shall define:

- Required backup runtime.
- Critical load.
- Battery monitoring.
- Power failure notification.
- Generator integration where applicable.
- Recovery procedures.

IGPMS application UPS capacity shall not be confused with the independent safety system's power requirements.

---

# 15. HARDWARE BILL OF MATERIALS (BOM)

## 15.1 Gas Detection Equipment

| No. | Item | Quantity | Description |
|---|---|---|---|
| 1 | Fixed combustible gas detector | Site-dependent | Gas detection |
| 2 | Fixed toxic gas detector | Site-dependent | Toxic gas monitoring |
| 3 | Oxygen detector | Site-dependent | Oxygen monitoring |
| 4 | CO2 detector | Site-dependent | Carbon dioxide monitoring |
| 5 | Ammonia detector | Site-dependent | Ammonia monitoring |
| 6 | H2S detector | Site-dependent | Hydrogen sulfide monitoring |
| 7 | Open-path detector | Site-dependent | Gas-cloud monitoring |
| 8 | Ultrasonic leak detector | Site-dependent | Pressurized leak detection |
| 9 | Portable multi-gas detector | Site-dependent | Personnel monitoring |
| 10 | Portable single-gas detector | Site-dependent | Specific gas monitoring |
| 11 | Portable detector docking station | Per portable fleet | Calibration, bump test and data export |

## 15.2 Environmental Equipment

| No. | Item | Quantity |
|---|---|---|
| 1 | Temperature sensor | Per zone |
| 2 | Humidity sensor | Per zone |
| 3 | Pressure transmitter | Per process |
| 4 | Differential pressure sensor | Per ventilation system |
| 5 | Airflow transmitter | Per ventilation zone |
| 6 | Wind speed sensor | Where required |
| 7 | Wind direction sensor | Where required |
| 8 | Equipment vibration sensor | Where required |

## 15.3 Industrial Communication Equipment

| No. | Item | Quantity |
|---|---|---|
| 1 | Industrial gateway | Per network segment |
| 2 | Industrial Ethernet switch | Per network segment |
| 3 | RS-485 interface | As required |
| 4 | Isolated analog input module | As required |
| 5 | Digital I/O module | As required |
| 6 | OPC UA gateway | As required |
| 7 | Industrial firewall | Per network architecture |
| 8 | Fiber-optic interface | As required |
| 9 | Industrial enclosure | As required |
| 10 | Surge protection | Per electrical design |
| 11 | Local time server (GPS-disciplined NTP) | 2 per site |
| 12 | Wireless gateway | Where wireless instruments are used |

## 15.4 Safety Equipment

| No. | Item | Quantity |
|---|---|---|
| 1 | Certified safety PLC | Per safety design |
| 2 | Safety relay | Per safety function |
| 3 | Safety-rated I/O | Per safety design |
| 4 | Emergency shutdown interface | Per process |
| 5 | Approved isolation valve | Per process |
| 6 | Audible alarm device | Per hazard zone |
| 7 | Visual alarm beacon | Per hazard zone |
| 8 | Independent alarm panel | Per safety design |
| 9 | Certified power supply | Per safety design |
| 10 | Safety communication equipment | Per safety design |

## 15.5 Server and IT Equipment

| No. | Item | Quantity |
|---|---|---|
| 1 | Application server | 1 or more |
| 2 | Database server | 1 or more |
| 3 | AI processing server | 1 or more |
| 4 | Operator workstation | Per operator |
| 5 | Control room display | As required |
| 6 | UPS | Per load calculation |
| 7 | Backup storage | 1 or more |
| 8 | Managed network switch | Per network |
| 9 | Firewall | Per architecture |
| 10 | Offline update storage | 1 or more |
| 11 | Second application server | Where NFR-003 applies |
| 12 | Badge readers and muster scanners | Per accountability design |
| 13 | Local notification gateway | Per notification design |

---

# 16. HARDWARE INSTALLATION REQUIREMENTS

## 16.1 Site Assessment

Before equipment installation, perform:

- Hazard identification.
- Gas source identification.
- Gas behavior assessment.
- Ventilation assessment.
- Environmental assessment.
- Electrical assessment.
- Hazardous-area classification.
- Detector coverage study.
- Maintenance accessibility study.

## 16.2 Detector Placement

Detector placement shall be engineered using:

- Gas density and dispersion characteristics.
- Potential leak sources.
- Process layout.
- Ventilation patterns.
- Obstacles.
- Environmental conditions.
- Manufacturer recommendations.
- Applicable industry standards.

Do not use a universal rule that methane detectors must always be installed at ceiling level or that all heavy gases must always be detected at floor level. Actual dispersion, ventilation and installation conditions must be considered.

## 16.3 Hazardous Areas

All equipment installed in hazardous locations shall have appropriate certification for:

- Gas group.
- Temperature class.
- Zone or division.
- Equipment protection level, including Group I equipment (EPL Ma or Mb) for underground mines susceptible to firedamp.
- Environmental conditions.

## 16.4 Wiring

Wiring shall comply with applicable electrical and hazardous-area requirements.

The design shall consider:

- Cable specifications.
- Shielding.
- Earthing.
- Electrical isolation.
- Surge protection.
- Cable separation.
- Intrinsic safety barriers.
- Cable routing.
- Signal integrity.

Installation and testing shall be performed by qualified personnel.

---

# 17. HARDWARE CALIBRATION AND MAINTENANCE

## 17.1 Calibration

The system shall support:

- Initial calibration records.
- Periodic calibration records.
- Bump-test records.
- Calibration certificates.
- Calibration failure records.
- Next calibration due dates.

Calibration intervals shall follow manufacturer requirements, applicable regulations and the site's documented maintenance program.

## 17.2 Preventive Maintenance

The maintenance program shall include:

- Sensor inspection.
- Detector cleaning.
- Calibration.
- Bump testing.
- Communication checks.
- Power supply inspection.
- Battery inspection.
- Alarm device inspection.
- UPS inspection.
- Gateway maintenance.
- Server maintenance.

## 17.3 Equipment Lifecycle

The system shall maintain:

- Purchase date.
- Installation date.
- Warranty period.
- Commissioning date.
- Calibration history.
- Repair history.
- Replacement history.
- End-of-life date.
- Equipment retirement records.

---

# 18. HARDWARE REDUNDANCY AND RELIABILITY

Where required by the site risk assessment, the hardware design shall support:

- Redundant communication paths.
- Redundant power supplies.
- Redundant gateways.
- Redundant safety controllers.
- Independent alarm signaling.
- Backup server infrastructure.
- Backup data storage.

Redundancy shall be engineered to avoid common-cause failures and shall not be assumed to provide safety integrity automatically.

---

# 19. HARDWARE SECURITY

Hardware security requirements:

1. Secure physical server access.
2. Restrict access to control cabinets.
3. Protect gateway configuration.
4. Disable unnecessary communication services.
5. Authenticate authorized maintenance access.
6. Protect removable media.
7. Verify firmware update integrity.
8. Maintain device inventory.
9. Record hardware changes.
10. Apply industrial network segmentation.
11. Restrict unauthorized USB devices.
12. Maintain configuration backups.

---

# 20. HARDWARE TESTING REQUIREMENTS

## 20.1 Sensor Testing

- Functional testing.
- Calibration verification.
- Response verification.
- Fault testing.
- Communication testing.
- Environmental suitability verification.

## 20.2 Gateway Testing

- Protocol communication.
- Data accuracy.
- Timestamp accuracy.
- Buffering.
- Recovery after interruption.
- Device diagnostics.

## 20.3 Safety Hardware Testing

- Safety controller configuration verification.
- Input/output verification.
- Approved safety function validation.
- Power interruption testing.
- Communication fault testing.
- Proof testing.

## 20.4 Server Testing

- CPU load testing.
- Memory testing.
- Storage testing.
- Network testing.
- Database endurance testing.
- Backup and restoration testing.

## 20.5 Acceptance Testing

The project shall perform:

- Factory Acceptance Test (FAT).
- Site Acceptance Test (SAT).
- Hardware Integration Test.
- Commissioning Verification.
- Independent Safety Validation.

---

# 21. HARDWARE ACCEPTANCE CRITERIA

Hardware shall be accepted when:

1. All selected detectors have suitable documentation.
2. Equipment is appropriate for the intended gas.
3. Required certification is verified.
4. Detector installation is approved.
5. Communication interfaces are validated.
6. Gateway buffering is tested.
7. Measurement quality is verified.
8. Safety controller integration is validated.
9. Alarm devices operate as specified.
10. Power backup is verified.
11. Calibration documentation is available.
12. Maintenance procedures are established.
13. FAT is approved.
14. SAT is approved.
15. Commissioning documentation is complete.

---

# 22. HARDWARE DOCUMENTATION DELIVERABLES

The following documents shall be delivered:

1. Hardware Architecture Diagram.
2. Hardware Requirements Specification.
3. Hardware Bill of Materials.
4. Gas Sensor Selection Matrix.
5. Sensor Datasheet Register.
6. Detector Location Drawings.
7. Electrical Wiring Diagrams.
8. Industrial Network Diagram.
9. PLC Interface Specification.
10. Safety Controller Interface Specification.
11. Power Distribution Diagram.
12. UPS Calculation.
13. Hazardous-Area Equipment Register.
14. Calibration Plan.
15. Maintenance Plan.
16. FAT Procedure.
17. SAT Procedure.
18. Commissioning Report.
19. Equipment Certificate Register.
20. Hardware Maintenance Manual.

---

# 23. HARDWARE RISK MANAGEMENT

| Risk | Impact | Mitigation |
|---|---|---|
| Wrong sensor technology | Critical | Gas-specific engineering |
| Incorrect sensor location | Critical | Detector coverage assessment |
| Sensor drift | High | Calibration program |
| Detector poisoning | High | Technology selection and maintenance |
| Communication loss | High | Independent diagnostics |
| Power loss | High | Engineered backup power |
| Incorrect wiring | Critical | Qualified installation and verification |
| Wrong hazardous-area equipment | Critical | Certification verification |
| Ventilation failure | High | Independent monitoring |
| Safety controller failure | Critical | Safety lifecycle engineering |
| Incorrect valve selection | Critical | Process hazard assessment |
| Equipment obsolescence | Medium | Lifecycle management |

---

# 24. FINAL HARDWARE REQUIREMENTS BASELINE

**Project:** Integrated Gas Protection and Monitoring System  
**Scope:** Complete gas protection platform  
**Environments:** Phase 1 environments as approved (section 2); others as separate profiles  
**Deployment:** Fully local / offline  
**Gas Detection:** Fixed + portable + specialized detectors  
**Environmental Monitoring:** Temperature, humidity, pressure and airflow  
**Communication:** Modbus, OPC UA, MQTT, RS-485, Ethernet, WirelessHART/ISA100 where used, and supported industrial protocols  
**Edge Processing:** Local industrial gateways  
**Safety Hardware:** Independent certified safety PLC/SIS and associated equipment  
**Ventilation:** Industrial monitoring and approved control interfaces  
**Server:** Local on-premises infrastructure  
**AI Hardware:** CPU-based processing  
**Database:** Local MySQL 8.4 LTS server (see IGPMS-SRS-001 section 7.1)  
**Backup:** Local redundant storage  
**Networking:** Segmented private LAN  
**Time Synchronization:** Local GPS-disciplined NTP  
**Installation:** Site-specific engineered installation  
**Testing:** FAT + SAT + independent safety validation  

**END OF DOCUMENT**
