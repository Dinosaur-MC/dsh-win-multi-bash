/**
 * Admission for the plugin's own web routes across DSH Connection generations.
 *
 * dsh 0.2.2 registers a route without an `auth` policy and calls the handler as
 * `(req, res)`, so the handler fences itself through the connection's admission
 * method (`requestRejection`, which delegates to `admit`). dsh 0.2.3 removes
 * `requestRejection`, admits the route in the web server before the handler runs,
 * and passes the admitted peer as the third argument. A handler that keeps the
 * 0.2.2 fence therefore answers 503 to every request on 0.2.3. This module
 * resolves one request against whichever generation is mounted: an admitted peer
 * allows it outright, otherwise the connection's own admission method decides and
 * its answer is normalised to a rejection status. Anything the adapter cannot
 * read as either a peer or a rejection status fails closed.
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
 * Normalise one admission answer from any supported Connection generation.
 * An admitted peer is `{ peer }`; a refusal is `{ rejection }` or a bare status.
 * A null, a missing peer and an unknown status all fail closed, so a malformed
 * answer can never be read as an admission.
 * @param answer - `{ peer }`, `{ rejection: status }`, a bare status, or undefined.
 * @returns the rejection status, or undefined when the request is admitted.
 */
function rejectionOf(answer) {
    if (answer === undefined) return undefined;
    if (answer === null) return 503;
    if (typeof answer === 'number') return rejectionStatus(answer);
    if (typeof answer !== 'object') return 503;
    if ('peer' in answer) return answer.peer === undefined || answer.peer === null ? 503 : undefined;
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
 * argument (0.2.3); a null or absent peer is not a decision. Otherwise the
 * request reaches the handler directly (0.2.2), so the connection's own
 * admission method decides. A host without any admission method fails closed
 * with 503, exactly like a failed decision.
 *
 * @param hostCtx - the host context carrying the optional Connection service.
 * @returns `(req, peer) => status | undefined`, undefined meaning admitted.
 */
export function createRouteAdmission(hostCtx) {
    return (req, peer) => {
        if (peer != null) return undefined;
        try {
            const connection = hostCtx?.connection;
            const method = typeof connection?.admit === 'function'
                ? connection.admit
                : typeof connection?.requestRejection === 'function' ? connection.requestRejection : undefined;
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
