import crypto from 'node:crypto';
import { Characteristic } from '../Characteristic.js';
import { HAPStatus } from '../HAPServer.js';
import { Service } from '../Service.js';
import { CommandQueue } from '../util/commandQueue.js';
import { DisposableStack } from '../util/disposableStack.js';
import { guardedUpdate } from '../util/guardedUpdate.js';
import { HapStatusError } from '../util/hapStatusError.js';
import { onAbort } from '../util/onAbort.js';
import * as uuid from '../util/uuid.js';
import { encodeSupportedAudioStreamTiers, encodeSupportedVideoStreamTiers } from './capabilities/streamTiers.js';
import { decodeWebRTCProvideAnswerRequest, decodeWebRTCReofferRequest, decodeWebRTCSolicitOfferRequest, decodeWebRTCStreamingControlRequest, decodeWebRTCUpdateSessionRequest, encodeWebRTCReofferResponse, encodeWebRTCSessionStatusResponse, encodeWebRTCSolicitOfferResponse, WebRTCSolicitOfferStatus, WebRTCStreamingStatus, } from './capabilities/webrtc.js';
import { reconcileSensorServices, sensorServiceKey } from './capabilityKeys.js';
import { debugChannel, inspectInline } from './diagnostics/debugChannels.js';
import { ConnectionSessions } from './session/ConnectionSessions.js';
import { wireControlPoint } from './session/controlPoint.js';
import { DELEGATE_CALL_TIMEOUT, settleWithinBound } from './session/settleWithin.js';
import { StreamingEnabledSwitch } from './session/StreamingEnabledSwitch.js';
const WEBRTC_DEBUG = debugChannel('HAP-NodeJS:Camera:WebRTC');
// The spec's floor of simultaneous WebRTC sessions, which a camera must support, the default capacity, and the floor below which the camera controller
// reads a camera's bound as a minimum of the specification.
export const WEBRTC_MINIMUM_SESSIONS = 6;
// The largest count WebRTC Number of Active Sessions, a uint8, can carry.
const MAX_SESSIONS = 255;
// The reason the exit's debug event gives a session endSession ends, alone or among every session the owner ends at once.
const ENDED_BY_OWNER = 'its engine or its owner ended it';
/* An offered session whose answer has not been accepted within this bound ends. HAP answers a write once the accessory's own write timeout passes, well
 * inside this bound, while its handler keeps running. A controller can give up on a Solicit Offer whose session the library has registered, and an
 * offered session the controller never learned of is routine; a hub's connection can live for days, and its close alone would hold that session's slot
 * for as long.
 */
const OFFER_ANSWER_TIMEOUT = 60 * 1000;
/* A registered session: its identifier, the connection that opened it, its binding, its state, and the abort controller whose signal its engine calls
 * carry. A session asked for on a connection that has completed Pair Verify is bound to that connection, and one asked for on a connection that has not,
 * which a browser's client recycles, is bound to its identifier. Its disposal is the one exit routine every path that ends a session runs, through the
 * session table's exit.
 */
