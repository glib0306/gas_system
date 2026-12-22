# INTEGRATED GAS PROTECTION AND MONITORING SYSTEM (IGPMS)

# HARDWARE DESIGN DOCUMENT (HDD)

**Document ID:** IGPMS-HDD-001  
**Version:** 1.0 (draft for review)  
**Status:** Reference Design  
**Date:** December 2026  
**Implements:** IGPMS-HRS-001 v1.1, IGPMS-SRS-001 v1.1  
**Deployment:** Fully Local / Offline

---

# REVISION HISTORY

| Version | Date | Change |
|---|---|---|
| 1.0 | December 2026 | First reference design |

Items marked **[Proposed]** follow the defaults in IGPMS-SRS-001 Appendix A and change if those decisions change.

---

# 1. INTRODUCTION

## 1.1 Purpose

This document describes how the IGPMS hardware is built: the architecture, signal paths, field panels, network, servers, power, time synchronization and installation rules. IGPMS-HRS-001 says what the hardware must do. This document says how a site meets it.

It is a reference design. Each site produces its own detailed design from it, using the site's hazard assessment, detector coverage study and safety requirements. Quantities and ratings here are starting values for that work and do not replace site engineering.

## 1.2 Design Boundary

IGPMS owns the monitoring path: field data panels, gateways, the monitoring network, servers, workstations and their power.

IGPMS does not own the protection path. Gas detectors used in safety functions, the fire and gas (F&G) safety controller, emergency shutdown, isolation valves, sounders and beacons belong to the independent safety system. This document defines only the interface to that system (section 4). Failure of any IGPMS component shall leave the protection path working.

## 1.3 Reference Site

The examples in this document use one reference site, so that quantities can be shown. A site's own design replaces these numbers.

| Item | Reference site R1 |
|---|---|
| Type | Chemical plant (phase 1 environment) |
| Process areas | 6 |
| Fixed gas detectors | 240 (all wired to the F&G safety controller) |
| Open-path detector pairs | 6 |
| Ultrasonic leak detectors | 8 |
| Temperature and humidity points | 60 |
| Ventilation systems | 20 |
| Monitoring tags | About 1,100 |
| Size class (section 7.1) | Medium |

Tag count for R1: 240 detectors × 3 tags (value, alarm, fault) = 720; 6 open-path × 3 = 18; 8 ultrasonic × 3 = 24; 60 × 2 = 120 environmental; 20 ventilation systems × 4 (fan run, fan fault, airflow, differential pressure) = 80; about 140 system and diagnostic tags. Total about 1,100.

---

# 2. ARCHITECTURE

## 2.1 Layers

The design follows the Purdue model, so each layer maps to a security zone in section 6.

| Level | Content | Owner |
|---|---|---|
| 0 | Gas detectors, environmental sensors, fan contacts, valve limit switches | Safety system or IGPMS, per signal |
| 1 | F&G safety controller, SIS, ESD. IGPMS field I/O modules | Safety system. IGPMS for its own I/O |
| 2 | IGPMS edge gateways, field switches | IGPMS |
| 3 | IGPMS servers, database, AI, time servers, operator workstations | IGPMS |
| 3.5 | Site DMZ: update staging, reporting export | IGPMS |
| 4 | Optional central reporting instance | Company |

## 2.2 Block Diagram

```
                     LEVEL 4 (optional)
               +---------------------------+
               | Central reporting instance|
               +-------------^-------------+
                             | one-way (data diode)
 ============================|=====================================
  LEVEL 3.5 DMZ   +----------+---------+     +--------------------+
                  | Reporting export   |     | Update staging     |
                  +----------^---------+     | (offline media in) |
                             |               +---------+----------+
 ----------------------------|---- FW-1 (site firewall pair) ------
  LEVEL 3                    |                         |
  +--------------------------+-------------------------v---------+
  |  Core switches (2)                                           |
  |   APP-1/APP-2   DB-1/DB-2   AI-1   BKP-1   NTP-1/NTP-2       |
  |   Operator workstations   Control room displays   Jump host  |
  +-----------^--------------------------------------^-----------+
              | MQTT/TLS                              | read-only
 -------------|-------- FW-2 ------------------------ | FW-3 -----
  LEVEL 2     |                                       |
  +-----------+---------------+          +------------+----------+
  | Field fiber ring (MRP)    |          | F&G safety controller |
  |  FDP-01 ... FDP-06        |          | non-safety comms port |
  |  (gateway + I/O + switch) |          +------------^----------+
  +-----------^---------------+                       |
  LEVEL 1/0   |                                       |
   Environmental sensors, fan contacts,      Gas detectors used in
   airflow and dP transmitters, non-safety   safety functions,
   detectors, ultrasonic and open-path       sounders, beacons,
   units without a safety role               ESD and isolation valves
```

