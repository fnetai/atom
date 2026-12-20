// SH4: loads a lazy view's stylesheet(s) on demand before the view renders so Home's entry bundle
// stays well within 150 KiB with zero flash of unstyled content and strict `style-src 'self'` (SH3).

/** Strict single-segment root-absolute content-hashed CSS path matching `SHELL_BUILD` and `answerOfShell` (SH1, SH3). */
const SAFE_CSS_HREF = /^\/[a-z0-9-]+-[a-z0-9]{8}\.css$/;

interface StyleLink {
  rel: string;
  href: string;
  readonly sheet: unknown;
  getAttribute(name: string): string | null;
  addEventListener(type: "load" | "error", listener: () => void): void;
  removeEventListener(type: "load" | "error", listener: () => void): void;
  remove(): void;
}

interface StyleDocument {
  readonly head: {
    querySelectorAll(selector: string): Iterable<StyleLink>;
    appendChild(node: StyleLink): unknown;
  };
  createElement(tag: "link"): StyleLink;
}

const loaded = new Map<string, Promise<void>>();

/**
 * Ensures every stylesheet URL in `hrefs` is linked in `document.head` and loaded before resolving.
 * Validates each URL as a root-absolute content-hashed `.css` asset, deduplicates concurrent and
 * repeat calls, cleans up both event listeners on settlement, and removes failed `<link>` elements
 * and cache entries so retries can succeed.
 */
export function ensureCss(...hrefs: string[]): Promise<void> {
  if (hrefs.length === 0) return Promise.resolve();
  for (const href of hrefs) {
    if (!SAFE_CSS_HREF.test(href)) {
      return Promise.reject(new Error(`Refused unsafe stylesheet path: ${href}`));
    }
  }
  const doc = (globalThis as { document?: StyleDocument }).document;
  if (doc === undefined) return Promise.resolve();
  const tasks = hrefs.map(href => {
    const existing = loaded.get(href);
    if (existing !== undefined) return existing;

    let resolve!: () => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Record before mutating the DOM so even a synchronous `error` event evicts the right entry.
    loaded.set(href, promise);

    const watch = (node: StyleLink) => {
      const cleanup = () => {
        node.removeEventListener("load", onLoad);
        node.removeEventListener("error", onError);
      };
      const onLoad = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        if (loaded.get(href) === promise) loaded.delete(href);
        node.remove();
        reject(new Error(`Failed to load stylesheet ${href}`));
      };
      node.addEventListener("load", onLoad);
      node.addEventListener("error", onError);
    };

    for (const node of doc.head.querySelectorAll('link[rel="stylesheet"]')) {
      if (node.getAttribute("href") === href) {
        if (node.sheet != null) {
          resolve();
          return promise;
        }
        watch(node);
        return promise;
      }
    }

    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    watch(link);
    doc.head.appendChild(link);
    return promise;
  });
  return tasks.length === 1 ? tasks[0]! : Promise.all(tasks).then(() => {});
}
