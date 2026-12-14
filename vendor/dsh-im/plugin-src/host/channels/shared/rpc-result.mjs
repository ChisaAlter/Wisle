// DSH requires a details object on every failed RPC, including cancellations.
export function rpcFailure({ code, message }) {
  return { ok: false, error: { code, message, details: {} } };
}

export function badRequest(message) {
  return rpcFailure({ code: 'bad-request', message });
}

export function cancelled() {
  return rpcFailure({ code: 'cancelled', message: 'The request was cancelled.' });
}