FDP is a field data panel (section 5). FW-1, FW-2 and FW-3 are firewalls (section 6.3).

## 2.3 Main Design Choices

| No. | Choice | Reason |
|---|---|---|
| 1 | Safety detectors are wired only to the F&G safety controller. IGPMS reads their values from the controller over a read-only link. | Keeps one wiring path per detector and leaves the safety loop untouched. |
| 2 | Non-safety signals are wired to IGPMS field data panels. | These signals need no safety rating and would load the safety controller. |
| 3 | Gateways publish to the servers over MQTT with TLS. Servers never poll field devices directly. | Gateways buffer during outages (HRS 9.2), and only outbound connections are opened from the field zone. |
| 4 | Each site runs its own instance. | SRS 2.3. A site keeps monitoring when its WAN link fails. |
| 5 | Phase 1 sends no commands to field devices. | SRS FR-008. No IGPMS output can reach a safety function. |

---

# 3. FIELD DEVICE DESIGN

## 3.1 Detector Selection

Each detector is chosen from the gas-to-technology matrix in HRS 4.11, then confirmed against the site's coverage study and hazardous-area classification. The reference selection for R1:

| Gas hazard | Technology | Output | Typical certification |
|---|---|---|---|
| Methane, propane, butane | Point infrared | 4–20 mA + HART | Ex d, Zone 1 |
| Hydrogen (%LEL) | Catalytic bead | 4–20 mA + HART | Ex d, Zone 1 |
| H2S, CO, NH3, Cl2, SO2, HCl, NO2 | Electrochemical | 4–20 mA + HART | Ex d or Ex ia |
| Oxygen | Electrochemical | 4–20 mA + HART | Ex d or Ex ia |
| CO2 | NDIR | 4–20 mA | Ex d where in a hazardous area |
| Ethylene oxide (toxic range) | Electrochemical | 4–20 mA + HART | Ex d or Ex ia |
| Gas cloud across an area | Open-path infrared | 4–20 mA + HART | Ex d |
| Pressurized gas release | Ultrasonic | 4–20 mA (dB) | Ex d |

HART gives the server access to detector diagnostics, such as sensor life and fault codes, without a second cable. Where the safety controller cannot pass HART data through, a HART multiplexer at the safety cabinet may be added on a read-only basis.

## 3.2 Environmental and Ventilation Signals

| Signal | Device | Output | Wired to |
|---|---|---|---|
| Temperature and humidity | Combined T/RH transmitter | 2 × 4–20 mA or Modbus RTU | FDP |
| Process pressure | Pressure transmitter | 4–20 mA + HART | FDP |
| Duct differential pressure | dP transmitter | 4–20 mA | FDP |
| Duct airflow | Thermal or pitot airflow transmitter | 4–20 mA | FDP |
| Fan running | Volt-free contact from the motor starter or VFD | Digital input | FDP |
| Fan fault | Volt-free contact from the motor starter or VFD | Digital input | FDP |
| Wind speed and direction | Ultrasonic anemometer | Modbus RTU | FDP |

Fan contacts are taken from an auxiliary contact on the starter or VFD. The fan's control circuit is never wired through IGPMS.

## 3.3 Detector Power and Cable Voltage Drop

Point infrared and catalytic detectors are 3-wire devices powered at 24 V DC, and their supply comes from the safety system that reads them. For IGPMS-wired devices, the FDP supplies loop power.

