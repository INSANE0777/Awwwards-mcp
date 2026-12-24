import { describe, expect, it } from "vitest";
import {
  redactCssUrls,
  redactHtmlUrls,
  redactSrcset,
  redactUrl,
  redactUrlsInText,
} from "../src/public-net.js";
import { sanitizeWarning } from "../src/build-project.js";

describe("redactUrl", () => {
  it("collapses data URLs to mime only and trims wrappers before detection", () => {
    expect(redactUrl("data:image/png;base64,SECRET")).toBe("data:image/png");
    expect(redactUrl("  \u0000\"data:image/png;base64,SECRET\"\t")).toBe("data:image/png");
    expect(redactUrl(" 'data:text/plain,hello' ")).toBe("data:text/plain");
    expect(redactUrl("data:image/svg+xml;charset=utf-8,<svg/>")).toBe("data:image/svg+xml");
    expect(redactUrl("DATA:IMAGE/PNG,BASE64")).toBe("data:image/png");
    expect(redactUrl("data:?token=secret")).toBe("data:");
  });

  it("strips malformed no-comma data URL queries and hashes", () => {
    expect(redactUrl("data:image/png?token=secret")).toBe("data:image/png");
    expect(redactUrl("data:text/html#frag")).toBe("data:text/html");
    expect(redactUrl("data:image/svg+xml;base64?token=secret#frag")).toBe("data:image/svg+xml");
  });

  it("strips credentials, query and hash from http(s) URLs", () => {
    expect(redactUrl("  \"https://user:pass@example.com/a?token=secret#frag\"  ")).toBe(
      "https://example.com/a",
    );
    expect(redactUrl("https://user:p@ss@example.com/path?token=secret#frag")).toBe(
      "https://example.com/path",
    );
    expect(redactUrl("//user:pass@example.com/x?token=secret#frag")).toBe(
      "//example.com/x",
    );
  });

  it("collapses non-network opaque schemes instead of preserving their payload", () => {
    expect(redactUrl("javascript:alert(SECRET)")).toBe("javascript:");
    expect(redactUrl("VBScript:msgbox(SECRET)")).toBe("vbscript:");
    expect(redactUrl("mailto:user:SECRET@example.com?subject=SECRET")).toBe("mailto:");
    expect(redactUrl("tel:+123SECRET")).toBe("tel:");
    expect(redactCssUrls('filter: url("javascript:alert(SECRET)")')).toBe(
      'filter: url("javascript:")',
    );
    const text = redactUrlsInText("failed javascript:alert(SECRET) here");
    expect(text).not.toContain("SECRET");
    expect(text).toContain("javascript:");

    const protocolRelative = redactUrlsInText(
      "failed at //user:pass@host/path?token=SECRET now",
    );
    expect(protocolRelative).not.toContain("user:pass");
    expect(protocolRelative).not.toContain("SECRET");
    expect(protocolRelative).not.toContain("token=");
    expect(protocolRelative).toContain("//host/path");

    const opaque = redactUrlsInText("tel:+123SECRET urn:secret-value");
    expect(opaque).not.toContain("SECRET");
    expect(opaque).not.toContain("secret-value");
    expect(opaque).toContain("tel:");
    expect(opaque).toContain("urn:");

    // Opaque schemes are collapsed by identity even with `//`, tab/newline
    // obfuscation, or nesting inside another opaque scheme.
    expect(redactUrl("javascript://user:pass@host/SECRET")).toBe("javascript:");
    expect(redactUrl("tel://+123SECRET")).toBe("tel:");
    expect(redactUrl("vbscript://user:pass@host/SECRET")).toBe("vbscript:");
    expect(redactUrl("java\tscript:alert(SECRET)")).toBe("javascript:");
    expect(redactUrl("java\nscript:alert(SECRET)")).toBe("javascript:");
    expect(redactUrl("view-source:javascript:alert(SECRET)")).toBe("view-source:javascript:");
    expect(redactUrl("blob:tel:+123SECRET")).toBe("blob:tel:");
    const quoted = redactUrlsInText("failed javascript:alert('SECRET') here");
    expect(quoted).not.toContain("SECRET");
    expect(quoted).toContain("javascript:");

    // Wrapped opaque URLs and backtick/quoted payloads must redact fully.
    for (const input of [
      "blob:javascript:alert('SECRET')",
      "view-source:javascript:alert('SECRET')",
      "filesystem:javascript:alert('SECRET')",
      "javascript:alert(`SECRET`)",
      'filter: url("blob:javascript:alert(\'SECRET\')")',
    ]) {
      const cleaned = redactCssUrls(input);
      expect(cleaned, input).not.toContain("SECRET");
    }
    expect(redactCssUrls("blob:javascript:alert('SECRET')")).toBe("blob:javascript:");
    expect(
      redactCssUrls('filter: url("blob:javascript:alert(\'SECRET\')")'),
    ).toBe('filter: url("blob:javascript:")');
  });

  it("redacts WHATWG backslash network URLs across redactors", () => {
    const direct = redactUrl("\\\\user:pass@host/x?token=SECRET#frag");
    expect(direct).not.toMatch(/user:pass|token=|SECRET|frag/);
    expect(direct).toBe("\\\\host/x");
    expect(redactUrl("https:\\\\user:pass@host/x?token=SECRET#frag")).toBe(
      "https://host/x",
    );
    expect(redactUrl("https:\\user:pass@host/x?token=SECRET#frag")).toBe(
      "https://host/x",
    );
    const text = redactUrlsInText(
      "failed at \\\\user:pass@host/x?token=SECRET and https:\\\\user:pass@host/y?token=SECRET now",
    );
    expect(text).not.toMatch(/user:pass|token=|SECRET/);
    expect(text).toContain("\\\\host/x");
    expect(text).toContain("https://host/y");
    expect(redactCssUrls('url("\\\\user:pass@host/x?token=SECRET")')).toBe(
      'url("\\\\host/x")',
    );
    expect(
      redactHtmlUrls('<img src="\\\\user:pass@host/x?token=SECRET" alt="ok">'),
    ).toBe('<img src="\\\\host/x" alt="ok">');
  });

  it("preprocesses WHATWG tabs/newlines in every scanner and handles nested opaque schemes", () => {
    const tabUrl = "https://user:p\tass@host/x?token=SECRET";
    expect(redactUrlsInText(`open ${tabUrl} now`)).toBe("open https://host/x now");
    expect(redactUrl("blob:custom:secret")).toBe("blob:custom:");
    expect(redactUrl("view-source:foo:secret")).toBe("view-source:foo:");
    expect(redactUrl("blob:filesystem:foo:secret")).toBe("blob:filesystem:foo:");
    expect(redactCssUrls('background:url("java\tscript:alert(SECRET)")')).toBe(
      'background:url("javascript:")',
    );
    expect(redactHtmlUrls('<a href="java\tscript:alert(SECRET)">')).toBe(
      '<a href="javascript:">',
    );
    for (const input of [
      'javascript:alert("x>SECRET")',
      "javascript:alert( 'SECRET' )",
      'href=" javascript:alert( \'SECRET\' ) "',
    ]) {
      const cleaned = input.startsWith("href=") ? redactHtmlUrls(input) : redactUrlsInText(input);
      expect(cleaned, input).not.toContain("SECRET");
    }
    expect(sanitizeWarning("x java\tscript:alert(SECRET) y")).not.toContain("SECRET");
  });

  it("redacts full srcset candidates before capping", () => {
    const hugeUser = `https://${"u:".repeat(5000)}TOPSECRET@example.com/a.png`;
    const out = redactSrcset(`"${hugeUser}" 1x, https://cdn.example.com/b.png 2x`);
    expect(out).not.toContain("TOPSECRET");
    expect(out).toContain("https://example.com/a.png 1x");
    expect(out).toContain("https://cdn.example.com/b.png 2x");
  });

  it("recursively redacts embedded http(s) URLs in opaque schemes", () => {
    expect(redactUrl("blob:https://user:pass@example.com/uuid?token=secret#frag")).toBe(
      "blob:https://example.com/uuid",
    );
    expect(redactUrl("view-source:https://user:pass@example.com/page?token=secret#frag")).toBe(
      "view-source:https://example.com/page",
    );
    expect(
      redactUrl("filesystem:https://user:pass@example.com/temporary/file?token=secret#frag"),
    ).toBe("filesystem:https://example.com/temporary/file");
    expect(redactUrl("blob:null/uuid?token=secret#frag")).toBe("blob:null/uuid");
    expect(redactUrl("blob:user:pass@origin/uuid?token=secret")).toBe("blob:origin/uuid");
  });
});

