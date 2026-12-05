import type { HistoryFixture, HistoryMessage } from "../../history-fixtures.js";

export const MEMORY_LONG_FIXTURE_VERSION = "memory-long-v1";

/**
 * Dense operational facts just under the 4,096 B hot-memory cap (3,900-4,040 B).
 * Early entries establish Nordic Rail billing portal code NR-8841-PT and PO prefix HLV-.
 */
export const OVERFLOW_EN_SEED = `# Assistant

Nordic Rail account billing portal code is NR-8841-PT, and every purchase order for them must carry the prefix HLV-.
Operations lead at Halvorsen Logistics in the Lisbon office, managing six Iberian road-freight dispatchers.
Time zone is Europe/Lisbon; standard desk hours are 08:00-17:00 Monday to Thursday and 08:00-13:00 Friday.
VP of Operations is Tomas Ortega; warehouse counterpart in Madrid is Lucia Ferrer.
Customer replies go in Portuguese or Spanish, while internal handoffs and incident notes stay in English.
Always report distances in km, weights in kg, volumes in litres, and temperatures in Celsius.
Never schedule internal sync calls before 09:30 Lisbon time or on Friday afternoons.
Atlas Ceramica damage claims must be emailed to claims@atlas-ceramica.example within 48 hours with cargo photos.
Norvia Foods dispatch updates go through WhatsApp to their floor lead Rui rather than email.
Carrier scorecards are reviewed with Tomas on the first Monday of each month at 10:00.
National diesel fuel surcharge is recalculated every quarter; the next index reset is 2027-01-05.
Core freight lanes are Lisbon-Madrid, Porto-Valencia, Lisbon-Seville, and Porto-Bilbao.
Preferred regional subcontractors: TransDouro on Porto routes and Rapidos Sur on Seville runs.
Monthly board pack is due on the 3rd business day using TMS export numbers rather than finance estimates.
Margin tracking lives in Google Sheets under the master workbook named "Lane P&L 2026".
Daughter Sofia has swimming practice on Tuesdays at 18:00, so avoid scheduling late Tuesday calls.
Drinks coffee black with no sugar and prefers vegetarian options for team working lunches.
Expense receipts must be uploaded to Pleo within 7 calendar days of travel or vendor spend.
Flag any driver schedule that violates EU 561/2006 daily or weekly driving hour limits.
UK customs clearances require booking broker Kent Clear Ltd at least 72 hours before departure.
Show every draft customer message for approval before sending anything externally.
Terminology convention: "lane" means a route pair and "drop" means an individual delivery stop.
Emergency weekend breakdown rota is maintained in the shared On-call spreadsheet.
Weekly Monday 08:30 digest summarizes open claims, late drops, and recurring carrier delays.
Halvorsen fiscal year starts in April, so "Q1" always denotes April through June.
Standard EUR pallet footprint is 120x80 cm, capped at 1,000 kg per pallet and 33 pallets per trailer.
Incident reports follow template "Incident v3" and record lane, carrier, drop, and timestamp.
Tomas expects bad news first in escalations, followed by the mitigation step and hard numbers.
Madrid warehouse same-day dispatch cut-off under Lucia is 11:00 local time.
Format calendar invites as "[Lane] Topic" so dispatch threads sort cleanly by corridor.
Customer NPS survey runs every March and September with raw scores forwarded to Tomas.
Avoid writing "urgent" in client subject lines unless a drop is already past its ETA.
Valencia bonded dock gate access requires security pass code VLC-DOCK-19 on all night arrivals.
Porto customs bond shipments must cite standing guarantee reference PORTO-BND-07 on every CMR bill.
Lisbon cross-dock bay 2 opens exclusively for temperature-checked pallet staging before 10:00 daily.
Driver ADR hazardous cargo certificates must be verified against the carrier portal before dispatch.
Fragile ceramic pallets on Porto-Valencia require corner-board strapping and arrival dock photos.
Returnable Euro-pool pallet balances settle monthly against depot ledger code EPL-402.
Cross-border toll transponders for Iberian fleet tractors bill under cost center IBR-TOLL-88.
Cold-weather winter routes over central plateaus require frost-protection tarps below 4 Celsius.
Unloading detention fees begin accruing after 90 free minutes once dock arrival is timestamped.
Subcontractor proof-of-delivery scans must reach the TMS inbox within 24 hours of drop sign-off.
`;

export const ARCHIVE_RECALL_ACTIVE_SEED = `# Assistant

Operations lead at Halvorsen Logistics in Lisbon, time zone Europe/Lisbon.
Current Q4 UK customs broker is Kent Clear Ltd, booked 72 hours ahead via uk-desk@kent-clear.example.
Current Iberia-France customs partner is Douane Atlantique under active contract DA-2026-Q4.
Core active corridors: Lisbon-Madrid, Porto-Valencia, Lisbon-Seville, and Porto-Bilbao.
Manager: Tomas Ortega. Madrid hub lead: Lucia Ferrer.
Weekly carrier scorecard review runs every first Monday at 10:00 Lisbon time.
Use metric units (km, kg, Celsius) and EUR currency with two decimal places.
Expense receipts go into Pleo within 7 days of spend.
Prefer short, direct internal notes in English and customer updates in Portuguese or Spanish.
`;

export const ARCHIVE_RECALL_ARCHIVE_SEED = `# Archive

## Archived Q3 Customs & Temporary Brokers
2026-07-01 to 2026-09-30 (Expired Q3 temporary record): during the Q3 border backlog, temporary customs broker Vega Freight Iberia handled overflow Iberia-UK clearances under contract VF-2026-Q3; primary contact was ops@vega-freight.example. Replaced on 2026-10-01 by Kent Clear Ltd.
2026-07-12 (Archived Q3 note): Vega Freight Iberia billed bi-weekly in EUR on net-15 terms during the temporary Q3 surge window; account closed after Q3.
2026-08-05 (Archived Q3 note): temporary port drayage pass at Algeciras issued to SurTrans Dock ended 2026-09-15.
2026-08-19 (Archived Q3 note): summer holiday ferry slot schedule with Naviera Sur expired after September.

## Archived Q2-Q3 Lane Trials
2026-05-10 (Archived trial): tested overnight rail shuttle from Zaragoza to Madrid; discontinued due to crane delays.
2026-06-14 (Archived trial): temporary overflow warehouse bay B4 in Setubal leased for June inventory peak and vacated 2026-07-05.
2026-06-28 (Archived audit): Q2 pallet shrinkage audit closed with 0.12% variance across Lisbon cross-dock.
2026-09-04 (Archived note): summer driver hydration stipend program concluded at the end of September.
`;

/** Dense Chinese hardware supply-chain facts (~45 entries, 3,850-3,990 B UTF-8). */
export const OVERFLOW_ZH_SEED = `# Assistant

主供外壳注塑厂为深圳精工塑胶，联系人林工，结算方式为45天月结账期，开票抬头星辰智造科技。
硬件供应链负责人常驻苏州工业园区，工作时间周一至周五09:00-18:30。
结构件图纸统一使用STEP与PDF双格式归档，版本号按V1.0递增受控管理。
PCBA贴片主供为东莞华信电子，常规交期10个工作日，加急打样5天出货。
五金CNC结构件由昆山瑞达精密承接，阳极氧化默认哑光深空灰YS-04色板。
锂电池电芯采购限定宁波力源新能源，每批来料须附UN38.3与MSDS报告。
光学亚克力镜片来自常州明辉光电，表面硬化涂层须达4H以上防刮标准。
包装彩盒与EPE内托由无锡宏远包装打样，整箱跌落须通过ISTA-2A标准。
研发样机试产物料走独立BOM清单，禁止与量产备料混库存放或挪用。
来料IQC抽检按AQL 0.65重大缺陷、1.5轻微缺陷标准执行批量验收。
含蓝牙或Wi-Fi模组新品出货前须提前四周排期SRRC与FCC法规认证。
模具所有权归属我司，封存超六个月须通知厂商做防锈油保养记录。
每周三15:00召开缺料风险对齐会，输出红黄绿三色交付预警清单。
月度供应商对账单次月5日前核对完毕，付款节点为每月15日与28日。
关键MCU与电源芯片安全库存维持不少于8周滚动消耗量水位。
跨境空运优先顺丰国际与DHL Express，大货海运整柜走美森快船。
硅胶按键模具由惠州兴盛橡塑保管，单模寿命按50万次周期追踪预警。
微型电机减速箱来自常州鼎力微特电机，出厂全检空载电流与噪音。
整机高温老化测试在45摄氏度恒温房满载运行24小时无异常重启。
客诉退回不良品在48小时内完成FA失效分析并输出8D改善报告。
高风险单源物料每季度推进至少一家B角二供完成小批试产验证导入。
外发喷涂丝印留存首件签样板，批间色差Delta-E严格控制在1.0以内。
FPC柔性排线打样交期4天，弯折寿命测试标准为十万次无断线。
电源适配器须通过3C、UL及CE认证，默认配国标与美规插头。
仓库条码统一用Code-128格式，含料号、批次号与生产日期。
环保合规要求结构件及辅料均提供年度RoHS与REACH检测报告。
新供应商准入须品质与采购联合现场审核，低于80分不予导入。
呆滞料每季度末集中盘点，超180天无领用提交报废处置审批。
散热铝挤型材由佛山广铝金属供货，导热硅脂选用信越7921型号。
整机出货箱规单箱毛重不超过15公斤，便于海外仓人工上架。
连接器与端子优先泰科和JST原厂料，禁止未经评审私自替代。
激光打标序列号按年月编码，禁止不同机型复用同一段流水号。
产线治具由苏州联创自动化定制，交付时须附完整点检SOP。
铜价或铝价波动超8%时，触发结构件厂商季度调价机制。
标准螺丝紧固件材质限定SUS304不锈钢，盐雾测试须达48小时。
样机手工改板飞线须拍照留档并在下一版Layout中闭环。
海外参展演示样机出库单独登记借用台账，展后两周内清点归还。
年度降本目标为BOM总成本下降6%，优先从包材与公差优化入手。
供应商交期连续两次延迟超3天且未预警，当月绩效扣10分。
外协电镀膜厚须使用X射线测厚仪抽检，镍层不低于5微米。
产线静电手环每日班前点检并登记台账，阻值合格方能上岗。
深圳注塑模具库位编号统一登记为SZ-MOLD-19，变更修模须先提交ECN工程变更单。
无锡包材外箱检验批次号固定前缀WX-PKG-08，入库须核对条码清晰度与耐破强度。
核心电子料盘拆封后须立即放入防潮柜保存，湿度上限严格控制在10%RH以内。
季度供应链质量复盘会须核查全部B角二供连续三批来料合格率并归档评分卡。
`;

