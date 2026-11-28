import { session } from "../../src/auth.ts";
import { people, slots, verifyAccount, type Account, type Blocks, type Rules, type Slot } from "../../src/dental/domain.ts";
import { appointmentStatements, clinic, ensureSchema, type DentalDB } from "../../src/dental/store-schema.ts";
import { readCalendarSnapshot, resetDemoPatient } from "../../src/dental/calendar.ts";

type CalendarEnv = { POLICY_DB?: D1Database; SESSION_SIGNING_KEY: string; DENTAL_CALENDAR_PREVIEW?: string };
const demoPatient = people.demo_actor_selection.default_patient_id;
const responseHeaders = { "Cache-Control": "no-store" };

async function seedCalendar(db: DentalDB, rules: Rules, blocks: Blocks, verified: ReturnType<typeof verifyAccount>) {
    if (await db.prepare("SELECT 1 FROM dental_appointments WHERE id='appointment_calendar_seed_0'").first()) return;
    const earliest = verified.booking_window.earliest_local_date;
    const first = earliest > "2026-12-07" ? earliest : "2026-12-07";
    const last = verified.booking_window.latest_local_date_inclusive;
    if (first > last) return;
    const slotsByDay = new Map<string,Slot[]>();
    for (const slot of slots({service_id:"routine_cleaning",date_from:first,date_to:last,limit:1},verified,rules,blocks)) {
        const day = slot.starts_at_local.slice(0,10);
        const choices = slotsByDay.get(day) ?? [];
        choices.push(slot);
        slotsByDay.set(day, choices);
    }
    // Fixed seed keeps the scattered example bookings identical after a reset.
    let seed = 18271;
    const random = (length: number) => {
        seed = (Math.imul(seed,1664525)+1013904223) >>> 0;
        return Math.floor(seed / 4294967296 * length);
    };
    const days = [...slotsByDay.values()];
    const statements = [];
    for (let i=0, count=Math.min(8,days.length); i<count; i++) {
        const day = days.splice(random(days.length),1)[0];
        const slot = day[random(day.length)];
        statements.push(...appointmentStatements(db,slot,"calendar_seed_patient_"+i,"seed_calendar_"+i,
            "appointment_calendar_seed_"+i,rules.clinic.timezone,rules.commit.occupancy_cell_minutes));
    }
    if (!statements.length) return;
    try { await db.batch(statements); }
    catch (error) {
        if (!await db.prepare("SELECT 1 FROM dental_appointments WHERE id='appointment_calendar_seed_0'").first()) throw error;
    }
}

export async function calendarPreview(request: Request, env: CalendarEnv, now:Date, newSession: () => Promise<Response>, patient = demoPatient) {
    if (env.DENTAL_CALENDAR_PREVIEW !== "true" || !env.POLICY_DB) return new Response("Not found",{status:404});
    const db = env.POLICY_DB.withSession("first-primary");
    const url = new URL(request.url);
    const signedIn = Boolean(await session(request,env.SESSION_SIGNING_KEY));
    await ensureSchema(db);
    const row = await db.prepare("SELECT r.config,r.blocks,a.data FROM dental_rules r JOIN dental_accounts a USING(clinic_id) WHERE r.clinic_id=? AND a.patient_id=?")
        .bind(clinic,patient).first<{config:string;blocks:string;data:string}>();
    if (!row) return new Response("Demo schedule unavailable",{status:503});
    const rules: Rules = JSON.parse(row.config);
    const blocks: Blocks = JSON.parse(row.blocks);
    const verified = verifyAccount(JSON.parse(row.data) as Account,rules,now);
    await seedCalendar(db,rules,blocks,verified);
    if (request.method === "POST" && url.pathname.endsWith("/reset")) {
        if (!signedIn || request.headers.get("Origin") !== url.origin) return new Response("Forbidden",{status:403});
        const next = await newSession();
        if (!next.ok || !next.headers.has("Set-Cookie")) return new Response("Reset unavailable", {status:503});
        await resetDemoPatient(db, patient);
        return next;
    }
    if (request.method !== "GET" || url.pathname.endsWith("/reset")) return new Response("Method not allowed",{status:405});
    return Response.json(await readCalendarSnapshot(db, rules, blocks, verified, patient, signedIn, signedIn),{headers:responseHeaders});
}
