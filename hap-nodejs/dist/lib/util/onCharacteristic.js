/**
 * Registers a listener of a characteristic's `get`, `set` or `change` event, answering a registration whose disposal removes it. This is how a camera
 * part listens on a service it can adopt: the part holds each registration on the stack it releases where it is destroyed, which means a part built
 * later over the same service is the only one that hears it.
 *
 * The listener is registered through the characteristic's `EventEmitter` base, since the characteristic's overloads of `on` take no event named by a type
 * parameter, and it is typed by the event all the same.
 * @param characteristic - The characteristic to listen on.
 * @param event - The event.
 * @param listener - The listener, typed by the event.
 * @returns The registration, whose disposal removes the listener.
 */
export function onCharacteristic(characteristic, event, listener) {
    const emitter = characteristic;
    emitter.on(event, listener);
    return {
        [Symbol.dispose]: () => {
            emitter.removeListener(event, listener);
        },
    };
}
//# sourceMappingURL=onCharacteristic.js.map