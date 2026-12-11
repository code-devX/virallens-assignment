/**
 * The HTTP contract this API serves.
 *
 * Request bodies are validated with these schemas at the route boundary, and
 * every response is built from these DTOs. The frontend is a separate project
 * that shares no code with this one; it keeps its own statement of the same
 * interface in `frontend/src/lib/contract.ts`, ordered like these files so the
 * two can be diffed. A change to the wire format changes both, in one commit.
 */
export * from "./schemas.js";
export * from "./dto.js";
export * from "./constants.js";