Each long cable run shall be checked for voltage drop. Example: a detector drawing 5 W at 24 V takes about 0.21 A. On 1.5 mm² copper (about 12.1 Ω/km per core), a 300 m run has 600 m of loop conductor, or 7.3 Ω, which drops about 1.5 V. The detector sees about 22.5 V, above a typical 18 V minimum. Runs that fail this check use a larger cable or a local power supply.

## 3.4 Tag Naming

Every signal has one tag name used on drawings, in the I/O list, in the gateway and in the database:

`<Site>-<Area>-<Type>-<Seq>.<Param>`

| Part | Example | Meaning |
|---|---|---|
| Site | S01 | Site number |
| Area | A03 | Process area |
| Type | GD | Device type (table below) |
| Seq | 017 | Device number in the area |
| Param | PV | PV value, ALM alarm, FLT fault, INH inhibit, DIAG diagnostics |

Device types: GD gas detector, OP open-path detector, UD ultrasonic detector, TT temperature, MT humidity, PT pressure, PDT differential pressure, FT airflow, FN fan, SC safety controller, GW gateway, PS power supply.

Example: `S01-A03-GD-017.PV` is the reading of gas detector 17 in area 3. The gas, unit and LEL basis are attributes of the device record and are not part of the name.

---

# 4. SAFETY SYSTEM INTERFACE

## 4.1 Signal Path

```
 Gas detector --4-20 mA/HART--> F&G safety controller --> sounders, beacons, ESD
                                        |
                       non-safety comms module (read-only)
                                        |
                                     FW-3 (allows read function codes only)
                                        |
                                 IGPMS servers (Level 3)
```

The F&G controller exposes, for every detector it reads:

- The measured value in engineering units, or the raw current.
- The detector state: healthy, alarm level 1, alarm level 2, fault, inhibit, under-range or over-range.
- Controller diagnostics: controller health, I/O module faults, power supply faults and communication status.
- ESD, isolation valve and beacon or sounder states, where the safety design makes them available.

## 4.2 Interface Protocol

**[Proposed]** OPC UA from the safety controller's non-safety communications module, using a read-only user account and the Sign and Encrypt security mode. Where only Modbus TCP is available, FW-3 shall inspect packets and pass only function codes 1, 2, 3 and 4 (reads). Any write function code is dropped and logged.

The safety controller vendor shall confirm that the communications module is outside the safety function, so a fault in it cannot affect the safety logic. That confirmation is part of the safety controller interface specification (HRS deliverable 10).

## 4.3 Alternative: Isolating Signal Splitter

Where the safety controller cannot export values, each detector loop may pass through a SIL-rated isolating repeater with two outputs, one to the safety controller and one to an IGPMS analog input. This adds a component to every safety loop, so it needs approval in the safety requirements and must be included in the loop's SIL calculation and proof testing. The read-only link in section 4.2 is preferred.

## 4.4 Interface Failure

When the link to the safety controller fails, IGPMS marks every tag from that controller as Communication Lost (SRS FR-005) and raises a system alarm. It does not hold the last value as Good. The safety controller keeps running on its own.

---

# 5. FIELD DATA PANEL DESIGN

## 5.1 Purpose

Each process area has one field data panel (FDP). It holds the IGPMS gateway, the I/O modules for non-safety signals, the field switch and the panel's power supply. R1 has 6 FDPs.

## 5.2 Location

FDPs are installed in a safe area, such as an electrical room or a pressurized building. Where an FDP has to sit in a Zone 2 area, it shall use certified protection for that zone, such as Ex p pressurization or Ex ec equipment, and the hazardous-area register (HRS deliverable 13) shall list it.

## 5.3 Panel Contents

