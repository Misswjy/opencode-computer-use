# Third-party notices

## Cua Driver 0.76.2

[`@trycua/cua-driver` and its platform libraries](https://github.com/trycua/cua/tree/cua-driver-rs-v0.76.2/libs/cua-driver)
are distributed under the [MIT License](https://github.com/trycua/cua/blob/cua-driver-rs-v0.76.2/LICENSE.md).

Copyright (c) 2025 Cua AI, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Cua Driver Node runtime notice

`cua_driver_node_runtime.node` is a compatibility build derived from the N-API
runtime in `uniffi-bindgen-react-native` 0.31.0-3, copyright its contributors
and licensed under the Mozilla Public License 2.0.

The corresponding source is the pinned npm development dependency plus the
deterministic transformations in `scripts/build-node-runtime.mjs`. Those
transformations add `scripts/node-runtime-trampoline-cache.rs`, which is
`runtimes/napi/src/callback/cache.rs` from `uniffi-bindgen-react-native` commit
5d24b38 (jhugman/uniffi-bindgen-react-native#440, released in 0.31.0-4),
unmodified apart from an added `SPDX-License-Identifier: MPL-2.0` line and
under the same license. The source and build script are
available in the Cua repository at the release tag that matches this package.

<https://www.mozilla.org/MPL/2.0/>


## werift 0.29.4

[`werift`](https://github.com/shinyoshiaki/werift-webrtc) is distributed under the [MIT License](https://github.com/shinyoshiaki/werift-webrtc/blob/master/LICENSE).

Copyright (c) 2020 shinyoshiaki

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
