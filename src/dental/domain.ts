import defaults from "../../fixtures/dental/clinic_config.json" with { type: "json" };
import people from "../../fixtures/dental/patients.json" with { type: "json" };
import schedule from "../../fixtures/dental/schedule.json" with { type: "json" };

export { defaults, people, schedule };
export type Rules = Omit<typeof defaults, "calendar"> & {
  calendar: Omit<typeof defaults.calendar, "configured_closures"> & { configured_closures: string[] };
};
export type Blocks = typeof schedule.resource_blocks;
export type Account = {
  patient: (typeof people.patients)[number];
  membership?: (typeof people.memberships)[number];
  contract?: (typeof people.contracts)[number];
};
export type Search = {
  service_id: string; date_from: string; date_to: string; limit: number;
  viewerZone?: string;
  time_preferences?: { not_before: string; not_after: string };
};
export type Slot = {
  service_id: string; pair_id: string; hygienist_id: string; chair_id: string;
  starts_at_local: string; ends_at_local: string; starts_at_utc: string; ends_at_utc: string;
};
export class DentalError extends Error {
  code: string;
  details?: unknown;
  constructor(code: string, details?: unknown) {
    super(code); this.code = code; this.details = details;
  }
}
export function requireDental(condition: unknown, code: string, details?: unknown): asserts condition {
  if (!condition) throw new DentalError(code, details);
}
const formatters = new Map<string, Intl.DateTimeFormat>();
function localParts(date: Date, tz: string) {
  let fmt = formatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {timeZone:tz, year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", hourCycle:"h23", timeZoneName:"longOffset"});
    formatters.set(tz, fmt);
  }
  return Object.fromEntries(fmt.formatToParts(date).map(p => [p.type, p.value]));
}
export function localStamp(date: Date, tz: string) {
  const p = localParts(date,tz);
  return p.year+"-"+p.month+"-"+p.day+"T"+p.hour+":"+p.minute+":00"+(p.timeZoneName.slice(3) || "+00:00");
}
export function iso(date: Date) { return date.toISOString().replace(".000Z","Z"); }
export function addDays(date: string, days: number) {
  return new Date(Date.parse(date+"T00:00:00Z")+days*86400000).toISOString().slice(0,10);
}
export function validDate(date: string) {
  return /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date+"T00:00:00Z")) && addDays(date,0)===date;
}
export function clinicOpenOn(date: string, calendar: Rules["calendar"]) {
  const weekday = new Date(date + "T12:00:00Z").getUTCDay() || 7;
  return calendar.local_open_intervals.length > 0
    && calendar.open_iso_weekdays.includes(weekday)
    && !calendar.configured_closures.includes(date);
}
function minuteOfDay(time: string) { return Number(time.slice(0,2))*60 + Number(time.slice(3)); }
function instant(day: string, minute: number, tz: string) {
  const wall = day+"T"+String(Math.floor(minute/60)).padStart(2,"0")+":"+String(minute%60).padStart(2,"0")+":00";
  const offset = localStamp(new Date(day+"T12:00:00Z"),tz).slice(-6);
  const value = new Date(wall+offset);
  requireDental(localStamp(value,tz).slice(0,19)===wall,"INVALID_LOCAL_TIME");
  return value;
}
export function verifyAccount(account: Account, rules: Rules, now: Date) {
  const {patient, membership:m, contract:c} = account;
  const t = now.getTime();
  requireDental(t>=Date.parse(rules.rules_effective_at) && (!rules.rules_effective_until_exclusive || t<Date.parse(rules.rules_effective_until_exclusive)), "RULES_CHANGED");
  const compat = rules.contract_compatibility;
  const unresolved = "CONTRACT_STATE_UNRESOLVED";
  requireDental(m && c && patient.clinic_id===rules.clinic.clinic_id && m.clinic_id===patient.clinic_id && c.clinic_id===patient.clinic_id
    && m.patient_id===patient.patient_id && c.patient_id===patient.patient_id && m.membership_id===patient.membership_id && m.contract_id===c.contract_id
    && c.plan_id===m.declared_tier && c.agreement_state==="accepted" && Date.parse(c.agreement_accepted_at)<=t
    && c.applies_current_compatible_scheduling_rules && c.rules_reference_role==="accepted_agreement_snapshot"
    && compat.active_rules_id===rules.rules_id && compat.active_rules_version===rules.rules_version && compat.same_rules_id_required
    && compat.change_scope.length>0 && c.rules_id===rules.rules_id && compat.accepted_contract_snapshot_versions.includes(c.rules_version)
    && m.valid_from===c.membership_valid_from && m.valid_until_exclusive===c.membership_valid_until_exclusive, unresolved);
  let plan: "general"|"care_member"="general";
  let resolution="NOT_ENROLLED_GENERAL";
  if (m.declared_tier==="care_member") {
    requireDental(m.valid_from && m.valid_until_exclusive && Date.parse(m.valid_from)<=t && Date.parse(m.valid_from)<Date.parse(m.valid_until_exclusive),unresolved);
    const active = t<Date.parse(m.valid_until_exclusive);
    requireDental(m.declared_status==="active" || (!active && m.declared_status==="expired"),unresolved);
    plan = active ? "care_member" : "general";
    resolution = active ? "ACTIVE_CONSISTENT_MEMBERSHIP" : "MEMBERSHIP_EXPIRED_GENERAL_FALLBACK";
  } else {
    requireDental(m.declared_tier==="general" && m.declared_status==="not_enrolled" && !m.valid_from && !m.valid_until_exclusive,unresolved);
  }
  const today = localStamp(now,rules.clinic.timezone).slice(0,10);
  return {...patient, membership:{membership_id:m.membership_id, declared_tier:m.declared_tier,effective_plan:plan,resolution,valid_until_exclusive:m.valid_until_exclusive},
    contract:c, rules_id:rules.rules_id, rules_version:rules.rules_version, booking_window:{earliest_local_date:addDays(today,rules.calendar.earliest_booking_local_day_offset),
      latest_local_date_inclusive:addDays(today,rules.plans[plan].horizon_local_calendar_days),timezone:rules.clinic.timezone}};
}
export type Verified = ReturnType<typeof verifyAccount>;
export function eligible(v: Verified) {
  requireDental(v.registration_status==="existing" && v.adult_registration && v.eligible_for_routine_cleaning,"PATIENT_NOT_ELIGIBLE");
}
export function* slots(query: Search, v: Verified, r: Rules, blocks: Blocks): Generator<Slot> {
  eligible(v);
  const service = r.services.find(s=>s.service_id===query.service_id);
  requireDental(service && Number.isInteger(query.limit) && query.limit>=1 && query.limit<=r.search.maximum_result_count && validDate(query.date_from) && validDate(query.date_to) && query.date_from<=query.date_to,"INVALID_ARGUMENT");
  const pref=query.time_preferences;
  requireDental(!pref || ([pref.not_before,pref.not_after].every(x=>/^([01]\d|2[0-3]):[0-5]\d$/.test(x)) && pref.not_before<=pref.not_after),"INVALID_ARGUMENT");
  const window=v.booking_window;
  const viewer=query.viewerZone;
  const shifted=!!viewer && viewer!==r.clinic.timezone;
  const lower=shifted ? addDays(query.date_from,-2) : query.date_from;
  const upper=shifted ? addDays(query.date_to,2) : query.date_to;
  const first=lower<window.earliest_local_date ? window.earliest_local_date : lower;
  const last=upper>window.latest_local_date_inclusive ? window.latest_local_date_inclusive : upper;
  requireDental(first<=last,"DATE_OUTSIDE_WINDOW",window);
  requireDental(shifted || query.date_from>=window.earliest_local_date && query.date_to<=window.latest_local_date_inclusive,"DATE_OUTSIDE_WINDOW",window);
  const pairs=r.resource_pairs.filter(p=>p.enabled).sort((a,b)=>a.pair_id.localeCompare(b.pair_id));
  const tz=r.clinic.timezone;
  for (let d=first;d<=last;d=addDays(d,1)) {
    if (!clinicOpenOn(d,r.calendar)) continue;
    for (const interval of r.calendar.local_open_intervals) {
      const grid=r.calendar.start_grid_minutes;
      const first=Math.ceil(minuteOfDay(interval.start)/grid)*grid;
      for (let minute=first;minute+service.occupancy_minutes<=minuteOfDay(interval.end);minute+=grid) {
        if (!shifted && pref && (minute<minuteOfDay(pref.not_before) || minute>minuteOfDay(pref.not_after))) continue;
        const start=instant(d,minute,tz), end=new Date(+start+service.occupancy_minutes*60000);
        if (shifted) {
          const stamp=localStamp(start,viewer);
          const day=stamp.slice(0,10), time=stamp.slice(11,16);
          if(day<query.date_from || day>query.date_to || pref && (time<pref.not_before || time>pref.not_after)) continue;
        }
        for (const pair of pairs) {
          if (blocks.some(b=>((b.resource_type==="chair" && b.resource_id===pair.chair_id) || (b.resource_type==="hygienist" && b.resource_id===pair.hygienist_id)) && Date.parse(b.starts_at)<+end && Date.parse(b.ends_at)>+start)) continue;
          yield {service_id:service.service_id,pair_id:pair.pair_id,chair_id:pair.chair_id,hygienist_id:pair.hygienist_id,
            starts_at_local:localStamp(start,tz),ends_at_local:localStamp(end,tz),starts_at_utc:iso(start),ends_at_utc:iso(end)};
        }
      }
    }
  }
}
export function cells(slot: Slot, patientId: string, cellMinutes: number) {
  const result: [string,string,string][]=[];
  for (let t=Date.parse(slot.starts_at_utc);t<Date.parse(slot.ends_at_utc);t+=cellMinutes*60000) {
    const time=iso(new Date(t));
    result.push(["patient",patientId,time],["hygienist",slot.hygienist_id,time],["chair",slot.chair_id,time]);
  }
  return result;
}

