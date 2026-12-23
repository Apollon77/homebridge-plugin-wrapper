import { HAPStatus } from '../HAPServer.js';
import { HapStatusError } from './hapStatusError.js';
/**
 * The library's own refusal of a value a hub wrote that one of its handlers could not read, where a plugin refuses a write by throwing
 * {@link HapStatusError}. The hub reads it as an invalid value, as it reads a plugin's refusal of that status, and the accessory's write loop warns of it
 * in the library's words.
 */
export class UnreadableWriteError extends HapStatusError {
    constructor() {
        super(HAPStatus.INVALID_VALUE_IN_REQUEST);
        this.name = 'UnreadableWriteError';
    }
}
//# sourceMappingURL=unreadableWriteError.js.map