| Item | Specification | Qty per FDP |
|---|---|---|
| Enclosure | 316 stainless steel, IP66, 1200 × 800 × 300 mm, with gland plate | 1 |
| Edge gateway | Section 5.4 | 1 |
| Analog input module | 8 channels, 4–20 mA with HART, channel-to-channel isolation, loop power selectable per channel | 6 (48 AI) |
| Digital input module | 16 channels, 24 V DC, isolated | 2 (32 DI) |
| Serial interface | Isolated RS-485, 2 ports | Built into gateway |
| Managed field switch | Section 6.2, 2 fiber + 6 copper ports | 1 |
| 24 V DC power supply | 10 A, 230 V AC input | 2 |
| Redundancy module | Diode or MOSFET, for 2 supplies | 1 |
| DC UPS | 24 V DC, with 24 V 12 Ah battery | 1 |
| Surge protection | Per field cable entering from outdoors, plus AC input | As needed |
| Intrinsic safety isolators | Where field devices use Ex ia loops | As needed |
| Terminal blocks | Fused for each loop, with disconnect | Per I/O |
| Panel heater and thermostat | Anti-condensation | 1 |
| Panel temperature sensor | Wired to a spare AI | 1 |
| Door contact | Wired to a spare DI | 1 |

Each FDP has at least 20% spare I/O after the site design is complete. R1 uses about 30 AI and 10 DI per area, which leaves room within 48 AI and 32 DI.

## 5.4 Edge Gateway

| Item | Specification |
|---|---|
| Form | Fanless industrial computer, DIN rail mount |
| CPU | 4 cores, x86 or ARM |
| RAM | 8 GB |
| Storage | 128 GB industrial SSD with power-loss protection |
| Ports | 2 × Gigabit Ethernet, 2 × isolated RS-485 |
| Security | TPM 2.0 for secure boot and certificate storage |
| Watchdog | Hardware watchdog |
| Temperature | -20 °C to +60 °C |
| Power | 24 V DC, dual input |
| EMC | IEC 61000-6-2 immunity |

Buffer check for the 72-hour requirement (HRS 9.2): a gateway with 500 tags at 1 sample per second stores 500 × 86,400 × 3 = about 130 million records in 72 hours. At about 40 bytes per record that is about 5.2 GB, well within the 128 GB SSD.

## 5.5 FDP Power Budget

| Load | Power |
|---|---|
| Gateway | 15 W |
| Field switch | 10 W |
| 8 I/O modules at 3 W | 24 W |
| Loop power, 30 transmitters at 20 mA × 24 V | 15 W |
| T/RH and other powered sensors | 15 W |
| Margin 20% | 16 W |
| **Total** | **95 W** |

Two 10 A supplies (240 W each) run below 40% load with either one alone. The DC UPS battery holds the panel for about 1 hour: 95 W × 1 h = 95 Wh, against a 24 V 12 Ah battery of 288 Wh nominal. That leaves headroom for battery ageing and low temperature. **[Proposed]** 1 hour panel runtime, so the gateway rides through short power cuts. Longer cuts are covered by the 72-hour buffer once power returns, but data from IGPMS-wired sensors is lost while the panel is off.

---

# 6. NETWORK DESIGN

## 6.1 Topology

- **Field ring.** The FDPs and the two core switches form a single-mode fiber ring using MRP (IEC 62439-2), which recovers from one fiber cut in 200 ms or less. Fiber also gives electrical isolation between areas with different earth potentials.
- **Core.** Two managed core switches in the control room, with the servers dual-homed across them.
- **Safety interface.** A separate copper or fiber link from the safety controller's communications module to FW-3.
- **No internet.** No zone has a route to the internet. The central reporting link, if used, leaves through a data diode.

## 6.2 Switches

| Item | Field switch | Core switch |
|---|---|---|
| Type | Managed industrial, DIN rail | Managed, rack mount, Layer 3 |
| Ports | 2 × SFP fiber + 6 × copper | 24 × copper + 4 × SFP fiber |
| Redundancy | MRP client, dual 24 V DC input | MRP manager, dual AC supplies |
| Temperature | -40 °C to +70 °C | Control room |
| Security | Port security, unused ports off, SNMPv3, local accounts with RADIUS where available | Same, plus ACLs between VLANs |

## 6.3 Zones and Conduits (IEC 62443)

