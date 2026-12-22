import process from 'node:process';
import { errorMessage } from '../util/errors.js';
// What a store says of a record that parses and holds no record of its kind, in the warning that it was ignored and in the one that names the copy it
// was kept as.
const NO_RECORD = 'holds no record HAP-NodeJS can use';
/* Each store while one of its records is not saved as wanted, a record whose write failed among them, as the function its exit runs. The process's
 * exit runs each one, which does with those records what the store's subclass does at the exit. The listener runs nothing where nothing waits and
 * never throws, since a throw there would stop every exit listener after it. The library installs no signal handler, which would change how a
 * consumer's process ends.
 */
const unsettled = new Set();
process.on('exit', () => {
    for (const flush of unsettled) {
        flush();
    }
});
/**
 * The half of the library's store that holds for every place its records are kept. Each record's wanted state is kept in memory as its text, which a
 * read parses afresh and a save takes at the call. One background writer saves each record, one write at a time for the whole store and the records in
 * the order their wanted states first arose: a burst of saves to one record is written once, and a state the store knows is saved is not written at
 * all. Each save answers a promise that settles once that state or a later one of the record is saved and rejects where the write that would have
 * covered it failed, marked handled. A failed write is warned of once for its record until a write of it succeeds, and is tried again at the record's
 * next save and at its settlement. What the process's exit does with a record not yet saved is the subclass's.
 *
 * A subclass supplies the steps that touch where the records are kept: the write of one record, what the process's exit does with the records not yet
 * saved, how a warning names a record, and when a failed write is tried again, as its warning says.
 */
