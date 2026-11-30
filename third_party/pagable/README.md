# pagable 0.4.2

The Rust sources come from the published pagable 0.4.2 crate (archive SHA-256
`f2b6c3024f51bd32fc2fbadedb27783151515348f24cdf2e0ad83270b844f449`).
The bundled Apache-2.0 license is from the upstream repository.
[Upstream source](https://github.com/facebook/starlark-rust/tree/7764eea4c3c99d6a9b416131435d0dfa16e78420).

Octopus builds postcard with the `use-crc` and `use-std` features required
by this crate. Disabling postcard’s default embedded feature removes
`heapless` 0.7 and `atomic-polyfill` from the resolved graph. A compatible
upstream release with this feature selection can replace the local copy.
