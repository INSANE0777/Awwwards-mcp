// Structural selector path matching the observed-motion/census convention:
// lowercase tag + `:nth-of-type(n)` only when same-tag siblings exist, bounded
// to 64 ancestor levels, 4096 sibling steps and 200 chars. Kept self-contained
// so the benchmark runner can serialize it into page.evaluate.
export function structuralSelectorPath(el: any): string {
  const MAX_SIBLING_STEPS = 4096;
  const MAX_SELECTOR_CHARS = 200;
  function nthOfTypeSuffix(node: any): string | null {
    const tagName = String(node.tagName || "");
    let index = 1;
    let hasSibling = false;
    let hasSiblingApi = false;
    try {
      hasSiblingApi =
        node.previousElementSibling !== undefined || node.nextElementSibling !== undefined;
    } catch {
      hasSiblingApi = false;
    }
    if (hasSiblingApi) {
      let prev: any = null;
      try {
        prev = node.previousElementSibling;
      } catch {
        prev = null;
      }
      let steps = 0;
      while (prev) {
        if (steps >= MAX_SIBLING_STEPS) return null;
        if (String(prev.tagName || "") === tagName) {
          index++;
          hasSibling = true;
        }
        try {
          prev = prev.previousElementSibling;
        } catch {
          prev = null;
        }
        steps++;
      }
      if (!hasSibling) {
        let next: any = null;
        try {
          next = node.nextElementSibling;
        } catch {
          next = null;
        }
        steps = 0;
        while (next) {
          if (steps >= MAX_SIBLING_STEPS) return null;
          if (String(next.tagName || "") === tagName) {
            hasSibling = true;
            break;
          }
          try {
            next = next.nextElementSibling;
          } catch {
            next = null;
          }
          steps++;
        }
      }
    } else {
      let found = false;
      let sameBefore = 0;
      let steps = 0;
      try {
        const parent = node.parentElement;
        if (parent) {
          const kids = parent.children;
          const total = kids ? Number(kids.length) || 0 : 0;
          for (let i = 0; i < total; i++) {
            if (steps >= MAX_SIBLING_STEPS) return null;
            const kid = kids[i];
            if (kid === node) {
              found = true;
              index = sameBefore + 1;
              if (hasSibling) break;
            } else if (kid && String(kid.tagName || "") === tagName) {
              if (!found) {
                sameBefore++;
                index = sameBefore + 1;
                hasSibling = true;
              } else {
                hasSibling = true;
                break;
              }
            }
            steps++;
          }
          if (!found) return null;
        }
      } catch {
        return null;
      }
    }
    return hasSibling ? ":nth-of-type(" + index + ")" : "";
  }
  const parts: string[] = [];
  let node = el;
  for (let depth = 0; node && depth < 64; depth++) {
    const suffix = nthOfTypeSuffix(node);
    if (suffix === null) return "";
    const tag = String(node.tagName || "*").toLowerCase();
    parts.unshift(tag + suffix);
    node = node.parentElement;
  }
  if (node) return "";
  const path = parts.join(">");
  return path.length > MAX_SELECTOR_CHARS ? "" : path;
}
