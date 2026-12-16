import { test, expect } from "@playwright/test";
import { createServer, preview } from "vite";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Exercise Vite's actual document and SPA fallback middleware (including the
// fragment, which is handled by the browser and never arrives at the server).
for (const kind of ["dev", "preview"]) {
  test(`old ${kind} links open the complete review, with the correct page and viewport`, async ({ page }) => {
    const directory = await mkdtemp(join(tmpdir(), "erp-legacy-front-"));
    let server;
    try {
      await writeFile(join(directory, "index.html"), "<title>Old root workbench</title>");
      const local = { host: "127.0.0.1", port: 0, strictPort: true, open: false };
      server = kind === "dev"
        ? await createServer({ server: { ...local, hmr: false, warmup: { clientFiles: [] } }, logLevel: "error" })
        : await preview({ preview: local, build: { outDir: directory }, logLevel: "error" });
      if (kind === "dev") await server.listen();
      const root = `http://127.0.0.1:${server.httpServer.address().port}`;
      for (const path of ["/index.html", "/archived/old-link"]) {
        await page.goto(`${root}${path}?erpViewport=mobile&erpRelease=stale&filter=red#material-receiving`);
        await expect(page.locator(".pc-business-tree")).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("data-erp-app-id", "bagwin-complete-review-4174");
        await expect(page.locator("html")).toHaveAttribute("data-erp-runtime-family", "desktop");
        const url = new URL(page.url());
        expect(url.origin).toBe("http://127.0.0.1:4174");
        expect(url.hash).toBe("#material-receiving");
        expect(url.searchParams.get("filter")).toBe("red");
        expect(url.searchParams.get("erpViewport")).toBe("desktop");
        expect(url.searchParams.get("erpRelease")).not.toBe("stale");
      }
    } finally {
      await server?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
