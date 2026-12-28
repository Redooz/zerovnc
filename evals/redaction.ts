export const REDACTED = "[REDACTED]";

function normalizeSecrets(secrets: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const secret of secrets) {
    if (secret.length > 0) unique.add(secret);
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceAllSecrets(text: string, known: readonly string[]): string {
  const pattern = new RegExp(known.map(escapeRegex).join("|"), "g");
  return text.replace(pattern, REDACTED);
}

function safeDecodeURIComponent(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function redactUrl(url: URL, known: readonly string[]): string {
  if (!url.href.startsWith(`${url.protocol}//`)) {
    return replaceAllSecrets(safeDecodeURIComponent(url.href), known);
  }
  const hasAuth = url.username !== "" || url.password !== "";
  const user = replaceAllSecrets(safeDecodeURIComponent(url.username), known);
  const pass = replaceAllSecrets(safeDecodeURIComponent(url.password), known);
  const auth = hasAuth ? `${user}${url.password !== "" ? `:${pass}` : ""}@` : "";
  const host = replaceAllSecrets(url.host, known);
  const pathname = replaceAllSecrets(safeDecodeURIComponent(url.pathname), known);
  const search =
    url.search.length > 0
      ? `?${replaceAllSecrets(safeDecodeURIComponent(url.search.slice(1).replaceAll("+", " ")), known)}`
      : "";
  const hash = url.hash.length > 0 ? `#${replaceAllSecrets(safeDecodeURIComponent(url.hash.slice(1)), known)}` : "";
  return `${url.protocol}//${auth}${host}${pathname}${search}${hash}`;
}

function defineOwnDataProperty(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function countLeakedSecrets(text: string, secrets: readonly string[]): number {
  const unique = new Set<string>();
  for (const secret of secrets) {
    if (secret.length > 0 && text.includes(secret)) unique.add(secret);
  }
  return unique.size;
}

export function redactText(text: string, secrets: readonly string[]): string {
  const known = normalizeSecrets(secrets);
  if (known.length === 0) return text;
  return replaceAllSecrets(text, known);
}

export function redactValue<T>(value: T, secrets: readonly string[]): T {
  const known = normalizeSecrets(secrets);
  if (known.length === 0) return value;
  return redactNode(value, known, new WeakMap<object, unknown>()) as T;
}

function redactNode(node: unknown, known: readonly string[], seen: WeakMap<object, unknown>): unknown {
  if (typeof node === "string") return replaceAllSecrets(node, known);
  if (node === null || typeof node !== "object" || node instanceof Date) return node;
  if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer || node instanceof SharedArrayBuffer) return REDACTED;
  if (node instanceof URL) return redactUrl(node, known);

  const existing = seen.get(node);
  if (existing !== undefined) return existing;

  if (Array.isArray(node)) {
    const out: unknown[] = [];
    seen.set(node, out);
    for (const item of node) {
      out.push(redactNode(item, known, seen));
    }
    return out;
  }

  if (node instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(node, out);
    for (const [key, child] of node.entries()) {
      out.set(redactNode(key, known, seen), redactNode(child, known, seen));
    }
    return out;
  }

  if (node instanceof Set) {
    const out = new Set<unknown>();
    seen.set(node, out);
    for (const item of node.values()) {
      out.add(redactNode(item, known, seen));
    }
    return out;
  }

  if (node instanceof Error) {
    const copy = new Error(replaceAllSecrets(node.message, known));
    seen.set(node, copy);
    copy.name = replaceAllSecrets(node.name, known);
    if (node.stack !== undefined) copy.stack = replaceAllSecrets(node.stack, known);
    if ("cause" in node && node.cause !== undefined) {
      (copy as Error & { cause: unknown }).cause = redactNode(node.cause, known, seen);
    }
    for (const [key, child] of Object.entries(node)) {
      defineOwnDataProperty(copy, replaceAllSecrets(key, known), redactNode(child, known, seen));
    }
    return copy;
  }

  const out: Record<string, unknown> = {};
  seen.set(node, out);
  for (const [key, child] of Object.entries(node)) {
    defineOwnDataProperty(out, replaceAllSecrets(key, known), redactNode(child, known, seen));
  }
  return out;
}
