---
'@golevelup/ts-jest': patch
'@golevelup/ts-vitest': patch
---

Distribute `DeepMocked`/`DeepMockedInternal` over union types so each union member is deeply mocked individually instead of collapsing the union, avoiding the huge type instantiations that made `tsc` run out of memory when mocking union types.