class WebRTCSession {
    sessionIdentifier;
    connection;
    binding;
    state = 'offered';
    controller = new AbortController();
    // What a failed engine call on the session concerns: its sensor and the session.
    fields;
    // The signal the library's waits on the session carry: the controller's, composed with the offer expiry while the session is offered.
    signal;
    // The registration on the offer's expiry, a timeout made with the session, which comes off once the session connects or ends.
    expiry;
    sessions;
    context;
    constructor(sessionIdentifier, connection, binding, sessions, context) {
        this.sessionIdentifier = sessionIdentifier;
        this.connection = connection;
        this.binding = binding;
        this.sessions = sessions;
        this.context = context;
        this.fields = { sensorUUID: context.sensorUUID, sessionIdentifier };
        const expiry = AbortSignal.timeout(OFFER_ANSWER_TIMEOUT);
        this.signal = AbortSignal.any([this.controller.signal, expiry]);
        this.expiry = onAbort(expiry, this.expire);
    }
    // The accepted answer connects the session, and a connected session never expires.
    connect() {
        this.state = 'connected';
        this.signal = this.controller.signal;
        this.expiry[Symbol.dispose]();
    }
    // Ends the session through the session table's exit, for every path that ends it from outside the management's own commands.
    async exit(reason) {
        await this.sessions.exit(this, reason);
    }
    /* The exit's disposal. Its opening in the session table removes the session, and for a session bound to its connection releases that connection's held
     * answers, and guards the rest: a close, an End or the engine's endSession arriving while the exit runs finds the session gone, and a disposal that finds
     * nothing to remove has run already. Those answers go before the engine's endSession: a read during that bounded wait answers the empty value. A session
     * bound to its identifier releases no answer, each staying with the connection that wrote it until that connection closes or writes its control point
     * again, or every session ends. A connected session leaves Number of Active Sessions and its view ends in the same turn, ahead of every await. The end
     * of a removal reaches the camera's listeners before the controller drops them.
     */
    async [Symbol.asyncDispose]() {
        if (!this.sessions.beginDisposal(this)) {
            return;
        }
        this.expiry[Symbol.dispose]();
        this.controller.abort();
        if (this.state === 'connected') {
            this.context.disconnected(this.sessionIdentifier);
        }
        const { engine, reporter } = this.context;
        const pending = (async () => engine.endSession(this.sessionIdentifier, reporter))();
        // The teardown's guard takes no signal, since the session's has aborted before the call. A rejected teardown is always the engine's own failure.
        reporter.rejection('library-failure', pending, 'The WebRTC engine failed to end a session', undefined, this.fields);
        // The session's signal has aborted already, and the wait for its teardown is bounded by the call bound alone.
        if ((await settleWithinBound(pending)).cutAtBound) {
            warnCut(this.context, 'endSession', this.sessionIdentifier);
        }
    }
    // An offered session whose answer is not accepted within OFFER_ANSWER_TIMEOUT ends like a close, with one view-failed problem, since its controller has
    // likely moved on.
    expire = () => {
        const { reporter, sensorUUID } = this.context;
        reporter.problem({
            kind: 'view-failed',
            level: 'warning',
            sensorUUID,
            sentence: `WebRTC session ${this.sessionIdentifier} had no answer to its offer accepted within ${OFFER_ANSWER_TIMEOUT / 1000} seconds. The session ends.`,
            sessionIdentifier: this.sessionIdentifier,
        });
        void this.exit('its offer expired');
    };
}
/* Awaits an engine call on a session until it settles or its wait is cut, by the session's exit or at DELEGATE_CALL_TIMEOUT. A cut at the bound raises a
 * library-failure problem and ends the session: a call that never settles releases the service's queue, and the caller then finds the session gone
 * from the table. Each call's guard takes the signal of the session's controller, `session.controller.signal`, which aborts at the session's end alone,
 * while the wait here reads `session.signal`, the controller's joined with the offer's expiry. A rejection that settles once the session has ended,
 * which follows the library's own end of it rather than the engine's failure, is not reported, and a call cut at the bound has raised its problem before
 * that end.
 */
async function awaitEngine(session, call, pending) {
    const { cutAtBound, outcome } = await settleWithinBound(pending, session.signal);
    if (cutAtBound) {
        warnCut(session.context, call, session.sessionIdentifier);
        await session.exit(`${call} was cut at its bound`);
    }
    return outcome;
}
// An engine call cut at its bound raises one library-failure problem, naming the call, the session and the bound, because the cut ends a session the
// engine may still be serving.
function warnCut({ reporter, sensorUUID }, call, sessionIdentifier) {
    reporter.problem({
        kind: 'library-failure',
        level: 'warning',
        sensorUUID,
        sentence: `The WebRTC engine did not settle ${call} for WebRTC session ${sessionIdentifier} within ${DELEGATE_CALL_TIMEOUT / 1000} seconds, `
            + 'and the session ends without it.',
        sessionIdentifier,
    });
}
// An engine result its response cannot carry raises one library-failure problem, naming the call, the session and the encoder's message, because only an
// engine defect reaches it.
function warnUnencodable({ reporter, sensorUUID }, call, sessionIdentifier, error, outcome) {
    reporter.problem({
        error,
        kind: 'library-failure',
        level: 'warning',
        sensorUUID,
        sentence: `The WebRTC engine answered ${call} for WebRTC session ${sessionIdentifier} with a value its response cannot carry `
            + `(${error?.message ?? String(error)}): ${outcome}.`,
        sessionIdentifier,
    });
}
function zero(keys) {
    for (const key of keys) {
        key.fill(0);
    }
}
/**
 * The bound a WebRTC stream management holds its sessions to, defaulted and validated once, by the camera controller as it is constructed, which hands
 * each management the value. It refuses only a bound Number of Active Sessions cannot carry. A bound below the specification's floor is taken here and
 * the controller writes it as a debug event, or refuses it under `strict`.
 * @param maxSessions - The bound, or `undefined` for the default.
 * @returns The bound, 6 by default.
 * @throws TypeError for a bound that is not an integer from 1 to 255.
 */
