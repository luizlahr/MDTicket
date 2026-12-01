import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { resolveRoot } from "../src/core/root.ts";
import { startServer } from "../src/server/server.ts";
import { demoDir, seedDemo } from "./demo.ts";

const root = process.env["MDTICKET_ROOT"] ? await resolveRoot(process.cwd()) : await seedDemo(await demoDir());
const api = await startServer({ root, port: 0 });
const vite = await createServer({
  configFile: fileURLToPath(new URL("../web/vite.config.ts", import.meta.url)),
  server: { proxy: { "/api": { target: api.url, changeOrigin: true } } },
});
await vite.listen();
vite.printUrls();
process.stdout.write(`  API:     ${api.url} for ${root}\n`);
