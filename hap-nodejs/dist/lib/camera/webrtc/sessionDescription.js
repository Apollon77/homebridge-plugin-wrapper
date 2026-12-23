/* The engine's text work on a session description, beside what werift writes itself: each video section's one layer stated with its tier's restrictions,
 * a far end's candidates on an mDNS host left out, the SSRCs a far end's description gives to retransmission, and the shape of a description counted for a
 * debug line, which never carries the description's text, since its candidates and credentials carry network addresses and secrets. werift ends every
 * line of its own descriptions in CRLF, as RFC 8866 writes it, and reads a far end's lines as linesOf does: every reading of a far end's text here sees
 * the lines werift will.
 */
const LINE_END = '\r\n';
// The line ending werift reads a description holding no CRLF by.
const BARE_LINE_END = '\n';
// A video section's one layer as werift writes it for a transceiver of one simulcast layer: its rid and its direction, and nothing after them.
const LAYER_LINE = /^a=rid:(\S+) send$/;
// A candidate line, whose type follows its typ keyword.
const CANDIDATE_LINE = /^a=candidate:\S+ \d+ \S+ \d+ \S+ \d+ typ (\S+)/;
// A candidate, as a line of a description or as a candidate's own text, whose connection address is its fifth field, after its foundation, its component,
// its transport and its priority.
const CANDIDATE_ADDRESS = /^(?:a=)?candidate:\S+ \d+ \S+ \d+ (\S+) /;
// A source group of RFC 5576 pairing a stream's SSRC with its retransmission's, as RFC 4588 8.1 names the pair: the stream's first and the retransmission's
// second.
const FID_GROUP = /^a=ssrc-group:FID \d+ (\d+)/;
// The domain of an mDNS host name. werift starts a multicast DNS lookup of its own for every candidate whose host contains it anywhere, a label after it or
// a trailing dot among the forms, and no caller can catch that lookup's failure, which is why the filter leaves out every host that contains it, in any case. The
// camera's side reaches a far end on its routable candidates alone.
const MDNS_DOMAIN = '.local';
/**
 * Writes each video section's layer line with the restrictions of the tier it sends, in RFC 8851's form: the tier's width, height and frame rate, and its
 * bitrate in bits a second. A viewer is given each tier as a record of its own and picks among them by what each line states, which is why a line states exactly
 * the tier its section sends. Every other line is left as written.
 * @param sdp - The description, as werift wrote it.
 * @param tiers - Each layer's tier, by the layer's rid.
 * @returns The description with each layer line restricted.
 */
export function writeTierRestrictions(sdp, tiers) {
    return sdp.split(LINE_END).map((line) => {
        const rid = LAYER_LINE.exec(line)?.[1];
        const tier = rid === undefined
            ? undefined
            : tiers.get(rid);
        if (!tier) {
            return line;
        }
        const { frameRate, height, targetAverageBitrate, width } = tier;
        return `${line} max-width=${width};max-height=${height};max-fps=${frameRate};max-br=${targetAverageBitrate * 1000}`;
    }).join(LINE_END);
}
/**
 * Whether a candidate's host is one werift would look up by multicast DNS: a host that contains `.local` anywhere, in any case, since werift looks up
 * every host that contains it, and not only one that ends in it.
 * @param candidate - The candidate, as a description's line or as its own text.
 * @returns Whether its host contains `.local`.
 */
export function isMDNSCandidate(candidate) {
    return CANDIDATE_ADDRESS.exec(candidate)?.[1].toLowerCase().includes(MDNS_DOMAIN) === true;
}
/* A description's lines as werift's own parser splits them, with the ending they were split on: on CRLF, and on LF alone when the text holds no CRLF. A
 * text whose lines mix the endings is split on CRLF alone, and an LF inside one of its lines stays inside it, as werift reads that line.
 */
function linesOf(sdp) {
    const lines = sdp.split(LINE_END);
    if (lines.length > 1) {
        return { end: LINE_END, lines };
    }
    return {
        end: BARE_LINE_END,
        lines: sdp.split(BARE_LINE_END),
    };
}
/**
 * Leaves out of a description every candidate line whose host is an mDNS name, reading its lines as werift does, which means werift never sees one. The text keeps
 * the line ending it came with.
 * @param sdp - The description.
 * @returns The description without those lines, and how many it left out.
 */
export function dropMDNSCandidates(sdp) {
    const { end, lines } = linesOf(sdp);
    const kept = lines.filter(line => !isMDNSCandidate(line));
    return {
        dropped: lines.length - kept.length,
        sdp: kept.join(end),
    };
}
/**
 * Counts what a description holds, for a debug line that states the counts alone, reading its lines as werift does.
 * @param sdp - The description.
 * @returns Its sections by kind and its candidates by type.
 */
export function describeShape(sdp) {
    const { lines } = linesOf(sdp);
    const candidates = {};
    for (const line of new Set(lines)) {
        const type = CANDIDATE_LINE.exec(line)?.[1];
        if (type !== undefined) {
            candidates[type] = (candidates[type] ?? 0) + 1;
        }
    }
    return {
        audioSections: lines.filter(line => line.startsWith('m=audio ')).length,
        candidates,
        videoSections: lines.filter(line => line.startsWith('m=video ')).length,
    };
}
/**
 * The SSRCs a description gives to retransmission, the second of each `FID` source group, reading its lines as werift does.
 * @param sdp - The description.
 * @returns The SSRCs.
 */
export function retransmissionSSRCs(sdp) {
    const ssrcs = new Set();
    for (const line of linesOf(sdp).lines) {
        const ssrc = FID_GROUP.exec(line)?.[1];
        if (ssrc !== undefined) {
            ssrcs.add(Number(ssrc));
        }
    }
    return ssrcs;
}
//# sourceMappingURL=sessionDescription.js.map