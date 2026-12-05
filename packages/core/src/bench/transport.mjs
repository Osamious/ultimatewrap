/**
 * Pluggable ProbeTransport contract & registry.
 *
 * `@uw/core` ships the built-in `direct` transport (talks to providers natively
 * over HTTP streaming). Optional harness adapters can register additional
 * transports without `@uw/core` ever importing them.
 */

export function validateTransport(transport) {
  if (!transport || typeof transport !== "object") {
    throw new TypeError("ProbeTransport must be an object");
  }
  if (typeof transport.name !== "string" || !transport.name.trim()) {
    throw new TypeError("ProbeTransport.name must be a non-empty string");
  }
  if (typeof transport.healthCheck !== "function") {
    throw new TypeError(`ProbeTransport '${transport.name}' must implement healthCheck()`);
  }
  if (typeof transport.probeChat !== "function") {
    throw new TypeError(`ProbeTransport '${transport.name}' must implement probeChat(target, req, opts)`);
  }
  if (transport.probeTools !== undefined && typeof transport.probeTools !== "function") {
    throw new TypeError(`ProbeTransport '${transport.name}'.probeTools must be a function when provided`);
  }
  return transport;
}

export function createTransportRegistry(initial = []) {
  const map = new Map();
  for (const t of initial) {
    validateTransport(t);
    map.set(t.name, t);
  }
  return {
    register(transport) {
      validateTransport(transport);
      map.set(transport.name, transport);
      return transport;
    },
    get(name) {
      return map.get(name) ?? null;
    },
    has(name) {
      return map.has(name);
    },
    names() {
      return Array.from(map.keys());
    },
  };
}
