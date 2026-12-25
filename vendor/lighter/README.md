Lighter's browser signer, unchanged, from https://github.com/elliottech/lighter-go release v1.0.17 (`web-wasm`), Apache-2.0.
`signer.bin` is `main.wasm.gz`; unpacked it has SHA-256 8e0d682cb5cd8065c643aa0835c2588f5b28d581f80fd6199a436e2756faea69.
`go-runtime.js` is the Go runtime embedded in that release's `sdk.html` (SHA-256 0c949f4996f9a89698e4b5c586de32249c3b69b7baadb64d220073cc04acba14).
The page checks the signer's hash before it runs. To update, replace both files and the hash in `public/perps-client.js`, then run `npm run test:perps`.
