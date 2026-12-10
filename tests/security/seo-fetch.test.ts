import { describe, expect, it, vi } from "vitest";
import {
  checkPage, createPinnedLookup, isPublicAddress, parseAllowedUrl, type SeoTransport,
} from "../../src/integrations/seo";

const publicIp = { address: "8.8.8.8", family: 4 };
const url = "https://www.akvarium.example/season";

describe("SEO HTTP boundary", () => {
  it("reads public HTML, title, links and robots separately", async () => {
    const resolve = vi.fn<SeoTransport["resolve"]>().mockResolvedValue([publicIp]);
    const get = vi.fn<SeoTransport["get"]>()
      .mockResolvedValueOnce({ status: 200, headers: { "content-type": "text/html;charset=UTF-8" }, body:
        '<html lang="da"><head><title>Sæsonguide</title><link rel="canonical" href="/season"><meta name="robots" content="noindex, follow"></head>' +
        '<body><h1>Planlæg besøget</h1><p>Praktisk information</p><script>const unused = 1;</script><a href="/vej">Kørselsvejledning</a><a href="https://elsewhere.invalid/">Udenfor</a></body></html>',
      })
      .mockResolvedValueOnce({ status: 200, headers: { "content-type": "text/plain" }, body: "User-agent: Googlebot\nDisallow: /sea\nAllow: /season$\n" });
    const result = await checkPage(url, { transport: { resolve, get } });
    expect(result).toMatchObject({
      httpStatus: 200, canonical: url, title: "Sæsonguide", h1: ["Planlæg besøget"], language: "da",
      noindex: true, htmlReadable: true, robotsTxt: { googlebotAllowed: true, status: "fetched" },
      links: [{ url: "https://www.akvarium.example/vej", text: "Kørselsvejledning" }],
    });
    expect(get.mock.calls[0][1]).toStrictEqual(publicIp);
    expect(get.mock.calls[1][0].pathname).toBe("/robots.txt");
  });

  it.each(["http://www.akvarium.example/", "https://www.akvarium.example.evil.invalid/", "https://www.akvarium.example:444/",
    "https://name:pass@www.akvarium.example/", "https://127.0.0.1/", "https://www.akvarium.example./"])(
    "rejects a destination outside the exact HTTPS policy", (input) => {
      expect(() => parseAllowedUrl(input)).toThrow("godkendte domæner");
    },
  );

  it.each(["127.0.0.1", "0.0.0.0", "169.254.169.254", "10.0.0.1", "192.168.0.1", "100.64.0.1",
    "198.18.1.1", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1", "2001:db8::1", "64:ff9b::a00:1"])(
    "rejects an internal or reserved DNS result", (address) => {
      expect(isPublicAddress(address)).toBe(false);
    },
  );

  it("pins the address in the actual HTTPS DNS callback", () => {
    const callback = vi.fn();
    const pinned = createPinnedLookup(publicIp);
    pinned("www.akvarium.example", { all: false }, callback);
    pinned("www.akvarium.example", { all: true }, callback);
    expect(callback.mock.calls).toEqual([[null, "8.8.8.8", 4], [null, [publicIp]]]);
  });

  it("rejects mixed DNS answers and validates a same-domain redirect's new DNS answers", async () => {
    const resolveMixed = vi.fn<SeoTransport["resolve"]>().mockResolvedValue([
      publicIp, { address: "10.0.0.1", family: 4 },
    ]);
    const get = vi.fn<SeoTransport["get"]>().mockResolvedValue({
      status: 302, headers: { location: "/changed" }, body: "",
    });
    await expect(checkPage(url, { transport: { resolve: resolveMixed, get } })).rejects.toMatchObject({ code: "url_not_allowed" });
    expect(get).not.toHaveBeenCalled();
    const changed = vi.fn<SeoTransport["resolve"]>()
      .mockResolvedValueOnce([publicIp]).mockResolvedValueOnce([{ address: "192.168.4.17", family: 4 }]);
    await expect(checkPage(url, { transport: { resolve: changed, get } })).rejects.toMatchObject({ code: "url_not_allowed" });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("does not open a redirect outside the approved hosts and bounds HTML size", async () => {
    const resolve = vi.fn<SeoTransport["resolve"]>().mockResolvedValue([publicIp]);
    const get = vi.fn<SeoTransport["get"]>()
      .mockResolvedValueOnce({ status: 302, headers: { location: "https://not-the-site.invalid/" }, body: "" });
    await expect(checkPage(url, { transport: { resolve, get } })).rejects.toMatchObject({ code: "url_not_allowed" });
    expect(get).toHaveBeenCalledTimes(1);
    get.mockResolvedValueOnce({ status: 200, headers: { "content-type": "text/html" }, body: "oversize" });
    await expect(checkPage(url, { transport: { resolve, get }, maxBytes: 4 })).rejects.toMatchObject({ code: "page_response_limit" });
  });
});