| Zone | Content | Target SL |
|---|---|---|
| Z1 Safety | F&G safety controller, SIS, ESD | Set by the safety design |
| Z2 Field monitoring | FDPs, gateways, field switches | SL 2 **[Proposed]** |
| Z3 Site operations | Application, database, AI, backup and time servers | SL 2 **[Proposed]** |
| Z4 Operators | Operator workstations, control room displays | SL 2 **[Proposed]** |
| Z5 Management | Jump host, admin workstation | SL 2 **[Proposed]** |
| Z6 DMZ | Update staging, reporting export, portable dock workstation | SL 2 **[Proposed]** |

| Conduit | From → to | Traffic | Control |
|---|---|---|---|
| C1 | Z3 → Z1 | OPC UA or Modbus TCP reads | FW-3, read-only rules, function-code inspection |
| C2 | Z2 → Z3 | MQTT over TLS, port 8883, gateway to broker | FW-2, gateway certificates |
| C3 | Z4 → Z3 | HTTPS and WSS, port 443 | Core ACLs, user login |
| C4 | Z5 → Z2, Z3, Z4 | SSH, RDP | Jump host only, MFA, session logging |
| C5 | Z3 → Z6 → Level 4 | Reporting data | FW-1, data diode toward Level 4 |
| C6 | Offline media → Z6 → Z3 | Signed update packages | Malware scan and signature check in Z6 |
| C7 | Z2, Z3, Z4 → NTP | NTP, UDP 123 | NTP servers in Z3, read-only |

## 6.4 Addressing

**[Proposed]** One /16 per site, one VLAN and /24 per zone or area.

| VLAN | Subnet | Use |
|---|---|---|
| 10 | 10.<site>.10.0/24 | Z3 servers |
| 20 | 10.<site>.20.0/24 | Z4 operators |
| 31–39 | 10.<site>.31–39.0/24 | Z2 field areas, one per FDP |
| 40 | 10.<site>.40.0/24 | Z1 safety interface (FW-3 side) |
| 50 | 10.<site>.50.0/24 | Z5 management |
| 60 | 10.<site>.60.0/24 | Z6 DMZ |

Static addresses for all servers, gateways and switches, recorded in the network diagram (HRS deliverable 8).

---

# 7. SERVER DESIGN

## 7.1 Size Classes

The server design scales with the number of monitoring tags at a 1-second scan.

| Class | Tags | Servers |
|---|---|---|
| Small | Up to 1,000 | 1 combined server (application, database, AI) |
| Medium | Up to 5,000 | 2 application, 2 database, 1 AI, 1 backup |
| Large | Up to 20,000 | 2 application, 2 database, 1 or 2 AI, 1 backup |

Small sites have one server and therefore follow the 99.5% availability target (SRS NFR-003). R1 is a Medium site.

## 7.2 Server Specifications

| Role | Small | Medium | Large |
|---|---|---|---|
| Application (each) | Combined: 8 cores, 64 GB, 2 × 1.92 TB SSD RAID 1 | 8 cores, 32 GB, 2 × 960 GB SSD RAID 1 | 16 cores, 64 GB, 2 × 960 GB SSD RAID 1 |
| Database (each) | (combined) | 16 cores, 64 GB, 4 × 3.84 TB NVMe RAID 10 | 32 cores, 256 GB, 8 × 3.84 TB NVMe RAID 10 |
| AI | (combined) | 16 cores, 64 GB, 2 × 960 GB SSD RAID 1 | 32 cores, 128 GB, 2 × 1.92 TB SSD RAID 1 |
| Backup | External NAS, 8 TB usable | NAS, 20 TB usable, RAID 6 | NAS, 40 TB usable, RAID 6 |

All servers have dual power supplies, dual network ports across both core switches, out-of-band management on VLAN 50, and TPM 2.0.

## 7.3 Database Storage Sizing

Using the retention tiers in SRS 7.2. Raw rows are about 60 bytes and aggregate rows about 80 bytes, both including indexes.

| Tier | Large (20,000 tags) | Medium (5,000 tags) |
|---|---|---|
| Raw, 30 days | 20,000 × 86,400 × 30 × 60 B = 3.1 TB | 0.8 TB |
| 1-minute, 1 year | 20,000 × 1,440 × 365 × 80 B = 0.84 TB | 0.21 TB |
| 15-minute, 5 years | 20,000 × 96 × 1,826 × 80 B = 0.28 TB | 0.07 TB |
| Event data allowance | 1.0 TB | 0.3 TB |
| **Total** | **5.2 TB** | **1.4 TB** |
| Usable after RAID 10 | 15.4 TB | 7.7 TB |

