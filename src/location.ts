import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const here = dirname(self);
const bundled = self.endsWith(".js");

export const CLI_ENTRY = bundled ? self : join(here, "cli", "main.ts");
export const WEB_DIR = bundled ? join(here, "web") : join(here, "..", "web", "dist");
