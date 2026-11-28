import type { Plugin } from "vite";
import { readFileSync, appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

export function fixtures(): Plugin {
  return {
    name: "loopp-local-synthetic-fixtures",
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        if (!request.url?.startsWith("/__test/")) return next();
        if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress ?? "")) { response.writeHead(403).end(); return; }
        if (request.method === "POST" && request.headers.origin !== process.env.LOOPP_TEST_UPSTREAM) { response.writeHead(403).end(); return; }
        const path = request.url;
        if (path === "/__test/resume" && request.method === "POST") {
          try {
            const cookie = readFileSync(resolve(process.env.LOOPP_TEST_RESUME_FILE ?? "private/day3-browser-resume-cookie.local"), "utf8").trim();
            response.setHeader("Set-Cookie", cookie + "; HttpOnly; SameSite=Strict; Path=/; Max-Age=900");
            response.writeHead(204).end();
          } catch { response.writeHead(404).end(); }
          return;
        }
        if (path === "/__test/login" && request.method === "POST") {
          const origin = process.env.LOOPP_TEST_UPSTREAM;
          if (!origin) { response.writeHead(404).end(); return; }
          const reply = await fetch(origin + "/api/login", { method: "POST", headers: { Origin: origin }, body: process.env.LOOPP_TEST_KEY });
          response.setHeader("Set-Cookie", reply.headers.get("set-cookie")!.replace("; Secure", ""));
          response.writeHead(reply.status).end(await reply.text()); return;
        }
        if (/^\/__test\/audio\/(recall|remember|interrupt|silence|tool|day3-account|day3-annual|react-shorten|integrated-annual)$/.test(path)) {
          try {
            const name=path.split("/").at(-1)!;
            const mp3=name==="integrated-annual";
            const audio = readFileSync(resolve("private/fixtures", name + (mp3?".mp3":".wav")));
            response.setHeader("Content-Type", mp3?"audio/mpeg":"audio/wav");
            response.end(audio);
          } catch { response.writeHead(404).end(); }
          return;
        }
        if (path === "/__test/evidence" && request.method === "POST") {
          let body = "";
          for await (const chunk of request) { body += chunk; if (body.length > 8000) { response.writeHead(413).end(); return; } }
          mkdirSync("private", { recursive: true });
          appendFileSync("private/browser-events.ndjson", JSON.stringify({ at: new Date().toISOString(), browser: JSON.parse(body) }) + "\n");
          response.writeHead(204).end(); return;
        }
        response.writeHead(404).end();
      });
    }
  };
}
