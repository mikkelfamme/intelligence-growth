import { existsSync } from "node:fs";
import { defineConfig } from "@playwright/test";

const baseURL=process.env.E2E_BASE_URL||"http://127.0.0.1:3031";
const chromium=process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE||(existsSync("/usr/bin/chromium")?"/usr/bin/chromium":undefined);
export default defineConfig({
  testDir:"tests/e2e",
  fullyParallel:false,
  workers:1,
  timeout:65_000,
  expect:{timeout:20_000},
  reporter:[["list"],["json",{outputFile:"test-results/browser.json"}]],
  use:{baseURL,viewport:{width:1440,height:900},actionTimeout:16_000,trace:"retain-on-failure",launchOptions:{executablePath:chromium}},
  webServer:process.env.E2E_EXTERNAL_SERVER==="true"?undefined:{
    command:"bash scripts/browser-server.sh",
    url:baseURL+"/api/health",
    timeout:95_000,
    reuseExistingServer:false,
  },
});
