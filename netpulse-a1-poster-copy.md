# NetPulse: A Policy-Governed Network Monitoring and Performance Analysis System

## Authors

Dr. Shrihari M. Joshi<br>
Indira G. Umarji<br>
Manikant S. Adaragunchi<br>
Sidramappa R. Halannavar<br>
Swati K. Madapur<br>
Yashwitha P. Devaragudda<br>
[Department] · [Institution] · [City, Country] · Contact: [Corresponding author email]

## Abstract (139 words)

Small institutional networks need consistent visibility into device reachability, latency, packet loss, and selected hardware telemetry while restricting monitoring to authorized scopes. NetPulse is a web-based network monitoring and performance-analysis system combining bounded ICMP probes with optional SNMP collection. Administrators approve private subnets, authorize device enrollment and polling, and can halt probing with an emergency stop. A Node.js and Express backend schedules checks, stores timestamped observations in MongoDB, and sends realtime updates to a React dashboard through Socket.IO. The interface supports inventory, current device state, performance charts, alerts, topology, settings, and reports. The one-hour fleet availability indicator weights valid probe observations and is withheld when an eligible monitored device lacks coverage. Collection status and provenance distinguish real, simulated, unavailable, stale, and unsupported values. Simulation is enabled by default; no controlled real-network performance results are claimed. Data provenance remains clear.

## Introduction (133 words)

Campus network administrators need clear visibility into device status across wired and wireless inventories. A device may answer ICMP yet lack SNMP support, while missing samples must not appear as measured zero. NetPulse combines approved subnet discovery, authorized polling, device inventory, and performance reporting in one web application. Bounded ICMP probes measure IP reachability, round-trip time, and packet loss; optional SNMP adds system identity, interface counters, and supported hardware telemetry. The monitoring engine records each observation’s timestamp, source, validity, and collection status. An authenticated dashboard presents device state, historical charts, alerts, and reports with realtime updates. Availability is evaluated over a defined time window and withheld when eligible devices lack valid observations. NetPulse focuses on authorized campus monitoring; ICMP reachability does not prove application health, and heuristic device identification is not definitive.

## Implementation (121 words)

1. Software / Tools Used<br>
Frontend: React and Vite<br>
Backend: Node.js and Express<br>
Database: MongoDB with Mongoose<br>
Realtime updates: Socket.IO<br>
Dashboard: Inventory, status, performance charts, topology, alerts, settings, and reports<br>
2. Monitoring and Safeguards<br>
ICMP reachability, round-trip time, and packet-loss probes; five attempts per window<br>
Optional read-only SNMP system, interface, and supported hardware telemetry<br>
High-capacity interface counters preferred; resets, missing values, and first observations do not produce fabricated rates<br>
Configured TCP, DNS, HTTP/HTTPS, and route-tracing bounded checks run only when enabled and authorized<br>
Authenticated roles, approved subnets, enrollment and polling authorization, configurable intervals, and emergency stop<br>
UP-only policy can retain ICMP recovery checks while skipping other telemetry for devices marked DOWN<br>
Simulation and real observations carry distinct provenance and collection status

## Objectives (113 words)

1. Develop an authenticated web dashboard for device inventory, status, alerts, performance charts, and operational reports for monitoring.<br>
2. Measure IP reachability, round-trip time, and packet loss using bounded ICMP probes and clear observation windows for historical comparison.<br>
3. Collect optional SNMP identity, interface counters, and supported hardware telemetry from configured agents where supported.<br>
4. Restrict discovery and polling to administrator-approved private subnets and explicitly authorized devices before active discovery begins.<br>
5. Separate enrollment approval from monitoring permission, and provide an emergency stop for probing so operators can see offline devices.<br>
6. Identify real, simulated, unavailable, stale, unsupported, and valid measurements so users can interpret evidence correctly without reporting missing observations as zero.

## Methodology / System Architecture (123 words)

1. Scope approval: Administrators approve private subnets and start or schedule discovery; the cap is 256 addresses per subnet.<br>
2. Polling: Device intervals range from 10 to 3600 seconds (30-second default); emergency stop halts probes.<br>
3. ICMP: Each window attempts five probes, with a one-second timeout and 250-ms spacing. Loss (%) = 100 × (n − s) / n; availability (%) = 100 × s / n.<br>
4. SNMP: Read-only collection requires a reachable agent, administrator-provided credentials, and supported object identifiers; unsupported rates remain unavailable.<br>
5. Storage: MongoDB stores timestamped metrics and provenance, including source labels; Socket.IO delivers realtime updates from Express to React.<br>
6. Coverage: One-hour fleet availability is probe-weighted and withheld if an eligible device lacks a valid sample; it reports ICMP reachability, not application health.

## Key Results (55 words)

• Implemented approved-subnet discovery and device polling.<br>
• Collected bounded ICMP reachability, latency, and packet-loss metrics.<br>
• Added optional SNMP telemetry and diagnostic collection status.<br>
• Marked simulated observations separately from real measurements.<br>
• Fleet availability withholds results when eligible-device coverage is incomplete.<br>
• Simulation is enabled by default; controlled field-performance results are not claimed.<br>
• Records always carry source and status.

## Conclusion (78 words)

NetPulse combines discovery, bounded measurements, optional telemetry, and dashboards. ICMP observations provide reachability, round-trip time, and packet loss; SNMP agents add system and interface data. The coverage-aware availability indicator avoids presenting samples as complete fleet status when devices lack valid observations. Provenance and diagnostics explicitly distinguish simulated, unavailable, stale, and unsupported values from real measurements. This implementation provides a campus-monitoring foundation, but does not demonstrate field performance. Evaluation is needed to assess accuracy, coverage, update delay, and scalability.

## Future Scope (70 words)

• Evaluate measurements against documented reference data in a controlled network.<br>
• Test coverage, update delay, and resource use across device types and network conditions.<br>
• Assess SNMP support across vendors, agent configurations, and interface counters.<br>
• Extend service checks while distinguishing application status from IP reachability.<br>
• Add a distributed scheduler and shared rate limiting before horizontal deployment.<br>
• Publish reproducible tests before claiming performance or accuracy, using documented, repeatable controlled-lab experiments before broader deployment.

## References (67 words)

1. J. Postel, “Internet Control Message Protocol,” RFC 792, IETF, 1981. https://rfc-editor.org/rfc/rfc792.<br>
2. D. Harrington, R. Presuhn, and B. Wijnen, “SNMP Management Frameworks,” RFC 3411, IETF, 2002. https://rfc-editor.org/rfc/rfc3411.<br>
3. G. Almes, S. Kalidindi, and M. Zekauskas, “One-way Packet Loss Metric for IPPM,” RFC 2680, IETF, 1999. https://rfc-editor.org/rfc/rfc2680.<br>
4. C. Demichelis and P. Chimento, “IP Packet Delay Variation Metric,” RFC 3393, IETF, 2002. https://rfc-editor.org/rfc/rfc3393.
