import { describe, expect, it, vi } from "vitest";
import { capture_webgl_program, dump_computed, probe_page } from "../src/server/handlers/probe.js";
import { registerAllTools } from "../src/tools/index.js";

function ctxWith(deps: Record<string, unknown>): any {
  return { deps };
}

function payload(response: { content: Array<{ type: string; text?: string }> }): any {
  return JSON.parse(response.content[0]?.text ?? "null");
}

describe("new probe tool handlers", () => {
  it("probe_page forwards bounded options and returns provenance", async () => {
    const probePageFn = vi.fn(async () => ({
      url: "https://example.com/",
      finalUrl: "https://example.com/final",
      viewport: { width: 1440, height: 900 },
      devicePixelRatio: 1,
      scrollWidth: 1440,
      scrollHeight: 2000,
      overlaysDismissed: ["button#close"],
      selectorErrors: [],
      selectorsTruncated: false,
      scrollSamples: [],
      scrollSamplesTruncated: false,
      hoverSamples: [],
      hoverSamplesTruncated: false,
    }));
    const response = await probe_page(ctxWith({ probePageFn }), {
      url: "https://example.com/",
      selectors: [".card"],
      scroll: { steps: 2 },
      overlays: "keep",
      viewport: "mobile",
      waitStrategy: "networkidle",
    });
    expect((response as any).isError).toBeUndefined();
    expect(probePageFn).toHaveBeenCalledWith(
      "https://example.com/",
      expect.objectContaining({
        selectors: [".card"],
        scroll: { steps: 2 },
        overlays: "keep",
        viewport: "mobile",
        waitStrategy: "networkidle",
      }),
    );
    const body = payload(response);
    expect(body.url).toBe("https://example.com/");
    expect(body.overlaysDismissed).toEqual(["button#close"]);
    expect(body.provenance?.schemaVersion).toBe("awwwards-capture-provenance-v1");
    expect(body.provenance?.finalUrl).toBe("https://example.com/final");
  });

  it("probe_page defaults overlays to dismiss and surfaces errors", async () => {
    const okFn = vi.fn(async () => ({
      url: "https://example.com/",
      viewport: { width: 1440, height: 900 },
      devicePixelRatio: 1,
      scrollWidth: 1440,
      scrollHeight: 900,
      overlaysDismissed: [],
      selectorErrors: [],
      selectorsTruncated: false,
      scrollSamples: [],
      scrollSamplesTruncated: false,
      hoverSamples: [],
      hoverSamplesTruncated: false,
    }));
    await probe_page(ctxWith({ probePageFn: okFn }), { url: "https://example.com/" });
    expect(okFn).toHaveBeenCalledWith(
      "https://example.com/",
      expect.objectContaining({ overlays: "dismiss", viewport: "desktop", waitStrategy: "load" }),
    );

    const errFn = vi.fn(async () => ({ error: "navigation failed" }));
    const failed = await probe_page(ctxWith({ probePageFn: errFn }), { url: "https://example.com/" });
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toBe("navigation failed");
  });

  it("dump_computed forwards selector/depth and returns provenance", async () => {
    const dumpComputedFn = vi.fn(async () => ({
      url: "https://example.com/",
      selector: ".issues",
      count: 1,
      truncated: false,
      overlaysDismissed: [],
      nodes: [],
    }));
    const response = await dump_computed(ctxWith({ dumpComputedFn }), {
      url: "https://example.com/",
      selector: ".issues",
      depth: 4,
      maxNodes: 50,
      includeHtml: true,
    });
    expect((response as any).isError).toBeUndefined();
    expect(dumpComputedFn).toHaveBeenCalledWith(
      "https://example.com/",
      expect.objectContaining({
        selector: ".issues",
        depth: 4,
        maxNodes: 50,
        includeHtml: true,
        overlays: "dismiss",
      }),
    );
    const body = payload(response);
    expect(body.selector).toBe(".issues");
    expect(body.provenance?.schemaVersion).toBe("awwwards-capture-provenance-v1");
  });

  it("forwards only supported tool-level args and drops internal library options", async () => {
    const minimalProbe = {
      url: "https://example.com/",
      viewport: { width: 1440, height: 900 },
      devicePixelRatio: 1,
      scrollWidth: 1440,
      scrollHeight: 900,
      scrollMode: "document",
      overlaysDismissed: [],
      selectorErrors: [],
      selectorsTruncated: false,
      scrollSamples: [],
      scrollSamplesTruncated: false,
      stickyCount: 0,
      stickyTruncated: false,
      hoverSamples: [],
      hoverSamplesTruncated: false,
    };
    const probePageFn = vi.fn(async () => minimalProbe);
    const probeResponse = await probe_page(
      ctxWith({ probePageFn }),
      {
        url: "https://example.com/",
        selectors: [".a"],
        props: ["opacity"],
        scroll: { from: 0, to: 300, step: 150 },
        hover: [{ selector: ".a", index: 1 }],
        media: false,
        sticky: true,
        overlays: "keep",
        viewport: "mobile",
        waitStrategy: "networkidle",
        publicOnly: false,
        loader: async () => {
          throw new Error("loader must not be forwarded");
        },
        timeoutMs: 1234,
        settleMs: 5678,
        proxyServer: "http://127.0.0.1:9",
      } as any,
    );
    expect((probeResponse as any).isError).toBeUndefined();
    const [probeUrl, probeOpts] = probePageFn.mock.calls[0] as any[];
    expect(probeUrl).toBe("https://example.com/");
    expect(probeOpts).toEqual({
      selectors: [".a"],
      props: ["opacity"],
      scroll: { from: 0, to: 300, step: 150 },
      hover: [{ selector: ".a", index: 1 }],
      media: false,
      sticky: true,
      overlays: "keep",
      viewport: "mobile",
      waitStrategy: "networkidle",
    });
    for (const internal of ["loader", "timeoutMs", "settleMs", "proxyServer", "publicOnly"]) {
      expect(probeOpts).not.toHaveProperty(internal);
    }

    const dumpComputedFn = vi.fn(async () => ({
      url: "https://example.com/",
      selector: ".a",
      count: 1,
      rootsDumped: 1,
      truncated: false,
      overlaysDismissed: [],
      nodes: [],
    }));
    const dumpResponse = await dump_computed(
      ctxWith({ dumpComputedFn }),
      {
        url: "https://example.com/",
        selector: ".a",
        depth: 3,
        maxNodes: 25,
        props: ["opacity"],
        includeHtml: true,
        overlays: "keep",
        viewport: "mobile",
        waitStrategy: "networkidle",
        publicOnly: false,
        loader: async () => {
          throw new Error("loader must not be forwarded");
        },
        timeoutMs: 1234,
        settleMs: 5678,
        proxyServer: "http://127.0.0.1:9",
      } as any,
    );
    expect((dumpResponse as any).isError).toBeUndefined();
    const [dumpUrl, dumpOpts] = dumpComputedFn.mock.calls[0] as any[];
    expect(dumpUrl).toBe("https://example.com/");
    expect(dumpOpts).toEqual({
      selector: ".a",
      depth: 3,
      maxNodes: 25,
      props: ["opacity"],
      includeHtml: true,
      overlays: "keep",
      viewport: "mobile",
      waitStrategy: "networkidle",
    });
    for (const internal of ["loader", "timeoutMs", "settleMs", "proxyServer", "publicOnly"]) {
      expect(dumpOpts).not.toHaveProperty(internal);
    }
  });

  it("sanitizes new probe fields (media.domError, scrollRoot, warning) in injected results", async () => {
    const response = await probe_page(
      ctxWith({
        probePageFn: async () => ({
          url: "https://example.com/",
          viewport: { width: 1440, height: 900 },
          devicePixelRatio: 1,
          scrollWidth: 1440,
          scrollHeight: 900,
          scrollMode: "element",
          scrollRoot: "div#https://user:pass@example.com/root?token=root#frag",
          overlaysDismissed: [],
          selectorErrors: [],
          selectorsTruncated: false,
          scrollSamples: [],
          scrollSamplesTruncated: false,
          stickyCount: 0,
          stickyTruncated: false,
          hoverSamples: [],
          hoverSamplesTruncated: false,
          warning:
            "grew at https://user:pass@example.com/warn?token=warn#frag " + "w".repeat(600),
          media: {
            responses: [],
            elements: [],
            mediaTruncated: true,
            domError: "scan failed https://user:pass@example.com/media?token=media#frag",
          },
          mediaTruncated: true,
        }),
      }),
      { url: "https://example.com/", media: true },
    );
    expect((response as any).isError).toBeUndefined();
    const body = payload(response);
    expect(body.scrollRoot).not.toContain("user:pass");
    expect(body.scrollRoot).not.toContain("token=root");
    expect(body.media.domError).toContain("scan failed");
    expect(body.media.domError).not.toContain("user:pass");
    expect(body.media.domError).not.toContain("token=media");
    expect(body.media.domError.length).toBeLessThanOrEqual(500);
    expect(body.warning).not.toContain("user:pass");
    expect(body.warning).not.toContain("token=warn");
    expect(body.warning.length).toBeLessThanOrEqual(500);
  });

  it("dump_computed surfaces an error result", async () => {
    const dumpComputedFn = vi.fn(async () => ({
      url: "https://example.com/",
      selector: ".missing",
      count: 0,
      truncated: false,
      overlaysDismissed: [],
      nodes: [],
      error: "No element matched .missing",
    }));
    const response = await dump_computed(ctxWith({ dumpComputedFn }), {
      url: "https://example.com/",
      selector: ".missing",
    });
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toContain("No element matched .missing");
  });

  it("capture_webgl_program forwards viewport/wait and returns provenance", async () => {
    const captureWebglProgramFn = vi.fn(async () => ({
      url: "https://example.com/",
      shaders: [],
      programs: [],
      canvases: [],
      shadersTruncated: false,
      programsTruncated: false,
    }));
    const response = await capture_webgl_program(ctxWith({ captureWebglProgramFn }), {
      url: "https://example.com/",
      viewport: "mobile",
      waitStrategy: "networkidle",
    });
    expect((response as any).isError).toBeUndefined();
    expect(captureWebglProgramFn).toHaveBeenCalledWith(
      "https://example.com/",
      { viewport: "mobile", waitStrategy: "networkidle" },
    );
    const body = payload(response);
    expect(body.provenance?.schemaVersion).toBe("awwwards-capture-provenance-v1");
  });

  it("capture_webgl_program surfaces launch errors as isError", async () => {
    const captureWebglProgramFn = vi.fn(async () => ({ error: "Playwright missing" }));
    const response = await capture_webgl_program(ctxWith({ captureWebglProgramFn }), {
      url: "https://example.com/",
    });
    expect(response.isError).toBe(true);
    expect(response.content[0].text).toBe("Playwright missing");
  });

  it("sanitizes and redacts errors from all probe handlers and caps length", async () => {
    const secretUrl = "https://user:pass@example.com/fail?token=secret#frag";
    const expectClean = (response: any, prefix: string) => {
      expect(response.isError).toBe(true);
      const message = response.content[0].text as string;
      expect(message).toContain(prefix);
      expect(message).toContain("https://example.com/fail");
      expect(message).not.toContain("user:pass");
      expect(message).not.toContain("token=secret");
      expect(message).not.toContain("#frag");
      expect(message.length).toBeLessThanOrEqual(500);
    };

    expectClean(
      await probe_page(
        ctxWith({ probePageFn: async () => ({ error: `probe failed ${secretUrl}` }) }),
        { url: "https://example.com/" },
      ),
      "probe failed",
    );
    expectClean(
      await dump_computed(
        ctxWith({ dumpComputedFn: async () => ({ error: `dump failed ${secretUrl}` }) }),
        { url: "https://example.com/", selector: ".x" },
      ),
      "dump failed",
    );
    expectClean(
      await capture_webgl_program(
        ctxWith({ captureWebglProgramFn: async () => ({ error: `webgl failed ${secretUrl}` }) }),
        { url: "https://example.com/" },
      ),
      "webgl failed",
    );
    expectClean(
      await probe_page(
        ctxWith({
          probePageFn: async () => {
            throw new Error(`boom ${secretUrl}`);
          },
        }),
        { url: "https://example.com/" },
      ),
      "boom",
    );

    const long = await dump_computed(
      ctxWith({
        dumpComputedFn: async () => ({
          error: `long https://user:pass@example.com/x?token=secret ` + "z".repeat(600),
        }),
      }),
      { url: "https://example.com/", selector: ".x" },
    );
    expect(long.isError).toBe(true);
    const longMessage = long.content[0].text as string;
    expect(longMessage.length).toBe(500);
    expect(longMessage).not.toContain("user:pass");
    expect(longMessage).not.toContain("token=secret");

    // Long userinfo past the old pre-redaction slice caps must not leak as a host.
    const hugeUser = "https://" + "u:".repeat(5000) + "TOPSECRET@example.com/x?token=secret";
    const hugeError = await probe_page(
      ctxWith({ probePageFn: async () => ({ error: `navigate failed ${hugeUser}` }) }),
      { url: "https://example.com/" },
    );
    expect(hugeError.isError).toBe(true);
    const hugeMessage = hugeError.content[0].text as string;
    expect(hugeMessage).not.toContain("TOPSECRET");
    expect(hugeMessage).not.toContain("token=secret");
    expect(hugeMessage).toContain("https://example.com/x");
    expect(hugeMessage.length).toBeLessThanOrEqual(500);

    const hugeHtml = await dump_computed(
      ctxWith({
        dumpComputedFn: async () => ({
          url: "https://example.com/",
          selector: ".x",
          count: 1,
          truncated: false,
          overlaysDismissed: [],
          nodes: [
            {
              path: "html>body>div",
              tag: "div",
              classes: [],
              rect: { x: 0, y: 0, width: 10, height: 10 },
              styles: {},
              html: `<img src="${hugeUser}">`,
            },
          ],
        }),
      }),
      { url: "https://example.com/", selector: ".x", includeHtml: true },
    );
    expect((hugeHtml as any).isError).toBeUndefined();
    const hugeNode = payload(hugeHtml).nodes[0];
    expect(hugeNode.html).not.toContain("TOPSECRET");
    expect(hugeNode.html).not.toContain("token=secret");
    expect(hugeNode.html).toContain("https://example.com/x");
  });

  it("redacts result URLs, media URLs and provenance finalUrl from injected results", async () => {
    const rawUrl = "https://user:pass@example.com/start?token=start#frag";
    const rawFinal = "https://user:pass@example.com/final?token=final#frag";
    const response = await probe_page(
      ctxWith({
        probePageFn: async () => ({
          url: rawUrl,
          finalUrl: rawFinal,
          viewport: { width: 1440, height: 900 },
          devicePixelRatio: 1,
          scrollWidth: 1440,
          scrollHeight: 900,
          overlaysDismissed: [],
          selectorErrors: [
            { selector: ".x", error: "bad https://user:pass@example.com/e?token=secret#h" },
          ],
          selectorsTruncated: false,
          scrollSamples: [],
          scrollSamplesTruncated: false,
          hoverSamples: [
            {
              selector: ".x",
              index: 0,
              rect: null,
              changedProps: [],
              before: null,
              after: null,
              error: "hover https://user:pass@example.com/h?token=secret",
            },
          ],
          hoverSamplesTruncated: false,
          media: {
            responses: [
              {
                url: "https://user:pass@cdn.example.com/a.png?token=secret#x",
                resourceType: "image",
                status: 200,
                contentType: null,
                contentLength: null,
              },
            ],
            elements: [
              {
                selector: "img",
                tag: "img",
                currentSrc: "data:image/png;base64,SECRET",
                src: "https://user:pass@cdn.example.com/i.jpg?token=secret#x",
                srcset:
                  "https://cdn.example.com/a.png?token=one 1x, data:image/png;base64,SECRET 2x",
                poster: "https://cdn.example.com/p.jpg?token=poster",
                sources: [
                  {
                    selector: "source",
                    src: "https://cdn.example.com/v.mp4?token=src",
                    srcset:
                      "https://cdn.example.com/v.mp4?token=a 1x, https://cdn.example.com/w.mp4?token=b 2x",
                  },
                ],
              },
            ],
            mediaTruncated: false,
          },
          mediaTruncated: false,
        }),
      }),
      { url: rawUrl, media: true },
    );
    expect((response as any).isError).toBeUndefined();
    const body = payload(response);
    expect(body.url).toBe("https://example.com/start");
    expect(body.finalUrl).toBe("https://example.com/final");
    expect(body.media.responses[0].url).toBe("https://cdn.example.com/a.png");
    expect(body.media.elements[0].currentSrc).toBe("data:image/png");
    expect(body.media.elements[0].src).toBe("https://cdn.example.com/i.jpg");
    expect(body.media.elements[0].srcset).toBe(
      "https://cdn.example.com/a.png 1x, data:image/png 2x",
    );
    expect(body.media.elements[0].poster).toBe("https://cdn.example.com/p.jpg");
    expect(body.media.elements[0].sources[0].src).toBe(
      "https://cdn.example.com/v.mp4",
    );
    expect(body.media.elements[0].sources[0].srcset).toBe(
      "https://cdn.example.com/v.mp4 1x, https://cdn.example.com/w.mp4 2x",
    );
    expect(body.selectorErrors[0].error).toBe("bad https://example.com/e");
    expect(body.hoverSamples[0].error).toBe("hover https://example.com/h");
    expect(body.provenance.finalUrl).toBe("https://example.com/final");
    const json = JSON.stringify(body);
    for (const secret of ["user:pass", "token=", "#frag", "#x", "SECRET"]) {
      expect(json).not.toContain(secret);
    }

    const dumpRes = await dump_computed(
      ctxWith({
        dumpComputedFn: async () => ({
          url: rawUrl,
          finalUrl: rawFinal,
          selector: ".x",
          count: 1,
          truncated: false,
          overlaysDismissed: [],
          nodes: [],
        }),
      }),
      { url: rawUrl, selector: ".x" },
    );
    expect((dumpRes as any).isError).toBeUndefined();
    const dumpBody = payload(dumpRes);
    expect(dumpBody.url).toBe("https://example.com/start");
    expect(dumpBody.finalUrl).toBe("https://example.com/final");
    expect(dumpBody.provenance.finalUrl).toBe("https://example.com/final");

    const webglRes = await capture_webgl_program(
      ctxWith({
        captureWebglProgramFn: async () => ({
          url: rawUrl,
          finalUrl: rawFinal,
          shaders: [],
          programs: [],
          canvases: [],
          shadersTruncated: false,
          programsTruncated: false,
        }),
      }),
      { url: rawUrl },
    );
    expect((webglRes as any).isError).toBeUndefined();
    const webglBody = payload(webglRes);
    expect(webglBody.url).toBe("https://example.com/start");
    expect(webglBody.finalUrl).toBe("https://example.com/final");
    expect(webglBody.provenance.finalUrl).toBe("https://example.com/final");
    for (const resultBody of [dumpBody, webglBody]) {
      const json = JSON.stringify(resultBody);
      expect(json).not.toContain("user:pass");
      expect(json).not.toContain("token=");
      expect(json).not.toContain("#frag");
    }
  });

  it("redacts URL-like values in injected styles, hover samples, dump nodes and raw media data URLs", async () => {
    const probeResponse = await probe_page(
      ctxWith({
        probePageFn: async () => ({
          url: "https://example.com/",
          viewport: { width: 1440, height: 900 },
          devicePixelRatio: 1,
          scrollWidth: 1440,
          scrollHeight: 900,
          overlaysDismissed: [],
          selectorErrors: [],
          selectorsTruncated: false,
          scrollSamples: [
            {
              scrollY: 0,
              selectors: {
                ".x": [
                  {
                    rect: { x: 0, y: 0, width: 10, height: 10 },
                    styles: {
                      backgroundImage:
                        'url("https://user:pass@cdn.example/scroll.png?token=scroll#frag")',
                      cursor: "url(https://user:pass@cdn.example/c.cur?token=cur) 4 4, auto",
                    },
                  },
                ],
              },
            },
          ],
          scrollSamplesTruncated: false,
          hoverSamples: [
            {
              selector: ".x",
              index: 0,
              rect: null,
              changedProps: ["backgroundImage"],
              before: {
                backgroundImage:
                  'url("https://user:pass@cdn.example/before.png?token=b#frag")',
              },
              after: { backgroundImage: "url(data:image/png;base64,SECRET?token=data)" },
              error: "hover https://user:pass@example.com/h?token=secret#frag",
            },
          ],
          hoverSamplesTruncated: false,
          media: {
            responses: [
              {
                url: ' "https://user:pass@cdn.example/r.png?token=resp" ',
                resourceType: "image",
                status: 200,
                contentType: null,
                contentLength: null,
              },
            ],
            elements: [
              {
                selector: "img",
                tag: "img",
                currentSrc: ' "data:image/png;base64,CURRENT" ',
                src: " 'data:image/png;base64,SRC' ",
                poster: ' "data:image/png;base64,POSTER" ',
                srcset:
                  ' "data:image/webp;base64,SS" 1x, https://user:pass@cdn.example/s.png?token=ss 2x',
              },
            ],
            mediaTruncated: false,
          },
          mediaTruncated: false,
        }),
      }),
      { url: "https://example.com/", media: true },
    );
    expect((probeResponse as any).isError).toBeUndefined();
    const body = payload(probeResponse);
    expect(body.scrollSamples[0].selectors[".x"][0].styles).toEqual({
      backgroundImage: 'url("https://cdn.example/scroll.png")',
      cursor: "url(https://cdn.example/c.cur) 4 4, auto",
    });
    expect(body.hoverSamples[0].before).toEqual({
      backgroundImage: 'url("https://cdn.example/before.png")',
    });
    expect(body.hoverSamples[0].after).toEqual({
      backgroundImage: "url(data:image/png)",
    });
    expect(body.hoverSamples[0].error).toBe("hover https://example.com/h");
    expect(body.media.responses[0].url).toBe("https://cdn.example/r.png");
    expect(body.media.elements[0]).toMatchObject({
      currentSrc: "data:image/png",
      src: "data:image/png",
      poster: "data:image/png",
      srcset: "data:image/webp 1x, https://cdn.example/s.png 2x",
    });
    const probeJson = JSON.stringify(body);
    for (const secret of [
      "user:pass",
      "token=",
      "#frag",
      "?token",
      "CURRENT",
      "POSTER",
      "SECRET",
    ]) {
      expect(probeJson).not.toContain(secret);
    }

    const dumpResponse = await dump_computed(
      ctxWith({
        dumpComputedFn: async () => ({
          url: "https://example.com/",
          selector: ".x",
          count: 1,
          rootsDumped: 1,
          truncated: false,
          overlaysDismissed: [],
          nodes: [
            {
              path: "div#x",
              tag: "div",
              classes: ["x"],
              rect: { x: 0, y: 0, width: 10, height: 10 },
              text:
                'Visit https://user:pass@example.com/t?token=text#frag data:text/html,<b>SECRET</b>?token=data\nmore ' +
                "z".repeat(300),
              html:
                '<div style="background:url(https://user:pass@cdn.example/bg.png?token=bg#f)"><img src="https://user:pass@cdn.example/i.png?token=img"></div>' +
                "x".repeat(900),
              styles: {
                backgroundImage:
                  'url("https://user:pass@cdn.example/bg2.png?token=bg2#frag")',
              },
            },
          ],
        }),
      }),
      {
        url: "https://example.com/",
        selector: ".x",
        props: ["backgroundImage"],
        includeHtml: true,
      },
    );
    expect((dumpResponse as any).isError).toBeUndefined();
    const dumpBody = payload(dumpResponse);
    const node = dumpBody.nodes[0];
    expect(node.styles).toEqual({
      backgroundImage: 'url("https://cdn.example/bg2.png")',
    });
    expect(node.text).toContain("https://example.com/t");
    expect(node.text).toContain("data:text/html");
    expect(node.text).toContain("more");
    expect(node.text.length).toBeLessThanOrEqual(200);
    expect(node.html).toContain("https://cdn.example/bg.png");
    expect(node.html).toContain("https://cdn.example/i.png");
    expect(node.html.length).toBeLessThanOrEqual(500);
    const dumpJson = JSON.stringify(dumpBody);
    for (const secret of [
      "user:pass",
      "token=",
      "#frag",
      "?token",
      "SECRET",
      "<b>",
    ]) {
      expect(dumpJson).not.toContain(secret);
    }
  });

  it("rejects publicOnly file URLs before running probe deps and redacts guard errors", async () => {
    const probePageFn = vi.fn();
    const dumpComputedFn = vi.fn();
    const captureWebglProgramFn = vi.fn();
    const url = "file:///x?token=secret#frag";
    const responses = [
      await probe_page(ctxWith({ probePageFn }), { url, publicOnly: true }),
      await dump_computed(ctxWith({ dumpComputedFn }), {
        url,
        selector: ".x",
        publicOnly: true,
      }),
      await capture_webgl_program(ctxWith({ captureWebglProgramFn }), {
        url,
        publicOnly: true,
      }),
    ];
    for (const response of responses) {
      expect(response.isError).toBe(true);
      const message = response.content[0].text as string;
      expect(message).toContain("Refusing to load file:///x");
      expect(message).not.toContain("token=secret");
      expect(message).not.toContain("#frag");
      expect(message.length).toBeLessThanOrEqual(500);
    }
    expect(probePageFn).not.toHaveBeenCalled();
    expect(dumpComputedFn).not.toHaveBeenCalled();
    expect(captureWebglProgramFn).not.toHaveBeenCalled();
  });

  it("rejects disallowed URL schemes before runtime and keeps file:// allowed", async () => {
    const fileUrl = "file:///tmp/page.html";
    const probePageFn = vi.fn(async () => ({
      url: fileUrl,
      viewport: { width: 1440, height: 900 },
      devicePixelRatio: 1,
      scrollWidth: 1440,
      scrollHeight: 900,
      scrollMode: "document",
      overlaysDismissed: [],
      selectorErrors: [],
      selectorsTruncated: false,
      scrollSamples: [],
      scrollSamplesTruncated: false,
      stickyCount: 0,
      stickyTruncated: false,
      hoverSamples: [],
      hoverSamplesTruncated: false,
    }));
    const dumpComputedFn = vi.fn(async () => ({
      url: fileUrl,
      selector: ".x",
      count: 1,
      rootsDumped: 1,
      truncated: false,
      overlaysDismissed: [],
      nodes: [],
    }));
    const captureWebglProgramFn = vi.fn(async () => ({
      url: fileUrl,
      shaders: [],
      programs: [],
      canvases: [],
      shadersTruncated: false,
      programsTruncated: false,
    }));

    for (const badUrl of [
      "data:text/html,<script>alert(1)</script>",
      "javascript:alert(1)",
      "ftp://example.com/x",
      "blob:https://example.com/id",
      "mailto:test@example.com",
    ]) {
      const responses = [
        await probe_page(ctxWith({ probePageFn }), { url: badUrl }),
        await dump_computed(ctxWith({ dumpComputedFn }), { url: badUrl, selector: ".x" }),
        await capture_webgl_program(ctxWith({ captureWebglProgramFn }), { url: badUrl }),
      ];
      for (const response of responses) {
        expect(response.isError).toBe(true);
        const message = response.content[0].text as string;
        expect(message).toContain("Unsupported URL scheme");
        expect(message.length).toBeLessThanOrEqual(500);
      }
      expect(probePageFn).not.toHaveBeenCalled();
      expect(dumpComputedFn).not.toHaveBeenCalled();
      expect(captureWebglProgramFn).not.toHaveBeenCalled();
    }

    const publicOnlyBad = await probe_page(ctxWith({ probePageFn }), {
      url: "data:text/html,x",
      publicOnly: true,
    });
    expect(publicOnlyBad.isError).toBe(true);
    expect(publicOnlyBad.content[0].text).toContain("Unsupported URL scheme");
    expect(publicOnlyBad.content[0].text).not.toContain("Refusing to load");
    expect(probePageFn).not.toHaveBeenCalled();

    const invalid = await probe_page(ctxWith({ probePageFn }), { url: "not a url" });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0].text).toContain("Invalid URL");
    expect(probePageFn).not.toHaveBeenCalled();

    const fileProbe = await probe_page(ctxWith({ probePageFn }), { url: fileUrl });
    expect((fileProbe as any).isError).toBeUndefined();
    expect(probePageFn).toHaveBeenCalledWith(fileUrl, expect.any(Object));
    const fileDump = await dump_computed(ctxWith({ dumpComputedFn }), {
      url: fileUrl,
      selector: ".x",
    });
    expect((fileDump as any).isError).toBeUndefined();
    expect(dumpComputedFn).toHaveBeenCalledWith(fileUrl, expect.any(Object));
    const fileWebgl = await capture_webgl_program(ctxWith({ captureWebglProgramFn }), {
      url: fileUrl,
    });
    expect((fileWebgl as any).isError).toBeUndefined();
    expect(captureWebglProgramFn).toHaveBeenCalledWith(fileUrl, expect.any(Object));
  });
});