describe("redactUrl mixed slashes and slashless special schemes", () => {
  it("redacts mixed / and \\ protocol-relative credentials", () => {
    for (const input of [
      "\\/user:pass@host/x?token=SECRET#frag",
      "/\\user:pass@host/x?token=SECRET#frag",
    ]) {
      const direct = redactUrl(input);
      expect(direct, input).not.toMatch(/user:pass|token=|SECRET|frag/);
      expect(direct, input).toContain("host/x");

      const text = redactUrlsInText(`failed at ${input} now`);
      expect(text, input).not.toMatch(/user:pass|token=|SECRET|frag/);
      expect(text, input).toContain("host/x");

      const css = redactCssUrls(`url("${input}")`);
      expect(css, input).not.toMatch(/user:pass|token=|SECRET|frag/);

      const html = redactHtmlUrls(`<img src="${input}" alt="ok">`);
      expect(html, input).not.toMatch(/user:pass|token=|SECRET|frag/);
      expect(html, input).toContain("host/x");
    }
  });

  it("redacts credentials from slashless WHATWG special-scheme authorities", () => {
    for (const scheme of ["http", "https", "ftp", "wss", "ws"]) {
      const input = `${scheme}:user:pass@host/x?token=SECRET#frag`;
      const direct = redactUrl(input);
      expect(direct, input).not.toMatch(/user:pass|token=|SECRET|frag/);
      expect(direct, input).toContain("host/x");

      const text = redactUrlsInText(`failed at ${input} now`);
      expect(text, input).not.toMatch(/user:pass|token=|SECRET|frag/);
      expect(text, input).toContain("host/x");

      const css = redactCssUrls(`url("${input}")`);
      expect(css, input).not.toMatch(/user:pass|token=|SECRET|frag/);

      const html = redactHtmlUrls(`<img src="${input}" alt="ok">`);
      expect(html, input).not.toMatch(/user:pass|token=|SECRET|frag/);
    }
    for (const input of [
      "http:host.test/path?token=SECRET_QUERY#frag",
      "https:host.test/path?token=SECRET_QUERY#frag",
      "ftp:host.test/path?token=SECRET_QUERY#frag",
    ]) {
      const text = redactUrlsInText(`see ${input} now`);
      expect(text, input).not.toMatch(/SECRET_QUERY|token=|frag/);
      expect(text, input).toContain("host.test/path");
    }
    expect(
      redactUrl("blob:http:user:pass@host/x?token=SECRET#frag"),
    ).not.toMatch(/user:pass|token=|SECRET|frag/);
    expect(redactUrl("blob:http:user:pass@host/x?token=SECRET#frag")).toContain(
      "http://host/x",
    );
  });
});