export function webRTCMaxSessions(maxSessions = WEBRTC_MINIMUM_SESSIONS) {
    if (!Number.isInteger(maxSessions) || (maxSessions < 1) || (maxSessions > MAX_SESSIONS)) {
        throw new TypeError(`The WebRTC stream management takes a maxSessions that is an integer from 1 to ${MAX_SESSIONS}, but ${maxSessions} is not one.`);
    }
    return maxSessions;
}
/**
 * Serves one Camera WebRTC Stream Management service: it runs the WebRTC call sequence against a {@link WebRTCStreamEngine}, binds each session as the
 * connection that asks for it reads as the session is made, answers every protocol outcome in the write response's status but one, a Solicit Offer while
 * the camera is out of service, which fails the write with the communication failure, and persists its Streaming Enabled.
 *
 * A session asked for on a connection that has completed Pair Verify is bound to that connection: a command naming it from any other connection is
 * answered Unknown Session Identifier, and that connection's close ends it. A session asked for on a connection that has not, which only an accessory
 * published in insecure mode lets through, is bound to its identifier: a command naming it is taken on any alive connection, paired or not, the HAP
 * server's own gate having authorized the write, and no connection's close ends it once its Solicit Offer response has gone out. The response is the one
 * carrier of a session's identifier, which is why a session whose asker is not alive as its offer settles ends there, whichever its binding.
 *
 * Every control point is transient by its definition: its write response and a plain read on the writer's connection carry that writer's last answer
 * alone, until that connection closes, a session bound to it ends, the service is destroyed or reset, Streaming Enabled turns off or the owner ends every
 * session, and every other plain read answers an empty TLV. The service runs its writes one at a time. A capacity check, the change to the session table
 * and the response are atomic across the engine's awaits. A response the codec cannot carry for a value the engine returned takes the answer of a failed
 * engine call: Solicit Offer ends the session and answers Error, and Reoffer answers Error and keeps the session. A malformed write, or one a plugin makes
 * without a connection, fails with {@link HAPStatus.INVALID_VALUE_IN_REQUEST}, and a Solicit Offer while the camera is out of service with
 * {@link HAPStatus.SERVICE_COMMUNICATION_FAILURE}.
 */
