import { afterEach, describe, expect, it } from "vitest";
import {
  getRunningWebServer,
  startWebServer,
  stopWebServer,
} from "../index.js";

afterEach(async () => {
  await stopWebServer();
});

describe("on-demand web server", () => {
  it("stays off until explicitly started and reuses one runtime", async () => {
    expect(getRunningWebServer()).toBeNull();

    const first = await startWebServer({
      port: 0,
      repo: "org/project",
      openBrowser: false,
    });
    const second = await startWebServer({
      repo: "org/project",
      openBrowser: false,
    });

    expect(second).toBe(first);
    expect(first.url).toMatch(/^http:\/\/localhost:\d+$/);
    expect(first.repo).toBe("org/project");
    expect(getRunningWebServer()).toBe(first);

    const response = await fetch(first.url);
    expect(response.status).toBe(200);
  });

  it("can be stopped idempotently", async () => {
    await startWebServer({
      port: 0,
      repo: "org/project",
      openBrowser: false,
    });

    await expect(stopWebServer()).resolves.toBe(true);
    await expect(stopWebServer()).resolves.toBe(false);
    expect(getRunningWebServer()).toBeNull();
  });
});
