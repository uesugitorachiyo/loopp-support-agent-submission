import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)), envDir: false,
  plugins: [react()],
  server: { host: "127.0.0.1", port: 8820, strictPort: true,
    fs: { strict: true, allow: [fileURLToPath(new URL("../../", import.meta.url))], deny: ["**/private/**", "**/.git/**", "**/.env*", "**/.dev.vars*"] },
    watch: { ignored: ["**/private/**", "**/dist/**", "**/.wrangler/**"] }
  }
});
