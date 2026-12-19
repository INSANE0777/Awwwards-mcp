/**
 * Bounded overlay/consent dismissal shared by browser tools.
 *
 * Safety model: only click controls inside a visible overlay/dialog or a known
 * consent widget, and only when every label is an explicit dismiss/deny phrase.
 * Never accept, allow, submit, navigate, or click page-body-sized elements.
 */

export interface DismissResult {
  dismissed: string[];
  attempted: number;
  /** Present and true when page.url() changed while dismissing. */
  urlChanged?: boolean;
}

const HARD_MAX_CLICKS = 10;
const DEFAULT_MAX_CLICKS = 6;
const HARD_MAX_WAIT_MS = 1000;
const DEFAULT_WAIT_MS = 150;
const MAX_LABEL_CHARS = 60;

const UNSAFE_LABEL_TOKENS =
  /\b(?:accept|agree|allow|login|log\s*in|sign\s*up|sign\s*in|register|buy|purchase|order|pay|checkout|subscribe|submit|confirm|start|continue\s+shopping|proceed|okay|ok|yes)\b/;
const SAFE_LABEL_RE =
  /^(?:(?:deny|reject|decline)(?:\s+(?:all|optional|non-essential|nonessential|cookies|tracking)){0,3}|not\s+now|no,?\s+thanks|got\s+it|dismiss|continue\s+without\s+accepting(?:\s+cookies)?|close(?:\s+(?:this\s+)?(?:dialog|modal|popup|banner|overlay|window|prompt|notice))?|x)$/;

