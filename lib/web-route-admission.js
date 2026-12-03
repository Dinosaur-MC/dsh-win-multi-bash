/**
 * Admission for the plugin's own web routes across DSH Connection generations.
 *
 * dsh 0.2.2 registers a route without an `auth` policy and calls the handler as
 * `(req, res)`, so the handler fences itself through
 * `connection.requestRejection(req)` (which delegates to `connection.admit`).
 * dsh 0.2.3 removes `requestRejection`, admits the route in the web server
 * before the handler runs, and passes the admitted peer as the third argument.
 * A handler that keeps the 0.2.2 fence therefore answers 503 to every request
 * on 0.2.3. This module resolves one request against whichever generation is
 * mounted: an admitted peer allows it outright, otherwise the host admission
 * method is called as a service method on the connection and its answer is
 * normalised to a rejection status.
 */

/**
 * Normalise one admission answer from any supported Connection generation.
 * @param answer - `{ peer }`, `{ rejection: status }`, a bare status, or undefined.
 * @returns the rejection status, or undefined when the request is admitted.
 */
function rejectionOf(answer) {
    if (answer === undefined || answer === null) return undefined;
    if (typeof answer === 'number') return answer;
    if (typeof answer !== 'object') return 503;
    if ('peer' in answer) return undefined;
    if ('rejection' in answer) return typeof answer.rejection === 'number' ? answer.rejection : 503;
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
 * argument (0.2.3). When it is absent the request reaches the handler directly
 * (0.2.2), so the connection's own admission method decides. A host without
 * any admission method fails closed with 503, exactly like a failed decision.
 *
 * @param hostCtx - the host context carrying the optional Connection service.
 * @returns `(req, peer) => status | undefined`, undefined meaning admitted.
 */
export function createRouteAdmission(hostCtx) {
    return (req, peer) => {
        if (peer !== undefined) return undefined;
        const connection = hostCtx?.connection;
        const method = typeof connection?.admit === 'function'
            ? connection.admit
            : typeof connection?.requestRejection === 'function' ? connection.requestRejection : undefined;
        if (method === undefined) return 503;
        try {
            // The host method is a SERVICE METHOD: it reads `this` (its admission
            // helpers), so it must be called on the connection object.
            return rejectionOf(method.call(connection, trustRequest(req)));
        } catch {
            // A host that cannot answer the admission question denies the request.
            return 503;
        }
    };
}