export class RecordStore {
    // each record's wanted state as its text, which a read parses afresh: the store hands out nothing it keeps and keeps nothing a caller holds
    data = new Map();
    // the text each record holds where it is kept, as far as this store knows, from what it read and its own writes: a wanted state equal to it writes
    // nothing. No entry is no record. Null, which no wanted state equals, marks a record whose state the store does not know
    saved = new Map();
    // keys whose record could not be read, or held no record of its kind when a record loaded it, each with what the store says of the record. Such a
    // record is only warned about when HAP-NodeJS reads its key, and only set aside when it saves or removes that key: a record HAP-NodeJS never uses
    // stays where it is, untouched and unmentioned
    unreadable = new Map();
    warned = new Set();
    // the records waiting for the writer, each with the waiters its next write settles, in the order their wanted states first arose
    queued = new Map();
    // the records whose last write failed, kept in memory as wanted and written again at their next save or settlement: what the exit does with them is
    // the subclass's
    failed = new Set();
    failureWarned = new Set();
    flight;
    draining = false;
    flushAtExit = () => {
        this.flushNow();
    };
    /**
     * Returns a fresh copy of the value the store holds for the given key, read from memory, or undefined where it holds none. The first read of a key
     * whose record could not be used warns of it once.
     */
    getItem(key) {
        const unusable = this.unreadable.get(key);
        if (unusable !== undefined && !this.warned.has(key)) {
            this.warned.add(key);
            // an accessory whose record reads as nothing starts as a new, unpaired one. Only the record's name is printed: it can hold keys
            this.warnIgnored(key, unusable);
        }
        const text = this.data.get(key);
        return text === undefined
            ? undefined
            : JSON.parse(text);
    }
    /**
     * Saves the given value in the background. Memory holds it from this call on, and nothing is written on the calling thread. The value is serialized
     * here, which leaves what is stored untouched by any later change to the caller's object.
     *
     * @returns A promise which settles once this state or a later one of the same record is saved, and rejects where the write that would have covered it
     * failed. It is marked handled: a save nobody waits on never ends the process.
     */
    setItem(key, value) {
        const text = RecordStore.serialize(key, value);
        this.data.set(key, text);
        return this.want(key);
    }
    /**
     * Removes the value of the given key in the background. Memory drops it from this call on, and nothing is written on the calling thread.
     *
     * @returns A promise which settles once the record is removed, or a later state of it is saved, and rejects where the write that would have covered it
     * failed. It is marked handled: a removal nobody waits on never ends the process.
     */
    removeItem(key) {
        this.data.delete(key);
        return this.want(key);
    }
    /**
     * Settles once each record's state that is waiting to be saved at this call is saved, or its write has failed. It retries nothing and never rejects.
     * It serves the library's destroy, and the suites, which await it before they remove a storage directory.
     */
    idle() {
        const keys = new Set(this.queued.keys());
        if (this.flight) {
            keys.add(this.flight.key);
        }
        return Promise.all([...keys].map(key => this.join(key)?.catch(() => undefined))).then(() => undefined);
    }
    /**
     * The record's pending settlement: settled at once with nothing pending, and otherwise the write that covers the record's present state. Asked of a
     * record whose last write failed, it wakes the writer for that record again and answers that write, which is how a caller's unchanged save tries a
     * failed write again. It is marked handled, as every promise the store hands out is.
     */
    settled(key) {
        return this.join(key) ?? (this.failed.has(key)
            ? this.enqueue(key)
            : Promise.resolve());
    }
    /**
     * Treats the record of a key whose value parses but holds no record of its kind as one which could not be read: what it holds is dropped from memory,
     * which reads the key as missing, and the key takes the same mark, which sets the record aside under a new name before anything is saved in its place.
     * Its warning, printed here and naming the record alone, stands for it at every later read of the key.
     *
     * @private
     */
    markUnreadable(key) {
        this.data.delete(key);
        this.unreadable.set(key, NO_RECORD);
        this.warned.add(key);
        this.warnIgnored(key, NO_RECORD);
    }
    // A value's text as the store keeps and writes it: its compact JSON. A value with no JSON form is refused at the call, before anything is stored, the
    // refusal naming the value's type and never its text, which for a function is its whole source.
    static serialize(key, value) {
        const text = JSON.stringify(value);
        if (text === undefined) {
            throw new TypeError(`HAP-NodeJS's storage cannot save a value of type ${typeof value} under ${JSON.stringify(key)}, as it has no JSON form.`);
        }
        return text;
    }
    // Whether the record holds its wanted state where it is kept, as far as this store knows: a record the store could not use never does.
    matchesSaved(key) {
        return !this.unreadable.has(key) && this.saved.get(key) === this.data.get(key);
    }
    // The answer to a save whose state is in memory: settled at once where the record already holds it and no write of the record is waiting or in
    // flight, and otherwise the write that covers it.
    want(key) {
        if (!this.queued.has(key) && this.flight?.key !== key && this.matchesSaved(key)) {
            this.failed.delete(key);
            this.track();
            return Promise.resolve();
        }
        return this.enqueue(key);
    }
    // Puts the record in the writer's queue, keeping its place where it waits already, and answers the write that covers its present state.
    enqueue(key) {
        let waiters = this.queued.get(key);
        if (!waiters) {
            waiters = [];
            this.queued.set(key, waiters);
        }
        const promise = RecordStore.wait(waiters);
        this.wake();
        return promise;
    }
    // The write a waiter joins: the record's next write where it waits for the writer, the write in flight where that is the record's, or none.
    join(key) {
        const waiters = this.queued.get(key);
        if (waiters) {
            return RecordStore.wait(waiters);
        }
        if (this.flight?.key === key) {
            return RecordStore.wait(this.flight.waiters);
        }
        return undefined;
    }
    // A promise settled by the write the waiter list belongs to, marked handled at once on that same promise.
    static wait(waiters) {
        const promise = new Promise((resolve, reject) => {
            waiters.push({ reject, resolve });
        });
        promise.catch(() => undefined);
        return promise;
    }
    /* Starts the writer's pass where none runs. The pass starts in a microtask, after the caller's stack and before the turn ends, which takes no write
     * into the save's own call, and holds a burst of saves made in one turn to one write a record. One pass runs at a time and takes every record that
     * waits, those that arrive while it runs among them.
     */
    wake() {
        this.track();
        if (this.draining) {
            return;
        }
        this.draining = true;
        queueMicrotask(() => {
            void this.drain();
        });
    }
    async drain() {
        for (let next = this.queued.entries().next(); !next.done; next = this.queued.entries().next()) {
            const [key, waiters] = next.value;
            this.queued.delete(key);
            await this.writeRecord(key, waiters);
        }
        this.draining = false;
        this.track();
    }
    // One record's write in the background, its waiters settled by its outcome. It never throws: a failure is warned of and rejects the waiters.
    async writeRecord(key, waiters) {
        // the store's comparison with what it knows is saved is the one skip: a state the record holds is not written again
        if (this.matchesSaved(key)) {
            this.failed.delete(key);
            RecordStore.resolve(waiters);
            return;
        }
        const flight = {
            abort: new AbortController(),
            key,
            text: this.data.get(key),
            waiters,
        };
        this.flight = flight;
        try {
            await this.write(flight);
            // a released method that took the record over during the write settles its waiters itself, and what the record holds is its own
            if (!flight.abort.signal.aborted) {
                this.wrote(key, flight.text);
                RecordStore.resolve(flight.waiters);
            }
        }
        catch (error) {
            if (!flight.abort.signal.aborted) {
                this.failed.add(key);
                this.warnFailure(key, flight.text, error);
                RecordStore.reject(flight.waiters, error);
            }
        }
        finally {
            this.flight = undefined;
            this.track();
        }
    }
    // The record holds its state where it is kept: its text, or no record where the text is undefined.
    wrote(key, text) {
        if (text === undefined) {
            this.saved.delete(key);
        }
        else {
            this.saved.set(key, text);
        }
        this.failed.delete(key);
        this.failureWarned.delete(key);
    }
    // A failed write is warned of once for its record until a write of it succeeds, naming the record and the failure and never the value.
    warnFailure(key, text, error) {
        if (this.failureWarned.has(key)) {
            return;
        }
        this.failureWarned.add(key);
        const act = text === undefined
            ? 'removed'
            : 'written';
        console.warn(`HAP-NodeJS WARNING: The ${this.describe(key)} could not be ${act} (${errorMessage(error)}). It is written again at ${this.retried}.`);
    }
    // Holds this store in the exit's set while one of its records is not saved as wanted, and takes it out once none is.
    track() {
        if (this.queued.size > 0 || this.flight !== undefined || this.failed.size > 0) {
            unsettled.add(this.flushAtExit);
        }
        else {
            unsettled.delete(this.flushAtExit);
        }
    }
    // A record the store cannot use is warned of once, naming the record alone: it can hold keys.
    warnIgnored(key, unusable) {
        console.warn(`HAP-NodeJS WARNING: The ${this.describe(key)} ${unusable} and was ignored. `
            + 'What it stored is treated as missing. It is kept under a new name before anything is saved in its place.');
    }
    // Every set-aside names the record, what the store found in it and the name it was kept under in this one sentence.
    warnKeptAside(key, unusable, aside) {
        console.warn(`HAP-NodeJS WARNING: The ${this.describe(key)}, which ${unusable}, was kept as '${aside}'.`);
    }
    static resolve(waiters) {
        for (const waiter of waiters.splice(0)) {
            waiter.resolve();
        }
    }
    static reject(waiters, error) {
        for (const waiter of waiters.splice(0)) {
            waiter.reject(error);
        }
    }
}
//# sourceMappingURL=RecordStore.js.map