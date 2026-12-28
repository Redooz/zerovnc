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

const MAX_URL_DECODE_PASSES = 4;

function decodePercentSequences(text: string): string {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (match) => {
    try {
      return decodeURIComponent(match);
    } catch {
      return match;
    }
  });
}

function urlContainsSecret(url: URL, known: readonly string[]): boolean {
  const candidates = new Set<string>([url.href]);
  let current = url.href;
  for (let i = 0; i < MAX_URL_DECODE_PASSES; i++) {
    const next = decodePercentSequences(current);
    if (next === current) break;
    candidates.add(next);
    current = next;
  }
  for (const view of [...candidates]) {
    if (view.includes("+")) candidates.add(view.replaceAll("+", " "));
  }
  for (const view of candidates) {
    if (known.some((secret) => view.includes(secret))) return true;
  }
  return false;
}

function redactUrl(url: URL, known: readonly string[]): string {
  return urlContainsSecret(url, known) ? REDACTED : url.href;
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

function redactOwnEntries(
  source: object,
  target: object,
  known: readonly string[],
  seen: WeakMap<object, unknown>,
): void {
  for (const [key, child] of Object.entries(source)) {
    defineOwnDataProperty(target, replaceAllSecrets(key, known), redactNode(child, known, seen));
  }
}

function redactError(node: Error, known: readonly string[], seen: WeakMap<object, unknown>): Error {
  const copy = new Error(replaceAllSecrets(node.message, known));
  seen.set(node, copy);
  copy.name = replaceAllSecrets(node.name, known);
  if (node.stack !== undefined) copy.stack = replaceAllSecrets(node.stack, known);
  if ("cause" in node && node.cause !== undefined) {
    (copy as Error & { cause: unknown }).cause = redactNode(node.cause, known, seen);
  }
  redactOwnEntries(node, copy, known, seen);
  return copy;
}

function redactContainer(node: object, known: readonly string[], seen: WeakMap<object, unknown>): unknown {
  if (Array.isArray(node)) {
    const out: unknown[] = [];
    seen.set(node, out);
    for (const item of node) out.push(redactNode(item, known, seen));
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
    for (const item of node.values()) out.add(redactNode(item, known, seen));
    return out;
  }
  if (node instanceof Error) return redactError(node, known, seen);
  const out: Record<string, unknown> = {};
  seen.set(node, out);
  redactOwnEntries(node, out, known, seen);
  return out;
}

function redactNode(node: unknown, known: readonly string[], seen: WeakMap<object, unknown>): unknown {
  if (typeof node === "string") return replaceAllSecrets(node, known);
  if (node === null || typeof node !== "object" || node instanceof Date) return node;
  if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer || node instanceof SharedArrayBuffer) return REDACTED;
  if (node instanceof URL) return redactUrl(node, known);
  const existing = seen.get(node);
  if (existing !== undefined) return existing;
  return redactContainer(node, known, seen);
}
