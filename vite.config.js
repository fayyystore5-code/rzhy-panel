import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Proxy dev: browser hanya kenal /api milik panel sendiri.
// Timeout dibuat panjang (4 menit) supaya request reaction tidak diputus duluan.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": {
        target: "http://localhost:3001",
        changeOrigin: true,
        timeout: 240000,
        proxyTimeout: 240000
      }
    }
  }
});
