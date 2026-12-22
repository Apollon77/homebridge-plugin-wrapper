import { nounFor } from '../util/counted.js';
import { isThenable } from '../util/promise-utils.js';
import { RecordStore } from './RecordStore.js';
// What the store says of a value it read that has no JSON form, in the warning that it was ignored and in the one that names the copy it was kept as.
const NO_JSON = 'holds a value with no JSON form';
// Joins the keys the exit's warning names into one phrase.
const KEY_LIST = new Intl.ListFormat('en', { type: 'conjunction' });
// A value's compact JSON, or undefined where it has none: a function or a symbol has none, and a bigint or a value that holds itself throws.
function jsonOf(value) {
    try {
        return JSON.stringify(value);
    }
    catch {
        return undefined;
    }
}
/**
 * The library's store over a store an application gave it through `HAPStorage.setStore`: the memory, the background writer, the retry and the handled
 * promises every store of the library shares, with the application's store's methods as the place each record is kept. The application's store has no
 * listing, which is why a record is asked of it at the first read of its key alone, and memory holds the record from then on. A save or a removal asks
 * it for nothing: a record saved or removed before any read of it is in a state this store does not know, which the save or the removal reaches, and
 * memory holds it from then on as well. A key the library's own records use goes to the application's store as it is.
 */
export class ApplicationRecordStore extends RecordStore {
    store;
    // the keys memory holds for the rest of the process, each read from the application's store, a key it holds nothing for among them, or saved or
    // removed before any read: none is asked for again
    held = new Set();
    // each marked key's damaged value, which the key's next write saves under a key of its own before it saves over the record
    damaged = new Map();
    retried = 'the record\'s next save, or when its accessory is unpublished';
    constructor(store) {
        super();
        this.store = store;
    }
    getItem(key) {
        this.load(key);
        return super.getItem(key);
    }
    // A save holds its key once its value is taken, which leaves a value refused at the call no mark.
    setItem(key, value) {
        const saved = super.setItem(key, value);
        this.holdUnread(key);
        return saved;
    }
    // A removal holds its key before its comparison, which would otherwise read a record it never read as already gone.
    removeItem(key) {
        this.holdUnread(key);
        return super.removeItem(key);
    }
    // A value marked as no record of its kind is kept as a copy only the library holds, which its next write saves under a key of its own. The library
    // marks a key only after reading it, which is why the mark asks the application's store for nothing.
    markUnreadable(key) {
        const text = this.data.get(key);
        if (text !== undefined) {
            this.damaged.set(key, JSON.parse(text));
        }
        super.markUnreadable(key);
    }
    /* A write sets aside a marked record first, then removes the record or saves a fresh parse of its text, a copy the application's store may keep. A
     * throw from the application's method fails the write, as its rejection does.
     */
    async write(flight) {
        const { key, text } = flight;
        await this.setAside(key);
        if (text === undefined) {
            await this.store.removeItem(key);
        }
        else {
            await this.store.setItem(key, JSON.parse(text));
        }
    }
    /* The application's store has no synchronous save, which is why the exit warns once of every record not yet saved, naming each by its key: the record
     * whose call is in the store's hands whatever memory holds at the exit, since that call can still land, and each other record whose state in memory is
     * not the one saved.
     */
    flushNow() {
        const keys = new Set();
        if (this.flight) {
            keys.add(this.flight.key);
        }
        for (const key of this.queued.keys()) {
            keys.add(key);
        }
        for (const key of this.failed) {
            keys.add(key);
        }
        const unsaved = [...keys].filter(key => key === this.flight?.key || !this.matchesSaved(key));
        if (unsaved.length === 0) {
            return;
        }
        console.warn(`HAP-NodeJS WARNING: The process exited before the ${nounFor(unsaved.length, 'record')} ${KEY_LIST.format(unsaved.map(key => `'${key}'`))} `
            + `${nounFor(unsaved.length, 'was', 'were')} saved in the store given to HAPStorage.setStore(). An application that keeps HAP-NodeJS's records in a `
            + 'store of its own awaits unpublish() before it exits.');
    }
    // A warning names a record by its key in the application's store.
    describe(key) {
        return `entry '${key}' of the application's store`;
    }
    /* Asks the application's store for the key's record at its first read. No value is no record, a value with a JSON form is kept as its text, and one
     * with none is marked as a record the library cannot use, kept to be set aside. A promise is refused, marked handled first: the caller hears the
     * refusal, and the promise's rejection, which no one else waits on, ends no process. The refusal, and a throw passed on, each leave the key unread,
     * which asks for it again at its next read.
     */
    load(key) {
        if (this.held.has(key)) {
            return;
        }
        const value = this.store.getItem(key);
        if (isThenable(value)) {
            void Promise.resolve(value).catch(() => undefined);
            throw new TypeError(`HAPStorage.setStore() was given a store whose getItem answered a promise for ${JSON.stringify(key)}, where a store answers at once.`);
        }
        this.held.add(key);
        if (value === undefined) {
            return;
        }
        const text = jsonOf(value);
        if (text === undefined) {
            this.unreadable.set(key, NO_JSON);
            this.damaged.set(key, value);
            return;
        }
        this.data.set(key, text);
        this.saved.set(key, text);
    }
    // A key saved or removed before any read of it is held without asking the application's store, its saved state one this store does not know, which no
    // wanted state equals: the save or the removal reaches the store whatever the store held.
    holdUnread(key) {
        if (this.held.has(key)) {
            return;
        }
        this.held.add(key);
        this.saved.set(key, null);
    }
    /* Saves a marked record's damaged value under a key of its own, a dot, the record's key, `.corrupt-` and the time in milliseconds, before a write
     * replaces it. The mark stays until that save succeeds: its failure fails the write, and the key's next write tries it first. A mark with no value to
     * keep clears with nothing saved.
     */
    async setAside(key) {
        const unusable = this.unreadable.get(key);
        if (unusable === undefined) {
            return;
        }
        if (!this.damaged.has(key)) {
            this.unreadable.delete(key);
            return;
        }
        const aside = `.${key}.corrupt-${Date.now()}`;
        await this.store.setItem(aside, this.damaged.get(key));
        this.unreadable.delete(key);
        this.damaged.delete(key);
        this.warnKeptAside(key, unusable, aside);
    }
}
//# sourceMappingURL=ApplicationRecordStore.js.map