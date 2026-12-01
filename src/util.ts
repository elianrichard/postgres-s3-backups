/**
 * Split a string into arguments the way a POSIX shell would (whitespace
 * separated, honouring single quotes, double quotes and backslash escapes),
 * without performing any expansion. Used for BACKUP_OPTIONS so that values
 * such as `--exclude-table='audit_*'` keep working without spawning a shell.
 */
export const parseArgs = (input: string): string[] => {
  const args: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
      continue;
    }

    if (quote === '"') {
      if (char === '"') {
        quote = null;
      } else if (char === "\\" && i + 1 < input.length && '"\\$`'.includes(input[i + 1])) {
        current += input[++i];
      } else {
        current += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      hasToken = true;
    } else if (char === "\\" && i + 1 < input.length) {
      current += input[++i];
      hasToken = true;
    } else if (/\s/.test(char)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += char;
      hasToken = true;
    }
  }

  if (quote) {
    throw new Error(`Unterminated ${quote} quote in: ${input}`);
  }

  if (hasToken) args.push(current);

  return args;
};

const secrets = new Set<string>();

/** Register a value that must never appear in logs or notifications. */
export const addSecret = (value: string | undefined | null) => {
  if (value && value.length >= 3) secrets.add(value);
};

/** Mask registered secrets and any `user:password@` URL credentials. */
export const redact = (input: string): string => {
  let output = input.replace(/(\/\/[^:/@\s]+:)[^@\s]+@/g, "$1***@");

  for (const secret of secrets) {
    output = output.split(secret).join("***");
  }

  return output;
};

export const formatError = (error: unknown): string => {
  if (error instanceof Error) return redact(error.message);
  if (typeof error === "string") return redact(error);

  try {
    return redact(JSON.stringify(error));
  } catch {
    return redact(String(error));
  }
};

export const formatDuration = (ms: number): string => {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;

  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${seconds % 60}s`;
};

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
