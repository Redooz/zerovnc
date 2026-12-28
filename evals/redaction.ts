export const REDACTED = "[REDACTED]";

function normalizeSecrets(secrets: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const secret of secrets) {
    if (secret.length > 0) unique.add(secret);
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

function replaceAllSecrets(text: string, known: readonly string[]): string {
  let out = text;
  for (const secret of known) {
    out = out.split(secret).join(REDACTED);
  }
  return out;
}

export function findLeakedSecrets(text: string, secrets: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const secret of secrets) {
    if (secret.length > 0 && text.includes(secret)) unique.add(secret);
  }
  return [...unique];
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

  if (node instanceof Error) {
    const copy = new Error(replaceAllSecrets(node.message, known));
    seen.set(node, copy);
    copy.name = replaceAllSecrets(node.name, known);
    if (node.stack !== undefined) copy.stack = replaceAllSecrets(node.stack, known);
    if ("cause" in node && node.cause !== undefined) {
      (copy as Error & { cause: unknown }).cause = redactNode(node.cause, known, seen);
    }
    const target = copy as unknown as Record<string, unknown>;
    for (const [key, child] of Object.entries(node)) {
      target[replaceAllSecrets(key, known)] = redactNode(child, known, seen);
    }
    return copy;
  }

  const out: Record<string, unknown> = {};
  seen.set(node, out);
  for (const [key, child] of Object.entries(node)) {
    out[replaceAllSecrets(key, known)] = redactNode(child, known, seen);
  }
  return out;
}
