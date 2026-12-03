# Changelog

## 0.3.0 (TypeScript SDK and mock)

Found by building a real checkout app on the published packages.

- **Changed:** `parseStkCallback` returns `null` for a body that isn't an STK Push result, instead of throwing. This matches the docs, the other TypeScript parsers and the Python, PHP and Kotlin SDKs. A stray POST to a callback URL can no longer throw inside an Express handler after the response is sent, which crashes Node. TypeScript now flags code that uses the result without checking it.
- **Fixed:** the callback examples in the README and docs now guard `stkQuery`, which can throw on a 429 or a "still processing" answer.
- **Added:** `npx @bytegigs/daraja-mock --help`, which lists every option and the test phone numbers. Unknown options print the usage instead of a stack trace.
- **Docs:** the npm pages for `@bytegigs/daraja` and `@bytegigs/daraja-mock` now carry a full quick start instead of a link.

## 0.2.0

First release on npm, PyPI and Packagist: the spec, five SDKs, the mock and the GitHub Action.
