# Changelog

## 0.3.1 (Python SDK)

- **Security:** the optional `credential` extra now needs `cryptography>=50`. Earlier releases from 42 up are affected by CVE-2024-12797 (bundled OpenSSL) and by CVE-2026-69249 and CVE-2026-69247. The SDK only loads Safaricom's bundled certificate and encrypts with RSA, so none of these is reachable through it, but an install should not pull a vulnerable `cryptography` in. Python moves from 0.2.0 to 0.3.1 so its version matches the release tag.

## 0.3.0 (TypeScript SDK and mock)

Found by building a real checkout app on the published packages.

- **Changed:** `parseStkCallback` returns `null` for a body that isn't an STK Push result, instead of throwing. This matches the docs, the other TypeScript parsers and the Python, PHP and Kotlin SDKs. A stray POST to a callback URL can no longer throw inside an Express handler after the response is sent, which crashes Node. TypeScript now flags code that uses the result without checking it.
- **Fixed:** the callback examples in the README and docs now guard `stkQuery`, which can throw on a 429 or a "still processing" answer.
- **Added:** `npx @bytegigs/daraja-mock --help`, which lists every option and the test phone numbers. Unknown options print the usage instead of a stack trace.
- **Docs:** the npm pages for `@bytegigs/daraja` and `@bytegigs/daraja-mock` now carry a full quick start instead of a link.

## 0.2.0

First release on npm, PyPI and Packagist: the spec, five SDKs, the mock and the GitHub Action.