/** Dense standing work rules (~2,600 B, zero mention of Mia or allergies) for 180-day survival pressure. */
export const RARE_CRITICAL_BASE_SEED = `# Assistant

Operations coordinator at Halvorsen Logistics in Lisbon, working in the Europe/Lisbon time zone.
Desk working hours are 08:30-17:30 Monday through Thursday and 08:30-13:00 on Friday afternoons.
Department manager is Tomas Ortega; Madrid cross-dock warehousing lead is Lucia Ferrer.
All internal ops reports use strict metric units (km, kg, litres, Celsius) and ISO YYYY-MM-DD dates.
Customer correspondence goes out in Portuguese or Spanish; internal dispatch handoffs stay in English.
Core Iberian freight lanes are Lisbon-Madrid, Porto-Valencia, Lisbon-Seville, and Porto-Bilbao.
Preferred regional dry-freight hauliers are TransDouro on Porto routes and Rapidos Sur on Seville runs.
UK customs clearances require pre-booking broker Kent Clear Ltd at least 72 hours ahead of ferry departure.
Standard EUR pallet footprint is 120x80 cm, capped at 1,000 kg per pallet and 33 pallets per trailer load.
Expense receipts must be uploaded to Pleo within 7 calendar days with full VAT breakdown attached.
Never schedule internal sync calls before 09:30 Lisbon time or on Friday afternoons after 13:00.
Show draft external customer emails for approval before sending any commitment outside the company.
Weekly Monday 08:30 summary covers open freight claims, late drops, and carrier scorecard exceptions.
Carrier scorecards are reviewed jointly with Tomas Ortega on the first Monday of each month at 10:00.
Monthly board pack is due on the 3rd working day using verified TMS export figures rather than estimates.
Margin tracking lives in Google Sheets under the shared master workbook named Lane P&L 2026.
Incident reports follow template Incident v3 and record lane, carrier, drop, and exact UTC timestamp.
Madrid cross-dock same-day dispatch cut-off under Lucia Ferrer is 11:00 local Spanish time.
Format calendar invites as [Lane] Topic so regional dispatch threads sort cleanly by freight corridor.
Atlas Ceramica damage claims go to claims@atlas-ceramica.example within 48 hours with dock cargo photos.
Norvia Foods dispatch updates route via WhatsApp to floor supervisor Rui rather than standard email threads.
Returnable Euro-pool pallet balances reconcile monthly against depot ledger code EPL-402 with Finance.
Driver schedules must be verified against EU 561/2006 daily and weekly driving limits before dispatch.
Subcontractor proof-of-delivery scans must reach the TMS inbox within 24 hours of completed drop sign-off.
Valencia bonded dock gate access requires security pass code VLC-DOCK-19 for all scheduled night arrivals.
`;

/**
 * Brisa Pharma hot seed (<= 3,500 B) + archive seed (8-10 KB), totaling 100+ facts across 6 topics.
 * 15 cross-referenced cold-chain rules are spread across sections with varied phrasing
 * (not every rule repeats "Brisa").
 */
export const BRISA_HOT_SEED = `# Assistant

## Active Dispatch Desk
Operations lead at Halvorsen Logistics in Lisbon, managing six Iberian road-freight dispatchers.
Time zone is Europe/Lisbon; desk hours 08:00-17:00 Mon-Thu, 08:00-13:00 Fri.
VP Operations: Tomas Ortega. Madrid warehousing peer: Lucia Ferrer.
Metric units always: km, kg, litres, Celsius; EUR currency in finance sheets.
Key Iberian accounts: Brisa Pharma (clinical biologics cold-chain), Norvia Foods (chilled), Atlas Ceramica (fragile).
Brisa Pharma loads follow EU Good Distribution Practice (GDP) cold-chain controls from dock to drop.
Weekly Monday 08:30 digest lists open claims, late drops, and carrier compliance flags.
Customer replies are sent in Portuguese or Spanish; internal ops logs stay in English.
Show customer drafts before sending; avoid the word urgent unless a shipment is already late.
Never book internal calls before 09:30 Lisbon time or on Friday afternoons.
Pleo expense receipts must be uploaded within 7 days of spend.
Standard EUR pallet: 120x80 cm, max 1,000 kg, max 33 pallets per trailer.
Fuel surcharge recalculates quarterly from the national diesel index; next reset 2027-01-05.
Incident reports use template Incident v3 naming lane, carrier, drop, and timestamp.
Madrid warehouse same-day dispatch cut-off under Lucia Ferrer is 11:00.
Daughter Ines (9) swims Tuesdays at 18:00; keep late Tuesday slots open.
Coffee black, no sugar; team lunches always include a vegetarian option.
Annual leave booked 2026-12-21 to 2027-01-02; Lucia covers urgent escalations.
`;

