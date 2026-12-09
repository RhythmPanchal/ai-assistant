import { AsyncLocalStorage } from "node:async_hooks";

// Eval-process only: every Date made inside atTime() reads the case's clock,
// so concurrent cases each see their own "now" while time still moves.
const RealDate = Date;
const offsets = new AsyncLocalStorage();
const offset = () => offsets.getStore() ?? 0;

class EvalDate extends RealDate {
    constructor(...args) {
        if (args.length) super(...args);
        else super(RealDate.now() + offset());
    }

    static now() {
        return RealDate.now() + offset();
    }

    // Dates made before the shim, or by the driver, must still pass `instanceof Date`.
    static [Symbol.hasInstance](value) {
        return value instanceof RealDate;
    }
}

globalThis.Date = EvalDate;

/** Run fn with the clock reading `iso` when it starts. */
export function atTime(iso, fn) {
    const at = new RealDate(iso).getTime();
    if (Number.isNaN(at)) throw new Error(`atTime: bad instant "${iso}"`);
    return offsets.run(at - RealDate.now(), fn);
}

export { RealDate };