function normalizeLabelText(raw: string): string {
  let s = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!s || s.length > 64) return "";
  if (/^[×✕✖x]$/.test(s)) return s;
  s = s.replace(/^[×✕✖]\s*/, "").replace(/\s*[×✕✖]$/, "");
  s = s
    .replace(/^["'`«»‹›(\[]+/, "")
    .replace(/["'`«»‹›)\]}.!?…:;,]+$/, "");
  return s;
}

/**
 * PURE: strict whole-label allowlist. "Continue shopping" is rejected: only
 * the explicit "Continue without accepting" consent-deny phrase is safe.
 */
export function isSafeDismissLabel(text: string): boolean {
  const s = normalizeLabelText(text);
  if (!s) return false;
  if (/^[×✕✖x]$/.test(s)) return true;
  if (UNSAFE_LABEL_TOKENS.test(s)) return false;
  return SAFE_LABEL_RE.test(s);
}

/**
 * Runs IN THE PAGE via page.evaluate: bounded scan of fixed/absolute/sticky
 * overlays, dialogs and known consent widgets. Stays self-contained (no outer
 * refs, no arrows, browser globals via globalThis, no DOM lib types).
 */
export const DISMISS_OVERLAYS_SNIPPET = function (maxClicks?: number): {
  dismissed: string[];
  attempted: number;
} {
  const g = globalThis as any;
  const result: { dismissed: string[]; attempted: number } = { dismissed: [], attempted: 0 };
  try {
    const doc = g.document;
    if (!doc || typeof doc.querySelectorAll !== "function") return result;

    const HARD_MAX = 10;
    const DEFAULT_MAX = 6;
    const MAX_ANCESTOR_DEPTH = 24;
    let cap = DEFAULT_MAX;
    try {
      const n = Number(maxClicks);
      if (Number.isFinite(n)) cap = Math.max(0, Math.min(HARD_MAX, Math.floor(n)));
    } catch {}
    if (cap <= 0) return result;

    function attr(el: any, name: string): string {
      try {
        if (el && typeof el.getAttribute === "function") {
          const v = el.getAttribute(name);
          if (v !== null && v !== undefined) return String(v);
        }
      } catch {}
      try {
        const key = String(name).toLowerCase();
        if (key === "title" && el && el.title !== undefined && el.title !== null) {
          return String(el.title);
        }
        if (key === "aria-label" && el && el["aria-label"] !== undefined && el["aria-label"] !== null) {
          return String(el["aria-label"]);
        }
        if (key === "href" && el && el.href !== undefined && el.href !== null) return String(el.href);
        if (key === "type" && el && el.type !== undefined && el.type !== null) return String(el.type);
        if (key === "id" && el && el.id !== undefined && el.id !== null) return String(el.id);
      } catch {}
      return "";
    }

    function hasAttr(el: any, name: string): boolean {
      try {
        if (el && typeof el.hasAttribute === "function") return !!el.hasAttribute(name);
      } catch {}
      try {
        if (el && typeof el.getAttribute === "function") {
          const v = el.getAttribute(name);
          return v !== null && v !== undefined;
        }
      } catch {}
      return false;
    }

    function boundedText(root: any, cap: number): string {
      try {
        if (!root) return "";
        const kids = root.childNodes;
        if (kids === undefined || kids === null || typeof kids.length !== "number") {
          return String(root.textContent == null ? "" : root.textContent).slice(0, cap);
        }
        let out = "";
        const stack: any[] = [root];
        let visited = 0;
        while (stack.length > 0 && visited < 300 && out.length < cap) {
          const node = stack.pop();
          visited++;
          if (!node) continue;
          const nt = Number(node.nodeType);
          if (nt === 3 || nt === 4) {
            let chunk = node.nodeValue;
            if (chunk === undefined || chunk === null) chunk = node.textContent;
            out += String(chunk == null ? "" : chunk);
            continue;
          }
          const children = node && node.childNodes;
          if (!children || typeof children.length !== "number") continue;
          const n = Math.min(Number(children.length) || 0, 100);
          for (let i = n - 1; i >= 0; i--) stack.push(children[i]);
        }
        return out.slice(0, cap);
      } catch {
        return "";
      }
    }

    function safeLabel(raw: any): boolean {
      try {
        let s = String(raw == null ? "" : raw)
          .replace(/\s+/g, " ")
          .trim()
          .toLowerCase();
        if (!s || s.length > 64) return false;
        if (/^[×✕✖x]$/.test(s)) return true;
        s = s.replace(/^[×✕✖]\s*/, "").replace(/\s*[×✕✖]$/, "");
        s = s
          .replace(/^["'`«»‹›(\[]+/, "")
          .replace(/["'`«»‹›)\]}.!?…:;,]+$/, "");
        if (!s) return false;
        if (
          /(^|[^a-z])(accept|agree|allow|login|log\s*in|sign\s*up|sign\s*in|register|buy|purchase|order|pay|checkout|subscribe|submit|confirm|start|continue\s+shopping|proceed|okay|ok|yes)([^a-z]|$)/.test(
            s,
          )
        ) {
          return false;
        }
        if (
          /^(?:(?:deny|reject|decline)(?:\s+(?:all|optional|non-essential|nonessential|cookies|tracking)){0,3}|not\s+now|no,?\s+thanks|got\s+it|dismiss|continue\s+without\s+accepting(?:\s+cookies)?|close(?:\s+(?:this\s+)?(?:dialog|modal|popup|banner|overlay|window|prompt|notice))?|x)$/.test(
            s,
          )
        ) {
          return true;
        }
        return false;
      } catch {
        return false;
      }
    }

    function styleOf(el: any): any {
      try {
        if (typeof g.getComputedStyle === "function") return g.getComputedStyle(el);
      } catch {}
      return null;
    }

    function rectOf(el: any): any {
      try {
        if (el && typeof el.getBoundingClientRect === "function") {
          const r = el.getBoundingClientRect();
          if (r) return r;
        }
      } catch {}
      return null;
    }

    function viewportSize(): { w: number; h: number } {
      let w = 0;
      let h = 0;
      try {
        w = Number(g.innerWidth) || 0;
        h = Number(g.innerHeight) || 0;
      } catch {}
      try {
        if ((!w || !h) && doc.documentElement) {
          w = w || Number(doc.documentElement.clientWidth) || 0;
          h = h || Number(doc.documentElement.clientHeight) || 0;
        }
      } catch {}
      if (!(w > 0)) w = 1024;
      if (!(h > 0)) h = 768;
      return { w: w, h: h };
    }

    const vp = viewportSize();

    function intersectionOk(r: any, vw: number, vh: number): boolean {
      try {
        const left = r.left !== undefined ? Number(r.left) : Number(r.x);
        const top = r.top !== undefined ? Number(r.top) : Number(r.y);
        if (!Number.isFinite(left) || !Number.isFinite(top)) return true;
        const w = Number(r.width) || 0;
        const h = Number(r.height) || 0;
        if (left + w <= 0 || top + h <= 0) return false;
        if (left >= vw || top >= vh) return false;
        return true;
      } catch {
        return false;
      }
    }

    function isVisible(el: any): boolean {
      try {
        if (!el) return false;
        if (el.hidden === true) return false;
        if (hasAttr(el, "hidden")) return false;
        const tag = String(el.tagName || "").toUpperCase();
        if (tag === "BODY" || tag === "HTML") return false;
        let effectiveOpacity = 1;
        const s = styleOf(el);
        if (s) {
          if (String(s.display || "").toLowerCase() === "none") return false;
          const vis = String(s.visibility || "").toLowerCase();
          if (vis === "hidden" || vis === "collapse") return false;
          const op = parseFloat(String(s.opacity === undefined || s.opacity === null ? "1" : s.opacity));
          if (Number.isFinite(op)) {
            if (!(op > 0.05)) return false;
            effectiveOpacity = op;
          }
        }
        let ancestor: any = null;
        try {
          ancestor =
            el.parentElement ||
            (el.parentNode && el.parentNode.nodeType === 1 ? el.parentNode : null);
        } catch {}
        for (let depth = 0; ancestor && depth < MAX_ANCESTOR_DEPTH; depth++) {
          if (ancestor.hidden === true) return false;
          if (hasAttr(ancestor, "hidden")) return false;
          const as = styleOf(ancestor);
          if (as) {
            if (String(as.display || "").toLowerCase() === "none") return false;
            const avis = String(as.visibility || "").toLowerCase();
            if (avis === "hidden" || avis === "collapse") return false;
            const aop = parseFloat(
              String(as.opacity === undefined || as.opacity === null ? "1" : as.opacity),
            );
            if (Number.isFinite(aop)) {
              effectiveOpacity *= aop;
              if (!(effectiveOpacity > 0.05)) return false;
            }
          }
          const ancestorTag = String(ancestor.tagName || "").toUpperCase();
          if (ancestorTag === "HTML") break;
          try {
            ancestor =
              ancestor.parentElement ||
              (ancestor.parentNode && ancestor.parentNode.nodeType === 1
                ? ancestor.parentNode
                : null);
          } catch {
            ancestor = null;
          }
        }
        const r = rectOf(el);
        if (!r) return false;
        const w = Number(r.width) || 0;
        const h = Number(r.height) || 0;
        if (!(w >= 1 && h >= 1)) return false;
        const vpNow = viewportSize();
        if (!intersectionOk(r, vpNow.w, vpNow.h)) return false;
        return true;
      } catch {
        return false;
      }
    }

    function isDisabled(el: any): boolean {
      try {
        if (el.disabled === true) return true;
        if (hasAttr(el, "disabled")) return true;
        if (attr(el, "aria-disabled").toLowerCase() === "true") return true;
        return false;
      } catch {
        return true;
      }
    }

    function isSubmitLike(el: any): boolean {
      try {
        const tag = String(el.tagName || "").toUpperCase();
        let rawType = "";
        try {
          // Real DOM buttons report .type === "submit" by default even without
          // the attribute; trust the attribute there so non-form buttons work.
          if (el && el.nodeType === 1 && typeof el.getAttribute === "function") {
            const v = el.getAttribute("type");
            rawType = v === null || v === undefined ? "" : String(v);
          } else {
            rawType = attr(el, "type");
          }
        } catch {
          rawType = "";
        }
        const type = rawType.toLowerCase();
        if (type === "submit" || type === "image" || type === "reset") return true;
        if (tag === "BUTTON" && el.form && type !== "button") return true;
        if (attr(el, "formaction") !== "" || attr(el, "formmethod") !== "") return true;
        const onclick = attr(el, "onclick").slice(0, 500);
        if (onclick && /(?:submit\s*\(|requestSubmit\s*\()/i.test(onclick)) return true;
        const href = attr(el, "href").slice(0, 500);
        if (href && /^javascript:/i.test(href) && /(?:submit|requestSubmit)/i.test(href)) return true;
        return false;
      } catch {
        return true;
      }
    }

    function isUnsafeLink(el: any): boolean {
      try {
        if (!el) return true;
        const tag = String(el.tagName || "").toUpperCase();
        if (tag === "AREA" || tag === "LABEL") return true;
        // Never activate any element carrying href or xlink:href, including
        // anchors, areas, SVG links, and arbitrary elements with href.
        if (hasAttr(el, "href") || hasAttr(el, "xlink:href")) return true;
        try {
          if (
            typeof el.getAttributeNS === "function" &&
            el.getAttributeNS("http://www.w3.org/1999/xlink", "href") !== null
          ) {
            return true;
          }
        } catch {}
        // A control nested inside a link activates the link on click, so walk
        // bounded ancestors and reject anchors and any href-carrying ancestor.
        let ancestor: any = null;
        try {
          ancestor =
            el.parentElement ||
            (el.parentNode && el.parentNode.nodeType === 1 ? el.parentNode : null);
        } catch {}
        for (let depth = 0; ancestor && depth < MAX_ANCESTOR_DEPTH; depth++) {
          const ancestorTag = String(ancestor.tagName || "").toUpperCase();
          if (ancestorTag === "A" || ancestorTag === "AREA" || ancestorTag === "LABEL") {
            return true;
          }
          if (hasAttr(ancestor, "href") || hasAttr(ancestor, "xlink:href")) return true;
          try {
            if (
              typeof ancestor.getAttributeNS === "function" &&
              ancestor.getAttributeNS("http://www.w3.org/1999/xlink", "href") !== null
            ) {
              return true;
            }
          } catch {}
          try {
            ancestor =
              ancestor.parentElement ||
              (ancestor.parentNode && ancestor.parentNode.nodeType === 1
                ? ancestor.parentNode
                : null);
          } catch {
            ancestor = null;
          }
        }
        // Ancestors remain beyond the depth bound: fail closed rather than
        // assuming the unseen chain has no link.
        if (ancestor) return true;
        return false;
      } catch {
        return true;
      }
    }

    function isHuge(el: any, r: any): boolean {
      try {
        const tag = String(el.tagName || "").toUpperCase();
        if (tag === "BODY" || tag === "HTML") return true;
        const vpNow = viewportSize();
        const w = Number(r.width) || 0;
        const h = Number(r.height) || 0;
        if (w >= vpNow.w * 0.9 && h >= vpNow.h * 0.9) return true;
        if (w * h > vpNow.w * vpNow.h * 0.5) return true;
        return false;
      } catch {
        return true;
      }
    }

    function isCovered(el: any, r: any): boolean {
      try {
        if (typeof doc.elementFromPoint !== "function") return false;
        const left = r.left !== undefined ? Number(r.left) : Number(r.x);
        const top = r.top !== undefined ? Number(r.top) : Number(r.y);
        const w = Number(r.width) || 0;
        const h = Number(r.height) || 0;
        if (!Number.isFinite(left) || !Number.isFinite(top) || w <= 0 || h <= 0) return false;
        const hit = doc.elementFromPoint(left + w / 2, top + h / 2);
        if (!hit) return false;
        if (hit === el) return false;
        if (typeof el.contains === "function" && el.contains(hit)) return false;
        return true;
      } catch {
        return false;
      }
    }

    function labelsOf(el: any): string[] {
      const out: string[] = [];
      try {
        const rawText = boundedText(el, 4000)
          .replace(/\s+/g, " ")
          .trim();
        if (rawText.length > 200) return [];
        if (rawText) out.push(rawText.slice(0, 120));
      } catch {}
      try {
        const aria = attr(el, "aria-label").replace(/\s+/g, " ").trim();
        if (aria) out.push(aria.slice(0, 120));
      } catch {}
      try {
        const title = attr(el, "title").replace(/\s+/g, " ").trim();
        if (title) out.push(title.slice(0, 120));
      } catch {}
      if (out.length === 0) {
        try {
          if (String(el.tagName || "").toUpperCase() === "INPUT") {
            const value = String(el.value == null ? "" : el.value)
              .replace(/\s+/g, " ")
              .trim();
            if (value) out.push(value.slice(0, 120));
          }
        } catch {}
      }
      return out;
    }

    function describe(el: any): string {
      try {
        const tag =
          String(el.tagName || "element")
            .toLowerCase()
            .replace(/[^a-z0-9-]/g, "")
            .slice(0, 16) || "element";
        let out = tag;
        const rawId = el.id !== undefined && el.id !== null ? String(el.id) : attr(el, "id");
        const id = rawId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 30);
        if (id) {
          out += "#" + id;
        } else {
          let cls = "";
          try {
            const cl = el.classList;
            if (cl && typeof cl.length === "number" && cl.length > 0) cls = String(cl[0]);
            else if (typeof el.className === "string") cls = el.className.split(/\s+/)[0] || "";
          } catch {}
          cls = cls.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
          if (cls) out += "." + cls;
        }
        let text = "";
        try {
          text = boundedText(el, 4000)
            .replace(/\s+/g, " ")
            .trim();
        } catch {}
        if (!text) text = attr(el, "aria-label") || attr(el, "title");
        text = String(text).replace(/"/g, "'").slice(0, 28);
        if (text) out += ' "' + text + '"';
        return out.slice(0, 60);
      } catch {
        return "element";
      }
    }

    function isControl(el: any): boolean {
      try {
        const tag = String(el.tagName || "").toUpperCase();
        if (tag === "BUTTON" || tag === "A") return true;
        return attr(el, "role").toLowerCase() === "button";
      } catch {
        return false;
      }
    }

    function isSafeActivation(el: any): boolean {
      try {
        const tag = String(el.tagName || "").toUpperCase();
        if (tag === "BUTTON") return true;
        if (tag === "INPUT") return attr(el, "type").toLowerCase() === "button";
        return attr(el, "role").toLowerCase() === "button";
      } catch {
        return false;
      }
    }

    const clickedEls: any[] = [];

    function canClick(el: any, known: boolean): boolean {
      try {
        if (!el) return false;
        let seen = false;
        for (let i = 0; i < clickedEls.length; i++) {
          if (clickedEls[i] === el) {
            seen = true;
            break;
          }
        }
        if (seen) return false;
        const tag = String(el.tagName || "").toUpperCase();
        if (tag === "BODY" || tag === "HTML" || tag === "LABEL" || tag === "AREA") return false;
        if (known) {
          if (!isSafeActivation(el)) return false;
        } else if (!isControl(el)) {
          return false;
        }
        if (typeof el.click !== "function") return false;
        if (!isVisible(el)) return false;
        if (isDisabled(el)) return false;
        if (isSubmitLike(el)) return false;
        if (isUnsafeLink(el)) return false;
        const r = rectOf(el);
        if (!r) return false;
        if (isHuge(el, r)) return false;
        if (isCovered(el, r)) return false;
        const labels = labelsOf(el);
        if (labels.length === 0) return false;
        for (let i = 0; i < labels.length; i++) {
          if (!safeLabel(labels[i])) return false;
        }
        return true;
      } catch {
        return false;
      }
    }

    function isUsableRoot(el: any): boolean {
      try {
        if (!el) return false;
        const tag = String(el.tagName || "").toUpperCase();
        if (tag === "BODY" || tag === "HTML") return false;
        if (!isVisible(el)) return false;
        const r = rectOf(el);
        if (!r) return false;
        const w = Number(r.width) || 0;
        const h = Number(r.height) || 0;
        if (!(w >= 1 && h >= 1)) return false;
        if (w * h > vp.w * vp.h * 4) return false;
        return true;
      } catch {
        return false;
      }
    }

    const KNOWN_SELECTORS = [
      "#onetrust-reject-all-handler",
      "#onetrust-close-btn-container button",
      ".onetrust-close-btn-handler",
      "#didomi-notice-disagree-button",
      "#CybotCookiebotDialogBodyButtonDecline",
      "#truste-consent-required",
      "[data-testid='uc-deny-all-button']",
      "[data-testid='uc-reject-all-button']",
    ];
    const KNOWN_CONTAINER_SELECTORS = [
      "#onetrust-banner-sdk",
      "#onetrust-consent-sdk",
      "#onetrust-pc-sdk",
      "#CybotCookiebotDialog",
      "#didomi-host",
      "#didomi-notice",
      "#truste-consent-track",
    ];
    const knownEls: any[] = [];
    function addKnown(el: any): void {
      try {
        if (!el || knownEls.length >= 20) return;
        for (let i = 0; i < knownEls.length; i++) {
          if (knownEls[i] === el) return;
        }
        knownEls.push(el);
      } catch {}
    }
    for (let i = 0; i < KNOWN_SELECTORS.length; i++) {
      try {
        const list = doc.querySelectorAll(KNOWN_SELECTORS[i]);
        const n = Math.min(Number(list && list.length) || 0, 5);
        for (let j = 0; j < n; j++) addKnown(list[j]);
      } catch {}
    }

    const roots: any[] = [];
    const rootSeen: any[] = [];
    function addRoot(el: any): void {
      try {
        if (!el || rootSeen.length >= 40) return;
        for (let i = 0; i < rootSeen.length; i++) {
          if (rootSeen[i] === el) return;
        }
        rootSeen.push(el);
        roots.push(el);
      } catch {}
    }

    function cueTextOf(el: any): string {
      let out = "";
      function push(value: any, cap: number): void {
        let s = "";
        try {
          s = String(value == null ? "" : value)
            .replace(/\s+/g, " ")
            .trim();
        } catch {
          s = "";
        }
        if (!s || out.length >= 600) return;
        out += (out ? " " : "") + s.slice(0, cap);
      }
      try {
        const id = el && el.id !== undefined && el.id !== null ? el.id : attr(el, "id");
        push(id, 120);
      } catch {}
      try {
        let cls = "";
        if (el && typeof el.className === "string") cls = el.className;
        if (!cls) cls = attr(el, "class");
        if (!cls && el && el.classList && typeof el.classList.length === "number") {
          const parts: string[] = [];
          for (let i = 0; i < el.classList.length && i < 12; i++) {
            parts.push(String(el.classList[i]));
          }
          cls = parts.join(" ");
        }
        push(cls, 240);
      } catch {}
      try {
        push(attr(el, "aria-label"), 160);
      } catch {}
      try {
        push(attr(el, "title"), 160);
      } catch {}
      return out.slice(0, 600);
    }

    function hasOverlayCue(el: any): boolean {
      try {
        return /(cookie|consent|gdpr|privacy|banner|modal|dialog|overlay|popup|notice)/i.test(
          cueTextOf(el),
        );
      } catch {
        return false;
      }
    }

    function isLargeHighZOverlay(style: any, r: any): boolean {
      try {
        if (!style || !r) return false;
        const pos = String(style.position || "").toLowerCase();
        if (pos !== "fixed" && pos !== "absolute") return false;
        const z = parseInt(String(style.zIndex), 10);
        if (!Number.isFinite(z) || z < 100) return false;
        const w = Number(r.width) || 0;
        const h = Number(r.height) || 0;
        return w >= vp.w * 0.5 && h >= vp.h * 0.5;
      } catch {
        return false;
      }
    }

    try {
      const dialogs = doc.querySelectorAll("dialog[open], [role='dialog'], [aria-modal='true']");
      const dn = Math.min(Number(dialogs && dialogs.length) || 0, 10);
      for (let i = 0; i < dn && roots.length < 40; i++) {
        if (isUsableRoot(dialogs[i])) addRoot(dialogs[i]);
      }
    } catch {}
    try {
      for (let i = 0; i < KNOWN_CONTAINER_SELECTORS.length && roots.length < 40; i++) {
        const list = doc.querySelectorAll(KNOWN_CONTAINER_SELECTORS[i]);
        const n = Math.min(Number(list && list.length) || 0, 3);
        for (let j = 0; j < n && roots.length < 40; j++) {
          if (isUsableRoot(list[j])) addRoot(list[j]);
        }
      }
    } catch {}
    try {
      const all = doc.querySelectorAll("*");
      const an = Math.min(Number(all && all.length) || 0, 2500);
      for (let i = 0; i < an && roots.length < 40; i++) {
        const el = all[i];
        if (!el) continue;
        const tag = String(el.tagName || "").toUpperCase();
        if (tag === "BODY" || tag === "HTML") continue;
        const s = styleOf(el);
        if (!s) continue;
        const pos = String(s.position || "").toLowerCase();
        if (pos !== "fixed" && pos !== "absolute" && pos !== "sticky") continue;
        if (!isUsableRoot(el)) continue;
        const r = rectOf(el);
        if (!r) continue;
        const w = Number(r.width) || 0;
        const h = Number(r.height) || 0;
        if (pos === "absolute" && w * h > vp.w * vp.h * 2) continue;
        if (!hasOverlayCue(el) && !isLargeHighZOverlay(s, r)) continue;
        addRoot(el);
      }
    } catch {}

    function tryClick(el: any, known: boolean): void {
      try {
        if (result.attempted >= cap) return;
        if (!canClick(el, known)) return;
        clickedEls.push(el);
        const label = describe(el);
        result.attempted++;
        try {
          el.click();
        } catch {
          return;
        }
        result.dismissed.push(label.slice(0, 60));
      } catch {}
    }

    for (let i = 0; i < knownEls.length && result.attempted < cap; i++) {
      tryClick(knownEls[i], true);
    }
    for (let ri = 0; ri < roots.length && result.attempted < cap; ri++) {
      const root = roots[ri];
      try {
        if (isControl(root)) tryClick(root, false);
      } catch {}
      if (result.attempted >= cap) break;
      let list: any = null;
      try {
        if (root && typeof root.querySelectorAll === "function") {
          list = root.querySelectorAll("button, a, [role='button']");
        }
      } catch {}
      if (!list) continue;
      const n = Math.min(Number(list.length) || 0, 80);
      for (let j = 0; j < n && result.attempted < cap; j++) {
        tryClick(list[j], false);
      }
    }
  } catch {}
  return { dismissed: result.dismissed.slice(0, 10), attempted: result.attempted };
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (n === Infinity) return max;
  if (n === -Infinity) return min;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function normalizeDismissed(raw: any, limit: number): string[] {
  const list = raw && Array.isArray(raw.dismissed) ? raw.dismissed : [];
  const out: string[] = [];
  for (let i = 0; i < list.length && out.length < limit; i++) {
    const item = list[i];
    if (typeof item !== "string") continue;
    const label = item.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_CHARS);
    if (label) out.push(label);
  }
  return out;
}

function pageUrlOf(page: any): string | null {
  try {
    if (typeof page?.url === "function") {
      const value = page.url();
      return typeof value === "string" ? value : null;
    }
  } catch {}
  return null;
}

/**
 * Never throws. Runs the bounded in-page dismissal, presses Escape once when a
 * dismiss click was attempted (a dialog may remain), waits a bounded settle
 * window, and returns a normalized bounded result. Dismiss clicks may run page
 * handlers; urlChanged reports whether page.url() moved during dismissal.
 */
export async function dismissOverlays(
  page: any,
  opts?: { maxClicks?: number; waitMs?: number },
): Promise<DismissResult> {
  const empty: DismissResult = { dismissed: [], attempted: 0 };
  if (!page || typeof page.evaluate !== "function") return empty;
  const maxClicks = clampInt(opts?.maxClicks, 0, HARD_MAX_CLICKS, DEFAULT_MAX_CLICKS);
  const waitMs = clampInt(opts?.waitMs, 0, HARD_MAX_WAIT_MS, DEFAULT_WAIT_MS);
  const beforeUrl = pageUrlOf(page);

  let raw: any;
  try {
    raw =
      opts?.maxClicks !== undefined
        ? await page.evaluate(DISMISS_OVERLAYS_SNIPPET, maxClicks)
        : await page.evaluate(DISMISS_OVERLAYS_SNIPPET);
  } catch {
    return empty;
  }

  const dismissed = normalizeDismissed(raw, maxClicks);
  let attempted = 0;
  try {
    const n = Number(raw && raw.attempted);
    attempted = Number.isFinite(n) && n >= 0 ? Math.floor(n) : dismissed.length;
  } catch {
    attempted = dismissed.length;
  }
  attempted = Math.max(attempted, dismissed.length);
  attempted = Math.min(maxClicks, attempted);

  if (attempted > 0) {
    try {
      await page.keyboard?.press?.("Escape");
    } catch {}
  }

  if (waitMs > 0) {
    try {
      if (typeof page.waitForTimeout === "function") await page.waitForTimeout(waitMs);
    } catch {}
  }

  const afterUrl = pageUrlOf(page);
  const result: DismissResult = { dismissed, attempted };
  if (beforeUrl !== null && afterUrl !== null && beforeUrl !== afterUrl) {
    result.urlChanged = true;
  }
  return result;
}