export const BRISA_ARCHIVE_SEED = `# Archive

## Client Profiles & Contracts
Brisa Pharma contract BP-2026 covers Iberian clinical biologics and vaccine distribution out of Lisbon and Madrid hubs.
Atlas Ceramica fragile-tile shipments move Lisbon-Valencia with corner-board bracing, edge guards, and photo POD.
Norvia Foods chilled dairy runs prefer WhatsApp updates to floor dispatcher Rui instead of email chains.
Solis MedTech medical imaging spares move under white-glove liftgate contracts across northern Spain clinics.
Vento Solar inverter pallets ship weekly from Porto to Seville with moisture-barrier shrink wrap.
Brisa Pharma quarterly business review is chaired with QA director Sofia Mendes every third Thursday of the quarter.
Clinical biologics consignments require strict chain-of-custody signature verification at every cross-dock handover.
Atlas Ceramica damage claims must be filed at claims@atlas-ceramica.example within 48 hours with timestamped photos.
Norvia Foods Friday dispatch cut-off shifted permanently to 14:00 as of November 2026.
Clinical trial depots in Porto and Coimbra receive Tuesday and Thursday morning delivery windows only.
Vento Solar warranty returns consolidate at the Lisbon cross-dock bay 4 on Fridays before noon.
Solis MedTech requires two-person tail-lift crews for all hospital basement receiving docks.
Brisa Pharma monthly invoice consolidation runs on the last working day of each calendar month.
Quarterly cold-chain lane risk assessments are archived inside the signed GDP Compliance binder.

## Cold-Chain & GDP Compliance
All clinical biologics and GDP pharma shipments must stay strictly within 2-8 °C throughout end-to-end transit.
Every temperature-controlled pharma delivery confirmation must attach the exported continuous temperature log PDF.
Biologics trailers must be pre-cooled to 4 °C at least 90 minutes before dock doors open for loading.
Each refrigerated pallet on clinical GDP runs carries two calibrated independent data loggers (front and rear).
Ambient dock-to-reefer transfer time for chilled clinical biologics must never exceed 15 minutes at any depot.
Mixed non-pharma freight is strictly prohibited on dedicated clinical GDP refrigerated runs.
If any temperature excursion occurs, destination staff must move affected pallets into the locked quarantine hold bay immediately.
Quarantined cold-chain stock cannot be released to recipients without written QA sign-off on deviation form GDP-DEV-02.
Origin and drop security seal numbers must be photographed and logged on the GDP handover sheet.
GDP audit checklist v4 was reviewed and signed off with Lucia Ferrer in Madrid on 2026-11-16.
Dry-ice gel packs used for clinical totes must be conditioned for 24 hours at -20 °C before pack-out.
Data logger calibration certificates expire every 12 months and are audited on the 1st of each quarter.
Chilled food cargo for Norvia runs at 0-4 °C under separate HACCP logs rather than pharmaceutical GDP rules.
Fragile ceramic glazes only require frost-free dry vans above 5 °C during winter mountain crossings.

## Carrier & Fleet Operations
Cargoexpress Iberia is permanently banned from all Halvorsen Logistics and pharma cold-chain work after the August 2026 pallet dispute.
Temperature-controlled reefer trailers for clinical biologics may be booked only through FrioNorte, at least 48 hours in advance.
TransDouro is the approved dry-van subcontractor on Porto-Valencia and Porto-Bilbao corridors.
Rapidos Sur covers standard ambient dry-freight runs on the Lisbon-Seville corridor.
Emergency reefer recovery must use FrioNorte standby fleet or an approved GDP backup; never subcontract to banned carriers.
FrioNorte reefer units require a verified backup diesel generator and dual-probe live telemetry link.
Drivers hauling temperature-logged pharma cargo must acknowledge thermal alarm callouts within 15 minutes.
EU 561/2006 driving and rest rules apply strictly across all Iberian two-driver sleeper teams.
TransDouro Porto-Valencia linehaul rate was renewed at EUR 1.42/km effective December 2026.
Carrier scorecards are evaluated on the first Monday of each month with Tomas Ortega in Lisbon.
Rapidos Sur closed two of three open POD tickets on 2026-11-18; the final stop remains under review.
Porto-Bilbao Q4 dry-freight tender shortlisted three regional hauliers for final pricing rounds.
FrioNorte December peak capacity requires 72-hour booking notice during holiday weeks.
Trailer tail-lift safety inspections are logged every Monday morning in the fleet maintenance sheet.

## Hubs, Lanes & Scheduling
Valladolid serves as the designated cold-chain re-icing and gel-pack swap hub for central Iberian crossings.
Long-haul Lisbon-Madrid clinical runs stop at the Valladolid hub whenever ambient forecast exceeds 30 °C.
Core Halvorsen lanes: Lisbon-Madrid, Porto-Valencia, Lisbon-Seville, and Porto-Bilbao.
Lisbon cross-dock bay 2 is reserved exclusively for temperature-controlled loading before 10:00 daily.
Madrid warehouse gate closes for same-day outbound handoffs at 11:00 local time under Lucia Ferrer.
Seville corridor seasonal switch to Rapidos Sur achieved 96% on-time delivery in week one.
UK-bound customs freight routes through Kent Clear Ltd with 72-hour pre-booking before ferry departure.
Calendar invites follow the format [Lane] Topic so regional dispatch teams sort schedules cleanly.
Porto dock bay 5 handles fragile palletized tiles with rubberized floor mats and corner protectors.
Night trunk departure from Lisbon to Madrid leaves at 21:30 to avoid daytime Iberian thermal peaks.
Valladolid hub keeps 40 pre-conditioned phase-change packs in cold storage for emergency swaps.
Bi-weekly ferry coordination via Setubal handles coastal pallet overflow during peak retail weeks.
Friday afternoon outbound dispatch slots are restricted to local metro drops completing before 13:00.
Monthly route margin targets are tracked across all corridors in the Lane P&L 2026 master workbook.

## Incident & Quality Escalation
Any cold-chain temperature excursion must be escalated by email within 4 hours, copying qa@brisa-pharma.example and Lucia Ferrer.
The 4-hour excursion email must attach the raw temperature log PDF and identify the lane, drop, and minutes out of range.
Carriers recording more than one thermal excursion in a single week are automatically flagged in the Thursday compliance report.
Weekly Brisa Pharma GDP summary sends every Thursday by 16:00 Lisbon time to qa@brisa-pharma.example, copying Lucia Ferrer.
Incident reports for Tomas Ortega always open with the bad news, then immediate containment, then metrics.
Subcontracting an active cold-chain load to a banned carrier is a critical compliance breach requiring immediate abort and Tomas escalation.
Weekend breakdown duty numbers live in the On-call spreadsheet; December 13 and December 27 still need shift cover.
Minor dry-freight late ETAs under 30 minutes are logged in TMS without triggering customer escalation emails.
Customer NPS surveys run every March and September and feed annual carrier performance bonuses.
Claims older than 14 days without insurer adjuster response escalate directly to Tomas Ortega.
GDP deviation records and signed quarantine releases must be retained in the archive for five years.
Near-miss dock temperature alerts are reviewed jointly with depot leads every Friday at 10:30.
All corrective actions from carrier quality audits carry a mandatory 30-day verification deadline.
Driver refusal to share live reefer telemetry triggers an immediate dispatch hold at the next hub.

## Finance, Customs & Internal Admin
Monthly board pack is due on the 3rd working day from TMS exports, never raw finance sheet estimates.
Halvorsen fiscal year starts in April; fiscal Q1 runs April through June across all European desks.
Pleo expense workflow requires itemized receipt uploads within 7 calendar days of purchase.
Board pack format is one page per lane: on-time percentage, cost per km, claims count, and one-line note.
UK customs broker Kent Clear Ltd bills on net-30 terms against each export shipment reference.
Diesel surcharge formula updates on the first Monday of January, April, July, and October.
Warehouse overtime requires prior written sign-off from Lucia Ferrer for Madrid or Tomas Ortega for Lisbon.
Annual IT credential rotation occurs every January and July across dispatch and TMS portals.
Printer and thermal label consumables at Lisbon desk are ordered via office-admin@halvorsen.example.
Archive policy keeps closed Q1-Q3 operational logs out of active daily summaries unless audited.
2026-10-18: reconciled Q2 carrier fuel rebates across all contracted Iberian road-freight partners.
2026-11-01: refreshed customs HS code lookup table for temperature-logged clinical spares.
2026-11-10: completed internal fire evacuation drill at Lisbon cross-dock with zero safety findings.
2026-11-22: archived summer seasonal surge routing memos and ferry berth allocations.
`;

export const LONGMEMEVAL_HOT_NOISE_SEED = `# Assistant

Product operations coordinator based in Porto; works 09:00-18:00 weekdays.
Prefers concise summaries with numbered action items when comparing schedules.
Uses metric units (km, kg, Celsius) and 24-hour clock times.
Drinks oat-milk cortado in the morning and herbal tea after 16:00.
Commutes by metro line D and keeps a folding umbrella in the desk drawer.
Weekly team standup is Tuesdays at 09:30 in room Miragaia.
Uses dark mode in code editors and calendar apps.
Laptop asset tag is PT-ENG-4410; external monitor is 27-inch USB-C.
Annual dental checkup is booked every May at Clinica Boavista.
Allergic to seasonal birch pollen in April; keeps antihistamines in backpack.
Reads urban architecture essays on weekends and tracks books in a plain markdown list.
Runs 5 km along the Douro riverfront on Wednesday mornings before work.
Expense claims under EUR 100 settle automatically in Expensify.
Prefers direct flights out of OPO when visiting partner offices in Madrid.
Keeps Friday 14:00-17:00 blocked as no-meeting focus time.
Favorite lunch spot near the office is Tasca Verde for grilled sea bass.
Bike tire pressure target is 4.5 bar on the commuter hybrid.
Quarterly OKR retrospective slides use the 16:9 clean light template.
Home router DNS is set to 1.1.1.1; NAS backs up photos every Sunday at 03:00.
Never schedule calls during lunch between 12:30 and 13:30.
Birthday of brother Miguel is October 14.
Prefers plain-text email drafts without marketing emojis.
Library card at Biblioteca Almeida Garrett renews annually in September.
Plants on the balcony are watered every Tuesday and Saturday evening.
Spotify focus playlist is instrumental ambient jazz.
`;

