/** The only error type heliograph-proto throws: bad tag, wrong length, misuse, oversize, bad input. */
export class HeliographCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HeliographCryptoError';
    // Keep `instanceof` working when a toolchain down-levels classes (Babel for Hermes).
    Object.setPrototypeOf(this, HeliographCryptoError.prototype);
  }
}

export function fail(message: string): never {
  throw new HeliographCryptoError(message);
}

/** Runs f, turning any foreign error (e.g. from @noble) into a HeliographCryptoError. */
export function guard<T>(what: string, f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof HeliographCryptoError) throw e;
    throw new HeliographCryptoError(`${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