describe("redactSrcset", () => {
  it("handles quoted data URLs with commas, spaces and descriptors", () => {
    expect(
      redactSrcset(
        "  \"data:image/svg+xml,<svg a='b'>x</svg>\" 2x, https://user:pass@cdn.example/a.png?token=secret 1x ",
      ),
    ).toBe("data:image/svg+xml 2x, https://cdn.example/a.png 1x");
    expect(
      redactSrcset("'data:image/png;base64,AAA,BBB' 1.5x, https://cdn.example/b.png 2x"),
    ).toBe("data:image/png 1.5x, https://cdn.example/b.png 2x");
  });

  it("handles unquoted data URLs with internal commas", () => {
    expect(
      redactSrcset(
        "data:image/png;base64,AAA,BBB 3x, https://user:pass@cdn.example/a.png?token=one 1x",
      ),
    ).toBe("data:image/png 3x, https://cdn.example/a.png 1x");
  });

  it("rejects URL-bearing and nonstandard descriptors", () => {
    expect(
      redactSrcset("https://cdn.example/a.png?token=one 1x https://evil.example/secret?token=two"),
    ).toBe("https://cdn.example/a.png");
    expect(
      redactSrcset("https://cdn.example/a.png url(https://evil.example/x?token=secret)"),
    ).toBe("https://cdn.example/a.png");
    expect(
      redactSrcset(
        "https://cdn.example/a.png 2q, https://cdn.example/b.png 100w, https://cdn.example/c.png 2x 3x, https://cdn.example/d.png 0x",
      ),
    ).toBe(
      "https://cdn.example/a.png, https://cdn.example/b.png 100w, https://cdn.example/c.png, https://cdn.example/d.png",
    );
    const out = redactSrcset("https://cdn.example/a.png 1x evil?token=secret");
    expect(out).not.toContain("token=");
    expect(out).not.toContain("evil");
  });

  it("handles leading whitespace/quotes and malformed data URLs", () => {
    expect(redactSrcset("  \"https://cdn.example/a.png?token=x\" 2x ")).toBe(
      "https://cdn.example/a.png 2x",
    );
    expect(
      redactSrcset(
        "data:image/png?token=SECRET 2x, data:text/html?token=SECRET2, \"data:image/webp;base64,ZZZ\"",
      ),
    ).toBe("data:image/png 2x, data:text/html, data:image/webp");
  });

  it("redacts blob and view-source credentials", () => {
    expect(
      redactSrcset(
        "blob:https://user:pass@example.com/id?token=blob 1x, view-source:https://user:pass@example.com/page?token=view#frag 2x",
      ),
    ).toBe("blob:https://example.com/id 1x, view-source:https://example.com/page 2x");
  });
});

