// The interval after a warning before the next one is due: one hour.
const INTERVAL = 60 * 60 * 1000;
/**
 * The rule every warning of something that repeats follows, held for one thing that repeats: the warning is due at the first occurrence, and after it only
 * once the interval has passed on the clock since the last warning, then counting every occurrence since that warning, this one among them. Whatever
 * repeats cannot flood the console or a camera's channel, and a warning of something that goes on repeating is never quiet for longer than the interval.
 * Each occurrence reads the clock itself and no timer is armed, and a clock set back reads as the interval passed.
 */
export class RepeatedWarning {
    // When the last warning was due, absent before the first.
    warnedAt;
    // The occurrences since the last warning.
    count = 0;
    /**
     * Counts an occurrence and answers whether its warning is due.
     * @returns The warning that is due, or undefined while the interval since the last warning runs.
     */
    occur() {
        const now = Date.now();
        this.count++;
        if (this.warnedAt !== undefined && now >= this.warnedAt && now - this.warnedAt < INTERVAL) {
            return undefined;
        }
        const due = this.warnedAt === undefined
            ? {}
            : { since: this.count };
        this.warnedAt = now;
        this.count = 0;
        return due;
    }
    /**
     * Forgets the last warning, which makes the next occurrence's warning due at once, as the first one is.
     */
    reset() {
        this.warnedAt = undefined;
        this.count = 0;
    }
}
//# sourceMappingURL=repeatedWarning.js.map