describe("probe tool URL schemas", () => {
  it("accepts only http/https/file schemes and documents the allowlist", () => {
    const regs: any[][] = [];
    const collect = (...args: any[]) => regs.push(args);
    registerAllTools({ handlers: {} as any, tool: collect, registerTool: collect }, { atlas: false });
    for (const name of ["probe_page", "dump_computed", "capture_webgl_program"]) {
      const block = regs.find((args) => args[0] === name);
      expect(block, name).toBeDefined();
      const urlSchema = block![2].url;
      for (const allowed of [
        "https://example.com/page",
        "http://example.com/page",
        "file:///tmp/page.html",
        "HTTPS://EXAMPLE.COM/PAGE",
      ]) {
        expect(urlSchema.safeParse(allowed).success, `${name} ${allowed}`).toBe(true);
      }
      for (const rejected of [
        "data:text/html,<script>alert(1)</script>",
        "javascript:alert(1)",
        "ftp://example.com/x",
        "blob:https://example.com/id",
        "mailto:test@example.com",
        "about:blank",
      ]) {
        expect(urlSchema.safeParse(rejected).success, `${name} ${rejected}`).toBe(false);
      }
      expect(block![1]).toContain("http://, https://, and file://");
      expect(block![1]).toContain("data:, javascript:");
      const urlDescription = String(urlSchema.description ?? "");
      expect(urlDescription).toContain("http://, https://, and file://");
      expect(urlDescription).toContain("data:, javascript:");
    }
  });
});

