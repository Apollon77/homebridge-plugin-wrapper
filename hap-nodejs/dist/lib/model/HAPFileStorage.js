var __addDisposableResource = (this && this.__addDisposableResource) || function (env, value, async) {
    if (value !== null && value !== void 0) {
        if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
        var dispose, inner;
        if (async) {
            if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
            dispose = value[Symbol.asyncDispose];
        }
        if (dispose === void 0) {
            if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
            dispose = value[Symbol.dispose];
            if (async) inner = dispose;
        }
        if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
        if (inner) dispose = function() { try { inner.call(this); } catch (e) { return Promise.reject(e); } };
        env.stack.push({ value: value, dispose: dispose, async: async });
    }
    else if (async) {
        env.stack.push({ async: true });
    }
    return value;
};
var __disposeResources = (this && this.__disposeResources) || (function (SuppressedError) {
    return function (env) {
        function fail(e) {
            env.error = env.hasError ? new SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
            env.hasError = true;
        }
        var r, s = 0;
        function next() {
            while (r = env.stack.pop()) {
                try {
                    if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
                    if (r.dispose) {
                        var result = r.dispose.call(r.value);
                        if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) { fail(e); return next(); });
                    }
                    else s |= 1;
                }
                catch (e) {
                    fail(e);
                }
            }
            if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
            if (env.hasError) throw env.error;
        }
        return next();
    };
})(typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
});
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { errorMessage } from '../util/errors.js';
import { RecordStore } from './RecordStore.js';
const SUPPORTED_METHODS = 'initSync, getItem, setItem, removeItem, idle, settled, setItemSync and removeItemSync';
// The mode every file is created with: readable and writable by its owner alone, as a record holds an accessory's setup code, its secret key and the
// public keys of the controllers paired with it.
const FILE_MODE = 0o600;
// What the store says of a file that does not parse, in the warning that it was ignored and in the one that names the copy it was kept as.
const NOT_JSON = 'does not hold valid JSON';
// The count of this process's writes, which names each temporary file apart from every other one the process makes.
let temporaryCount = 0;
/**
 * Every method of node-persist 0.0.12's `LocalStorage` prototype which {@link HAPFileStorage} does not implement.
 * They are assigned as throwing stubs in the constructor, so code depending on the removed node-persist API
 * fails with a clear error instead of exhibiting undefined behavior.
 */
const UNSUPPORTED_METHODS = [
    'setOptions',
    'init',
    'key',
    'keys',
    'length',
    'forEach',
    'values',
    'valuesWithKeyMatch',
    'getItemSync',
    'clear',
    'clearSync',
    'persist',
    'persistSync',
    'persistKey',
    'persistKeySync',
    'removePersistedKey',
    'removePersistedKeySync',
    'parseString',
    'parseTTLDir',
    'parseTTLDirSync',
    'parseDataDir',
    'parseDataDirSync',
    'parseDir',
    'parseDirSync',
    'parseDataFile',
    'parseDataFileSync',
    'parseTTLFile',
    'parseTTLFileSync',
    'parseFile',
    'parseFileSync',
    'isExpired',
    'resolveDir',
    'stopInterval',
    'log',
];
/**
 * Minimal file storage, a drop-in replacement for the subset of `node-persist@0.0.12` which HAP-NodeJS used: `initSync`, `getItem`, `setItemSync` and
 * `removeItemSync`, beside the background methods `setItem`, `removeItem`, `idle` and `settled`.
 *
 * The on-disk layout is kept byte-for-byte compatible with node-persist 0.0.12:
 * one file per key inside the storage directory, named after the raw key (no hashing or escaping),
 * containing the bare `JSON.stringify` representation of the value. Values are read once
 * at {@link initSync} and served from memory afterwards, each read a fresh copy of what the store holds.
 *
 * Keys must therefore be plain filenames: one which names a subdirectory, escapes the storage directory
 * or starts with a dot is rejected rather than written somewhere it could never be read back from.
 *
 * A save through {@link setItem} or {@link removeItem} changes memory at once and returns without touching the disk on the calling thread. One
 * background writer puts each record on disk, one write at a time for the whole store and the records in the order their wanted states first arose,
 * through a new temporary file readable by its owner alone, its bytes synced before it is renamed over the record's file and the directory synced after.
 * A burst of saves to one record is written once, and a state the disk already holds is not written at all. The promise a save answers settles once the
 * disk holds that state or a later one of the same record, and rejects where the write that would have covered it failed. Every promise the store hands
 * out is marked handled, which means a save nobody waits on never ends the process. A failed write is warned of once for its record until a write of it
 * succeeds, and is tried again at the record's next save. The process's exit writes, synchronously, every record whose state is not yet on disk.
 *
 * Writes are atomic, which node-persist's were not: see {@link setItemSync}.
 *
 * The library keeps its records in one of these, which {@link HAPStorage.storage} answers, unless the application gave it a store of its own through
 * {@link HAPStorage.setStore}.
 *
 * @group Model
 */
