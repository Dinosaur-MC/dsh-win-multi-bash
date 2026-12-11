/**
 * Admission for the plugin's own web routes on dsh 0.3.
 *
 * dsh 0.3 registers these routes with `auth: 'required'`, admits the request in
 * the web server before the handler runs, and passes the admitted peer as the
 * third argument. A handler that only trusts that peer would answer 503 to a
 * direct in-process call (and to a host that leaves the fence to the handler),
 * so this module also asks the connection's own `admit` method: an admitted
 * peer allows the request outright, otherwise that answer is normalised to a
 * rejection status. Anything that is not a peer or a rejection status fails
 * closed. The removed 0.2.2 `requestRejection` method is deliberately not
 * consulted: the plugin's engine range starts at 0.3.
 */

/**
 * One rejection status, or 503 when the value is not one the routes emit.
 * @param status - a numeric admission answer.
 * @returns 401, 403, 503, or 503 for anything else.
 */
function rejectionStatus(status) {
    return status === 401 || status === 403 || status === 503 ? status : 503;
}

/**
 * Normalise one admission answer from the dsh 0.3 Connection.
 * An admitted peer is `{ peer }`; a refusal is `{ rejection }` or a bare status.
 * A null, a missing peer and an unknown status all fail closed, so a malformed
 * answer can never be read as an admission.
 * @param answer - `{ peer }`, `{ rejection: status }`, a bare status, or any
 *   malformed value (including undefined), which is rejected.
 * @returns the rejection status, or undefined when the request is admitted.
 */
function rejectionOf(answer) {
    if (answer === null) return 503;
    if (typeof answer === 'number') return rejectionStatus(answer);
    if (typeof answer !== 'object') return 503;
    if ('peer' in answer) {
        const peer = answer.peer;
        return typeof peer === 'object' && peer !== null ? undefined : 503;
    }
    if ('rejection' in answer) return typeof answer.rejection === 'number' ? rejectionStatus(answer.rejection) : 503;
    return 503;
}

/**
 * Build the request facts a Connection admission method expects.
 * @param req - the incoming HTTP request.
 * @returns the trust request the host method reads.
 */
function trustRequest(req) {
    return {
        headers: req?.headers ?? {},
        method: req?.method,
        url: req?.url,
        signal: req?.signal,
        socket: req?.socket,
    };
}

/**
 * Create the admission step for one route handler.
 *
 * The handler receives the peer the web server already admitted as its third
 * argument; a null or absent peer is not a decision. Otherwise the connection's
 * `admit` method decides. A host without that method fails closed with 503,
 * exactly like a failed decision.
 *
 * @param hostCtx - the host context carrying the optional Connection service.
 * @returns `(req, peer) => status | undefined`, undefined meaning admitted.
 */
export function createRouteAdmission(hostCtx) {
    return (req, peer) => {
        if (peer != null) return undefined;
        try {
            const connection = hostCtx?.connection;
            const method = typeof connection?.admit === 'function' ? connection.admit : undefined;
            if (method === undefined) return 503;
            // The host method is a SERVICE METHOD: it reads `this` (its admission
            // helpers), so it must be called on the connection object.
            return rejectionOf(method.call(connection, trustRequest(req)));
        } catch {
            // A host that cannot answer the admission question denies the request.
            return 503;
        }
    };
}