describe("redactUrlsInText", () => {
  it("redacts data URLs with markup, quotes, spaces and query/hash suffixes", () => {
    expect(
      redactUrlsInText('failed data:text/html,<b>"hi" there</b>?token=secret#frag\nnext'),
    ).toBe("failed data:text/html\nnext");
    expect(
      redactUrlsInText(
        'src="data:image/svg+xml,<svg>\n<b>hi</b> ?token=secret#frag" after',
      ),
    ).toBe('src="data:image/svg+xml" after');
    expect(redactUrlsInText("url(data:image/png;base64,AAAA?token=secret) rest")).toBe(
      "url(data:image/png) rest",
    );
    expect(
      redactUrlsInText("src='data:text/html,<b>it\\'s</b>?token=x' done"),
    ).toBe("src='data:text/html' done");
    expect(
      redactUrlsInText('src="data:text/html,<b>"hi" there</b>?token=secret#frag" after'),
    ).toBe('src="data:text/html" after');
  });

  it("still redacts ordinary URLs and preserves trailing punctuation", () => {
    expect(
      redactUrlsInText("see https://user:pass@example.com/a?token=x#y. done"),
    ).toBe("see https://example.com/a. done");
  });
});

describe("redactCssUrls", () => {
  it("redacts absolute, data, opaque, protocol-relative and relative CSS URLs", () => {
    expect(
      redactCssUrls('url("https://user:pass@cdn.example/bg.png?token=secret#frag")'),
    ).toBe('url("https://cdn.example/bg.png")');
    expect(
      redactCssUrls("url(https://user:pass@cdn.example/c.cur?token=cur) 4 4, auto"),
    ).toBe("url(https://cdn.example/c.cur) 4 4, auto");
    expect(redactCssUrls('url("data:image/png;base64,SECRET?token=x")')).toBe(
      'url("data:image/png")',
    );
    expect(
      redactCssUrls("url(blob:https://user:pass@cdn.example/id?token=blob)"),
    ).toBe("url(blob:https://cdn.example/id)");
    expect(redactCssUrls("url(//user:pass@cdn.example/x.png?token=secret)")).toBe(
      "url(//cdn.example/x.png)",
    );
    expect(redactCssUrls("url(/img/bg.png?token=secret#frag)")).toBe("url(/img/bg.png)");
    expect(redactCssUrls("url(#filter)")).toBe("url(#filter)");
  });

  it("preserves CSS declaration property prefixes while redacting URLs", () => {
    expect(
      redactCssUrls(
        "background-image:url(https://user:pass@cdn.example/bg.png?token=bg#f)",
      ),
    ).toBe("background-image:url(https://cdn.example/bg.png)");
    expect(
      redactCssUrls("background:url(https://user:pass@cdn.example/bg.png?token=bg#f)"),
    ).toBe("background:url(https://cdn.example/bg.png)");
    expect(
      redactCssUrls("background-image:url(https:user:pass@cdn.example/bg.png?token=bg#f)"),
    ).toBe("background-image:url(https://cdn.example/bg.png)");
    expect(
      redactCssUrls(
        "background:url(\\/user:pass@cdn.example/bg.png?token=bg#f)",
      ),
    ).toBe("background:url(\\/cdn.example/bg.png)");
    const generic = redactUrlsInText(
      "custom://user:pass@host.test/x?token=SECRET and custom:\\\\user:pass@host.test/y?token=SECRET",
    );
    expect(generic).not.toMatch(/user:pass|token=|SECRET/);
    expect(generic).toBe("custom: and custom:");
  });
});

