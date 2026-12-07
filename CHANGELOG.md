# Changelog

## 0.3.2 (all SDKs and the mock)

- **Fixed, all five SDKs:** STK Push Query answering `ResultCode` 4999 ("The transaction is still under processing") is now `pending`, not `failed`. Kibanda's sandbox smoke test on 4 December 2026 got 4999 for a payment that then succeeded, so `stkQuery` and `waitForStkResult` would have reported a paid customer as failed.
- **Added, mock:** test number `254700000006`: paid, but STK Push Query answers 4999 until then, as the sandbox can.
- **Spec:** the STK Push Query description documents 4999.

The `v0.3.1` tag was cut before this fix was merged, so 0.3.1 on PyPI has only the `cryptography` change below; npm skipped 0.3.1. Everything ships together as 0.3.2.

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