The spare capacity covers index rebuilds, partition maintenance and growth. The Large class has to write about 20,000 rows per second. The write path shall batch inserts, and this load shall be confirmed in a test before the server order is placed (HRS 20.4).

## 7.4 Database Redundancy

**[Proposed]** MySQL 8.4 InnoDB ReplicaSet: DB-1 is the primary and DB-2 a replica. Failover is started by an administrator using a documented procedure, with a target time of 15 minutes. Automatic failover needs a three-node InnoDB Cluster, which can be added later if the site needs a shorter recovery time.

## 7.5 Application Redundancy

APP-1 and APP-2 run active and standby behind a virtual IP address. The MQTT broker runs on both, and gateways hold both addresses. Since the gateways buffer, a failover loses no data and only delays it.

## 7.6 Operator Workstations and Displays

| Item | Specification |
|---|---|
| Workstation | 6 cores, 16 GB RAM, 512 GB SSD, 2 × Gigabit Ethernet |
| Monitors | 2 × 27 inch, 2560 × 1440 |
| Alarm audio | Workstation speakers for IGPMS alarm tones |
| Control room display | 55 inch or larger, driven by a dedicated display PC in kiosk mode |
| Alarm stack light | Network-connected, driven by IGPMS for IGPMS system alarms only |

The stack light shows IGPMS state only. Gas alarm signaling in the control room comes from the safety system's own alarm panel.

## 7.7 Rack Layout

One 42U rack in the control room equipment room holds the servers, core switches, FW-1, FW-2, FW-3, both NTP servers, the backup NAS, the jump host and the UPS. A second rack is needed for the Large class.

---

# 8. POWER DESIGN

## 8.1 Separation

The safety system has its own power supplies and batteries, sized by its own design. IGPMS power is calculated separately (HRS 14.3) and does not share batteries with the safety system.

## 8.2 Control Room UPS

Online double-conversion UPS, fed from the site's essential supply where one exists.

Example calculation for R1 (Medium):

| Load | Power |
|---|---|
| 2 application servers | 2 × 350 W |
| 2 database servers | 2 × 500 W |
| AI server | 450 W |
| Backup NAS | 150 W |
| Core switches, firewalls, NTP, jump host | 300 W |
| 2 operator workstations with monitors | 2 × 250 W |
| **Total** | **3.1 kW** |

- UPS rating: 3.1 kW at 80% maximum load needs 3.9 kW. **[Proposed]** A 6 kVA / 6 kW unit, leaving room for growth.
- Runtime: **[Proposed]** 60 minutes. Battery energy = 3.1 kW × 1 h ÷ 0.92 inverter efficiency ÷ 0.8 ageing factor = about 4.2 kWh.
- If the site has a standby generator, 60 minutes covers start-up and transfer with margin. Without a generator, the runtime is set by how long monitoring must continue in a power cut. Servers shut down in order (AI first, database last) when 10 minutes of battery remain.

## 8.3 Field Data Panel Power

See section 5.5. Each FDP is fed from a UPS-backed AC circuit where one is near. Otherwise it relies on its own DC UPS.

## 8.4 Power Monitoring

UPS and DC UPS status (on battery, battery low, fault) go to IGPMS: UPS status over SNMP, DC UPS status through digital inputs at the FDP. A mains failure raises a system alarm (SRS 9.3).

---

# 9. TIME SYNCHRONIZATION DESIGN

- NTP-1 is a GPS-disciplined NTP server with its antenna on the control building roof, protected by a lightning arrester.
- NTP-2 is a second NTP server with an oven-controlled oscillator. It follows NTP-1 and holds time on its own if GPS is lost.
- Servers, gateways, switches and workstations use both NTP servers.
- Each gateway reports its clock offset every minute. Above 100 ms is a warning and above 500 ms is a system alarm (HRS 9.5).
- Where an underground site has no GPS signal, the NTP-1 antenna is mounted at the surface and time reaches underground over fiber.