export class WebRTCStreamManagement {
    /**
     * The service's key, in the camera's service map and in the policy alike.
     * @private
     */
    serviceKey;
    engine;
    reporter;
    // The camera's reporter's debug events on the service's debug name, which the session table and every control point write through as well.
    debug;
    streamGate;
    maxSessions;
    sensorUUID;
    service;
    streamingEnabled;
    // Every listener the management adds to its service, which it may have adopted, released at its destroy: a management built later over the same service
    // is the only one that hears it.
    listeners = new DisposableStack();
    queue = new CommandQueue();
    sessions;
    context;
    // The hook a session's view is told of through as its answer is accepted.
    onLiveViewStarted;
    activeSessions = 0;
    /**
     * Validates the options, then adopts the saved service or builds one, and sets its static characteristics. It throws a `TypeError` for a sensor UUID
     * that is not a UUID, audio stream tiers that do not hold exactly one tier, and stream tiers their characteristics cannot encode, and takes the
     * `maxSessions` it is handed, which the camera controller validated.
     * @param options - The service's options.
     * @param streamGate - Reads the service's gate as the camera's state sets it, beside the service's own Streaming Enabled: a Solicit Offer is answered
     * Privacy Mode Active while it reads switched off and fails with the communication failure while it reads out of service.
     * @param service - A saved service to adopt, which keeps its Streaming Enabled.
     */
    constructor(options, streamGate, service) {
        const { audioStreamTiers, engine, maxSessions, onLiveViewEnded, onLiveViewStarted, onStreamingEnabledChange, reporter, sensorUUID, videoStreamTiers } = options;
        if (!uuid.isValid(sensorUUID)) {
            throw new TypeError(`The WebRTC stream management takes a sensor UUID, but "${sensorUUID}" is not one.`);
        }
        if (audioStreamTiers.tiers.length !== 1) {
            throw new TypeError(`The WebRTC stream management takes exactly one audio stream tier, but ${audioStreamTiers.tiers.length} were supplied.`);
        }
        let supportedVideoStreamTiers;
        let supportedAudioStreamTiers;
        try {
            supportedVideoStreamTiers = encodeSupportedVideoStreamTiers(videoStreamTiers);
            supportedAudioStreamTiers = encodeSupportedAudioStreamTiers(audioStreamTiers);
        }
        catch (error) {
            throw new TypeError('The WebRTC stream management has stream tiers that WebRTC Supported Video or Audio Stream Tiers cannot encode.', { cause: error });
        }
        this.engine = engine;
        this.reporter = reporter;
        this.debug = reporter.writer(WEBRTC_DEBUG);
        this.streamGate = streamGate;
        this.maxSessions = maxSessions;
        this.sensorUUID = sensorUUID.toLowerCase();
        this.serviceKey = WebRTCStreamManagement.serviceKey(this.sensorUUID);
        this.onLiveViewStarted = onLiveViewStarted;
        this.context = {
            engine,
            reporter,
            sensorUUID: this.sensorUUID,
            disconnected: (sessionIdentifier) => {
                this.countSessions(-1);
                onLiveViewEnded?.(this.liveView(sessionIdentifier));
            },
        };
        this.service = service ?? this.constructService(this.sensorUUID);
        this.sessions = new ConnectionSessions(this.service, this.debug, 'WebRTC');
        this.streamingEnabled = new StreamingEnabledSwitch(this.service.getCharacteristic(Characteristic.StreamingEnabled), this.sensorUUID, 'away', onStreamingEnabledChange);
        guardedUpdate(this.service.getCharacteristic(Characteristic.SensorUUID), uuid.write(sensorUUID).toString('base64'));
        guardedUpdate(this.service.getCharacteristic(Characteristic.WebRTCSupportedVideoStreamTiers), supportedVideoStreamTiers);
        guardedUpdate(this.service.getCharacteristic(Characteristic.WebRTCSupportedAudioStreamTiers), supportedAudioStreamTiers);
        guardedUpdate(this.service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions), this.activeSessions);
        this.setupServiceHandlers();
    }
    /**
     * The key a video sensor's service carries in the camera's service map and in the policy.
     * @param sensorUUID - The video sensor's UUID.
     * @returns The capability prefix, `webRTCStream:` and the UUID in lowercase.
     * @private
     */
    static serviceKey(sensorUUID) {
        return sensorServiceKey('webRTCStream', sensorUUID);
    }
    /**
     * Reconciles every video sensor's service in a restored service map, in the order given: a sensor's saved service under its key is adopted, and a sensor
     * without one gets a new service, inserted. The key of a sensor missing from the camera's inventory is left to the capability key sweep.
     * @param serviceMap - The camera's service map, changed in place.
     * @param sensors - Each video sensor's options, in the camera's order.
     * @param create - Builds a sensor's management over its saved service, or over a new one when it is given none.
     * @returns Whether the map changed.
     * @private
     */
    static reconcile(serviceMap, sensors, create) {
        return reconcileSensorServices(serviceMap, sensors, options => WebRTCStreamManagement.serviceKey(options.sensorUUID), (options, service) => create(options, service).getService());
    }
    /**
     * The Camera WebRTC Stream Management service.
     * @returns The service.
     */
    getService() {
        return this.service;
    }
    /**
     * The state to persist.
     * @returns The value of Streaming Enabled.
     * @private
     */
    serialize() {
        return {
            streamingEnabled: this.streamingEnabled.value,
        };
    }
    /**
     * Restores persisted state, applying its Streaming Enabled when it is a boolean.
     * @param state - The persisted state.
     * @private
     */
    deserialize(state) {
        this.streamingEnabled.restore(state.streamingEnabled);
    }
    /**
     * Sets the delegate a change of Streaming Enabled calls, which is how the owner persists it.
     * @param delegate - The delegate, or `undefined` to clear it.
     * @private
     */
    setupStateChangeDelegate(delegate) {
        this.streamingEnabled.setupStateChangeDelegate(delegate);
    }
    /**
     * Releases every answer the control points hold, ends every session and then restores Streaming Enabled to its default, true.
     */
    handleFactoryReset() {
        void this.endAllSessions();
        this.streamingEnabled.reset();
    }
    /**
     * Ends a session, as the engine does when its media fails. An identifier no registered session carries is ignored.
     * @param sessionIdentifier - The session's identifier.
     */
    async endSession(sessionIdentifier) {
        await this.sessions.end(sessionIdentifier, ENDED_BY_OWNER);
    }
    /**
     * Releases every answer the control points hold, then ends every session, as the owner does when the camera's state stops allowing sessions. A connection
     * can hold an answer with no session left, which is why the release reaches every connection and not only those whose sessions end here.
     */
    async endAllSessions() {
        await this.sessions.endAll(ENDED_BY_OWNER);
    }
    /**
     * Ends every session, releases every answer the control points hold and answers each later write without a session, before the service is dropped.
     * Every listener the management added to the service is released within the call's synchronous part.
     */
    async destroy() {
        this.sessions.markDestroyed();
        this.listeners.dispose();
        await this.endAllSessions();
    }
    // A service this class builds is keyed by the sensor's UUID, in lowercase: the sensor's identity and not its position binds it.
    constructService(subtype) {
        const service = new Service.CameraWebRTCStreamManagement('', subtype);
        guardedUpdate(service.getCharacteristic(Characteristic.StreamingEnabled), true);
        return service;
    }
    setupServiceHandlers() {
        // The release and the session end, which endAllSessions makes, come before the hook and the state-change delegate, whose throw would otherwise leave a
        // disabled service's answers held and its sessions live; the release reaches a connection whose answer has no session left too.
        this.listeners.use(this.streamingEnabled.listen(() => void this.endAllSessions()));
        wireControlPoint(this.service.getCharacteristic(Characteristic.WebRTCSolicitOffer), this.queue, this.debug, decodeWebRTCSolicitOfferRequest, this.solicitOffer.bind(this), encodeWebRTCSolicitOfferResponse, this.refuseOffer.bind(this));
        wireControlPoint(this.service.getCharacteristic(Characteristic.WebRTCProvideAnswer), this.queue, this.debug, decodeWebRTCProvideAnswerRequest, this.provideAnswer.bind(this), encodeWebRTCSessionStatusResponse);
        wireControlPoint(this.service.getCharacteristic(Characteristic.WebRTCStreamingControl), this.queue, this.debug, decodeWebRTCStreamingControlRequest, this.streamingControl.bind(this), encodeWebRTCSessionStatusResponse);
        wireControlPoint(this.service.getCharacteristic(Characteristic.WebRTCReoffer), this.queue, this.debug, decodeWebRTCReofferRequest, this.reoffer.bind(this), encodeWebRTCReofferResponse, this.refuseReofferAnswer.bind(this));
        wireControlPoint(this.service.getCharacteristic(Characteristic.WebRTCUpdateSession), this.queue, this.debug, decodeWebRTCUpdateSessionRequest, this.updateSession.bind(this), encodeWebRTCSessionStatusResponse);
    }
    countSessions(change) {
        this.activeSessions += change;
        guardedUpdate(this.service.getCharacteristic(Characteristic.WebRTCNumberOfActiveSessions), this.activeSessions);
    }
    // The view a session from away is, as the live-view events tell of it: of the sensor and of no one tier, a sealed view streaming from every video tier and a
    // plain view from each video tier its viewer's answer accepts.
    liveView(sessionIdentifier) {
        return { sensorUUID: this.sensorUUID, sessionIdentifier, where: 'away' };
    }
    async solicitOffer(request, connection) {
        if (!this.sessions.serves(connection)) {
            return { status: WebRTCSolicitOfferStatus.ERROR };
        }
        // A camera its user switched off, or a service whose own Streaming Enabled is off, answers Privacy Mode Active, the user's switch read first, and a
        // camera out of service fails the write with the communication failure, after one debug event of its own, before any session is made or the engine is
        // called.
        const gate = this.streamingEnabled.value
            ? this.streamGate()
            : 'switched off';
        if (gate === 'switched off') {
            return { status: WebRTCSolicitOfferStatus.PRIVACY_MODE_ACTIVE };
        }
        if (gate === 'out of service') {
            this.debug('offer-out-of-service', () => ({
                sentence: 'Solicit Offer fails with the communication failure while the camera is out of service.',
            }));
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
        }
        if (this.sessions.size >= this.maxSessions) {
            return { status: WebRTCSolicitOfferStatus.ERROR };
        }
        /* The session registers before the engine is asked for its offer, and a teardown during that wait reaches the engine through the session's exit. Its
         * binding is read from the writer's connection once, in the turn the engine's session reads its form from that same state: a session asked for on a
         * connection that has completed Pair Verify is bound to it, and one asked for on a connection that has not is bound to its identifier.
         */
        const sessionIdentifier = crypto.randomUUID();
        const binding = connection.isAuthenticated()
            ? 'connection'
            : 'identifier';
        const session = new WebRTCSession(sessionIdentifier, connection, binding, this.sessions, this.context);
        this.sessions.add(session);
        const pending = (async () => this.engine.createOffer({
            options: request.options,
            sessionIdentifier,
            sensorUUID: this.sensorUUID,
            connection,
            signal: session.controller.signal,
            reporter: this.reporter,
        }))();
        this.reporter.rejection('library-failure', pending, 'The WebRTC engine failed to create an offer', session.controller.signal, session.fields);
        const offer = await awaitEngine(session, 'createOffer', pending);
        if (!this.sessions.holds(session)) {
            return { status: WebRTCSolicitOfferStatus.ERROR };
        }
        /* The response is the one carrier of the session's identifier, which means a session whose writer is not alive as its offer settles is one no client
         * can command. It ends here, whichever its binding, rather than hold a slot, a peer connection and its sockets until its offer expires. A session bound
         * to its connection meets this only while the library is closing that connection itself, its close not yet emitted, and ends here rather than at that
         * close.
         */
        if (!this.sessions.serves(connection)) {
            await this.sessions.exit(session, 'its connection closed during its offer');
            return { status: WebRTCSolicitOfferStatus.ERROR };
        }
        if (!offer) {
            await this.sessions.exit(session, 'its offer failed');
            return { status: WebRTCSolicitOfferStatus.ERROR };
        }
        // The response is built field by field, and nothing else the engine's result carries reaches the controller.
        return {
            status: WebRTCSolicitOfferStatus.SUCCESS,
            sessionIdentifier,
            sdpOffer: offer.value.sdpOffer,
            additionalCandidates: offer.value.additionalCandidates,
            sframeConfiguration: offer.value.sframeConfiguration,
        };
    }
    // An offer the Solicit Offer response cannot carry is answered as a failed offer is, inside the same command: the session ends and the write answers Error.
    async refuseOffer(response, error) {
        if (response.status === WebRTCSolicitOfferStatus.SUCCESS) {
            warnUnencodable(this.context, 'createOffer', response.sessionIdentifier, error, 'the session ends');
            await this.sessions.end(response.sessionIdentifier, 'its offer cannot be encoded');
        }
        return { status: WebRTCSolicitOfferStatus.ERROR };
    }
    async provideAnswer(request, connection) {
        const { sessionIdentifier } = request;
        const session = this.sessions.liveSession(sessionIdentifier, connection);
        if (!session) {
            return { sessionIdentifier, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER };
        }
        if (session.state === 'connected') {
            return { sessionIdentifier, status: WebRTCStreamingStatus.BUSY };
        }
        const answer = { sdpAnswer: request.sdpAnswer, additionalCandidates: request.additionalCandidates };
        const pending = (async () => this.engine.acceptAnswer(sessionIdentifier, answer))();
        this.reporter.rejection('library-failure', pending, 'The WebRTC engine failed to accept an answer', session.controller.signal, session.fields);
        const accepted = await awaitEngine(session, 'acceptAnswer', pending);
        if (!this.sessions.holds(session)) {
            return { sessionIdentifier, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER };
        }
        if (!accepted) {
            await this.sessions.exit(session, 'its answer failed');
            return { sessionIdentifier, status: WebRTCStreamingStatus.ERROR };
        }
        session.connect();
        this.countSessions(1);
        this.onLiveViewStarted?.(this.liveView(sessionIdentifier));
        return { sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS };
    }
    // The decoder refuses every command but End: a decoded write ends its session.
    async streamingControl(request, connection) {
        const { sessionIdentifier } = request;
        const session = this.sessions.liveSession(sessionIdentifier, connection);
        if (!session) {
            return { sessionIdentifier, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER };
        }
        await this.sessions.exit(session, 'its controller ended it');
        return { sessionIdentifier, status: WebRTCStreamingStatus.SUCCESS };
    }
    async reoffer(request, connection) {
        const { sessionIdentifier } = request;
        const session = this.sessions.liveSession(sessionIdentifier, connection);
        if (!session) {
            return { sessionIdentifier, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER };
        }
        if (session.state === 'offered') {
            return { sessionIdentifier, status: WebRTCStreamingStatus.BUSY };
        }
        const offer = { sdpOffer: request.sdpOffer, options: request.options };
        const pending = (async () => this.engine.reoffer(sessionIdentifier, offer))();
        this.reporter.rejection('library-failure', pending, 'The WebRTC engine failed to answer a reoffer', session.controller.signal, session.fields);
        const answer = await awaitEngine(session, 'reoffer', pending);
        if (!this.sessions.holds(session)) {
            return { sessionIdentifier, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER };
        }
        if (!answer) {
            return { sessionIdentifier, status: WebRTCStreamingStatus.ERROR };
        }
        return {
            sessionIdentifier,
            status: WebRTCStreamingStatus.SUCCESS,
            sdpAnswer: answer.value.sdpAnswer,
            sframeConfiguration: answer.value.sframeConfiguration,
        };
    }
    // An answer the Reoffer response cannot carry is answered as a failed reoffer is: the write answers Error and the session continues.
    async refuseReofferAnswer(response, error) {
        warnUnencodable(this.context, 'reoffer', response.sessionIdentifier, error, 'the reoffer answers Error and the session continues');
        return { sessionIdentifier: response.sessionIdentifier, status: WebRTCStreamingStatus.ERROR };
    }
    /* The decoded receive keys go to the engine, which owns each from the call that hands it over, and the session keeps none. A write answered without
     * reaching the engine zeroes its own keys at once.
     */
    async updateSession(request, connection) {
        const { receiveKeysToAdd, receiveKIDsToRemove, sessionIdentifier } = request;
        const keys = receiveKeysToAdd.map(({ key }) => key);
        const session = this.sessions.liveSession(sessionIdentifier, connection);
        this.debug('keys-updated', () => {
            const added = receiveKeysToAdd.map(({ kid }) => kid.toString());
            const lengths = keys.map(({ length }) => length);
            const removed = receiveKIDsToRemove.map(({ kid }) => kid.toString());
            return {
                added,
                lengths,
                removed,
                sentence: `Update Session for WebRTC session ${sessionIdentifier} adds key IDs ${inspectInline(added)} (${inspectInline(lengths)} bytes) and removes `
                    + `key IDs ${inspectInline(removed)}.`,
                sessionIdentifier,
            };
        });
        if (session?.state !== 'connected') {
            zero(keys);
            return {
                sessionIdentifier,
                status: session
                    ? WebRTCStreamingStatus.BUSY
                    : WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER,
            };
        }
        const update = { receiveKeysToAdd, receiveKIDsToRemove };
        const pending = (async () => this.engine.updateReceiveKeys(sessionIdentifier, update, this.reporter))();
        this.reporter.rejection('library-failure', pending, 'The WebRTC engine failed to update the receive keys', session.controller.signal, session.fields);
        const updated = await awaitEngine(session, 'updateReceiveKeys', pending);
        if (!this.sessions.holds(session)) {
            return { sessionIdentifier, status: WebRTCStreamingStatus.UNKNOWN_SESSION_IDENTIFIER };
        }
        return {
            sessionIdentifier,
            status: updated
                ? WebRTCStreamingStatus.SUCCESS
                : WebRTCStreamingStatus.ERROR,
        };
    }
}
//# sourceMappingURL=WebRTCStreamManagement.js.map