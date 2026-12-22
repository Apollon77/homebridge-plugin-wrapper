import { Accessory } from './Accessory.js';
/**
 * Bridge is a special type of HomeKit Accessory that hosts other Accessories "behind" it. This way you
 * can simply publish() the Bridge (with a single HAPServer on a single port) and all bridged Accessories
 * will be hosted automatically, instead of needing to publish() every single Accessory as a separate server.
 *
 * @group Accessory
 */
export class Bridge extends Accessory {
    constructor(displayName, UUID) {
        super(displayName, UUID);
        this._isBridge = true;
    }
}
//# sourceMappingURL=Bridge.js.map