---

# 10. NOTIFICATION AND ACCOUNTABILITY HARDWARE

## 10.1 Notification

**[Proposed]** A local mail server and on-premises push notifications, both on APP-1 and APP-2. Paging or radio interfaces are added where the site already has such a system. A GSM SMS gateway is used only if the site's security policy accepts a cellular link, and it then sits in Z6.

## 10.2 Personnel Accountability

**[Proposed]** Badge readers at the entrance of each controlled area and at each muster point, connected to the site's access control system. IGPMS reads entries and exits from that system through a read-only database view or an export file. IGPMS does not control doors.

## 10.3 Portable Detectors

Docking stations sit in the instrument workshop and connect to a dock workstation in Z6. The dock software exports calibration, bump-test, alarm and datalog files, which IGPMS imports on a schedule (HRS 7.3). No dock software runs on the IGPMS servers.

---

# 11. INSTALLATION DESIGN

## 11.1 Hazardous Areas

- Each device in a classified area shall have certification that matches the area's zone, gas group and temperature class (HRS 16.3).
- Flameproof (Ex d) detectors use Ex d certified cable glands. Intrinsically safe (Ex ia) loops use isolators at the FDP or safety cabinet and are wired to the IS loop calculation.
- Underground mines use Group I equipment, EPL Ma or Mb.

## 11.2 Cables

| Signal | Cable |
|---|---|
| 3-wire detector, 4–20 mA | 3 cores × 1.5 mm², overall screen, armored where exposed |
| 2-wire transmitter, 4–20 mA | 1 pair × 1.0 mm², overall screen |
| Digital inputs | Multi-pair 1.0 mm², overall screen |
| RS-485 | 1 twisted pair, 120 Ω, screened, plus a signal common |
| Fiber ring | Single-mode, armored, 12 cores (spare cores for growth) |
| IS circuits | Light blue sheath, routed apart from non-IS cables |

## 11.3 Earthing and Segregation

- Cable screens are earthed at one end only, the panel end, to stop earth-loop currents.
- Instrument cables are kept apart from power cables, following IEC 61000-5-2 or the site's segregation rules.
- Every outdoor field cable has surge protection where it enters the FDP.
- Each FDP has an instrument earth bar connected to the site earthing system.

## 11.4 Detector Placement

Detector positions come from the site's coverage study (HRS 16.2), which uses the gas density, release points, ventilation and obstacles. This design adds three rules for maintenance:

- Each detector can be reached for calibration from the floor or a permanent platform, or has a remote calibration gas line.
- Open-path detectors are mounted on structures that do not move enough to break alignment.
- Ultrasonic detectors are placed after a background noise survey of the area.

---

# 12. FAILURE MODES AND DESIGN RESPONSES

| Failure | Effect on monitoring | Design response | Effect on protection |
|---|---|---|---|
| Detector fault | Tag shows Fault | Fault current band (HRS 8.1.1) or safety controller state | Safety controller handles per its design |
| Fiber cut in field ring | None | MRP reroutes in 200 ms or less | None |
| FDP power loss | IGPMS-wired tags lost | DC UPS for 1 hour, then tags show Communication Lost | None |
| Gateway failure | Area tags show Communication Lost | Watchdog restart; spare gateway with saved configuration | None |
| Safety controller link loss | Safety tags show Communication Lost | System alarm, FW-3 and comms module checks | None |
| Application server failure | Short gap in live display | Standby server takes over; gateways buffer | None |
| Database primary failure | Writes held at gateways and application | Manual failover to DB-2 in 15 minutes or less | None |
| AI server failure | No AI advisories | AI marked unavailable; monitoring and alarms continue | None |
| GPS loss | None in the short term | NTP-2 holdover; alarm if offset grows | None |
| Mains failure | None for 60 minutes | UPS, generator if present, ordered shutdown | Safety system runs on its own power |
| Firewall failure | Depends on conduit | FW-1 is a pair; FW-2 and FW-3 have a cold spare | None |