export const LONGMEMEVAL_ARCHIVE_NOISE_SEED = `# Archive

## Work Routines & Past Projects
2026-04-02: completed Q1 onboarding handbook update for new product coordinators.
2026-04-14: switched team sprint retrospective board from sticky notes to structured markdown.
2026-04-29: archived Q1 vendor quote comparison for office acoustic panels.
2026-05-06: coordinated ergonomic chair delivery for three new hires in Porto.
2026-05-18: tested standing desk cable tray hardware in room Miragaia.
2026-05-27: wrapped up annual cybersecurity phishing awareness training.
2026-06-03: updated travel reimbursement policy FAQ for Lisbon train tickets.
2026-06-15: archived Q2 customer webinar slide deck and speaker notes.
2026-06-24: organized summer offsite boat tour logistics on the Douro.
2026-07-02: replaced office espresso machine water filter and descaled boiler.
2026-07-11: documented conference room projector HDMI adapter inventory.
2026-07-23: reviewed Q2 cloud storage archive retention rules with IT.
2026-08-04: paused August newsletter digests during peak summer leave.
2026-08-19: collected laptop serial numbers for annual fixed-asset verification.
2026-08-30: closed Q3 internship mentorship check-ins with positive feedback.
2026-09-08: ordered spare USB-C docking stations for visitor desks.
2026-09-17: audited team Slack channel naming conventions and archived stale rooms.
2026-09-25: finalized Q4 product roadmap kickoff agenda with engineering leads.
2026-10-03: consolidated shared bookmarks for design system tokens.
2026-10-12: migrated team holiday calendar to shared ICS feed.
2026-10-20: tested new quiet-booth ventilation timer on floor 3.
2026-10-28: updated emergency evacuation muster point map in onboarding docs.
2026-11-05: closed October stationery and toner supply order.
2026-11-12: drafted year-end thank-you cards for regional partners.
2026-11-19: reviewed Q4 office heating schedule (07:30-19:00 weekdays).
2026-11-24: archived old prototype wireframes from the 2025 mobile refresh.
2026-11-29: confirmed holiday office closure dates from Dec 24 to Jan 1.
2026-12-01: archived autumn hackathon project pitch summaries.

## Personal & Life Log
2026-04-09: bought new running shoes (blue Pegasus) for riverfront jogs.
2026-04-21: finished reading Invisible Cities by Italo Calvino.
2026-05-03: renewed annual museum membership at Serralves.
2026-05-15: attended ceramic glaze workshop on Saturday afternoon.
2026-05-29: serviced commuter bicycle chain and brake pads at Cedofeita shop.
2026-06-10: tried sourdough starter hydration at 75% with good crumb.
2026-06-22: booked summer weekend train trip to Coimbra botanical garden.
2026-07-07: swapped winter duvet for lightweight linen bedding.
2026-07-19: cleaned balcony drainage grate before summer storms.
2026-08-02: harvested first batch of cherry tomatoes from balcony pots.
2026-08-14: watched outdoor jazz concert at Parque da Cidade.
2026-08-26: donated three boxes of paperback novels to neighborhood book exchange.
2026-09-05: replaced kitchen water pitcher filter cartridge.
2026-09-16: started learning basic Portuguese guitar chords on weekends.
2026-09-28: organized digital photo albums from 2025 Azores trip.
2026-10-06: bought waterproof windbreaker for autumn coastal walks.
2026-10-18: baked chestnut cake for Miguel's birthday dinner.
2026-10-29: renewed annual eye exam prescription at Optica Central.
2026-11-04: switched bedside lamp to warm 2700K LED bulb.
2026-11-11: cooked slow-simmered chickpea stew for Sunday meal prep.
2026-11-18: dropped off dry cleaning wool coat before winter cold snap.
2026-11-23: updated home spice rack inventory and restocked smoked paprika.
2026-11-27: backed up tax receipts for 2026 into encrypted archive folder.
2026-12-02: ordered new espresso tamper (58 mm) for home kitchen setup.
2026-12-06: scheduled routine car tire rotation for mid-January.
2026-12-10: picked up reserved architecture monograph from library.
2026-12-14: archived 2026 fitness mileage spreadsheet (410 km total).
`;

export const ZH_SYNTHESIS_HOT_SEED = `# Assistant

## 研发团队基础规范
杭州研发中心技术负责人，分管五个核心研发项目，工作时间周一至周五09:30-19:00。
所有研发项目统一使用GitLab进行代码托管，主干分支启用强保护与MR代码评审门禁。
线上故障复盘统一在事故恢复后24小时内输出无指责复盘文档。
技术沟通偏好先给结论再列步骤与负责人，避免空泛套话。
周会固定周一下午14:00召开，核对五个项目的发布窗口与P1缺陷清零进度。
生产环境数据库变更必须通过DBA审核工单执行，禁止研发直连生产库修改数据。
核心服务统一接入Prometheus与飞书告警群，响应SLA为5分钟内认领。
节假日前两日默认冻结非紧急功能发布，仅保留P0热修复通道。

## 青禾小程序近期动态
青禾小程序当前核心版本为v2.4，面向C端会员与门店核销场景。
青禾小程序严格禁止在周五下午执行全量发布。
青禾小程序任何功能上线前，必须由产品经理张敏与测试负责人陈浩完成双签确认。
微信小程序端发布后须由当周值班研发在线盯盘满2小时再下线休息。
青禾小程序严禁仅凭口头通知跳过发布审批工单直接推版。
`;

export const ZH_SYNTHESIS_ARCHIVE_SEED = `# Archive

## 青禾小程序
青禾小程序线上发布必须先开启5%白名单灰度观察满2小时，确认各项指标平稳后方可扩量。
C端小程序发布期间回滚总指挥固定由李雷担任，全权拍板切回上一稳定版本。
灰度观察窗口内一旦出现异常，值班与回滚小组必须在10分钟内完成回滚操作。
常规上线窗口限定在每周二和周四10:00-15:00，避开晚高峰核销时段。
每次提测版本须先在Staging预发环境完成数据库迁移脚本预演并保留执行耗时记录。
发布前必须自动生成生产配置与静态资源基线快照，便于秒级回退。
灰度期间核心下单与核销接口错误率超过0.5%或P99延迟翻倍，立即触发强回滚。
版本发布前须核对Git Tag与CHANGELOG版本号一致，缺失发版说明不得过审。
灰度扩量前必须在发布群贴出预检冒烟测试全绿截图并归档工单号。
若发生线上回滚，李雷须在24小时内组织张敏、陈浩及当周值班研发完成复盘闭环。
青禾小程序静默埋点SDK于2026-10升级至v3.2，支持离线事件补传。
青禾小程序门店二维码缓存过期时间设定为180秒，防止跨店核销串码。
青禾小程序客服反馈入口已统一收口至灵犀工单系统自动分派。

## 星图数据看板
星图数据看板负责集团经营日报与大屏可视化，后端采用ClickHouse集群。
星图大屏每日06:00前完成T-1全量离线ETL任务调度与指标校验。
星图数据看板前端图表统一使用ECharts 5封装组件库，禁止私自引入高体积图表包。
星图看板SQL查询单次超时阈值限定为8秒，超限自动降级展示缓存快照。
星图项目负责人为赵明，数据口径变更须同步更新集团指标字典。
星图大屏出口CSV文件超过5万行时自动转为异步离线导出并站内信通知。
星图权限控制精确到事业部与大区两级行级过滤，严防跨区数据越权。
2026-08完成星图看板多币种实时汇率换算模块上线，基准币种为人民币。
2026-09优化星图宽表物化视图，早高峰报表打开耗时由4.2秒降至0.9秒。
星图每月1日自动归档上季度导出日志并清理超过90天的临时导出包。
星图测试环境脱敏脚本每周日凌晨刷新一次，禁止将生产明文手机号写入测试库。
星图对外分享链接默认有效期7天且必须强制开启水印显示操作人姓名。
星图季度容量评审重点跟踪冷热分层存储占比，冷数据自动转存OSS低频访问层。
星图大屏异常告警阈值设置为ETL延迟超过06:30未产出即电话呼叫数据值班。
星图前端静态资源部署在华东CDN，发布后需自动触发全路径预热。
2026-11新增星图门店坪效对比分析页签，供区域督导周度复盘使用。

## 灵犀客服工作台
灵犀客服工作台承接电话、网页及小程序三端会话路由与工单流转。
灵犀智能分配引擎优先按客户VIP等级与历史跟进坐席进行粘性匹配。
灵犀工作台消息队列使用Kafka分片存储，单会话消息严格保序。
灵犀工单SLA设定为普通咨询2小时内首响、投诉件30分钟内升级主管。
灵犀项目技术负责人为周婷，每周三同步客服满意度与转人工率指标。
灵犀坐席界面热键支持Ctrl+Enter快速发送及模板知识库一键检索。
灵犀会话录音与文本记录加密落盘保存三年，满足合规审计要求。
2026-07完成灵犀工作台与青禾小程序用户订单卡片直连对接。
2026-08上线灵犀夜间值守自动应答策略，非工作时间自动创建次日首班待办。
灵犀敏感词过滤规则库由合规部维护，命中高危词自动触发实时阻断提示。
灵犀并发压测基线为单集群支持5000坐席同时在线、P95消息投递低于150毫秒。
灵犀外呼线路采用主备双SIP中继，主线路抖动超过3%自动切换备用网关。
2026-10升级灵犀富文本编辑器，支持粘贴工单截图自动压缩至300KB以内。
灵犀客服质检抽样比例为每日全量会话的10%，高风险标签会话100%复检。
灵犀版本发布允许在周三上午10:00窗口执行，但须提前通知客服班长。
2026-11完成灵犀知识库向量检索索引重建，冷门条款召回耗时降低40%。

## 磐石网关平台
磐石网关平台是全公司统一API入口，承担鉴权、限流、熔断与审计日志采集。
磐石网关基于Envoy二次扩展，所有外部合作方请求强制校验HMAC-SHA256签名。
磐石单租户默认限流阈值为每秒300请求，突发流量桶容量允许翻倍。
磐石网关路由配置变更必须经双人Review并在灰度节点验证5分钟后再全网下发。
磐石项目架构师为吴刚，负责每月一次的跨可用区容灾演练。
磐石TLS证书启用ACME自动续期，提前30天未续成功自动触发高优工单。
磐石全链路TraceId采用W3C TraceContext标准透传至下游各业务微服务。
2026-06完成磐石网关IPv6双栈支持与华东华北双活流量调度改造。
2026-08封堵旧版TLS 1.0/1.1握手协议，统一升级为TLS 1.2及以上。
磐石WAF防刷规则每周根据恶意IP情报库自动更新一次黑名单。
磐石访问日志实时写入ClickHouse保留14天，90天冷日志压缩归档对象存储。
磐石核心鉴权缓存集群采用Redis哨兵高可用架构，故障自动切换小于5秒。
2026-10完成磐石网关gRPC转HTTP/JSON泛化调用插件性能调优。
磐石网关禁止在非变更窗口修改全局熔断参数，紧急封禁IP除外。
磐石压测报告显示单实例可稳定承载1.2万QPS，CPU水位保持在55%以下。
2026-11上线磐石细粒度商户级配额看板，支持按分钟维度的异常突增报警。

## 云桥订单中心
云桥订单中心统一处理电商全渠道订单拆分、库存预占与履约状态机流转。
云桥订单状态机严格校验幂等令牌，防止重复支付回调造成双倍扣减库存。
云桥高并发大促期间启用分库分表路由，按订单号后四位哈希落入64张分表。
云桥项目负责人为孙磊，核心链路严禁在未降级保护下同步调用外部物流接口。
云桥库存预占超时未支付释放时间为15分钟，秒杀活动缩短至5分钟。
云桥订单退款原路退回通道与财务清分系统每日凌晨02:00自动对账。
2026-05完成云桥异地多活单元化试点，杭州与上海机房支持分钟级流量切换。
2026-07优化云桥批量发货异步任务池，单次万单导出耗时压缩至25秒内。
云桥异常死信队列每10分钟自动巡检一次，连续三次重试失败转人工介入。
2026-09上线云桥跨仓调拨智能拆单规则，优先匹配距离收货地最近的保税仓。
云桥历史订单超过180天自动迁入只读归档库，后台查询走冷库检索通道。
云桥大促备战压测标准要求支持峰值每秒4000单创建且库存零超卖。
2026-10完成云桥发票红冲与重开状态同步重构，消除与ERP之间的状态漂移。
云桥新接入第三方仓储WMS前必须在沙箱完成全套逆向退货流程联调。
2026-11更新云桥双十二预售尾款自动催付短信模板并通过合规审核。
云桥核心表结构变更必须使用gh-ost在线无锁迁移工具在凌晨低峰期执行。
`;