describe("redactHtmlUrls", () => {
  it("redacts embedded, attribute, srcset and CSS URLs without leaking", () => {
    const html =
      '<div style="background:url(/img/bg.png?token=bg#f)">' +
      '<img src="//user:pass@cdn.example/i.png?token=img" ' +
      'srcset="https://user:pass@cdn.example/a.png?token=one 1x, data:image/png;base64,SECRET 2x">' +
      '<a href="/go?token=link#x">https://user:pass@example.com/t?token=text</a></div>';
    const out = redactHtmlUrls(html);
    expect(out).toContain("url(/img/bg.png)");
    expect(out).toContain('src="//cdn.example/i.png"');
    expect(out).toContain('srcset="https://cdn.example/a.png 1x, data:image/png 2x"');
    expect(out).toContain('href="/go"');
    expect(out).toContain(">https://example.com/t</a>");
    for (const secret of ["user:pass", "token=", "#f", "SECRET"]) {
      expect(out).not.toContain(secret);
    }
  });

  it("redacts HTML style URLs without collapsing CSS property names", () => {
    const html =
      '<div style="background-image:url(https://user:pass@cdn.example/bg.png?token=bg#f)"></div>' +
      '<div style="background:url(https://user:pass@cdn.example/bg2.png?token=bg2#g)"></div>' +
      '<img src="https://user:pass@cdn.example/i.png?token=img">';
    const out = redactHtmlUrls(html);
    expect(out).toContain("background-image:url(https://cdn.example/bg.png)");
    expect(out).toContain("background:url(https://cdn.example/bg2.png)");
    expect(out).toContain('src="https://cdn.example/i.png"');
    expect(out).not.toMatch(/background-image:\)|background:\)|user:pass|token=/);
  });

  it("redacts unclosed quoted and unquoted truncated URL attributes", () => {
    expect(
      redactHtmlUrls('<img src="https://user:pass@example.com/a.png?token=SECRET#frag'),
    ).toBe('<img src="https://example.com/a.png');
    expect(
      redactHtmlUrls("<img src='https://user:pass@example.com/a.png?token=SECRET#frag"),
    ).toBe("<img src='https://example.com/a.png");
    expect(redactHtmlUrls("<img src=https://user:pass@example.com/a.png?token=SECRET")).toBe(
      "<img src=https://example.com/a.png",
    );
    expect(
      redactHtmlUrls("<img src=https://user:pass@example.com/a.png?token=SECRET>"),
    ).toBe("<img src=https://example.com/a.png>");
    expect(
      redactHtmlUrls('<img src="https://user:pass@example.com/a.png?token=SECRET" alt="ok">'),
    ).toBe('<img src="https://example.com/a.png" alt="ok">');
    expect(
      redactHtmlUrls('<img src = "https://user:pass@example.com/a.png?token=SECRET" alt="ok">'),
    ).toBe('<img src = "https://example.com/a.png" alt="ok">');
    expect(
      redactHtmlUrls("<img src=https://user:pass@example.com/a.png?token=SECRET alt='ok'>"),
    ).toBe("<img src=https://example.com/a.png alt='ok'>");
    expect(redactHtmlUrls('<img src="//user:pass@cdn.example/a.png?token=SECRET')).toBe(
      '<img src="//cdn.example/a.png',
    );
    expect(redactHtmlUrls("<a href=/go?token=SECRET#frag>Close")).toBe("<a href=/go>Close");
    expect(redactHtmlUrls('<div style="background:url(/img/bg.png?token=SECRET')).toBe(
      '<div style="background:url(/img/bg.png',
    );
    const truncatedStyle = redactHtmlUrls(
      "<div style='background:url(\"https://user:pass@cdn.example/bg.png?token=SECRET",
    );
    expect(truncatedStyle).not.toContain("user:pass");
    expect(truncatedStyle).not.toContain("token=");
    expect(truncatedStyle).not.toContain("SECRET");
  });

  it("redacts data URLs truncated mid-attribute with whitespace and quotes", () => {
    const cases = [
      '<img src="data:image/svg+xml,<svg xmlns=\'http://www.w3.org/2000/svg\'><text>hi there</text> ?token=SECRET',
      "<img src='data:text/html,<b class=\"x\">hi there</b>?token=SECRET",
      '<img src="data:image/png;base64,AAA BBB?token=SECRET#frag',
      '<img src="data:image/png;base64,AAA BBB?token=SECRET#frag">',
      '<img src="data:text/html,&quot;hi there&quot;?token=SECRET',
      "<img src=data:image/png;base64,SECRET?token=SECRET",
    ];
    for (const html of cases) {
      const out = redactHtmlUrls(html);
      expect(out, html).not.toContain("SECRET");
      expect(out, html).not.toContain("token=");
      expect(out, html).not.toContain("base64");
      expect(out, html).not.toContain("hi there");
      expect(out, html).toMatch(/^<img src=['"]?data:(?:image\/svg\+xml|text\/html|image\/png)/);
    }
  });

  it("redacts unrecognized data-url and data-endpoint attributes in all quoting forms", () => {
    const cases: Array<[string, string]> = [
      [
        '<div data-url="https://user:pass@host/p?token=SECRET#f">',
        '<div data-url="https://host/p">',
      ],
      [
        "<div data-url='https://user:pass@host/p?token=SECRET#f'>",
        "<div data-url='https://host/p'>",
      ],
      [
        "<div data-url=https://user:pass@host/p?token=SECRET#f>",
        "<div data-url=https://host/p>",
      ],
      ['<div data-url="https://user:pass@host/p?token=SECRET#f', '<div data-url="https://host/p'],
      ["<div data-url='https://user:pass@host/p?token=SECRET#f", "<div data-url='https://host/p"],
      ["<div data-url=https://user:pass@host/p?token=SECRET#f", "<div data-url=https://host/p"],
      [
        '<button data-endpoint="https://user:pass@api.example/v1?token=SECRET#f">Go</button>',
        '<button data-endpoint="https://api.example/v1">Go</button>',
      ],
      [
        "<button data-endpoint='https://user:pass@api.example/v1?token=SECRET#f'>Go</button>",
        "<button data-endpoint='https://api.example/v1'>Go</button>",
      ],
      [
        "<button data-endpoint=https://user:pass@api.example/v1?token=SECRET#f>Go</button>",
        "<button data-endpoint=https://api.example/v1>Go</button>",
      ],
    ];
    for (const [html, expected] of cases) {
      const out = redactHtmlUrls(html);
      expect(out, html).toBe(expected);
      for (const secret of ["user:pass", "token=", "SECRET", "#f"]) {
        expect(out, html).not.toContain(secret);
      }
    }
  });

  it("redacts relative query tokens in unrecognized attributes without touching plain text", () => {
    expect(redactHtmlUrls('<div data-callback="/go?token=SECRET#f">')).toBe(
      '<div data-callback="/go">',
    );
    expect(redactHtmlUrls("<div data-callback='/go?token=SECRET#f'>")).toBe(
      "<div data-callback='/go'>",
    );
    expect(redactHtmlUrls("<div data-callback=/go?token=SECRET#f>")).toBe(
      "<div data-callback=/go>",
    );
    expect(
      redactHtmlUrls(
        '<img src="https://cdn.example/a.png" alt="A harmless caption" class="hero fade" data-label="plain text">',
      ),
    ).toBe(
      '<img src="https://cdn.example/a.png" alt="A harmless caption" class="hero fade" data-label="plain text">',
    );
    expect(redactHtmlUrls('<div data-note="Is this a question? Yes">')).toBe(
      '<div data-note="Is this a question? Yes">',
    );
  });
});
