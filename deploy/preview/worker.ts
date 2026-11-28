import app, { MyVoiceAgent as BaseVoiceAgent } from "../../src/server.ts";
import clinicConfig from "../../fixtures/dental/clinic_config.json" with { type: "json" };
import { session } from "../../src/auth.ts";
import { calendarResetMode, privateCalendar, resetDemoPatient } from "../../src/dental/calendar.ts";
import { people } from "../../src/dental/domain.ts";
import { demoPatient } from "../../src/dental/demo-session.ts";
import { timingSafeEqual } from "node:crypto";

type Env = Parameters<typeof app.fetch>[1] & { ASSETS: Fetcher; DEMO_RESET_CODE?: string; DENTAL_PREVIEW_CLOCK?: string; DENTAL_LOCAL_REHEARSAL_RESET?: string };

function clinicNow(env: Env) {
    return env.DENTAL_PREVIEW_CLOCK === "fixture" ? new Date(clinicConfig.clock.fixture_now) : new Date();
}

export class MyVoiceAgent extends BaseVoiceAgent {
    protected get recordingVoiceTiming() { return true; }
    protected dentalNow() { return clinicNow(this.env as Env); }
}

const login = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Loopp private preview</title>
<main><h1>Loopp private preview</h1><form><label>Access code <input name="code" type="password" autocomplete="current-password" required></label> <button>Sign in</button><p role="status"></p></form></main>
<script nonce="NONCE">document.querySelector("form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  try {
    const result = form.elements.code
      ? await fetch("/api/login", { method: "POST", body: form.elements.code.value.trim() })
      : await fetch("/api/preview-session/new", { method: "POST" });
    const status = form.querySelector("[role=status]");
    if (!result.ok) {
      status.textContent = result.status === 401 ? "The access code was not accepted."
        : result.status === 403 ? "The sign-in request was blocked. Open the demo directly and try again."
        : "The demo sign-in service is unavailable. Try again.";
      return;
    }
    if (!(await fetch("/api/session",{cache:"no-store"})).ok) {
      status.textContent = "Sign-in succeeded, but the browser did not keep the session cookie. Open the demo directly and check this site's cookie settings.";
      return;
    }
    location.replace(new URLSearchParams(location.search).has("operator")?"/?calendar&operator":"/?calendar"+(location.hash==="#availability"?"#availability":""));
  } catch { form.querySelector("[role=status]").textContent = "Could not connect. Try again."; }
});</script></html>`;

const startFresh = login.replaceAll("Loopp private preview","New Loopp conversation")
    .replace('<label>Access code <input name="code" type="password" autocomplete="current-password" required></label> <button>Sign in</button>', '<button>Start new conversation</button>');

function newPreviewSession(request: Request, env: Env) {
    const url=new URL(request.url);
    return app.fetch(new Request(new URL("/api/login",url),{
        method:"POST",headers:{Origin:url.origin,Cookie:request.headers.get("Cookie")??""},body:env.TEST_ACCESS_KEY
    }),env);
}

async function currentDemoPatient(request: Request,env: Env) {
    return env.DENTAL_ISOLATED_DEMO==="true" ? demoPatient(request,env.SESSION_SIGNING_KEY)
        : env.DENTAL_DEMO_PATIENT || people.demo_actor_selection.default_patient_id;
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname === "/api/preview-session/new") {
            if (request.method !== "POST") return new Response("Method not allowed",{status:405});
            if (request.headers.get("Origin") !== url.origin || !await session(request,env.SESSION_SIGNING_KEY) || !await currentDemoPatient(request,env))
                return new Response("Forbidden",{status:403,headers:{"Cache-Control":"no-store"}});
            return newPreviewSession(request,env);
        }
        if (url.pathname === "/api/calendar-preview") return privateCalendar(request, env, clinicNow(env), calendarResetMode(url,env));
        if (url.pathname === "/api/calendar-preview/reset") {
            const mode=calendarResetMode(url,env);
            if (mode==="disabled" || !env.POLICY_DB) return new Response("Not found",{status:404});
            if (request.method !== "POST") return new Response("Method not allowed",{status:405});
            const headers={"Cache-Control":"no-store"};
            if (request.headers.get("Origin")!==url.origin || !await session(request,env.SESSION_SIGNING_KEY))
                return new Response("Forbidden",{status:403,headers});
            const patient=await currentDemoPatient(request,env);
            if (!patient) return new Response("Forbidden",{status:403,headers});
            if (Number(request.headers.get("Content-Length"))>128) return new Response("Too large",{status:413,headers});
            if (mode==="operator") {
                const supplied=new Uint8Array(await request.arrayBuffer());
                const expected=new TextEncoder().encode(env.DEMO_RESET_CODE);
                if (supplied.length!==expected.length || !timingSafeEqual(supplied,expected))
                    return new Response("Forbidden",{status:403,headers});
            }
            const next=await newPreviewSession(request,env);
            if (!next.ok || !next.headers.has("Set-Cookie")) return new Response("Reset unavailable",{status:503,headers});
            await resetDemoPatient(env.POLICY_DB.withSession("first-primary"),patient);
            return next;
        }
        if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/agents/")) return app.fetch(request, env);
        if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", {status:405});
        const signedIn=await session(request, env.SESSION_SIGNING_KEY) && await currentDemoPatient(request,env);
        if (!signedIn || url.pathname === "/" && url.searchParams.has("new-conversation")) {
            if (url.pathname !== "/") return new Response("Unauthorized", {status:401, headers:{"Cache-Control":"no-store"}});
            const nonce = crypto.randomUUID();
            return new Response(request.method === "HEAD" ? null : (signedIn?startFresh:login).replace("NONCE", nonce), {
                headers: {"Content-Type":"text/html; charset=utf-8", "Cache-Control":"no-store",
                    "Content-Security-Policy":`default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'`,
                    "Referrer-Policy":"no-referrer"}
            });
        }
        if (url.pathname === "/" && !url.searchParams.has("calendar")) {
            url.searchParams.set("calendar", "");
            return new Response(null,{status:302,headers:{Location:url.toString(),"Cache-Control":"private, no-store"}});
        }
        const asset = await env.ASSETS.fetch(request);
        const headers = new Headers(asset.headers);
        headers.set("Cache-Control","private, no-store");
        return new Response(asset.body, {status:asset.status, statusText:asset.statusText, headers});
    }
} satisfies ExportedHandler<Env>;
