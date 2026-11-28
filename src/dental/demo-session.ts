import { authenticatedSession, sessionPayload, signature } from "../auth.ts";
import { people } from "./domain.ts";
import { clinic, ensureSchema, type DentalDB } from "./store-schema.ts";

const cookieName = "loopp_demo_patient";
const prefix = "pat_browser_demo_";

export async function demoPatient(request: Request, secret: string) {
    const browser = await authenticatedSession(request, secret, cookieName);
    return browser ? prefix + browser.id : undefined;
}

export async function demoPatientCookie(request: Request, secret: string, db: DentalDB) {
    const previous = await authenticatedSession(request, secret, cookieName);
    const browserId = previous?.id ?? crypto.randomUUID();
    const patientId = prefix + browserId;
    await ensureSchema(db);
    await db.prepare(`INSERT INTO dental_accounts (clinic_id,patient_id,data)
        SELECT clinic_id,?,json_set(data,'$.patient.patient_id',?,'$.membership.patient_id',?,'$.contract.patient_id',?)
        FROM dental_accounts WHERE clinic_id=? AND patient_id=?
        ON CONFLICT(clinic_id,patient_id) DO NOTHING`).bind(patientId,patientId,patientId,patientId,clinic,people.demo_actor_selection.default_patient_id).run();
    const maxAge = 7 * 86400;
    const expiry = String(Date.now() + maxAge * 1000);
    const token = `${browserId}.${expiry}.${await signature(sessionPayload(browserId,expiry,cookieName),secret)}`;
    return `${cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${new URL(request.url).protocol==="https:"?"; Secure":""}`;
}