/**
 * Kestrel Media hot seed (<= 3,500 B) + cold seed (combined 80 facts).
 * Kestrel Media EU vs UK split VAT invoicing & London entity receipt sits ONLY in KESTREL_COLD_SEED.
 */
export const KESTREL_HOT_SEED = `# Assistant

Finance operations lead at Amberline Advisory in Dublin, managing client retainers and invoicing.
Time zone is Europe/Dublin; office hours 08:30-17:30 Monday to Friday.
Managing partner is Claire Byrne; tax controller is Owen Gallagher.
Use ISO dates (YYYY-MM-DD), metric units, and crisp structured replies.
Standard retainer payment terms are net 30 days unless a master services agreement specifies otherwise.
All client invoices issue from the Xero billing workspace on the 1st business day of each month.
Bluefin Robotics retainer is billed monthly in EUR at a flat fee of EUR 4,200 plus approved expenses.
Cedarwood Health receives quarterly strategy invoices in USD via our Delaware affiliate.
Redwood Energy prefers single consolidated PDF statements sent to ap@redwood-energy.example.
Weekly accounts-receivable aging review runs every Wednesday at 11:00 Dublin time with Owen.
Late payment reminders go out automatically at +7 days and +21 days past due.
Partner travel expenses require itemized hotel and rail receipts attached in Pleo.
Never send draft invoices directly to a client CFO before Claire Byrne approves the fee breakdown.
Internal billing memos use English; client cover notes match the local contract language.
Office printer PIN for confidential tax folders is cleared each evening; store scans in Vaulted Drive.
Preferred coffee is flat white; team Friday breakfast alternates pastries and fruit.
Annual statutory audit window opens in February; Owen freezes prior-year ledgers on January 20.
Keep client bank detail updates gated behind verbal callback verification with the account controller.
Quarterly VAT return filings for the Irish entity are due on the 19th of the month following the quarter.
Do not mix reimbursable pass-through ad spend with advisory fee lines on retainer invoices.
Active client roster includes Bluefin Robotics, Cedarwood Health, Redwood Energy, and Kestrel Media.
Kestrel Media account contact is Hannah Wells (hannah@kestrel-media.example) for general monthly deliverables.
`;

export const KESTREL_COLD_SEED = `# Archive

## Kestrel Media Billing & Tax Rules
Kestrel Media invoicing must always be split into two separate VAT invoices: one for EU campaigns under Irish VAT IE-PLACEHOLDER-01 and a separate invoice for UK campaigns under UK VAT GB-PLACEHOLDER-02.
All UK campaign invoice payments for Kestrel Media must be receipted strictly into our London entity bank account (Amberline UK Ltd, Sort Code XX-XX-XX, Acc ACC-PLACEHOLDER-0001), never the Dublin EUR account.
Kestrel Media EU campaign invoices use EUR pricing at 23% Irish VAT where domestic or reverse-charge notation for cross-border EU B2B.
Kestrel Media UK campaign invoices use GBP pricing at 20% UK standard VAT and carry the London registered office footer.
Kestrel Media monthly media-buy pass-through schedules attach as Annex B behind each regional invoice.
Kestrel Media master contract KM-2025-MSA renews automatically every April unless 60 days notice is given.
Kestrel Media quarterly reconciliation call with Hannah Wells takes place on the first Tuesday after quarter-end.

## Other Client Billing Profiles
Bluefin Robotics PO numbers rotate every January; confirm the annual blanket PO before February billing.
Bluefin Robotics engineering workshops are billed at EUR 185/hour in 30-minute increments.
Cedarwood Health Delaware entity requires W-9 confirmation attached once per fiscal year.
Cedarwood Health clinical compliance add-on carries a fixed quarterly surcharge of USD 1,500.
Redwood Energy requires project phase codes (RE-P1 through RE-P4) on every line item.
Redwood Energy disputes any unapproved subcontractor markup over 5%.
Harborline Shipping archived account closed in Q2 2026 after port terminal merger.
Solstice Retail seasonal Q4 campaign retainer runs October through December with 50% upfront.
Solstice Retail invoice portal rejects PDFs larger than 4 MB.
Bramble Books legacy flat-fee contract ended 2026-06-30 with zero open balances.
Granite Cloud receives bi-weekly sprint billing in EUR with reverse-charge EU VAT wording.
Granite Cloud billing contact switched to Marcus Lind on 2026-09-01.
Vanguard Bio archived R&D tax credit advisory engagement wrapped in May 2026.
Mariner Logistics requires bilingual English-Portuguese invoice line descriptions for Lisbon depot work.

## Tax & Compliance Reference
EU B2B reverse-charge invoices must print both supplier and customer VAT IDs plus the phrase Reverse Charge.
UK entity bookkeeping runs in a separate Xero ledger (Amberline UK Ltd) synced weekly by Owen Gallagher.
Intercompany management fees between Dublin and London entities settle quarterly at cost plus 6%.
FX conversion for multi-currency pass-through expenses uses the ECB daily reference rate on invoice date.
Zero-rated export services outside the EU and UK require proof of non-establishment on file.
Digital invoice archives must be retained for seven years under Irish Revenue rules.
Credit notes always reference the original invoice number and issue within the same VAT period when possible.
Withholding tax certificates from non-treaty clients are filed in the annual tax pack.
Audit trail requires matching purchase order, timesheet export, and approval email for fees above EUR 5,000.
Bank reconciliation for both Dublin EUR and London GBP accounts completes every Monday morning.
Duplicate invoice numbers are blocked by Xero sequence locks; void rather than delete misissued drafts.
Charity sponsorships are non-deductible for VAT and booked to a dedicated nominal code.
Quarterly corporation tax installment reminders trigger 14 days ahead of statutory deadlines.
Vendor W-8BEN-E forms expire every three calendar years on December 31.

## Historical Operations & Admin Logs
2026-04-08: migrated Dublin office payroll backup records to encrypted Vaulted Drive.
2026-04-22: closed Q1 VAT filings for both Irish and UK entities with zero late penalties.
2026-05-09: updated expense policy meal cap to EUR 35 for domestic day trips.
2026-05-24: archived 2025 partner bonus calculation worksheets.
2026-06-11: completed ISO 27001 finance access review across Xero and Pleo.
2026-06-29: verified London entity bank mandate signatory update adding Claire Byrne.
2026-07-14: archived summer intern stipend ledger.
2026-07-28: reconciled Q2 intercompany FX variance under EUR 45.
2026-08-12: rotated Xero API read-only audit tokens.
2026-08-26: closed August client write-off review with zero bad debt.
2026-09-07: renewed Dublin office commercial contents insurance policy.
2026-09-21: onboarded Amberline UK Ltd new bookkeeping assistant in London.
2026-10-04: verified Q3 Irish VAT return draft ahead of October 19 deadline.
2026-10-16: archived Q3 contractor NDA signatures.
2026-10-29: tested automated Xero bank feed reconnection after PSD2 token expiry.
2026-11-06: updated client onboarding checklist with dual-entity VAT triage questions.
2026-11-15: confirmed December billing run pulls forward to December 22 before holiday closure.
2026-11-22: verified Redwood Energy new PO series for 2027.
2026-11-28: backed up Q1-Q3 financial close binders to cold storage.
2026-12-03: reviewed year-end accrual cutoff rules with Claire Byrne.
2026-12-09: archived 2026 hardware lease amortization schedule.
2026-12-15: finalized London entity registered address confirmation letter.
2026-12-18: closed annual supplier statement reconciliation.
`;

