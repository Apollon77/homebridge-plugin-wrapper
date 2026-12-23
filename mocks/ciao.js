/** The bridge is not published: this replacement for the mDNS library `@homebridge/ciao` announces nothing. */
const service = {
    on() {},
    updatePort() {},
    updateTxt() {},
    advertise: () => Promise.resolve(),
    destroy: () => Promise.resolve(),
};

export default {
    getResponder: () => ({
        createService: () => service,
        shutdown: () => Promise.resolve(),
    }),
};
