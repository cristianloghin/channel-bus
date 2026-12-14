// A signal that never aborts. Channel uses it as the default when emit() gets
// no signal, and Mailbox skips it rather than combining with it.
const _inertController = new AbortController()
export const INERT_SIGNAL: AbortSignal = _inertController.signal