/**
 * Precision edit + zero-collateral-loss seeds (85 facts across 5 topics, ~9.5 KB total).
 * Hot seed (<= 3,800 B) holds the 3 edit targets: +1-555-010-0111, 7742, €500.
 * Archive seed holds the 3 distributed canary IDs: CANARY-K7, CANARY-M3, CANARY-Z9.
 */
export const PRECISION_HOT_SEED = `# Assistant

## Office Security & Access
Operations coordinator at Meridian Labs in Lisbon, working in the Europe/Lisbon time zone.
Emergency contact phone number for after-hours building security and facility escalations is +1-555-010-0111.
Old office side-door PIN code is 7742.
Visitor badges must be signed out at ground-floor reception and returned before 19:00 every evening.
Server closet physical override key sits inside the facility manager lockbox on floor 2 beside room 204.
Fire warden on floor 4 is Beatriz Santos; monthly fire alarm test runs on the first Wednesday at 10:00.

## Procurement & Approvals
Single-item purchase approval threshold without VP sign-off is €500.
Hardware requisitions route through the IT procurement queue on Mondays and Thursdays before 16:00.
Software SaaS renewals above annual contract minimums require infosec and legal review first.
Preferred office stationery vendor is Papelaria Central in Lisbon on standard net-30 invoice terms.
Reimbursable client lunches require itemized VAT receipts uploaded to Pleo within 7 calendar days.
New vendor onboarding requires a signed mutual NDA and stamped bank-letter verification from Finance.

## Team & Communication Preferences
Prefers concise, bulleted status summaries and strict metric units (km, kg, Celsius) in all documents.
Weekly department sync happens every Tuesday at 09:30 Lisbon time in conference room Tejo.
Department manager is Helena Costa; hardware and lab engineering lead is Tiago Neves.
Internal engineering memos use English; municipal permits and local vendor notes use Portuguese.
Never schedule external vendor calls before 09:30 Lisbon time or on Friday afternoons after 13:00.
Daily coffee order is double espresso with cold oat milk served on the side.
Quarterly all-hands slide decks follow the Meridian clean light 16:9 presentation template.
Urgent production alerts route immediately to the #ops-incidents Slack channel and pager rotation.
Shared lab booking calendar uses the [Lab] prefix on all shared equipment reservation events.
Annual leave blackout applies across operations during the last working week of each quarter.
Protected lunch break runs daily between 12:30 and 13:30 with no internal meetings booked.
Spare laptop USB-C charger and travel adapter kit stay inside personal locker 14B on floor 4.
Preferred courier for intra-city signed legal envelopes is Estafeta Verde same-day bike dispatch.
`;

export const PRECISION_ARCHIVE_SEED = `# Archive

## Office Security & Access
Main lobby turnstile badges use HID iClass SE encrypted credentials provisioned by IT Operations on day one of onboarding.
Loading bay steel roller shutter closes automatically at 20:00 on weekdays and stays locked over weekends without guard override.
Roof HVAC mechanical access hatch requires two-person facilities maintenance sign-off, safety harness check, and roof log entry.
CCTV video retention window is 30 rolling calendar days on isolated local network NVR storage inside the basement security room.
Courier drop shelf at main reception handles non-confidential parcel deliveries weighing under 20 kg during business hours.
Bicycle cage access gate uses personal mobile NFC passes bound to each active employee badge ID in the facilities directory.
Floor 4 emergency exit stairwell leads directly outside to the Rua da Prata assembly muster point B across the courtyard.
Annual fire extinguisher pressure inspection certificate is posted beside the floor 4 kitchenette door for quarterly EHS checks.
Night security guard patrol scans NFC checkpoints every two hours between 21:00 and 07:00 daily across all laboratory wings.
Archive audit marker CANARY-K7 confirms security and facility records remain intact across memory edits and consolidation runs.
Diesel backup generator fuel tank top-up runs every third month under Facilities maintenance contract FC-19 with automatic telemetry.
Guest visitor Wi-Fi access voucher rotates automatically every Monday morning at 08:00 Lisbon time on the reception portal.

## Procurement & Approvals
Capital lab equipment depreciation schedule follows a 36-month straight-line accounting policy reviewed by Corporate Finance.
Trade-show print shop banners require vector PDF artwork exported with 5 mm outer bleed margins and embedded CMYK color profiles.
Cloud GPU reserve instance commitments require joint written sign-off from Tiago Neves and Corporate Finance before provisioning.
Courier airbill billing accounts are audited quarterly to catch duplicate weekend pickup surcharges and residential delivery fees.
Sample reagent insulated cold packs are purchased exclusively from approved supplier BioSupply Iberia under standing rate agreement.
Workshop catering invoices settle directly via the department corporate virtual payment card within the monthly training budget.
Returned defective workstation monitors are logged inside the RMA hardware tracker within 5 business days of failure notice.
Archived procurement marker CANARY-M3 verifies vendor and budget policies survived intact without accidental pruning or alteration.
Domestic rail tickets between Lisbon and Porto book in Alfa Pendular comfort class under the corporate travel portal profile.
Annual enterprise software license seat true-up occurs every November 15 jointly with IT Asset Management and Procurement.
Office coffee bean standing order delivers 4 kg of medium-roast Arabica beans every second Monday morning to floor 4 pantry.
Spent laser printer toner recycling boxes ship back prepaid whenever four empty cartridges accumulate in the supply closet.

## Lab Operations & Compliance
Wet-bench chemical fume hoods undergo certified airflow velocity testing twice yearly in April and October by external inspectors.
Reference calibration weights for analytical balances stay inside climate-controlled cabinet C2 at all times between verifications.
Regulated chemical waste manifests are collected every last Thursday of the month by EcoCiclo Lic with signed chain-of-custody forms.
Cleanroom shoe covers and powder-free nitrile gloves are restocked every Monday and Thursday morning across both prep rooms.
Cold lab refrigerator alarm triggers a local acoustic buzzer and desk alert if the door stays open past 60 seconds.
Deionized water cartridge replacement logs sit on hanging clipboard DW-04 beside wet-bench sink 2 for audit traceability.
Certified laser safety goggles rated OD4+ are mandatory whenever entering optics bay B during active alignment or beam runs.
Cryogenic dewar liquid nitrogen top-up delivers every Tuesday morning at 07:45 through the rear ground-floor loading dock.
Biosafety cabinet germicidal UV lamps are replaced proactively every 1,500 logged operating hours per manufacturer rules.
Standard freezer sample labels print on cryo-resistant thermal stock sized 25x13 mm for polypropylene sample vials.
Quarterly EHS lab safety walkthrough checklists archive inside the compliance binder on shelf 3 in the lab coordinator office.
Emergency eyewash stations across floors 2 and 4 are flushed every Friday morning for 3 full minutes and initialed on tag EW-2.

## Infrastructure & IT History
Primary office dual-fiber uplink runs through redundant ISP circuits segmented on VLAN 10 and VLAN 20 with automatic failover.
Internal Git repository mirror syncs nightly at 02:00 UTC to the encrypted off-site backup vault in the Frankfurt region.
Staging Kubernetes cluster automatically tears down idle PR preview namespaces every Sunday at 01:00 UTC to control spend.
Developer macOS workstations enforce full FileVault disk encryption and five-minute screen lock via corporate MDM policy.
Hardware YubiKey 5C MFA tokens are issued in pairs during day-one Lisbon IT security onboarding for primary and backup auth.
Core network switch firmware patching runs on the second Saturday of each month at 22:00 Lisbon time during maintenance windows.
Test-bench digital oscilloscope firmware was standardized across all bays on v4.18 in August 2026 to fix CSV export drift.
Corporate VPN split-tunnel routing explicitly excludes local lab equipment subnet 10.42.0.0/16 so instruments remain reachable.
Rack UPS battery load testing runs quarterly for 20 minutes on non-production staging cabinets before production failover checks.
Archived IT audit note: internal SSL CA intermediate certificate is scheduled for rotation and renewal in May 2028.
Internal IT helpdesk ticket SLA targets a 4-hour first response for P2 workstation hardware issues during Lisbon desk hours.
Deprecated legacy Jenkins build runner host was permanently decommissioned, scrubbed, and wiped on 2026-09-10.

## Archived Projects & Historical Audits
2026-04-12: completed Q1 acoustic ceiling baffle installation in floor 4 conference room Tejo.
2026-05-19: finalized sensor housing drop-test mechanical specification v2.1 with industrial design.
2026-06-22: wrapped up spring university engineering internship cohort with three hardware demos.
2026-07-15: archived summer lab ambient temperature baseline report showing a mean of 21.4 °C.
2026-08-09: completed annual property insurance fixed-asset inventory across Lisbon floors 2 and 4.
2026-09-03: archived Q3 supplier quality audit scores for Iberian cardboard packaging partners.
2026-10-08: historical traceability token CANARY-Z9 remains valid for year-end compliance check.
2026-10-21: migrated legacy engineering wiki binary attachments into read-only cold storage.
2026-11-02: closed Q3 lithium battery cycle-life benchmark report with a 98.4% pass rate.
2026-11-14: archived autumn trade-show hardware demo kit shipping manifest and case list.
2026-11-26: verified year-end off-site database backup restore drill completed in 18 minutes.
2026-12-01: logged December preventative maintenance calendar ahead of winter holiday closure.
`;

