/** What to do with a site's own requests. */
export interface Observer {
  /** A name for requests worth following, or undefined to leave them alone. */
  match(url: string): string | undefined;
  /** Whether the bodies of these requests are read, not only their headers. */
  reads(name: string): boolean;
  report(name: string, requestBody: unknown, responseBody: string): void;
  authorization?(value: string): void;
}

/** The answer as text, whichever form the site asked for. LeetCode uses blobs. */
async function textOf(xhr: XMLHttpRequest): Promise<string> {
  const response: unknown = xhr.response;
  if (typeof response === "string") return response;
  if (response instanceof Blob) return response.text();
  if (response instanceof ArrayBuffer) return new TextDecoder().decode(response);
  return JSON.stringify(response);
}

/** Watches the page's fetch and XMLHttpRequest calls without changing them. */
export function observe(observer: Observer): void {
  const report = (name: string, request: unknown, response: string) => {
    try {
      observer.report(name, request, response);
    } catch {
      // Never let a surprise here break the site.
    }
  };

  const originalFetch = window.fetch;
  window.fetch = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    const name = observer.match(input instanceof Request ? input.url : String(input));
    if (!name) return Reflect.apply(originalFetch, this, [input, init]);

    let body: Promise<unknown> = Promise.resolve(init?.body);
    try {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const value = headers.get("authorization");
      if (value) observer.authorization?.(value);
      if (init?.body === undefined && input instanceof Request && observer.reads(name)) {
        body = input.clone().text().catch(() => undefined);
      }
    } catch {
      // The site's own call below reports any real problem.
    }
    const response: Response = await Reflect.apply(originalFetch, this, [input, init]);
    if (response.ok && observer.reads(name)) {
      const copy = response.clone();
      void Promise.all([body, copy.text()]).then(([sent, received]) => report(name, sent, received), () => {});
    }
    return response;
  };

  const names = new WeakMap<XMLHttpRequest, string>();
  const { open, send, setRequestHeader } = XMLHttpRequest.prototype;

  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: unknown[]) {
    const name = observer.match(String(args[1]));
    if (name) names.set(this, name);
    else names.delete(this);
    return Reflect.apply(open, this, args);
  } as typeof open;

  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (names.has(this) && name.toLowerCase() === "authorization") observer.authorization?.(value);
    return Reflect.apply(setRequestHeader, this, [name, value]);
  };

  XMLHttpRequest.prototype.send = function (body) {
    const name = names.get(this);
    if (name && observer.reads(name)) {
      this.addEventListener(
        "load",
        () => {
          if (this.status < 200 || this.status > 299) return;
          void textOf(this).then((text) => report(name, body, text), () => {});
        },
        { once: true },
      );
    }
    return Reflect.apply(send, this, [body]);
  };
}