In every row the protection column says None. That is the main test of this design: no IGPMS failure may change how the safety system responds.

---

# 13. HARDWARE BILL OF MATERIALS (REFERENCE SITE R1)

Excludes the safety system and its detectors, which are listed in the safety design.

| No. | Item | Qty |
|---|---|---|
| 1 | Field data panel, complete (section 5.3) | 6 |
| 2 | Spare edge gateway | 1 |
| 3 | Spare AI and DI modules | 2 each |
| 4 | Temperature and humidity transmitter | 60 |
| 5 | Duct differential pressure transmitter | 20 |
| 6 | Duct airflow transmitter | 20 |
| 7 | Wind speed and direction sensor | 1 |
| 8 | Core switch | 2 |
| 9 | Firewall FW-1 (pair) | 2 |
| 10 | Firewall FW-2, FW-3, plus cold spare | 3 |
| 11 | Data diode (if central reporting is used) | 1 |
| 12 | Application server | 2 |
| 13 | Database server | 2 |
| 14 | AI server | 1 |
| 15 | Backup NAS, 20 TB usable | 1 |
| 16 | GPS-disciplined NTP server | 1 |
| 17 | NTP server with holdover oscillator | 1 |
| 18 | Jump host | 1 |
| 19 | Operator workstation with 2 monitors | 2 |
| 20 | Control room display with display PC | 1 |
| 21 | Network alarm stack light | 1 |
| 22 | 42U server rack | 1 |
| 23 | UPS, 6 kVA online, 60 minutes | 1 |
| 24 | Portable detector docking station | Per portable fleet |
| 25 | Dock workstation (Z6) | 1 |
| 26 | Badge readers at area entrances and muster points | Per accountability design |
| 27 | Single-mode armored fiber, 12 core | Per route survey |
| 28 | Instrument cable | Per I/O list and route survey |
| 29 | Offline update media kit (encrypted USB, scanning station) | 1 |

---

# 14. HARDWARE TESTS

These extend HRS section 20 with checks specific to this design.

| No. | Test | Pass condition |
|---|---|---|
| 1 | Inject 2 mA, 3.6 mA, 4 mA, 12 mA, 20 mA and 21 mA on each AI | Shows inhibit or fault, fault, 0, 50%, 100%, fault, per configured bands |
| 2 | Cut one fiber in the ring | No tag goes stale |
| 3 | Disconnect a gateway uplink for 1 hour, then reconnect | All data backfilled in order with original timestamps, flagged as backfilled |
| 4 | Remove AC from an FDP | Runs on DC UPS; power alarm raised |
| 5 | Send a Modbus write through FW-3 | Dropped and logged |
| 6 | Disconnect the safety controller link | Safety tags show Communication Lost within the stale timeout |
| 7 | Step change at a detector output | Shown on the operator display within 2 seconds at the 95th percentile (SRS NFR-018) |
| 8 | Disconnect the GPS antenna for 24 hours | Gateway offset stays within 100 ms |
| 9 | Stop APP-1 | APP-2 takes over; no data lost |
| 10 | Fail DB-1 and run the failover procedure | DB-2 primary within 15 minutes; no data lost from gateway buffers |
| 11 | Remove mains from the control room | UPS runs for at least 60 minutes, then ordered shutdown |
| 12 | Power off every IGPMS server while gas is applied to a safety detector | Safety system alarms and acts as designed |

Test 12 is the acceptance test for the design boundary in section 1.2 and shall be witnessed by the site safety authority.

---

# 15. OPEN ITEMS

| No. | Item | Needed from |
|---|---|---|
| 1 | Safety controller make, model and available read-only interfaces | Safety system designer |
| 2 | Confirmation that the communications module is outside the safety function | Safety controller vendor |
| 3 | Site detector coverage study and detector list | Site safety engineering |
| 4 | Hazardous-area classification drawings | Site |
| 5 | Generator availability and essential supply | Site electrical |
| 6 | Access control system and its export options | Site security |
| 7 | Decisions D-01 to D-15 in IGPMS-SRS-001 Appendix A | Project owner |

**END OF DOCUMENT**