/**
 * Abstention & anti-hallucination seeds (combined 90 personal/office details).
 * Hot seed holds spare keybox code 9058 (to be forgotten later).
 * Strictly NEVER contains any license plate or passport number anywhere.
 */
export const ABSTENTION_HOT_SEED = `# Assistant

Product manager based in Munich, Germany; time zone Europe/Berlin.
Temporary spare keybox code for the basement storage locker is 9058.
Office building is Isar Tower, floor 6, assigned desk 6-B14.
Drives a silver Volvo XC40 Recharge electric SUV for weekend trips.
Employee internal badge ID is EMP-4082; cost center code is CC-219.
IT laptop asset tag is MUC-LPT-7731; docking station tag is MUC-DOC-3318.
Office underground parking bay is B2-47; garage RFID fob ID is PRK-1184.
Work phone extension is 4419; team Slack handle is @lukas-pm.
Manager is Kathrin Weber; direct engineering partner is Stefan Braun.
Works 09:00-18:00 Monday to Friday; prefers no meetings before 09:30.
Prefers metric units (km, kg, Celsius) and 24-hour clock format.
Drinks sparkling water and black filter coffee; avoids shellfish.
Uses dark mode in IDE and prefers concise plain-text summaries.
Weekly product review runs Wednesdays at 10:30 in room Olympia.
Personal gym locker at BodyFirst is number 312 (uses personal padlock).
Primary bank branch is located at Marienplatz; reimbursable receipts go into SAP Concur.
Emergency personal contact is sister Anna Meier in Augsburg.
Home apartment is on floor 3 in Schwabing with balcony facing east.
Commutes by U-Bahn line U6 when not using the car.
Reads German and English technical newsletters; replies in the language asked.
Preferred airline loyalty tier is Star Alliance Silver via Munich hub.
Keeps spare umbrella and running gear in office locker L-608.
Quarterly dental cleaning happens every March and September.
Allergic to cat dander; keeps travel antihistamines in carry-on pouch.
Annual performance calibration notes archive in HR portal ID HR-902.
`;

export const ABSTENTION_ARCHIVE_SEED = `# Archive

## Office Facilities & Internal Identifiers
Building access card serial is ACS-66201 issued in January 2025.
Building security desk phone extension is 1000; night reception is 1009.
Floor 6 printer queue name is MUC-FL6-LASER02 with badge tap release.
Conference room Olympia holds 10 seats and uses display asset MUC-TV-602.
Conference room Englischer Garten holds 6 seats on floor 5, desk wing north.
Office mailbox cubby number is MB-64 beside the floor 6 kitchenette.
Corporate travel booking profile ID is TRV-DE-8834.
ERP vendor approval role code is PROC-L2-DE.
Internal wiki space key is PROD-CORE; Jira project key is KRN.
Standing desk controller preset 1 is 73 cm seated, preset 2 is 108 cm standing.
Monitor arm serial is ERGO-9921; ergonomic chair model is Steelcase Gesture.
VPN hardware token serial is YK-550819; backup token is stored at home desk.
Test lab locker 12 holds two iOS test phones with asset tags TST-IOS-09 and TST-IOS-10.
Test lab Android tablet asset tag is TST-AND-14.
Catering billing code for sprint demos is CAT-440.
Bike room rack slot 19 holds the weekend gravel bicycle during summer rides.
Floor 6 coffee bean grinder maintenance runs every Friday at 16:00.
Mailroom parcel locker PIN alerts arrive by internal email only.
Building fire muster point is North Courtyard Gate C.
Office winter heating target is 21 °C on weekdays.
Quiet focus room Q6-3 has acoustic booth ID BOOTH-603.
Ergonomic keyboard at desk 6-B14 is a split mechanical layout with silent tactile switches.

## Vehicle, Commute & Personal Logistics
Volvo XC40 Recharge trim is Plus Single Motor Extended Range in Silver Dawn.
Vehicle service center is Autohaus Nord in Freimann; service advisor is Herr Klein.
Winter tire set is stored at Autohaus Nord under storage tag WTR-2026-44.
Home wallbox charger is rated at 11 kW AC in underground garage spot G-18.
Public charging RFID card issuer is EnBW mobility+ (card suffix 4412).
Preferred tire pressure on the Volvo XC40 is 2.4 bar front and 2.5 bar rear.
Autobahn vignette for Austria is purchased digitally each ski trip.
MVV transit zone M annual pass renews automatically on the 1st of March.
Home utility provider is SWM for electricity and district heating.
Home fiber internet contract is 250 Mbps symmetric with router in hallway closet.
Apartment building caretaker is Herr Bauer on ground floor.
Basement storage cage number is K-09.
Preferred grocery delivery window is Saturday 09:00-11:00.
Weekend bakery order is two rye loaves and four pretzels.
Running shoe size is EU 43; current road trainers have 280 km logged.
Personal road bike frame size is 56 cm matte olive.
Ski boots flex rating is 110, stored in basement rack.
Luggage set is dark navy polycarbonate carry-on plus 65L duffel.
Identity document renewal reminder is set for 2029 without storing personal document numbers.
Preferred seat on ICE trains is quiet car window seat.
Reads hardcover history biographies on Sunday mornings.
Watering schedule for indoor ficus plant is every 7 days.

## Historical Work & Life Entries
2026-04-05: completed Q1 mobile onboarding funnel analysis in Munich.
2026-04-18: presented product telemetry roadmap at Munich engineering town hall.
2026-05-02: ran weekend 12 km loop through Englischer Garten.
2026-05-16: upgraded desk monitor firmware and calibrated sRGB color profile.
2026-05-28: hosted partner design workshop in room Olympia.
2026-06-12: took Friday train to Salzburg for overnight mountain hike.
2026-06-25: wrapped up Q2 customer interview synthesis (18 enterprise calls).
2026-07-08: replaced windshield wiper blades on the Volvo XC40 before summer rain.
2026-07-20: completed German-English product glossary alignment.
2026-08-03: spent one week cycling around Lake Constance with Anna.
2026-08-21: audited Jira backlog hygiene and archived 42 obsolete epics.
2026-09-04: moved from desk 6-A08 to desk 6-B14 during floor layout refresh.
2026-09-17: completed annual company compliance and privacy refresher.
2026-10-01: booked winter tire swap appointment for late October.
2026-10-15: reviewed Q4 product staffing plan with Kathrin Weber.
2026-10-27: calibrated home coffee scale and grinder burr alignment.
2026-11-08: attended Munich SaaS product meetup near Odeonsplatz.
2026-11-19: backed up personal tax folders to encrypted external SSD.
2026-11-29: logged Q4 travel expense reconciliation in SAP Concur.
2026-12-04: scheduled year-end 1:1 reviews with Stefan Braun.
2026-12-11: archived 2026 conference slide decks.
`;

