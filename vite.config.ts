import { defineConfig, type UserConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { fixtures } from "./tests/dev-fixtures";

export default defineConfig((): UserConfig => {
  const upstream = process.env.LOOPP_TEST_UPSTREAM;
  const voiceLab = process.env.LOOPP_VOICE_LAB === "1";
  const proxy = upstream ? {
    target: upstream,
    changeOrigin: true,
    ws: true,
    configure(server: any) {
      const setOrigin = (request: any) => request.setHeader("Origin", upstream);
      server.on("proxyReq", setOrigin);
      server.on("proxyReqWs", setOrigin);
      server.on("proxyRes", (response: any) => {
        const cookies = response.headers["set-cookie"];
        if (cookies) response.headers["set-cookie"] = cookies.map((cookie: string) => cookie.replace("; Secure", ""));
      });
    }
  } : undefined;
  return {
    base: "./",
    environments: {
      client: {
        build: {
          rolldownOptions: {
            input: {
              demo: fileURLToPath(new URL("./index.html", import.meta.url)),
              widget: fileURLToPath(new URL("./src/widget.tsx", import.meta.url))
            },
            output: { entryFileNames: chunk => chunk.name === "widget" ? "widget.js" : "assets/[name]-[hash].js" }
          }
        }
      }
    },
    plugins: upstream ? [react(), fixtures()] : [
      react(),
      cloudflare({ configPath: process.env.LOOPP_REMOTE_CONFIG ?? "wrangler.jsonc",
        ...(voiceLab ? { persistState: { path: ".private/voice-lab/state" } } : {}) }),
      ...(process.env.LOOPP_LOCAL_FIXTURES === "1" ? [fixtures()] : [])
    ],
    server: {
      host: "127.0.0.1", port: voiceLab ? 8799 : 8797, strictPort: true,
      watch: { ignored: ["**/private/**", "**/.private/**", "**/dist/**", "**/.wrangler/**"] },
      proxy: proxy ? { "/api": proxy, "/agents": proxy } : voiceLab ? {
        "^/__voice-local/(stt|reply|tts)$": {
          target: "http://127.0.0.1:8798", changeOrigin: true, proxyTimeout: 50000,
          rewrite: path => path.replace("/__voice-local", ""),
          bypass(request) {
            if (request.method === "POST" && request.headers.host === "127.0.0.1:8799" &&
                request.headers.origin === "http://127.0.0.1:8799") return;
            return false;
          },
          configure(proxy) {
            proxy.on("proxyReq", request => request.removeHeader("Origin"));
          },
        },
      } : undefined,
    },
  };
});