describe("probe tool annotations", () => {
  it("marks probe_page/dump_computed non-read-only for default overlay clicks and keeps webgl read-only", () => {
    const regs: any[][] = [];
    const tool = (...args: any[]) => regs.push(args);
    const registerTool = (...args: any[]) => regs.push(args);
    registerAllTools({ handlers: {} as any, tool, registerTool }, { atlas: false });
    const byName = (name: string) => regs.find((args) => args[0] === name);
    const probe = byName("probe_page");
    const dump = byName("dump_computed");
    const webgl = byName("capture_webgl_program");
    expect(probe).toBeDefined();
    expect(dump).toBeDefined();
    expect(webgl).toBeDefined();
    expect(probe![3]).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(dump![3]).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(webgl![3]).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    for (const block of [probe!, dump!]) {
      expect(block[1]).toContain("overlay dismissal clicks safe close/deny controls");
      expect(block[1]).toContain('overlays:"keep" to skip all overlay clicks');
    }
    expect(probe![1]).toContain("first 200 network responses of all resource types");
    expect(probe![1]).toContain("bodies are never read or returned");
    expect(probe![1]).toContain("explicit-scroll growth");
    expect(probe![1]).toContain("4M-character serialized sample budget");
    expect(probe![1]).toContain("moves the pointer");
    expect(dump![1]).toContain("URL-like values in styles, text and html are redacted");
    expect(dump![1]).toContain("not raw DOM outerHTML");
    expect(webgl![1]).toContain(
      "canvasesTruncated is true when the page has more than 32 canvases",
    );
  });
});