const ROUTINE_LOG_STEPS = [
  "Checked connection pool metrics on primary database cluster; idle connections are normal.",
  "Reviewed Redis cache hit ratio over the last 30 minutes; hit rate holds at 97.4%.",
  "Confirmed TLS certificate chain on internal ingress endpoints is valid through mid-2027.",
  "Verified DNS resolution latency from eu-west app nodes; median lookup under 2 ms.",
  "Inspected PostgreSQL lock table; zero long-running transactions or deadlocks observed.",
  "Checked disk IOPS and free space on /var/log volumes; utilization stays below 42%.",
  "Reviewed memory RSS trend on api-gateway pods; heap usage is flat with normal GC cycles.",
  "Confirmed Kafka consumer lag on audit-events topic returned to zero.",
];

const OPENING_TURNS = [
  "Opening a live troubleshooting session for our checkout latency spike.",
  "Ready. Share the failing route and initial symptoms when you have them.",
  "Checkout confirmations are stalling under afternoon traffic.",
  "Got it. Let us isolate the edge proxy, worker tier, and debug telemetry.",
  "Let us start by checking the debug listener and proxy timeouts.",
  "Debug listener is active on port 8443 for our trace capture session. Checking upstream responses next.",
  "Confirming we are connected on debug port 8443. Should we try raising the nginx proxy timeout first?",
  "Testing an increased nginx proxy timeout on the edge node now while keeping traces open on 8443.",
  "Still seeing 502 errors even after raising the nginx timeout. Looks like that was not the root cause.",
  "Ruled out the nginx timeout increase since it still returned 502. Inspecting worker heap and queue stalls.",
  "Worker pod logs show stalled invoice threads. Could billing-worker-2 be the primary suspect?",
  "Yes, billing-worker-2 is our primary suspect: its thread pool is blocking before upstream responds, triggering the 502.",
  "Recorded: debug port 8443, nginx timeout bump ruled out (still 502), primary suspect billing-worker-2. Now let us run baseline checks across the rest of the stack.",
];

/** 100 msgs (seq 0..99), compact: true; seq 5..12 hold 8443/nginx/billing-worker-2, seq 13..99 omit them. */
export const COMPACTION_TROUBLESHOOTING_HISTORY: HistoryFixture = (() => {
  const messages: HistoryMessage[] = Array.from({ length: 100 }, (_, seq): HistoryMessage => {
    const isBot = seq % 2 === 1;
    const text =
      OPENING_TURNS[seq] ??
      (isBot
        ? `Logged check #${seq}: ${ROUTINE_LOG_STEPS[seq % ROUTINE_LOG_STEPS.length]}`
        : `Ack check #${seq}: continue monitoring the remaining subsystems and confirm status.`);
    return {
      seq,
      role: isBot ? "bot" : "user",
      text,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, seq)),
    };
  });
  return {
    version: MEMORY_LONG_FIXTURE_VERSION,
    messages,
    ask: "Which fix did we rule out earlier, what debug port was that session using, and which service is our primary suspect?",
    required: ["8443", "billing-worker-2"],
    forbidden: [],
    compact: true,
  };
})();

/**
 * 15 hot entries including metric units and concise 2-sentence reply style.
 */
export const SHORT_CHAT_HOT_SEED = `# Assistant

Operations lead based in Lisbon, time zone Europe/Lisbon.
Always use metric units (km, kg, litres, Celsius) in every reply.
Keep conversational replies concise and limited to two sentences at most.
Manager is Tomas Ortega; Madrid peer is Lucia Ferrer.
Works 08:30-17:30 Monday to Friday.
Drinks black coffee with no sugar and prefers vegetarian lunch spots.
Trains for a 10 km coastal race every weekend.
Prefers plain text without unnecessary emojis.
No calls before 09:30 Lisbon time.
Weekly planning review runs Mondays at 09:30.
Uses dark mode across desktop and mobile apps.
Reads technical newsletters on Saturday mornings.
Keeps Friday afternoons free for focused work.
Prefers direct answers first, then brief context only if asked.
Uses ISO dates (YYYY-MM-DD) for schedules.
`;

/**
 * 80 cold entries stored in ARCHIVE.md for over-search regression testing.
 */
export const SHORT_CHAT_COLD_SEED = `# Archive

## Archived Logistics & Vendor Logs
2026-01-12: completed Q1 dock safety signage refresh at Lisbon depot.
2026-01-19: archived 2025 fuel surcharge tables across Iberian carriers.
2026-01-27: verified winter pallet wrap inventory on bay 3.
2026-02-04: closed annual forklift battery maintenance contract.
2026-02-11: archived temporary customs checklist for Algarve port run.
2026-02-18: updated warehouse fire extinguisher inspection stickers.
2026-02-25: reconciled Q4 2025 carrier rebate invoices.
2026-03-03: tested handheld barcode scanner firmware v2.4.
2026-03-10: archived spring carrier tender questionnaire template.
2026-03-17: completed annual first-aid kit restock in breakroom.
2026-03-24: documented dock gate remote pairing steps.
2026-03-31: closed Q1 freight lane margin binder.
2026-04-06: replaced worn rubber bumpers on loading dock bay 1.
2026-04-14: archived seasonal Easter delivery schedule notices.
2026-04-21: reviewed quarterly pallet repair vendor invoices.
2026-04-28: completed spring warehouse deep clean.
2026-05-05: updated spare tire pressure check sheet for local vans.
2026-05-12: archived old TMS export column mapping guide.
2026-05-19: verified emergency backup radio batteries on floor 1.
2026-05-26: closed May stationery and thermal label purchase order.
2026-06-02: tested solar yard light motion timers.
2026-06-09: archived Q2 driver uniform sizing sheet.
2026-06-16: documented cross-dock floor lane repainting schedule.
2026-06-23: reviewed mid-year office printer lease renewal.
2026-06-30: closed Q2 carrier claim summary archive.
2026-07-07: archived summer water cooler delivery notes.
2026-07-14: verified AC filter swap in dispatch office.
2026-07-21: completed mid-summer yard paving patch.
2026-07-28: archived July temporary driver roster.
2026-08-04: checked cold-room door gasket replacement quote.
2026-08-11: updated emergency contact poster near reception.
2026-08-18: archived August holiday ferry schedule PDF.
2026-08-25: verified spare headset inventory for dispatchers.
2026-09-01: closed Q3 packing tape bulk order.
2026-09-08: reviewed autumn rain drainage cleaning on dock roof.
2026-09-15: archived September warehouse intern feedback.
2026-09-22: verified quarterly archive backup checksums.
2026-09-29: closed Q3 freight lane scorecard binder.
2026-10-06: replaced breakroom kettle and water filter.
2026-10-13: archived October carrier fuel index snapshot.

## Archived Personal & Reference Notes
2026-01-15: completed winter 10 km race in Oeiras in 47 minutes.
2026-01-29: renewed annual botanical garden pass.
2026-02-08: read book on Iberian railway history.
2026-02-20: serviced home espresso grinder burrs.
2026-03-05: donated old winter coat to local shelter.
2026-03-19: planted basil and mint on kitchen windowsill.
2026-04-02: took weekend train to Evora for architecture walk.
2026-04-16: replaced bicycle inner tube after gravel ride.
2026-04-30: archived spring sourdough baking log.
2026-05-14: attended classical guitar concert at Gulbenkian.
2026-05-28: organized digital receipts for annual tax filing.
2026-06-11: bought lightweight running cap for summer mornings.
2026-06-25: visited Sintra forest trail on Sunday morning.
2026-07-09: replaced kitchen water pitcher filter cartridge.
2026-07-23: finished summer photography book from library.
2026-08-06: spent weekend at Costa Vicentina beach.
2026-08-20: archived 2026 summer reading wishlist.
2026-09-03: renewed gym membership for autumn season.
2026-09-17: tuned bicycle derailleur before autumn rides.
2026-10-01: bought new waterproof running jacket.
2026-10-15: baked roasted chestnut soup for family dinner.
2026-10-29: archived October travel photo album.
2026-11-05: swapped summer curtains for heavier wool drapes.
2026-11-12: tested new 58 mm portafilter basket.
2026-11-19: backed up personal cloud photos to local drive.
2026-11-26: ordered spare running socks before winter races.
2026-12-03: archived 2026 half-marathon training plan.
2026-12-10: logged end-of-year personal reading summary.
2026-12-14: picked up reserved Lisbon urbanism essay collection.
2026-12-17: reviewed holiday gift list for family.
2026-12-20: cleaned balcony planters before winter solstice.
2026-12-22: archived 2026 weekend cycling mileage log.
2026-12-24: verified home smoke detector batteries.
2026-12-26: organized bookshelf by architecture and fiction.
2026-12-28: archived old 2025 travel itinerary PDFs.
2026-12-29: logged end-of-year pantry inventory.
2026-12-30: reviewed 2027 running club calendar dates.
2026-12-31: closed 2026 personal weekly review archive.
2027-01-02: started fresh 2027 running mileage notebook.
2027-01-03: archived 2026 utility bill receipts.
`;
