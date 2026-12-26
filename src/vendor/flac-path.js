// Must load before libflac.wasm.js — forces the WASM binary to resolve as a
// relative URL (absolute file:// URLs are rejected by the Fetch API).
window.FLAC_SCRIPT_LOCATION = 'vendor/';
