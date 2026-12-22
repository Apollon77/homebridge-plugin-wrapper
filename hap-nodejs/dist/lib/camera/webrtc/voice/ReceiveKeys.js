/**
 * The most keys a session's store holds, several times what a hub writes in one session. A store's memory stays bounded whatever a hub writes.
 */
export const RECEIVE_KEY_LIMIT = 64;
/**
 * The receive keys of one session: the SFrame keys a hub writes for what a viewer sends, each held by its key ID as the very buffer it was handed, and the
 * store is the one holder of a key's bytes. A key leaves the store zeroed, whichever way it leaves: removed, replaced by a key written under its ID,
 * dropped past the store's bound as the key written longest ago, or held at the store's disposal, which the session's teardown runs.
 */
export class ReceiveKeys {
    // Each key by its ID, in the order written: the first is the one written longest ago.
    keys = new Map();
    /**
     * How many keys the store holds.
     */
    get size() {
        return this.keys.size;
    }
    /**
     * The key held under a key ID.
     * @param keyId - The key ID.
     * @returns The key, or `undefined` for a key ID the store does not hold.
     */
    get(keyId) {
        return this.keys.get(keyId);
    }
    /**
     * Applies an update's removals and then its additions, each addition held as the buffer it carries and none copied. Each key a removal names, each key
     * an addition replaces under its ID, and the key written longest ago once an addition takes the store past its bound, is zeroed and dropped.
     * @param update - The keys to add and the key IDs to remove.
     * @returns The key IDs whose keys the update zeroed, in the order zeroed.
     */
    update(update) {
        const zeroed = [];
        for (const { kid } of update.receiveKIDsToRemove) {
            this.drop(kid, zeroed);
        }
        for (const { key, kid } of update.receiveKeysToAdd) {
            this.drop(kid, zeroed);
            this.keys.set(kid, key);
            if (this.keys.size > RECEIVE_KEY_LIMIT) {
                const [oldest] = this.keys.keys();
                this.drop(oldest, zeroed);
            }
        }
        return zeroed;
    }
    /**
     * Zeroes and drops every key the store holds.
     */
    [Symbol.dispose]() {
        for (const key of this.keys.values()) {
            key.fill(0);
        }
        this.keys.clear();
    }
    // Zeroes and drops the key held under an ID, if any, and records its ID among those the update zeroed.
    drop(keyId, zeroed) {
        const key = this.keys.get(keyId);
        if (key === undefined) {
            return;
        }
        key.fill(0);
        this.keys.delete(keyId);
        zeroed.push(keyId);
    }
}
//# sourceMappingURL=ReceiveKeys.js.map