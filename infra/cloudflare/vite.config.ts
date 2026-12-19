import { defineConfig } from "vite"
import { cloudflare } from "@cloudflare/vite-plugin"

// Keep the existing browser application independently buildable.
export default defineConfig({ publicDir: "../../web/dist", plugins: [cloudflare()] })