export class HAPFileStorage extends RecordStore {
    // node-persist 0.0.12 default: the relative directory "persist", resolved against the current working directory
    dir = 'persist';
    // the records this store has written in this process: the first write of each removes the temporary files earlier processes left for it
    written = new Set();
    retried = 'the record\'s next save, or at the process\'s exit';
    constructor() {
        super();
        for (const method of UNSUPPORTED_METHODS) {
            // runtime-only stubs, deliberately absent from the class type: TypeScript consumers get a compile error,
            // JavaScript consumers get this error instead of "storage.keys is not a function"
            this[method] = () => {
                throw new Error(`${method}() is not supported anymore: HAP-NodeJS replaced node-persist with a minimal file storage `
                    + `which only implements ${SUPPORTED_METHODS} (see https://github.com/homebridge/HAP-NodeJS/issues/1107).`);
            };
        }
    }
    initSync(options) {
        if (options) {
            const unsupportedOptions = Object.keys(options).filter(key => key !== 'dir');
            if (unsupportedOptions.length > 0) {
                throw new Error(`HAP-NodeJS's storage does not support the init options: ${unsupportedOptions.join(', ')}. `
                    + 'Only "dir" is supported (see https://github.com/homebridge/HAP-NodeJS/issues/1107).');
            }
            if ('dir' in options) {
                if (typeof options.dir !== 'string' || !path.isAbsolute(options.dir)) {
                    // node-persist silently redirected relative paths into its own module directory inside node_modules,
                    // where the data was lost on the next npm install. There is no sane location to keep that behavior.
                    throw new Error(`HAP-NodeJS's storage requires an absolute storage path, got ${JSON.stringify(options.dir)}!`);
                }
                this.dir = path.normalize(options.dir);
            }
        }
        // what the disk holds is read again from the directory this start reads
        this.saved.clear();
        if (fs.existsSync(this.dir)) {
            for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
                if (entry.name.startsWith('.')) {
                    continue;
                }
                const file = path.join(this.dir, entry.name);
                // only regular files hold values: reading a directory here would abort startup with a cryptic EISDIR.
                // this resolves symlinks, which entry.isDirectory() does not, so a link to a directory is skipped
                // like the directory itself while a link to a file still loads
                if (!HAPFileStorage.isFile(file)) {
                    continue;
                }
                // a file which cannot be read at all (EIO, EACCES) still fails the start: only invalid JSON is let through, and a file another process sharing
                // the directory removed after the listing is skipped as one that cannot be listed is
                const json = HAPFileStorage.read(file);
                if (json === undefined) {
                    continue;
                }
                try {
                    JSON.parse(json);
                    this.data.set(entry.name, json);
                    this.saved.set(entry.name, json);
                }
                catch {
                    // node-persist 0.0.12 swallowed unparseable files, leaving the value undefined. That stays (see `unreadable`): the folder is shared with plugins,
                    // one of which keeps a binary certificate there, and a file HAP-NodeJS never reads is never warned about
                    this.unreadable.set(entry.name, NOT_JSON);
                }
            }
        }
        else {
            fs.mkdirSync(this.dir, { recursive: true });
        }
    }
    getItem(key, ...legacyCallback) {
        HAPFileStorage.refuseCallback('getItem', legacyCallback);
        return super.getItem(key);
    }
    /**
     * Saves the given value in the background. Memory holds it from this call on, and nothing touches the disk on the calling thread. The value is
     * serialized here, which leaves what is stored untouched by any later change to the caller's object.
     * node-persist's legacy `setItem(key, value, callback)` form throws, like every other removed API, and so does a key which is not a plain filename.
     *
     * @returns A promise which settles once the disk holds this state or a later one of the same record, and rejects where the write that would have
     * covered it failed. It is marked handled: a save nobody waits on never ends the process.
     */
    // eslint-disable-next-line ts/explicit-module-boundary-types
    setItem(key, value, ...legacyCallback) {
        HAPFileStorage.refuseCallback('setItem', legacyCallback);
        HAPFileStorage.assertPlainKey(key);
        return super.setItem(key, value);
    }
    /**
     * Removes the value of the given key in the background. Memory drops it from this call on, and nothing touches the disk on the calling thread.
     * node-persist's legacy `removeItem(key, callback)` form throws, like every other removed API, and so does a key which is not a plain filename.
     *
     * @returns A promise which settles once the disk holds no file for the key, or a later state of the same record, and rejects where the write that
     * would have covered it failed. It is marked handled: a removal nobody waits on never ends the process.
     */
    removeItem(key, ...legacyCallback) {
        HAPFileStorage.refuseCallback('removeItem', legacyCallback);
        HAPFileStorage.assertPlainKey(key);
        return super.removeItem(key);
    }
    /**
     * Persists the given value synchronously, and the value is safe on disk at the return: it is written to a new temporary file readable by its owner
     * alone, its bytes synced before the file is renamed over the target, and the storage directory synced after. An interrupted write or a power loss
     * leaves the previous contents intact instead of a truncated file, which matters because a truncated `AccessoryInfo` file reads back as an accessory
     * which lost its pairings.
     *
     * It throws where a step fails, and memory takes the new value only once it is on disk, which means a failed write never leaves an accessory that
     * reads as paired while the process runs and unpaired after a restart.
     *
     * A background write of the same key that is in flight is abandoned, its temporary file removed first, and a state of the key that is waiting for
     * the background writer is taken as this call's own: every save of the key that waits settles once this write returns. HAP-NodeJS itself calls
     * neither this nor {@link removeItemSync}: its saves go through {@link setItem} and {@link removeItem}, which wait for the drive off the calling thread.
     *
     * A step of that background write already on Node's file threads, the removal of the key's file or the set-aside of a file that did not parse,
     * cannot be stopped: the value is safe on disk at the return, can be lost to that step a moment later, and is written again once that write ends,
     * as is the value memory keeps where this call throws. A file being set aside at that moment may not be kept, as this call's value can be set aside
     * under the same name. At the process's exit the flush writes such a key, which a step still on the file threads can still take.
     */
    // eslint-disable-next-line ts/explicit-module-boundary-types
    setItemSync(key, value) {
        HAPFileStorage.assertPlainKey(key);
        const text = HAPFileStorage.serialize(key, value);
        const taken = this.takeOver(key);
        try {
            this.writeNow(key, text);
        }
        catch (error) {
            this.giveBack(key, taken);
            throw error;
        }
        // only now that the value is on disk: everything is served from memory afterwards, so a value cached
        // for a write which never landed would be indistinguishable from a saved one until the next restart
        this.data.set(key, text);
        this.covered(key, taken);
    }
    /**
     * Removes the file of this key and its in-memory value synchronously, and the removal is safe on disk at the return: the storage directory is synced
     * after the file goes. It throws where a step fails, and the in-memory value is only dropped once the file is gone.
     *
     * A background write of the same key that is in flight is abandoned, its temporary file removed first, and a state of the key that is waiting for
     * the background writer is taken as this call's own: every save of the key that waits settles once this removal returns. HAP-NodeJS itself calls
     * neither this nor {@link setItemSync}.
     *
     * A step of that background write already on Node's file threads, the removal of the key's file or the set-aside of a file that did not parse,
     * cannot be stopped, and changes nothing of the state this removal leaves. Where this call throws, the file of the value memory keeps can be lost to
     * that step a moment later, and is written again once that write ends; at the process's exit the flush writes it, which a step still on the file
     * threads can still take.
     */
    removeItemSync(key) {
        HAPFileStorage.assertPlainKey(key);
        const taken = this.takeOver(key);
        try {
            this.writeNow(key, undefined);
        }
        catch (error) {
            this.giveBack(key, taken);
            throw error;
        }
        this.data.delete(key);
        this.covered(key, taken);
    }
    // A warning names a record by its file.
    describe(key) {
        return `storage file '${path.join(this.dir, key)}'`;
    }
    // Refuses node-persist's legacy callback argument, which would otherwise never be called.
    static refuseCallback(method, legacyCallback) {
        if (legacyCallback.length > 0) {
            throw new Error(`${method}() with a callback is not supported anymore: HAP-NodeJS replaced node-persist with a minimal file storage `
                + `which only implements ${SUPPORTED_METHODS} (see https://github.com/homebridge/HAP-NodeJS/issues/1107).`);
        }
    }
    /**
     * Rejects a key which is not a plain filename, before it reaches the filesystem.
     *
     * `path.join` would otherwise read a key as a path: `nested/key.json` writes into a subdirectory which
     * {@link initSync} skips, so the value comes back `undefined` after a restart, and `../escaped.json` writes
     * outside the storage directory altogether. node-persist 0.0.12 created such subdirectories too, but crashed
     * with `EISDIR` on the next load rather than losing the value quietly.
     *
     * A leading dot is rejected for the same reason: {@link initSync} skips dotfiles, so `.hidden` would be
     * written, served from memory while the process runs, and then be gone after a restart.
     */
    static assertPlainKey(key) {
        if (!key || key.startsWith('.') || /[/\\]/.test(key)) {
            throw new Error(`HAP-NodeJS's storage requires a key which is a plain filename, got ${JSON.stringify(key)}! `
                + 'One file is kept per key inside the storage directory, so a key can neither name a subdirectory, escape it, '
                + 'nor start with a dot, which would be skipped the next time the directory is loaded.');
        }
    }
    /**
     * Reads a storage file. A file which is not readable for this user gets an error which says how to fix it: the files are
     * readable by their owner only (they hold the pairing keys), so one start as another user, like root with sudo, leaves
     * files which the usual user cannot read anymore. A file which is gone by the time it is read reads as undefined.
     */
    static read(file) {
        try {
            return fs.readFileSync(file, 'utf8');
        }
        catch (error) {
            const code = error.code;
            if (code === 'ENOENT') {
                return undefined;
            }
            if (code === 'EACCES' || code === 'EPERM') {
                throw Object.assign(new Error(`HAP-NodeJS's storage file '${file}' cannot be read by this user (${code}). It is only `
                    + 'readable by its owner, so it was probably saved by a start as another user (like root with sudo). Give it back '
                    + 'to the user which runs HAP-NodeJS, for example with chown.', { cause: error }), { code });
            }
            throw error;
        }
    }
    /**
     * Whether the given path is a regular file, following symlinks.
     *
     * An entry which cannot be stat'ed at all, like a broken or circular symlink, is one to skip
     * rather than one to abort startup over.
     */
    static isFile(file) {
        try {
            return fs.statSync(file).isFile();
        }
        catch {
            return false;
        }
    }
    /* The steps of a background write, each on Node's file threads: the directory made where it is missing, a file of the record that did not parse
     * set aside, the temporary files earlier processes left for the record removed at its first write in this process, then the removal of the record's
     * file, or a new temporary file created exclusively at the store's mode, its bytes written and synced and the file closed before the rename over the
     * record's file, and the directory synced last. The write's signal is checked between the steps: an aborted write removes its temporary file and stops.
     */
    async write(flight) {
        const { abort: { signal }, key, text } = flight;
        const file = path.join(this.dir, key);
        await fs.promises.mkdir(this.dir, { recursive: true });
        signal.throwIfAborted();
        await this.setAside(key);
        signal.throwIfAborted();
        if (!this.written.has(key)) {
            await this.removeLeftovers(key);
            signal.throwIfAborted();
            this.written.add(key);
        }
        if (text === undefined) {
            await fs.promises.rm(file, { force: true });
        }
        else {
            const temporary = this.temporaryFile(key);
            flight.temporary = temporary;
            try {
                // the handle closes as the block ends, before the rename, the bytes synced first
                {
                    const env_1 = { stack: [], error: void 0, hasError: false };
                    try {
                        const handle = __addDisposableResource(env_1, await fs.promises.open(temporary, 'wx', FILE_MODE), true);
                        signal.throwIfAborted();
                        await handle.writeFile(text);
                        signal.throwIfAborted();
                        await handle.sync();
                    }
                    catch (e_1) {
                        env_1.error = e_1;
                        env_1.hasError = true;
                    }
                    finally {
                        const result_1 = __disposeResources(env_1);
                        if (result_1)
                            await result_1;
                    }
                }
                signal.throwIfAborted();
                await fs.promises.rename(temporary, file);
            }
            catch (error) {
                await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
                throw error;
            }
        }
        signal.throwIfAborted();
        await this.syncDirectory();
    }
    /* Sets aside the file of a key which could not be read at {@link initSync}, before a write or a removal of that key replaces what is left of it. The
     * mark stays until the rename succeeds or finds no file: any other failure fails the write, and the next write of the key sets the file aside first.
     */
    async setAside(key) {
        const unusable = this.unreadable.get(key);
        if (unusable === undefined) {
            return;
        }
        const file = path.join(this.dir, key);
        const aside = path.join(this.dir, `.${key}.corrupt-${Date.now()}`);
        try {
            await fs.promises.rename(file, aside);
        }
        catch (error) {
            if (error.code !== 'ENOENT') {
                throw error;
            }
            // nothing to keep
            this.unreadable.delete(key);
            return;
        }
        this.unreadable.delete(key);
        this.warnKeptAside(key, unusable, aside);
    }
    /* Removes every temporary file an earlier process left for the key: its whole name matched, the dot, the key, a process id, a write count where the
     * name carries one and the closing `.tmp`, never the dot and key alone, which a set-aside copy's name shares.
     */
    async removeLeftovers(key) {
        const prefix = `.${key}.`;
        const leftover = /^\d+(?:\.\d+)?\.tmp$/;
        for (const name of await fs.promises.readdir(this.dir)) {
            if (name.startsWith(prefix) && leftover.test(name.slice(prefix.length))) {
                await fs.promises.rm(path.join(this.dir, name), { force: true });
            }
        }
    }
    // A temporary file's name of its own: the dot, the key, the process id and the process's write count, beside the record's file.
    temporaryFile(key) {
        return path.join(this.dir, `.${key}.${process.pid}.${++temporaryCount}.tmp`);
    }
    // Syncs the storage directory, which makes the entry a rename or a removal changed survive a power loss. A platform that refuses to open or sync a
    // directory fails nothing: the entry change is already in place.
    async syncDirectory() {
        try {
            const env_2 = { stack: [], error: void 0, hasError: false };
            try {
                const directory = __addDisposableResource(env_2, await fs.promises.open(this.dir, 'r'), true);
                await directory.sync();
            }
            catch (e_2) {
                env_2.error = e_2;
                env_2.hasError = true;
            }
            finally {
                const result_2 = __disposeResources(env_2);
                if (result_2)
                    await result_2;
            }
        }
        catch {
            // Windows opens a directory but refuses to sync it
        }
    }
    // The synchronous form of the directory's sync, for the exit.
    syncDirectoryNow() {
        try {
            const descriptor = fs.openSync(this.dir, 'r');
            try {
                fs.fsyncSync(descriptor);
            }
            finally {
                fs.closeSync(descriptor);
            }
        }
        catch {
            // Windows opens a directory but refuses to sync it
        }
    }
    /* The synchronous run of a write's steps under a temporary name of its own, which the released methods and the exit take. A removal sets aside a file
     * that did not parse and removes the record's file; a value makes the directory, sets aside a file that did not parse, and creates a new temporary
     * file exclusively at the store's mode, its bytes written and synced and the file closed before the rename. The directory is synced last. It throws
     * where a step fails, its temporary file removed, and records what the disk holds once every step is done.
     */
    writeNow(key, text) {
        const file = path.join(this.dir, key);
        if (text === undefined) {
            this.setAsideNow(key);
            // force ignores a file which is already gone, without the exists-then-unlink gap in which another process (child bridges share a storage
            // directory) could remove the file first and turn this into an ENOENT crash
            fs.rmSync(file, { force: true });
        }
        else {
            // node-persist 0.0.12 ran mkdirp.sync before every write, which recreated a storage directory removed at runtime
            fs.mkdirSync(this.dir, { recursive: true });
            this.setAsideNow(key);
            const temporary = this.temporaryFile(key);
            try {
                const descriptor = fs.openSync(temporary, 'wx', FILE_MODE);
                try {
                    fs.writeFileSync(descriptor, text);
                    fs.fsyncSync(descriptor);
                }
                finally {
                    fs.closeSync(descriptor);
                }
                fs.renameSync(temporary, file);
            }
            catch (error) {
                try {
                    fs.rmSync(temporary, { force: true });
                }
                catch {
                    // the failure that matters is the write's own
                }
                throw error;
            }
        }
        this.syncDirectoryNow();
        this.wrote(key, text);
    }
    // The synchronous form of the set-aside, its mark kept until the rename succeeds or finds no file.
    setAsideNow(key) {
        const unusable = this.unreadable.get(key);
        if (unusable === undefined) {
            return;
        }
        const file = path.join(this.dir, key);
        const aside = path.join(this.dir, `.${key}.corrupt-${Date.now()}`);
        try {
            fs.renameSync(file, aside);
        }
        catch (error) {
            if (error.code !== 'ENOENT') {
                throw error;
            }
            this.unreadable.delete(key);
            return;
        }
        this.unreadable.delete(key);
        this.warnKeptAside(key, unusable, aside);
    }
    /* Writes, at the process's exit, every record whose state is not on disk: the write in flight first, its temporary file removed, then each record
     * waiting for the writer and each whose write failed. Each record's failure is warned of and the next is still written; nothing here throws.
     */
    flushNow() {
        const flight = this.flight;
        const keys = new Set();
        if (flight && !flight.abort.signal.aborted) {
            HAPFileStorage.removeQuietly(flight.temporary);
            flight.abort.abort();
            keys.add(flight.key);
        }
        for (const key of this.queued.keys()) {
            keys.add(key);
        }
        for (const key of this.failed) {
            keys.add(key);
        }
        for (const key of keys) {
            if (this.matchesSaved(key)) {
                continue;
            }
            try {
                this.writeNow(key, this.data.get(key));
            }
            catch (error) {
                console.warn(`HAP-NodeJS WARNING: The storage file '${path.join(this.dir, key)}' could not be written at the process's exit `
                    + `(${errorMessage(error)}).`);
            }
        }
    }
    /* Takes a record over for a released method: the temporary file of the record's write in flight is removed first, because an abort checked between
     * steps cannot stop a rename already handed to the file threads, which would then put the older state over the released one; the write is aborted;
     * and the record's state waiting for the writer is taken as the released method's own. Answers every waiter it took, which the released method settles,
     * or nothing where it took no state: a state taken with no waiter is still a state taken, which a failed call hands back.
     */
    takeOver(key) {
        const flight = this.flight;
        let taken;
        if (flight?.key === key && !flight.abort.signal.aborted) {
            HAPFileStorage.removeQuietly(flight.temporary);
            flight.abort.abort();
            taken = flight.waiters.splice(0);
        }
        const waiting = this.queued.get(key);
        if (waiting) {
            this.queued.delete(key);
            taken = (taken ?? []).concat(waiting);
        }
        return taken;
    }
    // A released method's write landed: the waiters it took settle as covered, and nothing failed of the record is owed any more.
    covered(key, taken) {
        this.failed.delete(key);
        this.failureWarned.delete(key);
        HAPFileStorage.resolve(taken ?? []);
        this.queueBehindAbandoned(key);
        this.track();
    }
    // A released method's write failed: the state it took is still wanted, and goes back to the writer with its waiters, or with none where it had none.
    giveBack(key, taken) {
        if (taken) {
            const waiters = this.queued.get(key);
            if (waiters) {
                waiters.push(...taken);
            }
            else {
                this.queued.set(key, taken);
            }
            this.wake();
        }
        this.queueBehindAbandoned(key);
    }
    /* A released method's call has ended, by its return or its throw. Where a background write of the record that a released call abandoned is still in
     * flight, a step of it already on Node's file threads, the removal of the record's file or its set-aside, can change the file after the call, as the
     * abort is checked between the steps alone. The record then goes back to the writer, waiters or none, and what the store believes its file holds is
     * dropped, which no wanted state matches. The pass awaits each write before it takes the next, so the writer reaches the record once the abandoned
     * write has ended, and then puts memory's state on disk whatever the step left.
     */
    queueBehindAbandoned(key) {
        if (this.flight?.key !== key) {
            return;
        }
        this.saved.set(key, null);
        if (!this.queued.has(key)) {
            this.queued.set(key, []);
        }
        this.wake();
    }
    static removeQuietly(file) {
        if (file === undefined) {
            return;
        }
        try {
            fs.rmSync(file, { force: true });
        }
        catch {
            // a temporary file that cannot be removed is removed by the record's first write in a later process
        }
    }
}
//# sourceMappingURL=HAPFileStorage.js.map